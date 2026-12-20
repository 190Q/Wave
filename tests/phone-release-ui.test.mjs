import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { waitForApp } from "./helpers/simulator.mjs";
import { createTestServer } from "./helpers/vite.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8")
  .replace('src="/src/main.ts"', 'src="/dev/phone/app.ts"');

let server;
let browser;
let baseUrl;

before(async () => {
  server = await createTestServer({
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

async function openApp(page, device, options) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("requestfailed", (request) => errors.push(`${request.url()}: ${request.failure()?.errorText}`));
  page.on("response", (response) => {
    if (response.status() >= 400) errors.push(`${response.url()}: HTTP ${response.status()}`);
  });
  await page.route("**/release-phone-test.html?*", (route) => route.fulfill({
    contentType: "text/html",
    body: html,
  }));
  try {
    await page.goto(`${baseUrl}/release-phone-test.html?device=${device}`);
    await waitForApp(page, options);
  } catch (error) {
    throw new Error(`${error.message}${errors.length ? `\nBrowser errors:\n${errors.join("\n")}` : ""}`, { cause: error });
  }
}

test("phone startup reports failed simulator scripts", async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.route("**/src/ui/modal-theme.ts*", (route) => route.abort());
    await assert.rejects(openApp(page, "android", { timeout: 1000 }), /src\/ui\/modal-theme\.ts.*ERR_FAILED/);
  } finally {
    await context.close();
  }
});

for (const script of ["../scripts/musl-gui-test.sh", "./phone-lab-picker.test.sh"]) {
  test(`${script} follows the phone import interface`, async () => {
    const source = readFileSync(new URL(script, import.meta.url), "utf8");
    const beforePicker = source.split('\npicker=""')[0];
    const input = beforePicker.split("xdotool key i\n")[1] ?? "";
    const actions = [...input.matchAll(/^xdotool key (.+)$/gm)].map((match) => match[1].split(" "));
    assert.equal(actions.length, 2, "The smoke test must navigate to the folder picker");

    const context = await browser.newContext({
      viewport: { width: 360, height: 720 },
      reducedMotion: "reduce",
    });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(20000);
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
      await openApp(page, "linuxPhone");
      await page.keyboard.press("i");
      await page.locator("#import-dialog[open]").waitFor();
      for (const keys of actions) {
        for (const key of keys) await page.keyboard.press(key === "Return" ? "Enter" : key);
      }
      await page.waitForFunction(() => window.__releaseTest.picks === 1);

      if (script.includes("musl-gui-test")) {
        await page.getByRole("button", { name: "Songs only" }).waitFor();
        const choice = source.match(/xdotool windowfocus "\$window"\nxdotool key (\w+)\nfor attempt in \$\(seq 1 120\)/);
        assert.ok(choice, "The smoke test does not confirm the folder import");
        await page.keyboard.press(choice[1] === "Return" ? "Enter" : choice[1]);
        await page.waitForFunction(() => window.__releaseTest.imports.length === 1);
        assert.equal(await page.evaluate(() => window.__releaseTest.imports[0].createPlaylist), false);
        await page.locator("#confirm-dialog[open]").waitFor({ state: "hidden" });
        const afterImport = source.split(choice[0])[1]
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

test("Android inputs remain visible when the available height shrinks", async () => {
  const context = await browser.newContext({
    viewport: { width: 360, height: 720 },
    reducedMotion: "reduce",
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    await openApp(page, "android");

    await page.locator("#library-open").click();
    await page.locator("#new-playlist").click();
    await page.getByRole("menuitem", { name: "New playlist", exact: true }).click();
    const input = page.locator("#confirm-input");
    await input.fill("Keyboard test");
    await page.setViewportSize({ width: 360, height: 360 });
    await page.waitForFunction(() => window.innerHeight === 360);
    const bounds = await input.boundingBox();
    assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= 360);
    assert.equal(await input.inputValue(), "Keyboard test");
    assert.equal(await input.evaluate((element) => document.activeElement === element), true);

    await page.setViewportSize({ width: 360, height: 720 });
    assert.equal(await input.inputValue(), "Keyboard test");
    assert.equal(await input.evaluate((element) => document.activeElement === element), true);
    await page.locator("#confirm-cancel").click();
    await page.locator("#confirm-dialog[open]").waitFor({ state: "hidden" });
    await page.locator("#sheet-close").click();
    await page.locator("#settings-open").click();
    await page.locator('[data-category="appearance"]').click();
    await page.locator('[data-command="open-theme"]').click();
    const colour = page.locator("#picker-hex");
    await colour.focus();
    await page.setViewportSize({ width: 360, height: 360 });
    await page.waitForFunction(() => {
      const bounds = document.querySelector("#picker-hex").getBoundingClientRect();
      return window.innerHeight === 360 && bounds.top >= 0 && bounds.bottom <= 360;
    });
    const colourBounds = await colour.boundingBox();
    assert.ok(colourBounds && colourBounds.y >= 0 && colourBounds.y + colourBounds.height <= 360);
  } finally {
    await context.close();
  }
});
