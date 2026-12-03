import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8")
  .replace('src="/src/main.ts"', 'src="/dev/phone/app.ts"');

let server;
let browser;
let baseUrl;

before(async () => {
  server = await createServer({
    configFile: false,
    root,
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
  });
  await server.listen();
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`;
  const executablePath = process.env.WAVE_TEST_BROWSER || chromium.executablePath();
  try {
    browser = await chromium.launch(existsSync(executablePath)
      ? { executablePath, headless: true }
      : { channel: "chrome", headless: true });
  } catch (error) {
    throw new Error(`A Chromium browser is required for release UI tests. Run npx playwright install chromium or set WAVE_TEST_BROWSER. ${error.message}`);
  }
});

after(async () => {
  await browser?.close();
  await server?.close();
});

for (const script of ["../scripts/musl-gui-test.sh", "./phone-lab-picker.test.sh"]) {
  test(`${script} follows the phone import interface`, async () => {
    const source = readFileSync(new URL(script, import.meta.url), "utf8");
    const beforePicker = source.split('\npicker=""')[0];
    const actions = [...beforePicker.matchAll(/click-accessible\.py[^"\n]*" wave-bin "([^"]+)"( --description)?/g)]
      .map((match) => ({ name: match[1], description: Boolean(match[2]) }));
    assert.ok(actions.length > 0, "The smoke test does not open the folder picker");

    const context = await browser.newContext({
      viewport: { width: 360, height: 720 },
      reducedMotion: "reduce",
    });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.addInitScript(() => {
        window.__releaseTest = { picks: 0, imports: [] };
        let internals;
        Object.defineProperty(window, "__TAURI_INTERNALS__", {
          configurable: true,
          get: () => internals,
          set(value) {
            const invoke = value.invoke;
            value.invoke = (command, args, ...rest) => {
              if (command === "plugin:dialog|open") {
                window.__releaseTest.picks += 1;
                return Promise.resolve("/home/wave-smoke/WaveGuiImport");
              }
              if (command === "import_folder") window.__releaseTest.imports.push(args);
              return invoke(command, args, ...rest);
            };
            internals = value;
          },
        });
      });
      await page.route("**/release-phone-test.html?*", (route) => route.fulfill({
        contentType: "text/html",
        body: html,
      }));
      await page.goto(`${baseUrl}/release-phone-test.html?device=linuxPhone`);
      await page.waitForFunction(async () => {
        const { getState } = await import("/src/lib/state.ts");
        return getState().ready && !document.documentElement.classList.contains("is-starting");
      });
      await page.keyboard.press("i");
      await page.locator("#import-dialog[open]").waitFor();
      for (const { name, description } of actions) {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const exact = page.getByRole("button", { name, exact: true });
        const described = page.getByRole("button", { name: new RegExp(`^${escaped}`) });
        await (description && !await exact.count() ? described : exact).click();
      }
      await page.waitForFunction(() => window.__releaseTest.picks === 1);

      if (script.includes("musl-gui-test")) {
        const choice = source.match(/click-accessible\.py[^"\n]*" wave-bin "([^"]+)"\nfor attempt in \$\(seq 1 120\)/);
        assert.ok(choice, "The smoke test does not confirm the folder import");
        await page.getByRole("button", { name: choice[1], exact: true }).click();
        await page.waitForFunction(() => window.__releaseTest.imports.length === 1);
        assert.equal(await page.evaluate(() => window.__releaseTest.imports[0].createPlaylist), false);
        await page.locator("#confirm-dialog[open]").waitFor({ state: "hidden" });
        const afterImport = source.split(`wave-bin "${choice[1]}"`)[1]
          .split('xdotool mousemove --window "$window"')[0];
        for (const [, key] of afterImport.matchAll(/xdotool key (\w+)/g)) {
          await page.keyboard.press(key);
        }
        await page.waitForFunction(() => !document.querySelector("#import-dialog").open);
      }
    } finally {
      await context.close();
    }
  });
}
