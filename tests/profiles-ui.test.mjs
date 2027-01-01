import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { prepareSimulator, waitForApp, waitForModule } from "./helpers/simulator.mjs";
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

test("Android controls become usable while startup artwork is still loading", async () => {
  const context = await browser.newContext({ viewport: { width: 320, height: 844 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  await page.addInitScript(() => {
    let internals;
    let release;
    const artwork = new Promise((resolve) => { release = resolve; });
    window.__releaseArtwork = () => release();
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      get: () => internals,
      set(value) {
        const invoke = value.invoke;
        value.invoke = async (command, ...args) => {
          if (command === "artwork_bytes") {
            window.__artworkBlocked = true;
            await artwork;
          }
          return invoke(command, ...args);
        };
        internals = value;
      },
    });
  });
  await page.route("**/profile-test.html?*", (route) => route.fulfill({ contentType: "text/html", body: html }));
  try {
    await page.goto(`${baseUrl}/profile-test.html?device=android`);
    await page.waitForFunction(() => window.__artworkBlocked === true);
    await waitForApp(page);
    assert.equal(await page.locator("#profile-open").isVisible(), true);
    await page.locator("#profile-open").click();
    assert.equal(await page.getByRole("button", { name: "New profile" }).isVisible(), true);
    await page.evaluate(() => window.__releaseArtwork());
  } finally {
    await context.close();
  }
});

test("desktop restores the cached player before its background scan completes", async () => {
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  await page.addInitScript(() => {
    let internals;
    let releaseCache;
    let releaseScan;
    const cache = new Promise((resolve) => { releaseCache = resolve; });
    const scan = new Promise((resolve) => { releaseScan = resolve; });
    window.__desktopStartup = { cacheStarted: false, scanStarted: false, releaseCache, releaseScan };
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      get: () => internals,
      set(value) {
        const invoke = value.invoke;
        value.invoke = async (command, args, ...rest) => {
          if (command === "cached_library") {
            window.__desktopStartup.cacheStarted = true;
            await cache;
          }
          if (command === "scan_library") {
            window.__desktopStartup.scanStarted = true;
            await scan;
          }
          const result = await invoke(command, args, ...rest);
          if (command === "cached_library" || command === "scan_library") {
            for (const track of result.changed) track.artworkPath = null;
          }
          return result;
        };
        internals = value;
      },
    });
  });
  await page.route("**/profile-test.html?*", (route) => route.fulfill({ contentType: "text/html", body: html }));
  try {
    await page.goto(`${baseUrl}/profile-test.html?device=desktop`);
    await page.waitForFunction(() => window.__desktopStartup.cacheStarted);
    assert.equal(await page.locator("#profile-open").evaluate((button) => button.closest("[inert]") !== null), true);
    await page.evaluate(() => window.__desktopStartup.releaseCache());
    await waitForApp(page);
    await page.waitForFunction(() => window.__desktopStartup.scanStarted);
    assert.equal(await page.locator("#profile-open").evaluate((button) => button.closest("[inert]") !== null), false);
    assert.ok(await page.evaluate(async () => (await import("/src/lib/state.ts")).player.snapshot().order.length > 0));
    await page.evaluate(() => window.__desktopStartup.releaseScan());
    await waitForModule(page, "/src/lib/state.ts", (app) => !app.getState().scanning);
  } finally {
    await context.close();
  }
});

