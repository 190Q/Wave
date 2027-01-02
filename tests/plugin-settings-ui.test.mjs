import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { waitForApp } from "./helpers/simulator.mjs";
import { createTestServer } from "./helpers/vite.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
let server;
let browser;
let baseUrl;

before(async () => {
  server = await createTestServer({
    configFile: false, root, logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
    plugins: [{
      name: "plugin-settings-fixture",
      enforce: "pre",
      resolveId(source, importer) {
        if (source === "../lib/plugins" && /[\\/]src[\\/]ui[\\/]plugin-settings\.ts$/.test(importer ?? "")) {
          return "\0plugin-settings-fixture";
        }
      },
      load(id) {
        if (id === "\0plugin-settings-fixture") return "export const plugins = window.__pluginSettingsFixture.manager;";
      },
    }],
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

async function openPlugins(page, device) {
  await page.addInitScript(() => {
    const song = {
      id: "example.song-notes", name: "Song notes", description: "Keep notes on a song.",
      author: "Wave", version: "1.0.0", apiVersion: 1, capabilities: ["Store notes"],
      settings: [
        { key: "showNotes", label: "Show notes", type: "boolean", default: true },
        { key: "limit", label: "Note limit", type: "number", default: 10 },
        { key: "heading", label: "Note heading", type: "text", default: "Notes" },
      ],
    };
    const queue = {
      id: "example.queue-markers", name: "Queue markers", description: "Mark songs in the queue.",
      author: "Example", version: "1.0.0", apiVersion: 1, capabilities: ["Read queue"],
    };
    const fixture = {
      records: [{ manifest: song, verification: "unverified", source: "import", enabled: false, status: "disabled", approvalToken: "approval" }],
      catalogue: {
        plugins: [
          { manifest: { ...song, version: "1.1.0" }, downloadUrl: "https://example.test/song", sha256: "fixture" },
          { manifest: queue, downloadUrl: "https://example.test/queue", sha256: "fixture" },
        ],
        cached: false,
      },
      settings: {},
      logs: [],
      listeners: new Set(),
      calls: [],
      listCalls: 0,
      catalogueCalls: [],
      catalogueOptions: [],
    };
    fixture.manager = {
      listInstalled: async () => { fixture.listCalls += 1; return structuredClone(fixture.records); },
      catalogue: async (refresh, cacheOnly) => {
        fixture.catalogueCalls.push(refresh);
        fixture.catalogueOptions.push([refresh, cacheOnly]);
        await fixture.catalogueWait;
        return structuredClone(fixture.catalogue);
      },
      inspectCatalogue: async (entry) => ({ manifest: structuredClone(entry.manifest), verification: "unverified" }),
      installCatalogue: async (entry, update) => {
        fixture.calls.push(["install", entry.manifest.id, update]);
        const existing = fixture.records.find((record) => record.manifest.id === entry.manifest.id);
        if (existing) existing.manifest = structuredClone(entry.manifest);
        else fixture.records.push({ manifest: structuredClone(entry.manifest), verification: "unverified", source: "catalogue", enabled: false, status: "disabled", approvalToken: "approval" });
      },
      setEnabled: async (id, enabled, token) => {
        fixture.calls.push(["enable", id, enabled, token]);
        fixture.enabledRequested = enabled;
        await fixture.enabledWait;
        const record = fixture.records.find((item) => item.manifest.id === id);
        record.enabled = enabled;
        record.status = enabled ? "running" : "disabled";
        for (const listener of fixture.listeners) listener();
      },
      getSafeMode: async () => fixture.safeMode === true,
      setSafeMode: async (enabled) => {
        fixture.safeModeRequested = enabled;
        fixture.safeModeSaveCalls = (fixture.safeModeSaveCalls ?? 0) + 1;
        await fixture.safeModeWait;
        fixture.safeMode = enabled;
      },
      getSettings: async () => structuredClone(fixture.settings),
      setSetting: async (_id, key, value) => {
        fixture.settingRequested = value;
        fixture.settingSaveCalls = (fixture.settingSaveCalls ?? 0) + 1;
        await fixture.settingWait;
        fixture.settings[key] = value;
        for (const listener of fixture.listeners) listener();
      },
      logs: async () => structuredClone(fixture.logs),
      reload: async () => {},
      remove: async (id, removeData) => {
        fixture.calls.push(["remove", id, removeData]);
        fixture.records = fixture.records.filter((record) => record.manifest.id !== id);
      },
      subscribe: (listener) => {
        fixture.listeners.add(listener);
        return () => fixture.listeners.delete(listener);
      },
    };
    window.__pluginSettingsFixture = fixture;
  });
  await page.goto(`${baseUrl}/dev/phone/app.html?device=${device}`);
  await waitForApp(page);
  await page.waitForFunction(() => window.__pluginSettingsFixture.catalogueCalls.length === 1);
  await page.locator("#settings-open").click();
  await page.locator('[data-category="plugins"]').click();
  await page.locator('[data-plugin-action="installed"]').first().waitFor();
}

test("plugin inventory loads at startup and refreshes only on request", async () => {
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  try {
    await openPlugins(page, "desktop");
    assert.deepEqual(await page.evaluate(() => ({
      lists: window.__pluginSettingsFixture.listCalls,
      catalogues: window.__pluginSettingsFixture.catalogueCalls,
    })), { lists: 1, catalogues: [true] });
    assert.equal(await page.locator('[data-category="plugins"] [data-icon]').getAttribute("data-icon"), "plugin");
    assert.equal(await page.getByRole("button", { name: "Show examples" }).count(), 0);
    await page.locator('[data-category="appearance"]').click();
    await page.locator('[data-category="plugins"]').click();
    await page.locator("#settings-close").click();
    await page.waitForFunction(() => !document.querySelector("#settings-dialog").open);
    await page.locator("#settings-open").click();
    await page.locator('[data-plugin-action="installed"]').first().waitFor();
    assert.deepEqual(await page.evaluate(() => ({
      lists: window.__pluginSettingsFixture.listCalls,
      catalogues: window.__pluginSettingsFixture.catalogueCalls,
    })), { lists: 1, catalogues: [true] });
    await page.getByRole("button", { name: "Check for updates" }).click();
    await page.waitForFunction(() => window.__pluginSettingsFixture.catalogueCalls.length === 2 && window.__pluginSettingsFixture.listCalls === 2);
    assert.deepEqual(await page.evaluate(() => window.__pluginSettingsFixture.catalogueCalls), [true, true]);
  } finally {
    await context.close();
  }
});

test("plugin switches keep the list and details still while saving", async () => {
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, reducedMotion: "no-preference" });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  try {
    await openPlugins(page, "desktop");
    const panel = page.locator("[data-plugin-settings]");
    const toggle = panel.getByRole("switch", { name: "Enable Song notes" });
    await toggle.scrollIntoViewIfNeeded();
    await page.waitForTimeout(500);
    const remember = async (root, control) => page.evaluate(({ root, control }) => {
      const fixture = window.__pluginSettingsFixture;
      fixture.root = document.querySelector(root);
      fixture.button = fixture.root.querySelector(control);
      return {
        root: fixture.root.getBoundingClientRect().top,
        button: fixture.button.getBoundingClientRect().top,
        scroll: document.querySelector("#settings-body").scrollTop,
      };
    }, { root, control });
    const measure = async (root, control) => page.evaluate(({ root, control }) => {
      const element = document.querySelector(root);
      const button = element.querySelector(control);
      return {
        root: element.getBoundingClientRect().top,
        button: button.getBoundingClientRect().top,
        scroll: document.querySelector("#settings-body").scrollTop,
        sameRoot: element === window.__pluginSettingsFixture.root,
        sameButton: button === window.__pluginSettingsFixture.button,
      };
    }, { root, control });
    const list = '[data-plugin-settings]';
    const pluginSwitch = '[data-plugin-action="toggle"][data-plugin-id="example.song-notes"]';
    for (const enabled of [true, false]) {
      const before = await remember(list, pluginSwitch);
      await page.evaluate(() => {
        const fixture = window.__pluginSettingsFixture;
        fixture.enabledRequested = null;
        fixture.enabledWait = new Promise((resolve) => { fixture.finishEnabled = resolve; });
      });
      await toggle.click();
      if (enabled) {
        await page.locator("#confirm-dialog").getByRole("button", { name: "Enable plugin" }).waitFor();
        assert.deepEqual(await measure(list, pluginSwitch), { ...before, sameRoot: true, sameButton: true });
        await page.locator("#confirm-dialog").getByRole("button", { name: "Enable plugin" }).click();
      }
      await page.waitForFunction((value) => window.__pluginSettingsFixture.enabledRequested === value, enabled);
      assert.deepEqual(await measure(list, pluginSwitch), { ...before, sameRoot: true, sameButton: true });
      await page.evaluate(() => window.__pluginSettingsFixture.finishEnabled());
      await page.waitForFunction((value) => window.__pluginSettingsFixture.records[0].enabled === value, enabled);
      await page.waitForFunction((value) => {
        const button = document.querySelector('[data-plugin-settings] [data-plugin-action="toggle"]');
        return button?.getAttribute("aria-checked") === String(value) && button.getAttribute("aria-busy") !== "true";
      }, enabled);
      assert.deepEqual(await measure(list, pluginSwitch), { ...before, sameRoot: true, sameButton: true });
    }

    await page.setViewportSize({ width: 1000, height: 1600 });
    await page.locator("#plugin-dialog").evaluate((dialog) => { dialog.style.maxHeight = "none"; });
    await panel.locator('[data-plugin-action="installed"]').click();
    const detail = page.locator("#plugin-dialog");
    const setting = detail.getByRole("switch", { name: "Show notes" });
    await setting.waitFor();
    await page.waitForTimeout(500);
    const details = "[data-plugin-detail]";
    const settingSwitch = '[data-plugin-action="setting-toggle"][data-plugin-id="showNotes"]';
    const before = await remember(details, settingSwitch);
    await page.evaluate(() => {
      const fixture = window.__pluginSettingsFixture;
      fixture.settingRequested = null;
      fixture.settingWait = new Promise((resolve) => { fixture.finishSetting = resolve; });
    });
    await setting.click();
    await page.waitForFunction(() => window.__pluginSettingsFixture.settingRequested === false);
    assert.equal(await detail.getByLabel("Note limit").isDisabled(), true);
    await setting.evaluate((button) => button.click());
    assert.equal(await page.evaluate(() => window.__pluginSettingsFixture.settingSaveCalls), 1);
    assert.deepEqual(await measure(details, settingSwitch), { ...before, sameRoot: true, sameButton: true });
    await page.evaluate(() => window.__pluginSettingsFixture.finishSetting());
    await page.waitForFunction(() => {
      const button = document.querySelector('[data-plugin-action="setting-toggle"][data-plugin-id="showNotes"]');
      return button?.getAttribute("aria-checked") === "false" && button.getAttribute("aria-busy") !== "true";
    });
    assert.deepEqual(await measure(details, settingSwitch), { ...before, sameRoot: true, sameButton: true });
    assert.equal(await detail.getByLabel("Note limit").isEnabled(), true);

    const detailToggle = detail.getByRole("switch", { name: "Enable Song notes" });
    await detailToggle.scrollIntoViewIfNeeded();
    const beforeToggle = await remember(details, pluginSwitch);
    await detailToggle.click();
    await page.locator("#confirm-dialog").getByRole("button", { name: "Cancel" }).click();
    await page.waitForFunction(() => document.querySelector('#plugin-dialog [data-plugin-action="toggle"]').getAttribute("aria-busy") !== "true");
    assert.deepEqual(await measure(details, pluginSwitch), { ...beforeToggle, sameRoot: true, sameButton: true });
    assert.equal(await detailToggle.getAttribute("aria-checked"), "false");

    await page.evaluate(() => {
      const fixture = window.__pluginSettingsFixture;
      fixture.enabledRequested = null;
      fixture.enabledWait = new Promise((resolve) => { fixture.finishEnabled = resolve; });
      fixture.logs = [{ time: Date.now(), level: "info", message: "Plugin started" }];
    });
    await detailToggle.click();
    await page.locator("#confirm-dialog").getByRole("button", { name: "Enable plugin" }).click();
    await page.waitForFunction(() => window.__pluginSettingsFixture.enabledRequested === true);
    assert.deepEqual(await measure(details, pluginSwitch), { ...beforeToggle, sameRoot: true, sameButton: true });
    await page.evaluate(() => window.__pluginSettingsFixture.finishEnabled());
    await page.waitForFunction(() => {
      const button = document.querySelector('#plugin-dialog [data-plugin-action="toggle"]');
      return button.getAttribute("aria-checked") === "true" && button.getAttribute("aria-busy") !== "true";
    });
    assert.deepEqual(await measure(details, pluginSwitch), { ...beforeToggle, sameRoot: true, sameButton: true });
    assert.equal(await detail.getByText("Plugin started").count(), 1);
    assert.equal(await detail.getByRole("button", { name: "Reload plugin" }).isEnabled(), true);
    assert.match(await panel.locator("[data-plugin-summary]").innerText(), /Running/);

    await page.evaluate(() => {
      const fixture = window.__pluginSettingsFixture;
      fixture.enabledWait = new Promise((_resolve, reject) => { fixture.failEnabled = reject; });
    });
    await detailToggle.click();
    await page.evaluate(() => window.__pluginSettingsFixture.failEnabled(new Error("Could not disable plugin.")));
    await detail.getByRole("alert").getByText("Could not disable plugin.").waitFor();
    assert.equal(await detailToggle.getAttribute("aria-checked"), "true");
    await page.evaluate(() => { window.__pluginSettingsFixture.enabledWait = null; });
    await detailToggle.click();
    await page.waitForFunction(() => !window.__pluginSettingsFixture.records[0].enabled);
    await page.waitForFunction(() => !document.querySelector("#plugin-dialog [role=alert]"));
    assert.equal(await detailToggle.getAttribute("aria-checked"), "false");
  } finally {
    await context.close();
  }
});

test("the safe mode switch does not move or rebuild plugin settings while saving", async () => {
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, reducedMotion: "no-preference" });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  try {
    await openPlugins(page, "desktop");
    const safeMode = page.getByRole("switch", { name: "Safe mode" });
    await safeMode.scrollIntoViewIfNeeded();
    await page.waitForTimeout(500);
    for (const enabled of [true, false]) {
      const before = await page.evaluate(() => {
        const fixture = window.__pluginSettingsFixture;
        fixture.safeModeRequested = null;
        fixture.safeModeWait = new Promise((resolve) => { fixture.finishSafeMode = resolve; });
        const panel = document.querySelector("[data-plugin-settings]");
        fixture.safeModeButton = panel.querySelector('[data-plugin-action="safe-mode"]');
        return {
          search: panel.querySelector(".plugin-tools").getBoundingClientRect().top,
          setting: fixture.safeModeButton.getBoundingClientRect().top,
          results: panel.querySelector("[data-plugin-results]").getBoundingClientRect().top,
          scroll: document.querySelector("#settings-body").scrollTop,
        };
      });
      await safeMode.click();
      await page.waitForFunction((value) => window.__pluginSettingsFixture.safeModeRequested === value, enabled);
      const during = await page.evaluate(() => {
        const panel = document.querySelector("[data-plugin-settings]");
        return {
          search: panel.querySelector(".plugin-tools").getBoundingClientRect().top,
          setting: panel.querySelector('[data-plugin-action="safe-mode"]').getBoundingClientRect().top,
          results: panel.querySelector("[data-plugin-results]").getBoundingClientRect().top,
          scroll: document.querySelector("#settings-body").scrollTop,
          sameButton: window.__pluginSettingsFixture.safeModeButton === panel.querySelector('[data-plugin-action="safe-mode"]'),
        };
      });
      assert.deepEqual(during, { ...before, sameButton: true });
      assert.equal(await safeMode.getAttribute("aria-checked"), String(enabled));
      assert.equal(await safeMode.getAttribute("aria-busy"), "true");
      await safeMode.evaluate((button) => button.click());
      assert.equal(await page.evaluate(() => window.__pluginSettingsFixture.safeModeSaveCalls), enabled ? 1 : 2);
      await page.evaluate(() => window.__pluginSettingsFixture.finishSafeMode());
      await page.waitForFunction((value) => window.__pluginSettingsFixture.safeMode === value, enabled);
      await page.waitForFunction(() => document.querySelector('[data-plugin-action="safe-mode"]').getAttribute("aria-busy") !== "true");
      const after = await page.evaluate(() => {
        const panel = document.querySelector("[data-plugin-settings]");
        return {
          search: panel.querySelector(".plugin-tools").getBoundingClientRect().top,
          setting: panel.querySelector('[data-plugin-action="safe-mode"]').getBoundingClientRect().top,
          results: panel.querySelector("[data-plugin-results]").getBoundingClientRect().top,
          scroll: document.querySelector("#settings-body").scrollTop,
          sameButton: window.__pluginSettingsFixture.safeModeButton === panel.querySelector('[data-plugin-action="safe-mode"]'),
        };
      });
      assert.deepEqual(after, { ...before, sameButton: true });
    }

    await page.evaluate(() => {
      const fixture = window.__pluginSettingsFixture;
      fixture.safeModeWait = new Promise((_resolve, reject) => { fixture.failSafeMode = reject; });
    });
    await safeMode.click();
    assert.equal(await safeMode.getAttribute("aria-checked"), "true");
    await page.evaluate(() => window.__pluginSettingsFixture.failSafeMode(new Error("Could not save safe mode.")));
    await page.getByRole("alert").getByText("Could not save safe mode.").waitFor();
    assert.equal(await safeMode.getAttribute("aria-checked"), "false");
    await page.evaluate(() => { window.__pluginSettingsFixture.safeModeWait = null; });
    await safeMode.click();
    await page.waitForFunction(() => window.__pluginSettingsFixture.safeMode === true);
    await page.waitForFunction(() => !document.querySelector("[data-plugin-settings] [role=alert]"));
    assert.equal(await safeMode.getAttribute("aria-checked"), "true");
  } finally {
    await context.close();
  }
});

