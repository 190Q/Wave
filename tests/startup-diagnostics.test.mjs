import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestServer } from "./helpers/vite.mjs";

const vite = await createTestServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  server: { middlewareMode: true, watch: null },
});
after(() => vite.close());
const { reportInitialization } = await vite.ssrLoadModule("/src/lib/startup-health.ts");

test("Linux startup does not force-disable the WebKit DMA-BUF renderer", () => {
  const source = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /WEBKIT_DISABLE_DMABUF_RENDERER/);
});

test("startup failures are never reported as ready", async () => {
  const reports = [];
  let artworkCalls = 0;
  const report = async (ready, detail) => reports.push({ ready, detail });
  const artwork = async () => { artworkCalls++; };
  assert.equal(await reportInitialization(async () => "library unavailable", artwork, () => "linuxPhone", report), "Error: library unavailable");
  assert.equal(artworkCalls, 0);
  assert.deepEqual(reports, [{ ready: false, detail: "Error: library unavailable" }]);
  reports.length = 0;
  assert.equal(await reportInitialization(async () => null, async () => { throw new Error("artwork failed"); }, () => "linuxPhone", report), null);
  assert.deepEqual(reports, [{ ready: true, detail: "linuxPhone" }]);
  reports.length = 0;
  assert.equal(await reportInitialization(async () => null, artwork, () => "linuxPhone", report), null);
  assert.deepEqual(reports, [{ ready: true, detail: "linuxPhone" }]);
});

test("slow artwork does not hold up startup", async () => {
  const reports = [];
  const artwork = new Promise(() => {});
  assert.equal(await reportInitialization(async () => null, () => artwork, () => "desktop",
    async (ready, detail) => reports.push({ ready, detail })), null);
  assert.deepEqual(reports, [{ ready: true, detail: "desktop" }]);
});

test("early frontend failures are reported to the backend when available", async () => {
  const listeners = {};
  const reports = [];
  const window = {
    addEventListener: (event, handler) => { listeners[event] = handler; },
    __TAURI_INTERNALS__: {
      invoke: (command, payload) => {
        reports.push({ command, ...payload });
        return Promise.resolve();
      },
    },
  };
  const script = readFileSync(new URL("../public/startup-diagnostics.js", import.meta.url), "utf8");
  runInNewContext(script, { window });
  listeners.error({ message: "script failed" });
  listeners.error({});
  listeners.unhandledrejection({ reason: "promise failed" });
  assert.deepEqual(reports.map((report) => [report.command, report.ready, report.detail]), [
    ["report_frontend_startup", false, "script failed"],
    ["report_frontend_startup", false, "A frontend resource failed to load"],
    ["report_frontend_startup", false, "promise failed"],
  ]);
  delete window.__TAURI_INTERNALS__;
  assert.doesNotThrow(() => listeners.error({ message: "outside Tauri" }));
});
