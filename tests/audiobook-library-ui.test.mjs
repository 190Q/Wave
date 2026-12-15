import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { waitForModule } from "./helpers/simulator.mjs";
import { createTestServer } from "./helpers/vite.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8")
  .replace('src="/src/main.ts"', 'src="/dev/phone/app.ts"');
let server;
let browser;
let baseUrl;

before(async () => {
  server = await createTestServer({
    configFile: false, root, logLevel: "silent",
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

for (const device of ["desktop", "android"]) {
  test(`chapter highlights slide in the ${device} library and respect reduced motion`, async () => {
    const context = await browser.newContext({
      viewport: device === "desktop" ? { width: 1280, height: 800 } : { width: 400, height: 800 },
      reducedMotion: "no-preference",
    });
    try {
      const page = await context.newPage();
      await page.addInitScript(() => {
        let internals;
        Object.defineProperty(window, "__TAURI_INTERNALS__", {
          configurable: true,
          get: () => internals,
          set(value) {
            const invoke = value.invoke;
            value.invoke = async (command, args, ...rest) => {
              if (command === "audiobook_chapters") {
                return [0, 10000, 20000, 30000].map((startMs, index) => ({ startMs, title: `Chapter ${index + 1}` }));
              }
              const result = await invoke(command, args, ...rest);
              if (command === "get_state") {
                Object.assign(result.settings, {
                  audiobookMatchMode: "any", audiobookIdentifyByGenre: true, audiobookExtensions: [],
                });
              }
              if (command === "scan_library" || command === "cached_library") {
                result.changed = result.changed.map((track) => track.id === "t-0001"
                  ? { ...track, genre: "Audiobook", title: "Chapter Test Book" } : track);
              }
              return result;
            };
            internals = value;
          },
        });
      });
      await page.route("**/chapter-check.html?*", (route) => route.fulfill({ contentType: "text/html", body: html }));
      await page.goto(`${baseUrl}/chapter-check.html?device=${device}`);
      await waitForModule(page, "/src/lib/state.ts", (app) => app.getState().ready);
      await page.evaluate(async () => {
        const state = await import("/src/lib/state.ts");
        state.setQuery("Chapter Test Book");
        state.toggleLibrary(true);
      });
      await page.locator('[data-collection="audiobook:t-0001"]').click();
      await page.locator('[data-book-chapter="0"][aria-current="true"]').waitFor();

      const initial = await page.locator(".chapter-list").evaluate((host) => {
        const row = host.querySelector("[aria-current]");
        return {
          top: host.style.getPropertyValue("--highlight-top"),
          height: host.style.getPropertyValue("--highlight-height"),
          rowTop: row.offsetTop,
          rowHeight: row.offsetHeight,
        };
      });
      assert.equal(initial.top, `${initial.rowTop}px`);
      assert.equal(initial.height, `${initial.rowHeight}px`);

      if (device === "desktop") {
        const current = page.locator('[data-book-chapter="0"]');
        const other = page.locator('[data-book-chapter="1"]');
        const background = await current.evaluate((row) => getComputedStyle(row).backgroundColor);
        await current.hover();
        assert.equal(await current.evaluate((row) => getComputedStyle(row).backgroundColor), background);
        await other.hover();
        const hover = await other.evaluate((row) => ({
          background: getComputedStyle(row).backgroundColor,
          radius: getComputedStyle(row).borderRadius,
        }));
        const highlight = await page.locator(".chapter-list").evaluate((host) => ({
          background: getComputedStyle(host, "::before").backgroundColor,
          radius: getComputedStyle(host, "::before").borderRadius,
        }));
        assert.deepEqual(hover, highlight);
        await page.mouse.move(0, 0);
      }

      const sliding = await page.evaluate(async () => {
        const { player } = await import("/src/lib/state.ts");
        player.seek(10000);
        const host = document.querySelector(".chapter-list");
        const row = host.querySelector("[aria-current]");
        const style = getComputedStyle(host, "::before");
        const transform = style.transform;
        return {
          top: host.style.getPropertyValue("--highlight-top"),
          rowTop: row.offsetTop,
          current: row.dataset.bookChapter,
          transform,
          transitions: host.getAnimations({ subtree: true }).map((animation) => animation.transitionProperty),
        };
      });
      assert.equal(sliding.current, "1");
      assert.equal(sliding.top, `${sliding.rowTop}px`);
      assert.ok(sliding.transitions.includes("transform"), JSON.stringify(sliding));

      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.waitForFunction(() => document.documentElement.classList.contains("is-reduced-motion"));
      const duration = await page.locator(".chapter-list")
        .evaluate((host) => getComputedStyle(host, "::before").transitionDuration);
      assert.equal(duration, "0s");
    } finally {
      await context.close();
    }
  });
}