test("plugin refresh shows a centred spinner above the existing results", async (t) => {
  for (const device of ["desktop", "android"]) {
    await t.test(device, async () => {
      const mobile = device !== "desktop";
      const context = await browser.newContext({
        viewport: mobile ? { width: 320, height: 800 } : { width: 1000, height: 800 },
        hasTouch: mobile,
        reducedMotion: "no-preference",
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      try {
        await openPlugins(page, device);
        const panel = page.locator("[data-plugin-settings]");
        await panel.locator("[data-plugin-search]").fill("notes");
        await page.evaluate(() => {
          const fixture = window.__pluginSettingsFixture;
          fixture.catalogueWait = new Promise((resolve, reject) => {
            fixture.finishCatalogue = resolve;
            fixture.failCatalogue = reject;
          });
        });
        await panel.getByRole("button", { name: "Check for updates" }).click();
        const indicator = panel.getByRole("status", { name: "Refreshing plugins" });
        await indicator.waitFor({ state: "visible" });
        assert.equal(await panel.locator(".plugin-card").count(), 2);
        assert.equal(await panel.getByText("Working...").count(), 0);
        assert.equal(await panel.getByRole("button", { name: "Check for updates" }).isDisabled(), true);
        assert.equal(await indicator.evaluate((element) => {
          const area = element.getBoundingClientRect();
          const spinner = element.querySelector(".refresh-spinner").getBoundingClientRect();
          const results = element.parentElement.querySelector("[data-plugin-results]").getBoundingClientRect();
          return Math.abs((area.left + area.right - spinner.left - spinner.right) / 2) < 1
            && area.bottom <= results.top;
        }), true);
        const spinner = indicator.locator(".refresh-spinner");
        assert.equal(await spinner.evaluate((element) => getComputedStyle(element).animationName), "refresh-spinner-spin");
        await page.emulateMedia({ reducedMotion: "reduce" });
        assert.equal(await spinner.evaluate((element) => getComputedStyle(element).animationName), "none");
        await page.evaluate(() => window.__pluginSettingsFixture.finishCatalogue());
        await indicator.waitFor({ state: "detached" });
        assert.equal(await panel.locator(".plugin-card").count(), 2);
        assert.equal(await panel.locator("[data-plugin-search]").inputValue(), "notes");
        assert.equal(await panel.getByRole("button", { name: "Check for updates" }).isEnabled(), true);

        await page.evaluate(() => {
          const fixture = window.__pluginSettingsFixture;
          fixture.catalogueWait = new Promise((_resolve, reject) => { fixture.failCatalogue = reject; });
        });
        await panel.getByRole("button", { name: "Check for updates" }).click();
        await indicator.waitFor({ state: "visible" });
        await page.evaluate(() => window.__pluginSettingsFixture.failCatalogue(new Error("Catalogue is offline.")));
        await indicator.waitFor({ state: "detached" });
        assert.match(await panel.locator(".plugin-catalogue-hint").innerText(), /Catalogue is offline/);
        assert.equal(await panel.locator(".plugin-card").count(), 2);
      } finally {
        await context.close();
      }
    });
  }
});

test("plugin filters slide the same thumb as Appearance", async () => {
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, reducedMotion: "no-preference" });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  try {
    await openPlugins(page, "desktop");
    const panel = page.locator("[data-plugin-settings]");
    const result = await panel.locator(".plugin-filters").evaluate(async (group) => {
      const fillsWidth = Math.abs(group.getBoundingClientRect().width - group.parentElement.getBoundingClientRect().width) < 1;
      const thumb = group.querySelector(".segmented-thumb");
      const before = thumb.style.transform;
      group.querySelector('[data-plugin-filter="updates"]').click();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return {
        fillsWidth,
        sameThumb: thumb === group.querySelector(".segmented-thumb"),
        before,
        after: thumb.style.transform,
        moving: thumb.getAnimations().some((animation) => animation.transitionProperty === "transform"),
        selected: group.querySelector(".segment.is-on").textContent,
      };
    });
    assert.equal(result.fillsWidth, true);
    assert.equal(result.sameThumb, true);
    assert.notEqual(result.before, result.after);
    assert.equal(result.moving, true);
    assert.equal(result.selected, "Updates");
    await page.waitForTimeout(300);
    const alignment = await panel.locator(".plugin-filters").evaluate((group) => {
      const thumb = group.querySelector(".segmented-thumb").getBoundingClientRect();
      const selected = group.querySelector(".segment.is-on").getBoundingClientRect();
      return Math.abs(thumb.left - selected.left) < 1 && Math.abs(thumb.width - selected.width) < 1;
    });
    assert.equal(alignment, true);
  } finally {
    await context.close();
  }
});

