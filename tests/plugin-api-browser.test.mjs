import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = process.env.WAVE_PLUGIN_TEST_ROOT ?? fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(path.join(root, "package.json"));
const { chromium } = require("playwright");
const { ZipWriter, Uint8ArrayWriter, TextReader } = require("@zip.js/zip.js");
const { waitForApp } = await import(pathToFileURL(path.join(root, "tests/helpers/simulator.mjs")).href);
const { createTestServer } = await import(pathToFileURL(path.join(root, "tests/helpers/vite.mjs")).href);
const pluginId = "test.plugin-api";

let server;
let browser;
let baseUrl;
let cacheDir;
let packageBytes;
let nestedPackageBytes;
let mixedPackageBytes;
let luaPackageBytes;
let pythonPackageBytes;
let requestOpened;
let requestClosed;
const pendingResponses = new Set();
const opened = new Promise((resolve) => { requestOpened = resolve; });
const closed = new Promise((resolve) => { requestClosed = resolve; });

async function within(promise, milliseconds) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("The plugin network request did not finish in time.")), milliseconds);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

before(async () => {
  const manifest = {
    id: pluginId, name: "API test plugin", description: "Disposable API integration fixture",
    author: "Test", version: "1.0.0", apiVersion: 1, frontend: "frontend.js", backend: "backend.js",
    settings: [{ key: "greeting", label: "Greeting", type: "text", default: "hello" }],
  };
  const frontend = `
    export function activate(api) {
      window.__pluginApi = api;
      window.__pluginSettingsChanges = [];
      api.settings.onChange((key, value) => window.__pluginSettingsChanges.push({ key, value }));
      return () => { window.__pluginCleaned = true; };
    }
    //# sourceMappingURL=frontend.js.map
  `;
  const sourceMap = JSON.stringify({
    version: 3, sources: ["src/frontend.ts"], sourcesContent: ["export const fixture = true;"], names: [], mappings: "",
  });
  const makePackage = async (prefix = "", mixed = false, backend = "backend.js") => {
    const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
    if (prefix) await zip.add(prefix, undefined, { directory: true });
    await zip.add(`${prefix}manifest.json`, new TextReader(JSON.stringify({ ...manifest, backend })));
    await zip.add(`${prefix}frontend.js`, new TextReader(frontend));
    await zip.add(`${prefix}${backend}`, new TextReader("backend fixture"));
    await zip.add(`${prefix}frontend.js.map`, new TextReader(sourceMap));
    if (mixed) await zip.add("extra.txt", new TextReader("Outside the plugin folder"));
    return Array.from(await zip.close());
  };
  packageBytes = await makePackage();
  nestedPackageBytes = await makePackage("plugin/");
  mixedPackageBytes = await makePackage("plugin/", true);
  luaPackageBytes = await makePackage("", false, "backend.LUA");
  pythonPackageBytes = await makePackage("", false, "backend.py");

  cacheDir = await mkdtemp(path.join(os.tmpdir(), "wave-plugin-api-test-"));
  server = await createTestServer({
    configFile: false, root, cacheDir, logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
    plugins: [{
      name: "plugin-api-fixtures",
      configureServer(dev) {
        dev.middlewares.use("/plugin-api-ok", (_request, response) => {
          response.writeHead(200, { "Content-Type": "text/plain" });
          response.end("network fixture");
        });
        dev.middlewares.use("/plugin-api-pending", (_request, response) => {
          pendingResponses.add(response);
          requestOpened();
          response.on("close", () => { pendingResponses.delete(response); requestClosed(); });
          response.on("error", () => {});
        });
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
  for (const response of pendingResponses) response.destroy();
  await server?.close();
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
});

async function openFixture(bytes = packageBytes) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  const debuggerSession = await context.newCDPSession(page);
  const parsedScripts = [];
  debuggerSession.on("Debugger.scriptParsed", (script) => parsedScripts.push(script));
  await debuggerSession.send("Debugger.enable");
  page.setDefaultTimeout(15000);
  await page.addInitScript(() => {
    let internals;
    window.__pluginNative = {
      calls: [], backendSettings: {}, failStop: false, openPath: "C:/picked/input.txt", savePath: "C:/picked/output.txt",
    };
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      get: () => internals,
      set(value) {
        const invoke = value.invoke;
        value.invoke = async (command, args, ...rest) => {
          const fixture = window.__pluginNative;
          if (["plugin:dialog|open", "plugin:dialog|save", "plugin_read_text", "plugin_write_text",
            "plugin_start", "plugin_setting_change", "plugin_stop", "switch_profile"].includes(command)) {
            fixture.calls.push({ command, args: structuredClone(args) });
          }
          if (command === "plugin_start") {
            fixture.backendSettings[args.id] = structuredClone(args.settings);
            return null;
          }
          if (command === "plugin_setting_change") {
            fixture.backendSettings[args.id][args.key] = args.value;
            return null;
          }
          if (command === "plugin_startup_mark" && localStorage.getItem("test-plugin-startup-failed") === "1") return 1;
          if (command === "plugin_startup_clear") localStorage.removeItem("test-plugin-startup-failed");
          if (command === "plugin:dialog|open") return fixture.openPath;
          if (command === "plugin:dialog|save") return fixture.savePath;
          if (command === "plugin_read_text") return "picked text";
          if (command === "plugin_write_text") return null;
          if (command === "plugin_stop" && fixture.failStop) throw new Error("Simulated plugin stop failure");
          return invoke(command, args, ...rest);
        };
        internals = value;
      },
    });
  });
  await page.goto(`${baseUrl}/dev/phone/app.html?device=desktop`);
  await waitForApp(page);
  await page.evaluate(async ({ bytes, id }) => {
    const { plugins, startPluginSystem } = await import("/src/lib/plugins.ts");
    await startPluginSystem();
    const file = new File([new Uint8Array(bytes)], "api-test.waveplugin");
    const preview = await plugins.inspectPackage(file);
    if (preview.verification !== "unverified") throw new Error("The test package should be unsigned.");
    await plugins.importPackage(file);
    const record = (await plugins.listInstalled()).find((item) => item.manifest.id === id);
    if (!record || record.enabled) throw new Error("The test package should be installed disabled.");
    await plugins.setEnabled(id, true, record.approvalToken);
  }, { bytes, id: pluginId });
  return { context, page, parsedScripts };
}

test("safe mode is controlled in plugin settings and applies on restart", async () => {
  const { context, page } = await openFixture();
  try {
    await page.locator("#settings-open").click();
    await page.locator('[data-category="plugins"]').click();
    const safeMode = page.getByRole("switch", { name: "Safe mode" });
    await safeMode.waitFor();
    assert.equal(await safeMode.getAttribute("aria-checked"), "false");
    await safeMode.click();
    await page.waitForFunction(() => document.querySelector('[data-plugin-action="safe-mode"]')?.getAttribute("aria-checked") === "true");
    await page.waitForFunction(() => document.querySelector('[data-plugin-action="safe-mode"]')?.getAttribute("aria-busy") !== "true");
    assert.equal(await safeMode.getAttribute("aria-checked"), "true");
    assert.equal(await page.evaluate(() => !!window.__pluginApi), true);

    await page.evaluate(() => localStorage.setItem("test-plugin-startup-failed", "1"));
    await page.reload();
    await waitForApp(page);
    await page.locator("#settings-open").click();
    await page.locator('[data-category="plugins"]').click();
    await page.waitForFunction(async () => (await import("/src/lib/plugins.ts")).plugins.listInstalled()
      .then((records) => records[0]?.status === "safe-mode"));
    await page.waitForFunction(() => document.querySelector('[data-plugin-action="safe-mode"]')?.getAttribute("aria-checked") === "true");
    assert.equal(await page.evaluate(() => !!window.__pluginApi), false);
    assert.equal(await page.evaluate(() => localStorage.getItem("test-plugin-startup-failed")), null);
    assert.equal(await page.locator('body > dialog[aria-modal="true"]').count(), 0);
    await safeMode.click();
    await page.waitForFunction(() => document.querySelector('[data-plugin-action="safe-mode"]')?.getAttribute("aria-checked") === "false");
    await page.waitForFunction(() => document.querySelector('[data-plugin-action="safe-mode"]')?.getAttribute("aria-busy") !== "true");

    await page.reload();
    await waitForApp(page);
    await page.waitForFunction(() => !!window.__pluginApi);
    assert.equal(await page.locator('body > dialog[aria-modal="true"]').count(), 0);
  } finally {
    await context.close();
  }
});

test("an interrupted plugin startup enables safe mode without a prompt", async () => {
  const { context, page } = await openFixture();
  try {
    await page.evaluate(() => localStorage.setItem("test-plugin-startup-failed", "1"));
    await page.reload();
    await waitForApp(page);
    await page.waitForFunction(async () => (await import("/src/lib/plugins.ts")).plugins.listInstalled()
      .then((records) => records[0]?.status === "safe-mode"));
    assert.equal(await page.evaluate(() => !!window.__pluginApi), false);
    await page.waitForFunction(async () => (await import("/src/lib/plugins.ts")).plugins.getSafeMode());
    await page.waitForFunction(() => localStorage.getItem("test-plugin-startup-failed") === null);
    assert.equal(await page.evaluate(() => localStorage.getItem("test-plugin-startup-failed")), null);
    assert.equal(await page.locator('body > dialog[aria-modal="true"]').count(), 0);
    await page.locator("#settings-open").click();
    await page.locator('[data-category="plugins"]').click();
    await page.waitForFunction(() => document.querySelector('[data-plugin-action="safe-mode"]')?.getAttribute("aria-checked") === "true");
  } finally {
    await context.close();
  }
});

test("a ZIP containing one plugin folder can be installed and enabled", async () => {
  const { context, page } = await openFixture(nestedPackageBytes);
  try {
    const result = await page.evaluate(async (bytes) => {
      const { plugins } = await import("/src/lib/plugins.ts");
      let mixedError = "";
      try { await plugins.inspectPackage(new File([new Uint8Array(bytes)], "mixed.zip")); }
      catch (error) { mixedError = String(error); }
      return {
        value: await window.__pluginApi.settings.get("greeting"),
        status: (await plugins.listInstalled())[0].status,
        mixedError,
      };
    }, mixedPackageBytes);
    assert.equal(result.value, "hello");
    assert.equal(result.status, "running");
    assert.match(result.mixedError, /metadata is missing/);
  } finally {
    await context.close();
  }
});

test("plugin backend language follows the entry filename", async () => {
  for (const [bytes, language] of [[packageBytes, "javascript"], [luaPackageBytes, "lua"], [pythonPackageBytes, "python"]]) {
    const { context, page } = await openFixture(bytes);
    try {
      const start = await page.evaluate(() => window.__pluginNative.calls.find((call) => call.command === "plugin_start"));
      assert.equal(start.args.language, language);
      assert.equal(start.args.source, "backend fixture");
    } finally {
      await context.close();
    }
  }
});

test("plugin API controls playback, edits the library, and releases requests on disable", async () => {
  const { context, page, parsedScripts } = await openFixture();
  try {
    const sourceMap = await page.evaluate(async () => {
      const source = await (await fetch(window.__pluginApi.assets.url("frontend.js"))).text();
      const url = /sourceMappingURL=(\S+)/.exec(source)?.[1];
      return { url, map: url && await (await fetch(url)).json() };
    });
    assert.match(sourceMap.url, /^blob:/);
    assert.deepEqual(sourceMap.map.sources, ["src/frontend.ts"]);
    assert.deepEqual(sourceMap.map.sourcesContent, ["export const fixture = true;"]);
    assert.ok(parsedScripts.some((script) => script.sourceMapURL === sourceMap.url));

    const playback = await page.evaluate(async () => {
      const api = window.__pluginApi;
      const { getState } = await import("/src/lib/state.ts");
      const tracks = api.library.tracks();
      const [a, b, c, d] = tracks.map((track) => track.id);
      const originalTitle = getState().tracksById.get(a).title;
      tracks[0].title = "Changed outside Wave";
      const titleAfterMutation = getState().tracksById.get(a).title;
      api.queue.replace([a, b], a);
      const detached = api.player.snapshot();
      detached.order.push("not-a-song");
      detached.sourceOrder.splice(0, 1);
      const unaffected = api.player.snapshot();
      api.queue.append(c);
      api.queue.playNext(d);
      api.queue.remove(b);
      const order = api.player.snapshot().order;
      api.player.next();
      const next = api.player.snapshot().currentId;
      api.player.previous();
      const previous = api.player.snapshot().currentId;
      api.player.setVolume(37);
      api.player.seek(2500);
      const { volume, positionMs } = api.player.snapshot();
      api.player.playTrack(c);
      const chosen = api.player.snapshot().currentId;
      api.player.pause();
      const paused = api.player.snapshot().playing;
      api.player.play();
      const playing = api.player.snapshot().playing;
      api.player.pause();
      let invalid = "";
      try { api.queue.append("not-a-song"); } catch (error) { invalid = String(error); }
      return { version: api.apiVersion, supports: api.supports("network"), ids: [a, b, c, d],
        originalTitle, titleAfterMutation, unaffected, order, next, previous, volume, positionMs, chosen, paused, playing, invalid };
    });
    const [a, b, c, d] = playback.ids;
    assert.equal(playback.version, 1);
    assert.equal(playback.supports, true);
    assert.equal(playback.titleAfterMutation, playback.originalTitle);
    assert.deepEqual(playback.unaffected.order, [a, b]);
    assert.deepEqual(playback.unaffected.sourceOrder, [a, b]);
    assert.deepEqual(playback.order, [a, d, c]);
    assert.equal(playback.next, d);
    assert.equal(playback.previous, a);
    assert.equal(playback.volume, 37);
    assert.ok(playback.positionMs >= 2500 && playback.positionMs < 3000);
    assert.equal(playback.chosen, c);
    assert.equal(playback.paused, false);
    assert.equal(playback.playing, true);
    assert.match(playback.invalid, /not in the current library/);

    const result = await page.evaluate(async (id) => {
      const api = window.__pluginApi;
      const { plugins } = await import("/src/lib/plugins.ts");
      const { getState } = await import("/src/lib/state.ts");
      const track = api.library.tracks().find((item) => item.id === id);
      const metadata = {
        title: "Edited by a plugin", artist: track.artist, album: track.album, albumArtist: track.albumArtist,
        genre: track.genre, year: track.year, trackNo: track.trackNo, discNo: track.discNo,
      };
      const editing = api.library.editTrack(id, metadata);
      metadata.title = "Changed after calling edit";
      await editing;
      const edited = getState().tracksById.get(id).title;
      const initialSetting = await api.settings.get("greeting");
      const missingSetting = await api.settings.get("missing");
      const ignored = [];
      const off = api.settings.onChange((key, value) => ignored.push({ key, value }));
      off();
      await plugins.setSetting(api.id, "greeting", "good afternoon");
      const savedSetting = await api.settings.get("greeting");
      api.ui.notify("A plugin notice");
      return { edited, initialSetting, missingSetting, savedSetting, ignored,
        changes: window.__pluginSettingsChanges, backendSettings: window.__pluginNative.backendSettings[api.id],
        startSettings: window.__pluginNative.calls.find((call) => call.command === "plugin_start").args.settings,
        notice: getState().notice,
        response: await (await api.network.fetch("/plugin-api-ok")).text() };
    }, a);
    assert.deepEqual(result, {
      edited: "Edited by a plugin", initialSetting: "hello", missingSetting: null, savedSetting: "good afternoon", ignored: [],
      changes: [{ key: "greeting", value: "good afternoon" }], backendSettings: { greeting: "good afternoon" },
      startSettings: { greeting: "hello" },
      notice: "A plugin notice", response: "network fixture",
    });
    assert.equal(await page.locator("#status").innerText(), "A plugin notice");

    await page.locator("#settings-open").click();
    await page.locator('[data-category="plugins"]').click();
    await page.locator('[data-plugin-action="installed"]').click();
    const details = page.locator("#plugin-dialog");
    await details.getByLabel("Greeting").fill("changed in Wave");
    await details.getByLabel("Greeting").press("Tab");
    await page.waitForFunction(() => window.__pluginSettingsChanges.at(-1)?.value === "changed in Wave");
    assert.equal(await page.evaluate(() => window.__pluginNative.backendSettings[window.__pluginApi.id].greeting), "changed in Wave");
    await details.locator("[data-plugin-close]").click();
    await page.locator("#settings-close").click();

    const files = await page.evaluate(async () => {
      const api = window.__pluginApi;
      const fixture = window.__pluginNative;
      const opened = await api.files.openText();
      const saved = await api.files.saveText("bad/name.txt", "saved text");
      fixture.openPath = null;
      fixture.savePath = null;
      const cancelledOpen = await api.files.openText();
      const cancelledSave = await api.files.saveText("note.txt", "unused");
      return { opened, saved, cancelledOpen, cancelledSave, calls: fixture.calls };
    });
    assert.equal(files.opened, "picked text");
    assert.equal(files.saved, true);
    assert.equal(files.cancelledOpen, null);
    assert.equal(files.cancelledSave, false);
    assert.deepEqual(files.calls.find((item) => item.command === "plugin_read_text").args, { path: "C:/picked/input.txt" });
    assert.deepEqual(files.calls.find((item) => item.command === "plugin_write_text").args,
      { path: "C:/picked/output.txt", text: "saved text" });
    assert.equal(files.calls.find((item) => item.command === "plugin:dialog|save").args.options.defaultPath, "bad_name.txt");

    const request = page.waitForRequest("**/plugin-api-pending");
    await page.evaluate(() => {
      window.__fetchResult = window.__pluginApi.network.fetch("/plugin-api-pending")
        .then(() => "resolved", (error) => error.name);
    });
    await request;
    await within(opened, 5000);
    const disabled = await page.evaluate(async () => {
      const { plugins } = await import("/src/lib/plugins.ts");
      await plugins.setEnabled(window.__pluginApi.id, false);
      await plugins.setSetting(window.__pluginApi.id, "greeting", "later");
      let stale = "";
      try { window.__pluginApi.player.snapshot(); } catch (error) { stale = String(error); }
      return { fetch: await window.__fetchResult, cleaned: window.__pluginCleaned, stale,
        changes: window.__pluginSettingsChanges,
        record: (await plugins.listInstalled())[0] };
    });
    assert.equal(disabled.fetch, "AbortError");
    assert.equal(disabled.cleaned, true);
    assert.deepEqual(disabled.changes, [
      { key: "greeting", value: "good afternoon" }, { key: "greeting", value: "changed in Wave" },
    ]);
    assert.match(disabled.stale, /no longer running/);
    assert.equal(disabled.record.enabled, false);
    await within(closed, 5000);
  } finally {
    await context.close();
  }
});

test("plugin settings persist independently across profile switches", async () => {
  const { context, page } = await openFixture();
  try {
    await page.waitForFunction(async () => !(await import("/src/lib/state.ts")).profileWorkInProgress());
    const otherProfile = await page.evaluate(async () => {
      const { plugins } = await import("/src/lib/plugins.ts");
      const profiles = await import("/src/lib/profiles.ts");
      await plugins.setSetting(window.__pluginApi.id, "greeting", "default profile");
      await plugins.reload(window.__pluginApi.id);
      const starts = window.__pluginNative.calls.filter((call) => call.command === "plugin_start");
      if (starts.at(-1).args.settings.greeting !== "default profile") throw new Error("Reload lost the saved setting");
      await profiles.createProfile("Other profile");
      return profiles.currentProfiles().profiles.find((profile) => profile.name === "Other profile").id;
    });
    const switchTo = async (id) => {
      await page.waitForFunction(async () => !(await import("/src/lib/state.ts")).profileWorkInProgress());
      const loaded = page.waitForEvent("load");
      await page.evaluate(async (profile) => {
        const { switchProfile } = await import("/src/lib/state.ts");
        void switchProfile(profile);
      }, id);
      await loaded;
      await waitForApp(page);
      await page.waitForFunction(async (profile) => (await import("/src/lib/profiles.ts")).activeProfileId() === profile, id);
    };
    await switchTo(otherProfile);
    const other = await page.evaluate(async (id) => {
      const { plugins, startPluginSystem } = await import("/src/lib/plugins.ts");
      await startPluginSystem();
      const initial = await plugins.getSettings(id);
      await plugins.setSetting(id, "greeting", "other profile");
      await plugins.setSafeMode(true);
      return { initial, saved: await plugins.getSettings(id), safeMode: await plugins.getSafeMode() };
    }, pluginId);
    assert.deepEqual(other, { initial: { greeting: "hello" }, saved: { greeting: "other profile" }, safeMode: true });
    await switchTo("default");
    await page.waitForFunction(() => window.__pluginApi);
    assert.equal(await page.evaluate(async () => (await import("/src/lib/plugins.ts")).plugins.getSafeMode()), false);
    assert.equal(await page.evaluate(() => window.__pluginApi.settings.get("greeting")), "default profile");
    const starts = await page.evaluate(() => window.__pluginNative.calls.filter((call) => call.command === "plugin_start"));
    assert.deepEqual(starts.at(-1).args.settings, { greeting: "default profile" });
  } finally {
    await context.close();
  }
});

test("a failed plugin stop blocks a profile switch and host restart", async () => {
  const { context, page } = await openFixture();
  try {
    await page.waitForFunction(async () => !(await import("/src/lib/state.ts")).profileWorkInProgress());
    const result = await page.evaluate(async () => {
      const profiles = await import("/src/lib/profiles.ts");
      const state = await import("/src/lib/state.ts");
      const host = await import("/src/lib/plugins.ts");
      await profiles.createProfile("Other profile");
      const next = profiles.currentProfiles().profiles.find((profile) => profile.name === "Other profile").id;
      window.__pluginNative.failStop = true;
      let switchError = "";
      try { await state.switchProfile(next); } catch (error) { switchError = String(error); }
      let restartError = "";
      try { await host.startPluginSystem(); } catch (error) { restartError = String(error); }
      return { switchError, restartError, active: profiles.activeProfileId(), calls: window.__pluginNative.calls };
    });
    assert.match(result.switchError, /Plugins could not be stopped safely/);
    assert.match(result.restartError, /has not stopped safely/);
    assert.equal(result.active, "default");
    assert.ok(result.calls.some((item) => item.command === "plugin_stop"));
    assert.equal(result.calls.some((item) => item.command === "switch_profile"), false);
  } finally {
    await context.close();
  }
});
