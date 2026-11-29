import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const mocks = {
  "@tauri-apps/api/core": "export const isTauri = () => true;",
  "@tauri-apps/api/event": `
    export const listen = async (name, callback) => {
      globalThis.__diagnosticTest.events[name] = callback;
      return () => {};
    };
  `,
  "./activity": "export const uiActive = () => true;",
  "./device": 'export const device = () => "android";',
  "./state": `
    export const getState = () => globalThis.__diagnosticTest.state;
    export const jobRunning = (progress) => progress !== null && progress.phase !== "done";
    export const usesNativePlayback = () => true;
    export const player = { snapshot: () => ({ playing: true, order: ["private-id"], sourceName: "private title" }) };
  `,
  "./ipc": `
    const context = () => globalThis.__diagnosticTest;
    export { countDiagnosticIpc } from "/src/lib/ipc.ts";
    export const diagnosticStatus = () => context().status();
    export const diagnosticStart = () => context().start();
    export const diagnosticStop = () => context().stop();
    export const diagnosticDelete = () => context().remove();
    export const diagnosticFrontend = async (report) => { context().reports.push(report); };
    export const diagnosticExport = async (path) => { context().exports.push(path); };
    export const pickDiagnosticExport = async () => context().path;
  `,
};

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
  plugins: [{
    name: "diagnostics-test-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (importer && /[\\/]src[\\/]lib[\\/]diagnostics\.ts(?:\?.*)?$/.test(importer) && source in mocks) {
        return `\0diagnostics-test:${source}`;
      }
    },
    load(id) {
      if (id.startsWith("\0diagnostics-test:")) return mocks[id.slice("\0diagnostics-test:".length)];
    },
  }],
});
after(() => vite.close());

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("startup capture, privacy and stop races leave no inactive instrumentation", async () => {
  const scheduled = [];
  const callbacks = new Map();
  let callbackId = 0;
  const originals = {
    setTimeout: function (...args) { scheduled.push(["timeout", this, args]); return 1; },
    setInterval: function (...args) { scheduled.push(["interval", this, args]); return 2; },
    requestAnimationFrame: function (...args) { scheduled.push(["frame", this, args]); return 3; },
    invoke: async function (...args) {
      if (args[0] === "plugin:event|listen") {
        globalThis.__diagnosticTest.events[args[1].event] = callbacks.get(args[1].handler);
        return 1;
      }
      scheduled.push(["ipc", this, args]);
    },
  };
  globalThis.isTauri = true;
  globalThis.window = {
    setTimeout: originals.setTimeout,
    setInterval: originals.setInterval,
    requestAnimationFrame: originals.requestAnimationFrame,
    __TAURI_INTERNALS__: {
      transformCallback: (callback) => {
        callbacks.set(++callbackId, callback);
        return callbackId;
      },
    },
  };
  Object.defineProperty(window.__TAURI_INTERNALS__, "invoke", { value: originals.invoke });
  globalThis.document = { hidden: false, hasFocus: () => true };
  const initial = deferred();
  const start = deferred();
  const inactive = { active: false, available: false, bytes: 0, limitBytes: 4194304, maxDurationSeconds: 2700 };
  const active = { ...inactive, active: true, available: true, bytes: 50 };
  const retained = { ...inactive, available: true, bytes: 100 };
  const context = {
    events: {}, reports: [], exports: [], path: "content://private",
    state: {
      ready: true, libraryOpen: false, queueOpen: true, scanning: true, analysing: null,
      importing: null, folderImport: "Importing music", transferProgress: null, lyricsLoading: false,
      tracks: [{ title: "private title", path: "/private" }],
      settings: { eqEnabled: true, systemMediaControls: true, backgroundPlayback: true },
    },
    status: () => initial.promise,
    start: () => start.promise,
    stop: async () => retained,
    remove: async () => inactive,
  };
  globalThis.__diagnosticTest = context;
  const diagnostics = await vite.ssrLoadModule("/src/lib/diagnostics.ts");
  const ipc = await vite.ssrLoadModule("/src/lib/ipc.ts");
  const mount = diagnostics.mountDiagnostics();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(window.setTimeout, originals.setTimeout);
  assert.equal(window.setInterval, originals.setInterval);
  assert.equal(window.__TAURI_INTERNALS__.invoke, originals.invoke);

  context.events["diagnostics-mode"]({ payload: true });
  context.status = async () => active;
  initial.resolve(inactive);
  await mount;
  assert.equal(diagnostics.diagnosticView().status.active, true);
  assert.notEqual(window.setTimeout, originals.setTimeout);
  const callback = () => {};
  window.setTimeout(callback, 20, "extra");
  window.setInterval(callback, 30, "extra");
  window.requestAnimationFrame(callback);
  await ipc.loadState();
  await ipc.diagnosticStatus();
  assert.equal(scheduled[0][1], window);
  assert.equal(scheduled[0][2][0], callback);
  assert.equal(scheduled[1][2][0], callback);
  assert.equal(scheduled[2][2][0], callback);
  context.events["diagnostics-sample"]({ payload: null });
  assert.equal(context.reports.length, 1);
  const report = context.reports[0];
  assert.deepEqual(
    [report.timeoutsScheduled, report.intervalsScheduled, report.animationFramesScheduled, report.ipcCalls],
    [1, 1, 1, 1],
  );
  assert.equal(report.platform, "android");
  assert.equal(report.hasTracks, true);
  assert.equal(report.playing, true);
  assert.equal(report.nativePlayback, true);
  assert.equal(report.scanning, true);
  assert.equal(report.importing, true);
  assert.doesNotMatch(JSON.stringify(report), /private|title|path|url/i);
  await new Promise((resolve) => setImmediate(resolve));
  context.state.folderImport = null;
  context.state.importing = { phase: "running" };
  context.events["diagnostics-sample"]({ payload: null });
  assert.equal(context.reports[1].importing, true);

  context.status = async () => retained;
  context.events["diagnostics-mode"]({ payload: false });
  await Promise.resolve();
  assert.equal(window.setTimeout, originals.setTimeout);
  assert.equal(window.setInterval, originals.setInterval);
  assert.equal(window.requestAnimationFrame, originals.requestAnimationFrame);
  assert.equal(window.__TAURI_INTERNALS__.invoke, originals.invoke);
  assert.equal(diagnostics.diagnosticView().automaticStop, true);
  context.events["diagnostics-sample"]({ payload: null });
  assert.equal(context.reports.length, 2);

  await diagnostics.changeDiagnostics("delete");
  const starting = diagnostics.changeDiagnostics("start");
  await Promise.resolve();
  context.events["diagnostics-mode"]({ payload: true });
  context.events["diagnostics-mode"]({ payload: false });
  start.resolve(active);
  await starting;
  assert.equal(diagnostics.diagnosticView().status.active, false);
  assert.equal(window.setInterval, originals.setInterval);
  assert.equal(window.__TAURI_INTERNALS__.invoke, originals.invoke);
  context.events["diagnostics-mode"]({ payload: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(diagnostics.diagnosticView().status.active, false);
  assert.equal(window.setInterval, originals.setInterval);
  assert.equal(await diagnostics.exportDiagnostics(), true);
  assert.deepEqual(context.exports, ["content://private"]);
});

test("failed event registration leaves hooks disabled and allows an existing recording to stop", async () => {
  const original = () => 1;
  const active = { active: true, available: true, bytes: 50, limitBytes: 4194304, maxDurationSeconds: 2700 };
  const stopped = { ...active, active: false };
  globalThis.window = {
    setTimeout: original, setInterval: original, requestAnimationFrame: original,
    __TAURI_INTERNALS__: {
      transformCallback: () => 1,
      invoke: async (command, args) => {
        if (command === "plugin:event|listen" && args.event === "diagnostics-mode") throw new Error("unavailable");
      },
    },
  };
  globalThis.__diagnosticTest = { status: async () => active, stop: async () => stopped };
  const diagnostics = await vite.ssrLoadModule("/src/lib/diagnostics.ts?unavailable");
  await diagnostics.mountDiagnostics();
  assert.equal(diagnostics.diagnosticView().status.active, true);
  assert.equal(diagnostics.diagnosticView().canRecord, false);
  assert.equal(window.setInterval, original);
  await diagnostics.changeDiagnostics("stop");
  assert.equal(diagnostics.diagnosticView().status.active, false);
  assert.equal(window.setInterval, original);
  await assert.rejects(diagnostics.changeDiagnostics("start"), /unavailable/);
});