test("plugin trust disclosure animates and preserves its state", async () => {
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, reducedMotion: "no-preference" });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  try {
    await openPlugins(page, "desktop");
    const panel = page.locator("[data-plugin-settings]");
    const toggle = panel.locator("[data-plugin-trust-toggle]");
    assert.equal(await panel.getByRole("button", { name: "Plugins run as trusted code" }).count(), 1);
    const content = panel.locator(".plugin-trust-content");
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    assert.equal(await content.getAttribute("aria-hidden"), "true");
    const animate = async () => toggle.evaluate(async (button) => {
      const notice = button.closest(".plugin-trust");
      const content = notice.querySelector(".plugin-trust-content");
      const chevron = notice.querySelector(".settings-category-chevron");
      content.getBoundingClientRect();
      chevron.getBoundingClientRect();
      button.click();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return {
        content: content.getAnimations().some((animation) => animation.transitionProperty === "grid-template-rows"),
        chevron: chevron.getAnimations().some((animation) => animation.transitionProperty === "transform"),
      };
    });
    assert.deepEqual(await animate(), { content: true, chevron: true });
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    assert.equal(await content.getAttribute("aria-hidden"), "false");
    await page.waitForTimeout(450);
    assert.ok(await content.evaluate((element) => element.getBoundingClientRect().height) > 0);
    assert.deepEqual(await animate(), { content: true, chevron: true });
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    assert.equal(await content.getAttribute("aria-hidden"), "true");
    await page.waitForTimeout(450);
    assert.equal(await content.evaluate((element) => element.getBoundingClientRect().height), 0);

    await toggle.focus();
    await toggle.press("Enter");
    await panel.locator("[data-plugin-search]").fill("notes");
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    await panel.locator('[data-plugin-action="installed"]').click();
    const overlay = page.locator("#plugin-dialog");
    const detailToggle = overlay.getByRole("button", { name: "Plugins run as trusted code" });
    assert.equal(await detailToggle.getAttribute("aria-expanded"), "true");
    assert.notEqual(await toggle.getAttribute("aria-controls"), await detailToggle.getAttribute("aria-controls"));
    await detailToggle.press("Space");
    assert.equal(await detailToggle.getAttribute("aria-expanded"), "false");
    await overlay.locator("[data-plugin-close]").click();
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");

    await page.evaluate(() => document.documentElement.classList.add("is-reduced-motion"));
    assert.deepEqual(await animate(), { content: false, chevron: false });
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  } finally {
    await context.close();
  }
});

