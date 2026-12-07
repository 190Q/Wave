import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { parse } from "postcss";
import { createTestServer } from "./helpers/vite.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const styles = new URL("../src/styles/", import.meta.url);
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8")
  .replace('src="/src/main.ts"', 'src="/dev/phone/app.ts"');

test("hover selectors are restricted to non-touch interfaces", () => {
  for (const file of readdirSync(styles).filter((name) => name.endsWith(".css"))) {
    const css = parse(readFileSync(new URL(file, styles), "utf8"));
    css.walkRules((rule) => {
      for (const selector of rule.selectors.filter((value) => value.includes(":hover"))) {
        assert.match(selector, /:root:not\(\[data-touch="true"\]\)/, `${file}: ${selector}`);
      }
    });
  }
});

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
  browser = await chromium.launch(existsSync(executablePath)
    ? { executablePath, headless: true }
    : { channel: "chrome", headless: true });
});

after(async () => {
  await browser?.close();
  await server?.close();
});

for (const device of ["android", "linuxPhone", "desktop"]) {
  test(`${device} buttons ${device === "desktop" ? "retain" : "ignore"} hover effects`, async () => {
    const touch = device !== "desktop";
    const context = await browser.newContext({
      viewport: touch ? { width: 390, height: 844 } : { width: 1000, height: 800 },
      hasTouch: touch,
      reducedMotion: "reduce",
    });
    try {
      const page = await context.newPage();
      await page.route("**/hover-test.html?*", (route) => route.fulfill({ contentType: "text/html", body: html }));
      await page.goto(`${baseUrl}/hover-test.html?device=${device}`);
      await page.waitForFunction(async () => {
        const { getState } = await import("/src/lib/state.ts");
        return getState().ready && !document.documentElement.classList.contains("is-starting");
      });
      assert.equal(await page.evaluate(() => document.documentElement.dataset.touch === "true"), touch);

      const search = page.locator("#search-open");
      const background = () => search.evaluate((button) => getComputedStyle(button).backgroundColor);
      const before = await background();
      await search.hover();
      await page.waitForTimeout(250);
      const hovered = await background();
      if (touch) {
        assert.equal(hovered, before);
        await search.tap();
        await page.locator("#search-modal:not([hidden])").waitFor();
        assert.equal(await background(), before);
      } else {
        assert.notEqual(hovered, before);
      }

      const switchColours = await page.evaluate(() => {
        const button = document.createElement("button");
        button.className = "switch is-hovered";
        button.style.transition = "none";
        document.body.append(button);
        const hovered = getComputedStyle(button).backgroundColor;
        button.classList.remove("is-hovered");
        const normal = getComputedStyle(button).backgroundColor;
        button.classList.add("is-on", "is-hovered");
        const selected = getComputedStyle(button).backgroundColor;
        button.classList.remove("is-hovered");
        const selectedNormal = getComputedStyle(button).backgroundColor;
        button.remove();
        return { hovered, normal, selected, selectedNormal };
      });
      assert.equal(switchColours.hovered === switchColours.normal, touch);
      assert.equal(switchColours.selected, switchColours.selectedNormal);
      assert.notEqual(switchColours.selected, switchColours.normal);
    } finally {
      await context.close();
    }
  });
}
