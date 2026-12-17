import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BlobWriter, Uint8ArrayReader, ZipWriter } from "@zip.js/zip.js";
import { chromium } from "playwright";
import { prepareSimulator, waitForApp, waitForModule } from "./helpers/simulator.mjs";
import { createTestServer } from "./helpers/vite.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8")
  .replace('src="/src/main.ts"', 'src="/dev/phone/app.ts"');
const regular = readFileSync(new URL("../public/fonts/AlteHaasGroteskRegular.ttf", import.meta.url));
const bold = readFileSync(new URL("../public/fonts/AlteHaasGroteskBold.ttf", import.meta.url));
const woff2 = readFileSync(new URL("../node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2", import.meta.url));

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

async function openApp(page, device) {
  await prepareSimulator(page, { persistFont: true });
  await page.route("**/font-test.html?*", (route) => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto(`${baseUrl}/font-test.html?device=${device}`);
  await waitForApp(page);
}

async function openAppearance(page) {
  await page.locator("#settings-open").click();
  await page.locator("#settings-dialog[open]").waitFor();
  const category = page.locator('[data-category="appearance"]');
  if (await category.isVisible()) {
    await category.click();
  } else {
    assert.equal(await page.locator("#settings-heading").innerText(), "Appearance");
  }
}

async function fontFamily(page) {
  return page.evaluate(() => getComputedStyle(document.body).fontFamily);
}

async function customFontWidth(page) {
  return page.evaluate(() => {
    const context = document.createElement("canvas").getContext("2d");
    context.font = '32px "Wave Custom"';
    return context.measureText("Music for every moment").width;
  });
}

test("simulator readiness does not depend on animation frames", async () => {
  const page = await browser.newPage();
  try {
    await page.route("**/readiness-test.html", (route) => route.fulfill({ contentType: "text/html", body: "" }));
    await page.route("**/readiness-test.js", (route) => route.fulfill({
      contentType: "text/javascript",
      body: `
        let ready = false;
        let waiting = false;
        export function isReady() {
          if (!waiting) {
            waiting = true;
            setTimeout(() => { ready = true; }, 100);
          }
          return ready;
        }
      `,
    }));
    await page.goto(`${baseUrl}/readiness-test.html`);
    await page.evaluate(() => {
      window.requestAnimationFrame = () => 0;
      let bridge;
      let waiting = false;
      Object.defineProperty(window, "__TAURI_INTERNALS__", {
        get() {
          if (!waiting) {
            waiting = true;
            setTimeout(() => { bridge = { invoke() {} }; }, 100);
          }
          return bridge;
        },
      });
    });
    await waitForModule(page, "/readiness-test.js", (module) => module.isReady(), { timeout: 5000 });
  } finally {
    await page.close();
  }
});

for (const device of ["desktop", "android"]) {
  test(`${device} font selection, imports and ZIP replacement persist`, async () => {
    const context = await browser.newContext({
      viewport: device === "desktop" ? { width: 1000, height: 800 } : { width: 390, height: 844 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const fontRequests = [];
    page.on("request", (request) => {
      if (request.resourceType() === "font") fontRequests.push(request.url());
    });
    await context.route("**/*", (route) => {
      if (new URL(route.request().url()).origin !== baseUrl) return route.abort();
      return route.continue();
    });
    page.setDefaultTimeout(15000);
    try {
      await openApp(page, device);
      await openAppearance(page);
      for (const font of ["alte-haas", "inter", "manrope", "source-sans", "custom"]) {
        assert.equal(await page.locator(`[data-font="${font}"]`).count(), 1);
      }
      const loaded = await page.evaluate(async () => {
        const families = ["Alte Haas Grotesk", "Inter Variable", "Manrope Variable", "Source Sans 3 Variable"];
        return Promise.all(families.map(async (family) => (await document.fonts.load(`400 16px "${family}"`)).length));
      });
      assert.ok(loaded.every((count) => count > 0));
      assert.ok(fontRequests.length >= 4);
      assert.ok(fontRequests.every((url) => new URL(url).origin === baseUrl));
      await page.locator('[data-font="inter"]').click();
      await page.waitForFunction(() => getComputedStyle(document.body).fontFamily.includes("Inter Variable"));
      await page.waitForFunction(() => localStorage.getItem("test-font") === "inter");

      const input = page.locator("#settings-font-file");
      const chooserPromise = page.waitForEvent("filechooser");
      await page.locator('[data-font="custom"]').click();
      const chooser = await chooserPromise;
      assert.equal(chooser.isMultiple(), false);
      assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.open && !dialog.classList.contains("is-closed")), true);
      await chooser.setFiles([]);
      await input.dispatchEvent("cancel", { bubbles: true });
      await page.waitForTimeout(300);
      assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.open && !dialog.classList.contains("is-closed")), true);
      assert.equal(await page.locator('[data-font="custom"]').isVisible(), true);
      const importChooser = page.waitForEvent("filechooser");
      await page.locator('[data-font="custom"]').click();
      await (await importChooser).setFiles({ name: "Regular.ttf", mimeType: "font/ttf", buffer: regular });
      await page.waitForFunction(() => localStorage.getItem("test-font") === "custom");
      await page.waitForFunction(() => getComputedStyle(document.body).fontFamily.includes("Wave Custom"));
      await page.waitForTimeout(300);
      assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.open && !dialog.classList.contains("is-closed")), true);
      assert.match(await page.locator('[data-font="custom"]').innerText(), /Regular.ttf/);
      const regularWidth = await customFontWidth(page);

      await input.setInputFiles({ name: "fake.ttf", mimeType: "font/ttf", buffer: Buffer.from("not a font") });
      await page.getByRole("alert").waitFor();
      assert.match(await page.getByRole("alert").innerText(), /not a valid font/);
      assert.match(await page.locator('[data-font="custom"]').innerText(), /Regular.ttf/);
      assert.match(await fontFamily(page), /Wave Custom/);

      await input.setInputFiles({ name: "fake.zip", mimeType: "application/zip", buffer: Buffer.from("not a zip") });
      await page.getByRole("alert").waitFor();
      assert.match(await page.getByRole("alert").innerText(), /ZIP file could not be read/);
      assert.match(await page.locator('[data-font="custom"]').innerText(), /Regular.ttf/);

      const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
      await writer.add("fonts/Regular.ttf", new Uint8ArrayReader(regular));
      await writer.add("fonts/Bold.ttf", new Uint8ArrayReader(bold));
      const zip = Buffer.from(await (await writer.close()).arrayBuffer());
      await input.setInputFiles({ name: "fonts.zip", mimeType: "application/zip", buffer: zip });
      await page.locator("#font-archive").waitFor();
      assert.equal(await page.locator("#font-archive option").count(), 2);
      await page.locator("#font-archive").selectOption("1");
      await page.locator('[data-command="use-archive-font"]').click();
      await page.waitForFunction(() => document.querySelector('[data-font="custom"]')?.textContent.includes("Bold.ttf"));
      assert.match(await fontFamily(page), /Wave Custom/);
      assert.notEqual(await customFontWidth(page), regularWidth);
      assert.equal(await page.evaluate(() => [...document.fonts].filter((face) => face.family === "Wave Custom").length), 1);

      await page.reload();
      await waitForApp(page);
      await page.waitForFunction(() => getComputedStyle(document.body).fontFamily.includes("Wave Custom"), null, { polling: 100 });
      assert.equal(await page.evaluate(async () => {
        const result = await window.__TAURI_INTERNALS__.invoke("patch_settings", { patch: {} });
        return result.settings.font;
      }), "custom");
      await openAppearance(page);
      assert.match(await page.locator('[data-font="custom"]').innerText(), /Bold.ttf/);
      assert.equal(await page.locator('[data-font="custom"]').getAttribute("aria-pressed"), "true");
      const cancelReplaceChooser = page.waitForEvent("filechooser");
      await page.locator('[data-command="import-font"]').click();
      await (await cancelReplaceChooser).setFiles([]);
      await input.dispatchEvent("cancel", { bubbles: true });
      assert.equal(await page.locator('[data-font="custom"]').isVisible(), true);
      assert.match(await page.locator('[data-font="custom"]').innerText(), /Bold.ttf/);
      const replaceChooser = page.waitForEvent("filechooser");
      await page.locator('[data-command="import-font"]').click();
      await (await replaceChooser).setFiles({ name: "Inter.woff2", mimeType: "font/woff2", buffer: woff2 });
      await page.waitForFunction(() => document.querySelector('[data-font="custom"]')?.textContent.includes("Inter.woff2"));
      assert.match(await fontFamily(page), /Wave Custom/);
      assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.open && !dialog.classList.contains("is-closed")), true);
      await page.keyboard.press("Escape");
      if (device !== "desktop") await page.keyboard.press("Escape");
      await page.locator("#settings-dialog:not([open])").waitFor({ state: "attached" });
    } finally {
      await context.close();
    }
  });
}