test("plugin trust disclosure respects the system reduced-motion preference", async () => {
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  try {
    await openPlugins(page, "desktop");
    const panel = page.locator("[data-plugin-settings]");
    await panel.locator('[data-plugin-action="installed"]').click();
    const overlay = page.locator("#plugin-dialog");
    const toggle = overlay.getByRole("button", { name: "Plugins run as trusted code" });
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    assert.equal(await overlay.locator(".plugin-trust-content").evaluate((element) => getComputedStyle(element).transitionDuration), "0s");
    assert.equal(await overlay.locator(".settings-category-chevron").evaluate((element) => getComputedStyle(element).transitionDuration), "0s");
  } finally {
    await context.close();
  }
});

test("plugin search and filters stay compact", async (t) => {
  for (const device of ["desktop", "android", "linuxPhone"]) {
    await t.test(device, async () => {
      const mobile = device !== "desktop";
      const context = await browser.newContext({
        viewport: mobile ? { width: 320, height: 800 } : { width: 1000, height: 800 },
        hasTouch: mobile,
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      try {
        await openPlugins(page, device);
        const panel = page.locator("[data-plugin-settings]");
        const search = panel.locator(".plugin-search-wrap");
        const searchHeight = await search.evaluate((element) => element.getBoundingClientRect().height);
        const filterHeight = await panel.locator(".plugin-filters").evaluate((element) => element.getBoundingClientRect().height);
        const maxHeight = mobile ? 42 : 28;
        assert.ok(searchHeight <= maxHeight, `Search height: ${searchHeight}`);
        assert.ok(filterHeight <= maxHeight, `Filter height: ${filterHeight}`);
        await panel.locator("[data-plugin-search]").fill("notes");
        assert.equal(await search.evaluate((element) => element.getBoundingClientRect().height), searchHeight);
        assert.equal(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth), true);
      } finally {
        await context.close();
      }
    });
  }
});

test("profile reload reuses the catalogue without a new download", async () => {
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  try {
    await openPlugins(page, "desktop");
    await page.evaluate(() => sessionStorage.setItem("wave:profile-transition", "1"));
    await page.reload();
    await waitForApp(page);
    await page.waitForFunction(() => window.__pluginSettingsFixture.catalogueOptions.length === 1);
    assert.deepEqual(await page.evaluate(() => window.__pluginSettingsFixture.catalogueOptions), [[false, true]]);
    const result = await page.evaluate(async () => {
      let downloads = 0;
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (...args) => {
        if (args[0] === "plugin_download") downloads += 1;
        return invoke(...args);
      };
      const { plugins } = await import("/src/lib/plugins.ts");
      const catalogue = await plugins.catalogue(false, true);
      return { downloads, error: catalogue.error };
    });
    assert.equal(result.downloads, 0);
    assert.match(result.error, /No saved catalogue/);
  } finally {
    await context.close();
  }
});

test("an unpublished catalogue keeps plugin controls available without hiding other failures", async () => {
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  try {
    await openPlugins(page, "desktop");
    const result = await page.evaluate(async () => {
      const { plugins } = await import("/src/lib/plugins.ts");
      const originalInvoke = window.__TAURI_INTERNALS__.invoke;
      const originalFetch = window.fetch;
      let mode = "missing";
      let releases = [];
      let checks = 0;
      const entry = {
        manifest: { id: "test.plugin", name: "Test", description: "Test plugin", author: "Test", version: "1.0.0", apiVersion: 1 },
        downloadUrl: "https://example.test/plugin.waveplugin",
        sha256: "a".repeat(64),
      };
      window.__TAURI_INTERNALS__.invoke = async (command, args, ...rest) => {
        if (command !== "plugin_download") return originalInvoke(command, args, ...rest);
        if (mode === "missing" || mode === "api-error") throw "Could not download the plugin: HTTP status client error (404 Not Found) for url";
        if (mode === "offline") throw "Could not download the plugin: network error";
        return Array.from(new TextEncoder().encode(mode === "invalid" ? "{}" : JSON.stringify({ plugins: [entry] })));
      };
      window.fetch = async () => {
        checks += 1;
        if (mode === "api-error") return new Response("{}", { status: 403 });
        return new Response(JSON.stringify(releases));
      };
      try {
        const unpublished = await plugins.catalogue(true);
        const cacheOnly = await plugins.catalogue(false, true);
        releases = [{}];
        const published = await plugins.catalogue(true);
        mode = "api-error";
        const apiError = await plugins.catalogue(true);
        mode = "offline";
        const offline = await plugins.catalogue(true);
        mode = "invalid";
        const invalid = await plugins.catalogue(true);
        mode = "valid";
        const restored = await plugins.catalogue(true);
        mode = "missing";
        const previousChecks = checks;
        const cached = await plugins.catalogue(true);
        window.__pluginSettingsFixture.catalogue = unpublished;
        return { unpublished, cacheOnly, published, apiError, offline, invalid, restored, cached, previousChecks, checks };
      } finally {
        window.__TAURI_INTERNALS__.invoke = originalInvoke;
        window.fetch = originalFetch;
      }
    });
    assert.deepEqual(result.unpublished, { plugins: [], cached: false, unpublished: true });
    assert.match(result.cacheOnly.error, /No saved catalogue/);
    for (const failed of [result.published, result.apiError, result.offline, result.invalid]) {
      assert.ok(failed.error);
      assert.equal(failed.unpublished, undefined);
    }
    assert.equal(result.restored.plugins[0].manifest.id, "test.plugin");
    assert.equal(result.cached.cached, true);
    assert.equal(result.cached.plugins[0].manifest.id, "test.plugin");
    assert.ok(result.cached.error);
    assert.equal(result.checks, result.previousChecks);

    const panel = page.locator("[data-plugin-settings]");
    await panel.getByRole("button", { name: "Check for updates" }).click();
    await panel.getByText("No plugin releases have been published yet.").waitFor();
    assert.equal(await panel.getByRole("button", { name: "Import plugin" }).isEnabled(), true);
    assert.equal(await panel.getByRole("switch", { name: "Enable Song notes" }).isEnabled(), true);
    assert.equal(await page.evaluate(() => sessionStorage.getItem("wave:plugin-catalogue-checked")), null);
    await page.evaluate(() => sessionStorage.setItem("wave:profile-transition", "1"));
    await page.reload();
    await waitForApp(page);
    await page.waitForFunction(() => window.__pluginSettingsFixture.catalogueOptions.length === 1);
    assert.deepEqual(await page.evaluate(() => window.__pluginSettingsFixture.catalogueOptions), [[true, false]]);
  } finally {
    await context.close();
  }
});

test("plugin list, quick actions and review retain their behaviour", async () => {
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  try {
    await openPlugins(page, "desktop");
    const panel = page.locator("[data-plugin-settings]");
    const overlay = page.locator("#plugin-dialog");
    const assertAccentHover = async (name) => {
      const button = overlay.getByRole("button", { name, exact: true });
      await page.mouse.move(0, 0);
      const background = await button.evaluate((element) => getComputedStyle(element).backgroundColor);
      await button.hover();
      assert.deepEqual(await button.evaluate((element) => ({
        background: getComputedStyle(element).backgroundColor,
        filter: getComputedStyle(element).filter,
      })), { background, filter: "brightness(1.08)" });
    };
    assert.equal(await panel.locator(".plugin-card").count(), 3);
    const chooser = page.waitForEvent("filechooser");
    await panel.getByRole("button", { name: "Import plugin" }).click();
    await (await chooser).setFiles([]);
    await panel.getByRole("button", { name: "Plugins run as trusted code" }).click();
    await panel.locator("[data-plugin-search]").fill("notes");
    assert.equal(await panel.locator(".plugin-card").count(), 2);
    assert.equal(await panel.getByRole("button", { name: "Plugins run as trusted code" }).getAttribute("aria-expanded"), "true");
    await panel.getByRole("button", { name: "Clear search" }).click();
    assert.equal(await panel.locator(".plugin-card").count(), 3);
    assert.equal(await panel.locator("[data-plugin-search]").evaluate((input) => document.activeElement === input), true);

    await panel.getByRole("button", { name: "Updates", exact: true }).click();
    assert.equal(await panel.locator(".plugin-card").count(), 1);
    assert.equal(await panel.getByRole("button", { name: "Updates", exact: true }).getAttribute("aria-pressed"), "true");
    await panel.getByRole("switch", { name: "Enable Song notes" }).click();
    await page.getByRole("button", { name: "Enable plugin", exact: true }).click();
    await page.waitForFunction(() => window.__pluginSettingsFixture.records[0].enabled);
    assert.deepEqual(await page.evaluate(() => window.__pluginSettingsFixture.calls[0]), ["enable", "example.song-notes", true, "approval"]);

    await panel.locator('[data-plugin-action="installed"]').click();
    await overlay.getByRole("heading", { name: "Song notes", exact: true }).waitFor();
    assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.open), true);
    assert.equal(await panel.locator(".plugin-card").count(), 1);
    const popup = await overlay.evaluate((dialog) => {
      const rect = dialog.getBoundingClientRect();
      return rect.width < innerWidth && rect.height < innerHeight
        && Math.abs(rect.left - (innerWidth - rect.width) / 2) < 1;
    });
    assert.equal(popup, true);
    assert.equal(await overlay.locator('[data-plugin-close] [data-icon="close"] svg').count(), 1);
    await overlay.getByRole("switch", { name: "Show notes" }).click();
    await page.waitForFunction(() => window.__pluginSettingsFixture.settings.showNotes === false);
    assert.equal(await overlay.getByRole("switch", { name: "Show notes" }).getAttribute("aria-checked"), "false");
    assert.equal(await overlay.getByRole("switch", { name: "Show notes" }).evaluate((button) => document.activeElement === button), true);
    await overlay.getByLabel("Note limit").fill("25");
    await overlay.getByLabel("Note limit").press("Tab");
    await page.waitForFunction(() => window.__pluginSettingsFixture.settings.limit === 25);
    await overlay.getByLabel("Note heading").fill("Favourite notes");
    await overlay.getByLabel("Note heading").press("Tab");
    await page.waitForFunction(() => window.__pluginSettingsFixture.settings.heading === "Favourite notes");
    await overlay.getByRole("switch", { name: "Enable Song notes" }).click();
    await page.waitForFunction(() => !window.__pluginSettingsFixture.records[0].enabled);
    await overlay.getByRole("switch", { name: "Enable Song notes" }).click();
    await page.getByRole("button", { name: "Enable plugin", exact: true }).click();
    await page.waitForFunction(() => window.__pluginSettingsFixture.records[0].enabled);
    assert.equal(await overlay.evaluate((dialog) => dialog.open), true);
    await overlay.getByRole("button", { name: "Remove plugin" }).click();
    const confirmation = page.locator("#confirm-dialog");
    await confirmation.getByRole("heading", { name: "Delete Song notes?" }).waitFor();
    assert.match(await confirmation.innerText(), /all profiles.*saved data and settings will be kept/i);
    assert.equal(await confirmation.getByRole("button").count(), 2);
    await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
    await overlay.getByRole("heading", { name: "Song notes", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__pluginSettingsFixture.calls.some(([name]) => name === "remove")), false);
    await overlay.getByRole("button", { name: "Review update", exact: true }).click();
    await overlay.getByRole("heading", { name: "Review update: Song notes" }).waitFor();
    assert.match(await overlay.innerText(), /Changed capabilities/i);
    assert.equal(await overlay.getByRole("button", { name: "Cancel", exact: true }).count(), 0);
    await assertAccentHover("Confirm update");
    await overlay.locator("[data-plugin-close]").click();
    await overlay.getByRole("heading", { name: "Song notes", exact: true }).waitFor();
    await overlay.getByRole("button", { name: "Review update", exact: true }).click();
    await overlay.getByRole("heading", { name: "Review update: Song notes" }).waitFor();
    await overlay.locator("[data-plugin-close]").click();
    await overlay.locator("[data-plugin-close]").click();
    await page.waitForFunction(() => !document.querySelector("#plugin-dialog").open);
    assert.equal(await panel.locator('[data-plugin-action="installed"]').evaluate((button) => document.activeElement === button), true);
    await panel.getByRole("button", { name: "All", exact: true }).click();
    await panel.getByRole("button", { name: "Review installation of Queue markers" }).click();
    await overlay.getByRole("heading", { name: "Review installation: Queue markers" }).waitFor();
    assert.match(await overlay.innerText(), /trusted code/);
    assert.match(await overlay.innerText(), /Unverified/);
    assert.equal(await overlay.getByRole("button", { name: "Cancel", exact: true }).count(), 0);
    await assertAccentHover("Install disabled");
    const hoverGuards = await overlay.getByRole("button", { name: "Install disabled" }).evaluate((button) => {
      const root = document.documentElement;
      const touch = root.getAttribute("data-touch");
      button.disabled = true;
      const disabled = getComputedStyle(button).filter;
      button.disabled = false;
      root.setAttribute("data-touch", "true");
      const touchFilter = getComputedStyle(button).filter;
      if (touch === null) root.removeAttribute("data-touch");
      else root.setAttribute("data-touch", touch);
      return { disabled, touch: touchFilter };
    });
    assert.deepEqual(hoverGuards, { disabled: "none", touch: "none" });
    const close = overlay.locator("[data-plugin-close]");
    const closeBackground = await close.evaluate((button) => getComputedStyle(button).backgroundColor);
    await close.hover();
    assert.notEqual(await close.evaluate((button) => getComputedStyle(button).backgroundColor), closeBackground);
    await overlay.locator("[data-plugin-close]").click();
    await page.waitForFunction(() => !document.querySelector("#plugin-dialog").open);
    await panel.getByRole("button", { name: "Review installation of Queue markers" }).click();
    await overlay.getByRole("heading", { name: "Review installation: Queue markers" }).waitFor();
    await overlay.getByRole("button", { name: "Install disabled" }).click();
    await page.waitForFunction(() => window.__pluginSettingsFixture.records.length === 2);
    assert.deepEqual(await page.evaluate(() => window.__pluginSettingsFixture.calls.at(-1)), ["install", "example.queue-markers", false]);
    assert.equal(await overlay.getByRole("switch", { name: "Enable Queue markers" }).getAttribute("aria-checked"), "false");
    await overlay.locator("[data-plugin-close]").click();
    await page.waitForFunction(() => !document.querySelector("#plugin-dialog").open);
    assert.equal(await panel.locator('[data-plugin-action="installed"][data-plugin-id="example.queue-markers"]').evaluate((button) => document.activeElement === button), true);
    await panel.locator('[data-plugin-action="installed"][data-plugin-id="example.song-notes"]').click();
    await overlay.getByRole("button", { name: "Remove plugin" }).click();
    await confirmation.getByRole("button", { name: "Delete", exact: true }).click();
    await page.waitForFunction(() => !document.querySelector("#plugin-dialog").open);
    assert.deepEqual(await page.evaluate(() => window.__pluginSettingsFixture.calls.at(-1)), ["remove", "example.song-notes", false]);
    assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.open), true);
  } finally {
    await context.close();
  }
});