for (const device of ["desktop", "android", "linuxPhone"]) {
  test(`${device} profile shortcut does not change remembered settings navigation`, async () => {
    const context = await browser.newContext({
      viewport: device === "desktop" ? { width: 1000, height: 800 } : { width: 320, height: 844 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    await prepareSimulator(page);
    await page.route("**/profile-test.html?*", (route) => route.fulfill({ contentType: "text/html", body: html }));
    const navigation = () => page.evaluate(() => JSON.parse(localStorage.getItem("wave:settings-navigation")));
    const closeSettings = async () => {
      await page.locator("#settings-close").click();
      await page.locator("#settings-dialog").waitFor({ state: "hidden" });
    };
    try {
      await page.goto(`${baseUrl}/profile-test.html?device=${device}`);
      await waitForApp(page);
      await page.locator("#profile-open").click();
      assert.equal(await page.locator('[data-settings-page="profiles"]').isVisible(), true);
      assert.equal(await navigation(), null);
      await closeSettings();

      await page.locator("#settings-open").click();
      if (device === "desktop") {
        assert.equal(await page.locator('[data-settings-page="playback"]').isVisible(), true);
      } else {
        assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.classList.contains("is-detail")), false);
      }
      await page.locator('[data-category="appearance"]').click();
      assert.deepEqual(await navigation(), { category: "appearance", showingDetail: true });
      await closeSettings();

      await page.locator("#profile-open").click();
      assert.equal(await page.locator('[data-settings-page="profiles"]').isVisible(), true);
      assert.deepEqual(await navigation(), { category: "appearance", showingDetail: true });
      await closeSettings();
      await page.locator("#settings-open").click();
      assert.equal(await page.locator('[data-settings-page="appearance"]').isVisible(), true);
      await closeSettings();

      await page.reload();
      await waitForApp(page);
      await page.locator("#settings-open").click();
      assert.equal(await page.locator('[data-settings-page="appearance"]').isVisible(), true);
      await closeSettings();
      await page.locator("#profile-open").click();
      if (device !== "desktop") await page.locator("#settings-back").click();
      await page.locator('[data-category="library"]').click();
      assert.deepEqual(await navigation(), { category: "library", showingDetail: true });
      await closeSettings();
      await page.locator("#settings-open").click();
      assert.equal(await page.locator('[data-settings-page="library"]').isVisible(), true);
      await closeSettings();

      if (device !== "desktop") {
        await page.locator("#profile-open").click();
        await page.locator("#settings-back").click();
        assert.deepEqual(await navigation(), { category: "library", showingDetail: false });
        await closeSettings();
        await page.reload();
        await waitForApp(page);
        await page.locator("#settings-open").click();
        assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.classList.contains("is-detail")), false);
      }
    } finally {
      await context.close();
    }
  });
}

