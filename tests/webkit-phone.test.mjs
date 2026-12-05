import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ensureDockerRunning } from "../scripts/docker.mjs";

test("WebKit checks reuse a running Docker engine", async () => {
  const calls = [];
  await ensureDockerRunning({ platform: "win32", env: {}, run: (command, args) => {
    calls.push(args);
    return { status: 0 };
  } });
  assert.deepEqual(calls, [["version", "--format", "{{.Server.Version}}"]]);
});

test("WebKit checks start Docker Desktop when its local engine is stopped", async () => {
  const calls = [];
  await ensureDockerRunning({ platform: "win32", env: {}, run: (command, args) => {
    calls.push(args);
    if (args[0] === "context") return { status: 0, stdout: "desktop-linux\n" };
    if (args[0] === "desktop") return { status: 0 };
    return { status: calls.length === 1 ? 1 : 0 };
  } });
  assert.deepEqual(calls.map((args) => args[0]), ["version", "context", "desktop", "version"]);
  assert.deepEqual(calls[2], ["desktop", "start", "--timeout", "120"]);
});

test("WebKit checks report Docker Desktop startup failures", async () => {
  await assert.rejects(ensureDockerRunning({ platform: "win32", env: {}, run: (command, args) => {
    if (args[0] === "context") return { status: 0, stdout: "desktop-linux\n" };
    if (args[0] === "desktop") return { status: 1, stderr: "startup failed" };
    return { status: 1 };
  } }), /Docker Desktop could not be started\.\nstartup failed/);
});

test("phone release interactions work in Alpine WebKitGTK", { timeout: 510_000 }, () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/webkit-popup-check.mjs", import.meta.url))], {
    encoding: "utf8",
    timeout: 480_000,
    env: {
      ...process.env,
      WAVE_WEBKIT_TEST_PLATFORM: process.env.WAVE_WEBKIT_TEST_PLATFORM
        ?? (process.arch === "arm64" ? "linux/arm64" : "linux/amd64"),
    },
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}\n${result.error ?? ""}`);
});
