import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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
  browser = await chromium.launch(existsSync(executablePath)
    ? { executablePath, headless: true }
    : { channel: "chrome", headless: true });
});

after(async () => {
  await browser?.close();
  await server?.close();
});

test("Android queue settles with browser animations and remains draggable when interrupted", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    const page = await context.newPage();
    await page.route("**/queue-animation-test.html?*", (route) => route.fulfill({
      contentType: "text/html",
      body: html,
    }));
    await page.goto(`${baseUrl}/queue-animation-test.html?device=android`);
    await waitForApp(page);
    const card = page.locator('.carousel-live .card[data-slot="0"]');
    const bounds = await card.boundingBox();
    assert.ok(bounds);
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    const position = () => card.evaluate((element) => new DOMMatrixReadOnly(getComputedStyle(element).transform).m41);
    const cdp = await context.newCDPSession(page);
    const touch = (type, points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points });

    await touch("touchStart", [{ x, y }]);
    await touch("touchMove", [{ x: x - 90, y }]);
    await page.waitForTimeout(40);
    await touch("touchEnd", []);

    const release = await position();
    const animations = await card.evaluate((element) => {
      const effect = element.getAnimations().find((item) => item.effect.getKeyframes().length === 9)?.effect;
      const next = document.querySelector('.carousel-live .card[data-slot="1"]');
      const hidden = document.querySelector('.carousel-live .card[data-slot="8"]');
      const nextEffect = next?.getAnimations().find((item) => item.effect.getKeyframes().length === 9)?.effect;
      return {
        current: effect?.getKeyframes().map(({ transform, filter }) => ({ transform, filter })),
        next: nextEffect?.getKeyframes().map(({ transform, filter }) => ({ transform, filter })),
        hidden: hidden?.getAnimations().length,
      };
    });
    assert.equal(animations.current?.length, 9);
    assert.ok(animations.current.every(({ transform, filter }) => transform && filter));
    assert.equal(animations.next?.length, 9);
    assert.ok(animations.next.every(({ transform, filter }) => transform && !filter));
    assert.equal(animations.hidden, 0);
    await page.waitForTimeout(100);
    const settling = await position();
    assert.ok(settling < release - 1);

    await touch("touchStart", [{ x: x - 90, y }]);
    const interrupted = await position();
    assert.ok(Math.abs(interrupted - settling) < 15);
    await touch("touchMove", [{ x: x - 100, y }]);
    await page.waitForTimeout(40);
    assert.ok((await position()) < interrupted - 5);
    await touch("touchEnd", []);
    await page.waitForFunction(() => !document.querySelector("#carousel").classList.contains("is-positioning"));
    assert.equal(await card.evaluate((element) => element.getAnimations().length), 0);
  } finally {
    await context.close();
  }
});