for (const device of ["desktop", "android", "linuxPhone"]) {
  test(`${device} top-bar controls keep their intended sizes`, async () => {
    const context = await browser.newContext({
      viewport: { width: 1000, height: 800 }, hasTouch: device !== "desktop", reducedMotion: "reduce",
    });
    const page = await context.newPage();
    await prepareSimulator(page);
    await page.route("**/profile-test.html?*", (route) => route.fulfill({ contentType: "text/html", body: html }));
    try {
      await page.goto(`${baseUrl}/profile-test.html?device=${device}`);
      await waitForApp(page);
      const sizes = device === "desktop"
        ? [{ width: 1000, height: 800 }, { width: 600, height: 800 }]
        : [{ width: 320, height: 844 }, { width: 390, height: 844 }, { width: 900, height: 420 }];
      for (const picture of [false, true]) {
        if (picture) {
          await page.evaluate(async () => {
            const { setProfilePicture } = await import("/src/lib/profiles.ts");
            await setProfilePicture("default", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHTsAAAAASUVORK5CYII=");
          });
        }
        for (const size of sizes) {
          await page.setViewportSize(size);
          const layout = await page.evaluate(() => {
            const rect = (selector) => {
              const { width, height } = document.querySelector(selector).getBoundingClientRect();
              return { width, height };
            };
            const topbar = document.querySelector(".topbar");
            return {
              rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
              compact: matchMedia("(max-width: 52rem)").matches,
              avatar: rect("#profile-open .profile-avatar"),
              image: document.querySelector("#profile-open img") ? rect("#profile-open img") : null,
              buttons: ["#library-open", "#search-open", "#import-open", "#profile-open", "#settings-open"].map(rect),
              profileBackground: getComputedStyle(document.querySelector("#profile-open")).backgroundColor,
              searchBackground: getComputedStyle(document.querySelector("#search-open")).backgroundColor,
              fits: topbar.scrollWidth <= topbar.clientWidth,
            };
          });
          assert.equal(layout.fits, true);
          assert.equal(layout.avatar.width, layout.avatar.height);
          if (layout.image) assert.deepEqual(layout.image, layout.avatar);
          if (device === "desktop") {
            if (layout.compact) {
              assert.equal(layout.profileBackground, "rgba(0, 0, 0, 0)");
              assert.equal(layout.avatar.width, 2 * layout.rem);
            } else {
              assert.equal(layout.profileBackground, layout.searchBackground);
              assert.notEqual(layout.profileBackground, "rgba(0, 0, 0, 0)");
              assert.ok(Math.abs(layout.avatar.width - 1.35 * layout.rem) < 0.1);
            }
            for (const index of [1, 4]) {
              assert.equal(layout.buttons[index].width, 2 * layout.rem);
            }
            for (const button of layout.buttons) assert.ok(button.height < 2.5 * layout.rem);
          } else {
            assert.equal(layout.profileBackground, "rgba(0, 0, 0, 0)");
            for (const button of layout.buttons) {
              assert.equal(button.height, layout.avatar.height, JSON.stringify({ size, layout }));
              if (size.width <= 832) assert.equal(button.width, layout.avatar.width, JSON.stringify({ size, layout }));
            }
          }
        }
      }
    } finally {
      await context.close();
    }
  });
}

for (const device of ["desktop", "android"]) {
  test(`${device} profiles can be created, renamed and switched without losing the queue`, async () => {
    const context = await browser.newContext({
      viewport: device === "desktop" ? { width: 1000, height: 800 } : { width: 320, height: 844 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.addInitScript(() => {
      let internals;
      window.__profileTest = {
        failSession: false, failVolume: false, failEvents: false, switches: 0, holdScan: false, releaseScan: null,
        failSwitch: false, holdSwitch: false, releaseSwitch: null,
      };
      Object.defineProperty(window, "__TAURI_INTERNALS__", {
        configurable: true,
        get: () => internals,
        set(value) {
          const invoke = value.invoke;
          value.invoke = async (command, args, ...rest) => {
            if (command === "scan_library" && window.__profileTest.holdScan) {
              await new Promise((resolve) => { window.__profileTest.releaseScan = resolve; });
            }
            if (command === "set_session" && window.__profileTest.failSession) {
              throw new Error("Session save unavailable");
            }
            if (command === "patch_settings" && args?.patch?.volume !== undefined && window.__profileTest.failVolume) {
              throw new Error("Volume save unavailable");
            }
            if (command === "analytics_record_events" && window.__profileTest.failEvents) {
              throw new Error("Listening record unavailable");
            }
            if (command === "get_state" && sessionStorage.getItem("wave:profile-transition") === "1" &&
                sessionStorage.getItem("profile-test-fail-startup") === "1") {
              sessionStorage.removeItem("profile-test-fail-startup");
              throw new Error("Profile state unavailable");
            }
            if (command === "finish_profile_window_switch") {
              const app = await import("/src/lib/state.ts");
              if (!app.profileInitialised() || !document.documentElement.classList.contains("is-starting")) {
                throw new Error("Profile window changed before loading finished");
              }
              sessionStorage.setItem("profile-test-window-finished", "1");
            }
            if (command === "switch_profile") {
              window.__profileTest.switches += 1;
              if (window.__profileTest.failSwitch) throw new Error("Profile switch unavailable");
              if (window.__profileTest.holdSwitch) {
                await new Promise((resolve) => { window.__profileTest.releaseSwitch = resolve; });
              }
            }
            const result = await invoke(command, args, ...rest);
            if (command === "scan_library" || command === "cached_library") {
              for (const track of result.changed) track.artworkPath = null;
            }
            if (command === "scan_library" && sessionStorage.getItem("profile-test-scan-error") === "1") {
              sessionStorage.removeItem("profile-test-scan-error");
              result.errors = ["A song could not be scanned"];
            }
            return result;
          };
          internals = value;
        },
      });
    });
    await page.route("**/profile-test.html?*", (route) => route.fulfill({ contentType: "text/html", body: html }));
    try {
      await page.goto(`${baseUrl}/profile-test.html?device=${device}`);
      await page.waitForFunction(() => document.querySelector("#profile-name")?.textContent === "Default");
      await waitForApp(page);
      const topbarFits = await page.evaluate(() => {
        const topbar = document.querySelector(".topbar");
        return topbar.scrollWidth <= topbar.clientWidth;
      });
      assert.equal(topbarFits, true);
      if (device !== "desktop") {
        for (const selector of ["#library-open", "#import-open", "#search-open", "#settings-open"]) {
          const size = await page.locator(selector).evaluate((element) => {
            const { width, height } = element.getBoundingClientRect();
            return { width, height };
          });
          assert.ok(Math.abs(size.width - size.height) < 1, `${selector} should be round`);
        }
      }
      assert.equal(await page.locator("#profile-name").evaluate((element) => getComputedStyle(element).opacity),
        device === "desktop" ? "1" : "0");
      assert.match(await page.locator("#profile-open").getAttribute("aria-label"), /Default/);
      if (device === "desktop") {
        await page.setViewportSize({ width: 600, height: 800 });
        assert.equal(await page.locator("#profile-name").evaluate((element) => getComputedStyle(element).opacity), "0");
        await page.setViewportSize({ width: 1000, height: 800 });
      }
      await page.locator("#settings-open").click();
      if (device === "desktop") {
        assert.equal(await page.locator("#settings-current").textContent(), "Playback");
      } else {
        assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.classList.contains("is-detail")), false);
      }
      await page.locator("#settings-close").click();
      await page.locator("#settings-dialog").waitFor({ state: "hidden" });
      await page.locator("#profile-open").click();
      if (device !== "desktop") await page.locator("#settings-back").click();
      await page.locator('[data-category="profiles"]').click();
      const create = page.getByRole("button", { name: "New profile" });
      assert.equal(await create.evaluate((button) =>
        button.parentElement.classList.contains("settings-section-head") && !button.classList.contains("pill")), true);
      assert.equal(await create.locator('[data-icon="add"] svg').count(), 1);
      assert.equal(await page.locator('[data-category="profiles"] [data-icon="profile"] svg').count(), 1);
      assert.doesNotMatch(await page.locator('[data-settings-page="profiles"]').innerText(), /Each profile has its own library/);
      await create.click();
      await page.locator("#confirm-input").fill("House <guest>");
      await page.locator("#confirm-accept").click();
      await page.getByRole("button", { name: "Settings for House <guest>" }).click();
      await page.getByRole("menuitem", { name: "Rename" }).click();
      await page.locator("[data-profile-rename]").fill("Evening");
      await page.locator("[data-profile-rename]").press("Enter");
      await page.getByRole("button", { name: "Switch to Evening" }).waitFor();

      await page.evaluate(async () => {
        const app = await import("/src/lib/state.ts");
        const fonts = await import("/src/lib/fonts.ts");
        await fonts.importFont({
          name: "Default.ttf",
          read: async () => (await fetch("/fonts/AlteHaasGroteskRegular.ttf")).arrayBuffer(),
        });
        await app.updateSettings({ font: "custom" });
        await app.updateSettings({ resumeOnLaunch: false });
        window.__profileTest.holdScan = true;
        void app.rescan();
      });
      await page.waitForFunction(() => window.__profileTest.releaseScan !== null);
      await page.getByRole("button", { name: "Switch to Evening" }).click();
      await page.getByRole("alert").waitFor();
      assert.match(await page.getByRole("alert").innerText(), /current work/);
      assert.equal(await page.evaluate(() => window.__profileTest.switches), 0);
      await page.evaluate(() => {
        window.__profileTest.holdScan = false;
        window.__profileTest.releaseScan();
      });
      await waitForModule(page, "/src/lib/state.ts", (app) => !app.profileWorkInProgress());
      await page.evaluate(async () => {
        const app = await import("/src/lib/state.ts");
        app.setVolume(33);
        window.__profileTest.failVolume = true;
        document.querySelector('[aria-label="Switch to Evening"]').click();
      });
      await page.getByRole("alert").waitFor();
      assert.match(await page.getByRole("alert").innerText(), /volume/i);
      assert.equal(await page.evaluate(() => window.__profileTest.switches), 0);
      await page.evaluate(async () => {
        window.__profileTest.failVolume = false;
        window.__profileTest.failEvents = true;
        (await import("/src/lib/analytics.ts")).recordEvent("like");
        await new Promise((resolve) => setTimeout(resolve, 0));
        document.querySelector('[aria-label="Switch to Evening"]').click();
      });
      await page.waitForFunction(() => document.querySelector('[role="alert"]')?.textContent.includes("Listening record unavailable"));
      assert.equal(await page.evaluate(() => window.__profileTest.switches), 0);
      await page.evaluate(async () => {
        const app = await import("/src/lib/state.ts");
        window.__profileTest.failEvents = false;
        app.setSort("size");
        window.__profileTest.failSession = true;
        document.querySelector('[aria-label="Switch to Evening"]').click();
      });
      await page.getByRole("alert").waitFor();
      assert.match(await page.getByRole("alert").innerText(), /Session save unavailable/);
      assert.equal(await page.evaluate(() => window.__profileTest.switches), 0);
      await page.evaluate(async () => {
        window.__profileTest.failSession = false;
        const { player } = await import("/src/lib/state.ts");
        player.play();
        player.seek(20000);
      });
      await waitForModule(page, "/src/lib/state.ts", (app) => app.player.snapshot().positionMs >= 20000);
      const beforeSwitch = await page.evaluate(async () => {
        const { player } = await import("/src/lib/state.ts");
        const { currentId, cursor, order, positionMs } = player.snapshot();
        return { currentId, cursor, order, positionMs };
      });
      await page.evaluate(() => { window.__profileTest.failSwitch = true; });
      await page.getByRole("button", { name: "Switch to Evening" }).click();
      await page.waitForFunction(() => document.querySelector('[role="alert"]')?.textContent.includes("Profile switch unavailable"));
      assert.equal(await page.locator("#profile-name").textContent(), "Default");
      assert.equal(await page.locator(".profile-startup-dialog").count(), 0);
      await page.evaluate(() => {
        window.__profileTest.failSwitch = false;
        window.__profileTest.holdSwitch = true;
      });
      await page.getByRole("button", { name: "Switch to Evening" }).click();
      await page.waitForFunction(() => window.__profileTest.releaseSwitch !== null);
      assert.equal(await page.locator(".profile-startup-dialog[open] .startup").isVisible(), true);
      await page.evaluate(() => {
        sessionStorage.setItem("profile-test-fail-startup", "1");
        window.__profileTest.releaseSwitch();
      });
      await page.getByRole("button", { name: "Retry loading profile" }).waitFor();
      assert.equal(await page.locator(".startup").isVisible(), true);
      assert.equal(await page.evaluate(() => sessionStorage.getItem("profile-test-window-finished")), null);
      await page.getByRole("button", { name: "Retry loading profile" }).click();
      await page.waitForFunction(() => document.querySelector("#profile-name")?.textContent === "Evening");
      await waitForModule(page, "/src/lib/state.ts", (app) => app.getState().ready);
      await page.waitForFunction(() => sessionStorage.getItem("profile-test-window-finished") === "1");
      assert.equal(await page.evaluate(async () => (await import("/src/lib/state.ts")).getState().tracks.length), 0);
      assert.equal(await page.evaluate(async () => (await import("/src/lib/fonts.ts")).importedFontName()), null);
      await page.evaluate(async () => {
        const fonts = await import("/src/lib/fonts.ts");
        await fonts.importFont({
          name: "Evening.ttf",
          read: async () => (await fetch("/fonts/AlteHaasGroteskBold.ttf")).arrayBuffer(),
        });
        await (await import("/src/lib/state.ts")).updateSettings({ font: "custom" });
      });

      await page.locator(".startup").waitFor({ state: "hidden" });
      await page.locator("#settings-open").click();
      assert.equal(await page.getByRole("button", { name: "New profile" }).isVisible(), true);
      await page.evaluate(() => sessionStorage.removeItem("profile-test-window-finished"));
      if (device === "desktop") await page.evaluate(() => sessionStorage.setItem("profile-test-scan-error", "1"));
      await page.getByRole("button", { name: "Switch to Default" }).click();
      await page.waitForFunction(() => document.querySelector("#profile-name")?.textContent === "Default");
      await waitForModule(page, "/src/lib/state.ts", (app) =>
        app.getState().ready && app.player.snapshot().order.length > 0);
      await page.waitForFunction(() => sessionStorage.getItem("profile-test-window-finished") === "1");
      if (device === "desktop") {
        await page.locator(".startup").waitFor({ state: "hidden" });
        await waitForModule(page, "/src/lib/state.ts", (app) => app.getState().scanErrors.length > 0);
        assert.deepEqual(await page.evaluate(async () => (await import("/src/lib/state.ts")).getState().scanErrors),
          ["A song could not be scanned"]);
      }
      await waitForModule(page, "/src/lib/fonts.ts", (fonts) => fonts.importedFontName() === "Default.ttf");
      const restored = await page.evaluate(async () => {
        const app = await import("/src/lib/state.ts");
        const { playing, currentId, cursor, order, positionMs } = app.player.snapshot();
        return { playing, currentId, cursor, order, positionMs, resume: app.getState().settings.resumeOnLaunch };
      });
      assert.equal(restored.playing, false);
      assert.equal(restored.resume, false);
      assert.equal(restored.currentId, beforeSwitch.currentId);
      assert.equal(restored.cursor, beforeSwitch.cursor);
      assert.deepEqual(restored.order, beforeSwitch.order);
      assert.ok(Math.abs(restored.positionMs - beforeSwitch.positionMs) < 3000);
      await page.locator(".startup").waitFor({ state: "hidden" });
      await page.locator("#settings-open").click();
      assert.equal(await page.getByRole("button", { name: "New profile" }).isVisible(), true);
      const reopenApp = async () => {
        const next = await context.newPage();
        next.setDefaultTimeout(15000);
        await next.route("**/profile-test.html?*", (route) => route.fulfill({ contentType: "text/html", body: html }));
        await next.goto(`${baseUrl}/profile-test.html?device=${device}`);
        await waitForModule(next, "/src/lib/state.ts", (app) => app.getState().ready);
        await next.locator(".startup").waitFor({ state: "hidden" });
        await next.locator("#settings-open").click();
        return next;
      };
      await page.close();
      let reopened = await reopenApp();
      assert.equal(await reopened.getByRole("button", { name: "New profile" }).isVisible(), true);
      if (device !== "desktop") await reopened.locator("#settings-back").click();
      await reopened.locator('[data-category="appearance"]').click();
      await reopened.close();
      reopened = await reopenApp();
      assert.equal(await reopened.locator('[data-settings-page="appearance"]').isVisible(), true);
      if (device !== "desktop") {
        await reopened.locator("#settings-back").click();
        await reopened.close();
        reopened = await reopenApp();
        assert.equal(await reopened.locator("#settings-dialog").evaluate((dialog) => dialog.classList.contains("is-detail")), false);
      }
    } finally {
      await context.close();
    }
  });
}

test("an unsafe Android rollback keeps the interface blocked until restart", async () => {
  const context = await browser.newContext({ viewport: { width: 320, height: 844 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.addInitScript(() => {
    let internals;
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      get: () => internals,
      set(value) {
        const invoke = value.invoke;
        value.invoke = async (command, ...args) => {
          if (command === "switch_profile") throw "PROFILE_SWITCH_RESTART_REQUIRED: rollback failed";
          const result = await invoke(command, ...args);
          if (command === "scan_library" || command === "cached_library") {
            for (const track of result.changed) track.artworkPath = null;
          }
          return result;
        };
        internals = value;
      },
    });
  });
  await page.route("**/profile-test.html?*", (route) => route.fulfill({ contentType: "text/html", body: html }));
  try {
    await page.goto(`${baseUrl}/profile-test.html?device=android`);
    await waitForApp(page);
    await page.locator("#profile-open").click();
    await page.getByRole("button", { name: "New profile" }).click();
    await page.locator("#confirm-input").fill("Guest");
    await page.locator("#confirm-accept").click();
    await page.getByRole("button", { name: "Switch to Guest" }).click();
    await page.waitForFunction(() => document.querySelector(".profile-startup-error")?.textContent.includes("Close and reopen Wave"));
    assert.equal(await page.locator(".profile-startup-dialog[open]").isVisible(), true);
    assert.equal(await page.getByRole("button", { name: "Retry loading profile" }).count(), 0);
    assert.equal(await page.evaluate(async () => (await import("/src/lib/state.ts")).profileSwitchInProgress()), true);
  } finally {
    await context.close();
  }
});

for (const device of ["desktop", "android"]) {
  test(`${device} profile menus manage pictures, order and deletion`, async () => {
    const context = await browser.newContext({
      viewport: device === "desktop" ? { width: 1000, height: 800 } : { width: 320, height: 844 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await prepareSimulator(page);
    await page.route("**/profile-test.html?*", (route) => route.fulfill({ contentType: "text/html", body: html }));
    try {
      await page.goto(`${baseUrl}/profile-test.html?device=${device}`);
      await waitForApp(page);
      await page.locator("#profile-open").click();
      await page.getByRole("button", { name: "New profile" }).click();
      await page.locator("#confirm-input").fill("Guest");
      await page.locator("#confirm-accept").click();
      const settings = page.getByRole("button", { name: "Settings for Guest" });
      await page.waitForFunction(() => document.querySelector('[aria-label="Settings for Guest"]')?.disabled === false);
      const guestRow = page.locator("[data-profile-row]").filter({ has: settings });
      if (device === "desktop") {
        assert.equal(await guestRow.evaluate((element) => getComputedStyle(element).cursor), "grab");
        assert.equal(await settings.evaluate((element) => getComputedStyle(element).cursor), "pointer");
      }
      const guestHeight = await guestRow.evaluate((row) => row.getBoundingClientRect().height);
      await settings.click();
      assert.equal(await page.getByRole("menuitem", { name: "Switch profile" }).locator("svg").count(), 0);
      assert.equal(await page.getByRole("menuitem", { name: "Add picture" }).locator("svg").count(), 0);
      await page.getByRole("menuitem", { name: "Rename" }).click();
      assert.equal(await guestRow.evaluate((row) => row.getBoundingClientRect().height), guestHeight);
      await page.locator("[data-profile-rename]").press("Escape");
      const currentRow = page.locator('[data-profile-row="default"]');
      const currentHeight = await currentRow.evaluate((row) => row.getBoundingClientRect().height);
      await page.getByRole("button", { name: "Settings for Default" }).click();
      await page.getByRole("menuitem", { name: "Rename" }).click();
      assert.equal(await currentRow.evaluate((row) => row.getBoundingClientRect().height), currentHeight);
      assert.equal(await currentRow.getByText("Current profile").count(), 0);
      await page.locator("[data-profile-rename]").press("Escape");
      assert.equal(await currentRow.getByText("Current profile").isVisible(), true);
      await settings.click();
      await page.getByRole("menuitem", { name: "Move up" }).click();
      await page.waitForFunction(() => document.querySelector("[data-profile-row] .settings-label")?.textContent === "Guest");
      await settings.click();
      await page.getByRole("menuitem", { name: "Add picture" }).click();
      await page.locator("#settings-profile-picture").setInputFiles({
        name: "avatar.png",
        mimeType: "image/png",
        buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHTsAAAAASUVORK5CYII=", "base64"),
      });
      await page.locator("[data-profile-row] img").waitFor();
      assert.equal(await page.locator("[data-profile-row] img").getAttribute("draggable"), "false");
      assert.equal(await page.locator("[data-profile-row] img").evaluate((image) =>
        getComputedStyle(image.parentElement).backgroundColor), "rgba(0, 0, 0, 0)");
      await settings.click();
      await page.getByRole("menuitem", { name: "Remove picture" }).click();
      await page.locator("[data-profile-row] img").waitFor({ state: "detached" });
      await settings.click();
      await page.getByRole("menuitem", { name: "Delete profile" }).click();
      await page.locator("#confirm-accept").click();
      await settings.waitFor({ state: "detached" });
      assert.equal(await page.locator("[data-profile-row]").count(), 1);
      await page.getByRole("button", { name: "Settings for Default" }).click();
      await page.getByRole("menuitem", { name: "Add picture" }).click();
      await page.locator("#settings-profile-picture").setInputFiles({
        name: "avatar.png",
        mimeType: "image/png",
        buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHTsAAAAASUVORK5CYII=", "base64"),
      });
      await page.locator('#profile-open .profile-avatar img[src^="data:image/png"]').waitFor();
      assert.equal(await page.locator("#profile-open .profile-avatar").evaluate((avatar) =>
        getComputedStyle(avatar).backgroundColor), "rgba(0, 0, 0, 0)");
      await page.reload();
      await page.locator('#profile-open .profile-avatar img[src^="data:image/png"]').waitFor();
    } finally {
      await context.close();
    }
  });
}

for (const device of ["android", "linuxPhone"]) {
  test(`${device} long press reorders profiles without opening a menu or blocking scrolling`, async () => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 650 }, hasTouch: true, isMobile: true, reducedMotion: "reduce",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await prepareSimulator(page);
    await page.route("**/profile-test.html?*", (route) => route.fulfill({ contentType: "text/html", body: html }));
    try {
      await page.goto(`${baseUrl}/profile-test.html?device=${device}`);
      await waitForApp(page);
      await page.evaluate(async () => {
        const { createProfile, setProfilePicture } = await import("/src/lib/profiles.ts");
        for (const name of ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight"]) {
          await createProfile(name);
        }
        await setProfilePicture("default", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHTsAAAAASUVORK5CYII=");
      });
      await page.locator("#profile-open").tap();
      const cdp = await context.newCDPSession(page);
      const drag = async (type, x, y) => cdp.send("Input.dispatchTouchEvent", {
        type, touchPoints: ["touchEnd", "touchCancel"].includes(type) ? [] : [{ x, y, id: 0 }],
      });
      const labels = () => page.locator("[data-profile-row] .settings-label").allTextContents();
      const boxes = async () => (await page.waitForFunction(() => {
        const rows = Array.from(document.querySelectorAll("[data-profile-row]")).slice(0, 2);
        if (rows.length !== 2) return false;
        const rect = (element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          return { x, y, width, height };
        };
        const [first, second] = rows.map(rect);
        if (!first.width || !second.width) return false;
        const image = rows[0].querySelector("img");
        return { first, second, image: image ? rect(image) : null };
      })).jsonValue();
      const first = page.locator("[data-profile-row]").first();
      await first.locator("img").waitFor({ state: "visible" });
      const { first: from, second: to, image } = await boxes();
      const x = image.x + image.width / 2;
      const startY = from.y + from.height / 2;
      const endY = to.y + to.height * 0.8;
      await drag("touchStart", x, startY);
      await page.waitForTimeout(600);
      assert.equal(await first.evaluate((row) => getComputedStyle(row).opacity), "1");
      assert.equal(await first.evaluate((row) => row.classList.contains("is-dragging")), true);
      await first.dispatchEvent("contextmenu", { bubbles: true, cancelable: true });
      assert.equal(await page.locator(".menu:not(.is-closed)").count(), 0);
      await drag("touchMove", x, endY);
      assert.deepEqual((await labels()).slice(0, 2), ["One", "Default"]);
      await drag("touchEnd", x, endY);
      await waitForModule(page, "/src/lib/profiles.ts", (profiles) => profiles.currentProfiles().profiles[0].name === "One");
      await page.reload();
      await waitForApp(page);
      await page.locator("#profile-open").tap();
      assert.deepEqual((await labels()).slice(0, 2), ["One", "Default"]);

      const { first: current, second: next } = await boxes();
      const cancelX = current.x + current.width / 2;
      await drag("touchStart", cancelX, current.y + current.height / 2);
      await page.waitForTimeout(600);
      await drag("touchMove", cancelX, next.y + next.height * 0.8);
      assert.deepEqual((await labels()).slice(0, 2), ["Default", "One"]);
      await page.evaluate(() => {
        window.__profileTouchCancelled = false;
        document.querySelector("#settings-body").addEventListener("touchcancel", () => {
          window.__profileTouchCancelled = true;
        }, { once: true });
      });
      await drag("touchCancel", cancelX, next.y + next.height * 0.8);
      await page.waitForFunction(() => window.__profileTouchCancelled);
      assert.deepEqual((await labels()).slice(0, 2), ["One", "Default"]);

      const body = page.locator("#settings-body");
      const box = await page.locator("[data-profile-row]").nth(3).boundingBox();
      const scrollX = box.x + box.width / 2;
      const scrollY = box.y + box.height / 2;
      await drag("touchStart", scrollX, scrollY);
      await drag("touchMove", scrollX, scrollY - 100);
      await drag("touchEnd", scrollX, scrollY - 100);
      assert.ok(await body.evaluate((element) => element.scrollTop) > 0);
      assert.deepEqual((await labels()).slice(0, 2), ["One", "Default"]);
    } finally {
      await context.close();
    }
  });
}

for (const device of ["desktop", "android"]) {
  test(`${device} theme picker returns to Appearance only when opened from settings`, async () => {
    const context = await browser.newContext({
      viewport: device === "desktop" ? { width: 1000, height: 800 } : { width: 320, height: 844 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await prepareSimulator(page);
    await page.route("**/profile-test.html?*", (route) => route.fulfill({ contentType: "text/html", body: html }));
    try {
      await page.goto(`${baseUrl}/profile-test.html?device=${device}`);
      await waitForApp(page);
      assert.equal(await page.locator("#theme-toggle").count(), 0);
      await page.locator("#settings-open").click();
      await page.locator('[data-category="appearance"]').click();
      const theme = page.locator('[data-command="open-theme"]');
      await theme.click();
      await page.locator("#theme-dialog[open]").waitFor();
      await page.locator("#theme-close").click();
      await page.waitForFunction(() => {
        const dialog = document.querySelector("#settings-dialog");
        return dialog.open && !dialog.classList.contains("is-closed");
      });
      assert.equal(await theme.isVisible(), true);
      assert.equal(await theme.evaluate((element) => document.activeElement === element), true);

      await page.evaluate(() => {
        document.querySelector('[data-command="open-theme"]').click();
        document.querySelector("#theme-close").click();
      });
      await page.waitForFunction(() => {
        const dialog = document.querySelector("#settings-dialog");
        return dialog.open && !dialog.classList.contains("is-closed");
      });

      await theme.click();
      await page.locator("#theme-dialog[open]").waitFor();
      if (device === "android") {
        await page.locator("#picker-hex").fill("#654321");
        await page.locator("#picker-apply").click();
      } else {
        await page.keyboard.press("Escape");
      }
      await page.waitForFunction(() => {
        const dialog = document.querySelector("#settings-dialog");
        return dialog.open && !dialog.classList.contains("is-closed");
      });
      assert.equal(await theme.isVisible(), true);

      await page.locator("#settings-close").click();
      await page.locator("#settings-dialog").waitFor({ state: "hidden" });
      if (device === "desktop") await page.setViewportSize({ width: 720, height: 360 });
      await page.evaluate(async () => (await import("/src/ui/modal-theme.ts")).openTheme());
      if (device === "desktop") {
        assert.equal(await page.locator("#theme-dialog").evaluate((dialog) =>
          getComputedStyle(dialog).overflowY === "auto" && dialog.scrollHeight > dialog.clientHeight), true);
      }
      await page.locator("#theme-close").click();
      await page.locator("#theme-dialog").waitFor({ state: "hidden" });
      assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.open), false);
    } finally {
      await context.close();
    }
  });
}