for (const device of ["android", "linuxPhone"]) {
  test(`${device} plugin details and reviews use a full-screen modal`, async () => {
    const context = await browser.newContext({ viewport: { width: 320, height: 800 }, hasTouch: true, reducedMotion: "reduce" });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    try {
      await openPlugins(page, device);
      const panel = page.locator("[data-plugin-settings]");
      const overlay = page.locator("#plugin-dialog");
      await page.evaluate(() => {
        const style = document.documentElement.style;
        style.setProperty("--inset-top", "24px");
        style.setProperty("--inset-right", "12px");
        style.setProperty("--inset-bottom", "20px");
        style.setProperty("--inset-left", "8px");
      });
      assert.equal(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth), true);
      await panel.locator('[data-plugin-action="installed"]').click();
      await overlay.getByRole("heading", { name: "Song notes", exact: true }).waitFor();
      await page.waitForFunction(() => {
        const rect = document.querySelector("#plugin-dialog").getBoundingClientRect();
        return Math.abs(rect.width - innerWidth) < 0.25 && Math.abs(rect.height - innerHeight) < 0.25;
      });
      const dimensions = await overlay.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return { width: Math.round(rect.width), height: Math.round(rect.height), overflow: element.scrollWidth > element.clientWidth };
      });
      assert.deepEqual(dimensions, { width: 320, height: 800, overflow: false });
      assert.equal(await overlay.locator("[data-plugin-detail]").evaluate((element) => element.scrollWidth <= element.clientWidth), true);
      assert.equal(await overlay.locator("[data-plugin-close]").evaluate((button) => {
        const rect = button.getBoundingClientRect();
        return rect.top >= 24 && rect.right <= innerWidth - 12;
      }), true);
      const toggle = overlay.getByRole("switch", { name: "Enable Song notes" });
      await toggle.scrollIntoViewIfNeeded();
      const before = await toggle.evaluate((button) => {
        window.__pluginSettingsFixture.mobileButton = button;
        return button.getBoundingClientRect().top;
      });
      await toggle.click();
      await page.getByRole("button", { name: "Enable plugin", exact: true }).click();
      await page.waitForFunction(() => window.__pluginSettingsFixture.records[0].enabled);
      await page.waitForFunction(() => {
        const button = document.querySelector('#plugin-dialog [data-plugin-action="toggle"]');
        return button?.getAttribute("aria-checked") === "true" && button.getAttribute("aria-busy") !== "true";
      });
      assert.deepEqual(await toggle.evaluate((button) => ({
        top: button.getBoundingClientRect().top,
        sameButton: button === window.__pluginSettingsFixture.mobileButton,
      })), { top: before, sameButton: true });
      assert.equal(await overlay.evaluate((dialog) => dialog.open), true);
      await overlay.locator("[data-plugin-close]").click();
      await page.waitForFunction(() => !document.querySelector("#plugin-dialog").open);
      assert.equal(await panel.locator(".plugin-card").count(), 3);
      await panel.getByRole("button", { name: "Review installation of Queue markers" }).click();
      await overlay.getByRole("heading", { name: "Review installation: Queue markers" }).waitFor();
      assert.equal(await overlay.locator("[data-plugin-detail]").evaluate((element) => element.scrollWidth <= element.clientWidth), true);
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector("#plugin-dialog").open);
      assert.equal(await panel.locator(".plugin-card").count(), 3);
    } finally {
      await context.close();
    }
  });
}
