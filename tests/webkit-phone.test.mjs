import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDockerImage, defaultWebkitTestPlatform, ensureDockerImage, ensureDockerRunning } from "../scripts/docker.mjs";

test("WebKit checks default to the host architecture", () => {
  assert.equal(defaultWebkitTestPlatform("arm64"), "linux/arm64");
  assert.equal(defaultWebkitTestPlatform("x64"), "linux/amd64");
});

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

test("WebKit checks reuse a cached image for the requested platform", async () => {
  const calls = [];
  await ensureDockerImage("alpine:3.22", "linux/arm64", { run: (command, args) => {
    calls.push(args);
    return { status: 0, stdout: "linux/arm64/v8\n" };
  } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), ["image", "inspect"]);
});

test("WebKit test image builds for the requested platform and base image", () => {
  const calls = [];
  buildDockerImage("wave-webkit-test:3.22", "linux/arm64", "alpine:3.22", "scripts/webkit-test.Dockerfile", "scripts", {
    run: (command, args) => {
      calls.push([command, args]);
      return { status: 0 };
    },
  });
  assert.deepEqual(calls, [[
    "docker",
    ["build", "--platform", "linux/arm64", "--build-arg", "BASE_IMAGE=alpine:3.22", "--tag", "wave-webkit-test:3.22", "--file", "scripts/webkit-test.Dockerfile", "scripts"],
  ]]);
});

test("WebKit image pulls retry failures and stop after three attempts", async () => {
  const pulls = [];
  const waits = [];
  const run = (command, args) => {
    if (args[0] === "image") return { status: 0, stdout: "linux/amd64\n" };
    pulls.push(args);
    return { status: pulls.length === 2 ? 0 : 1 };
  };
  await ensureDockerImage("alpine:3.22", "linux/arm64", { run, wait: async (ms) => waits.push(ms) });
  assert.deepEqual(pulls, [
    ["pull", "--platform", "linux/arm64", "alpine:3.22"],
    ["pull", "--platform", "linux/arm64", "alpine:3.22"],
  ]);
  assert.deepEqual(waits, [5_000]);

  let attempts = 0;
  await assert.rejects(ensureDockerImage("alpine:3.22", "linux/arm64", {
    run: (command, args) => {
      if (args[0] === "image") return { status: 1 };
      attempts += 1;
      return { status: 1 };
    },
    wait: async () => {},
  }), /Docker could not pull alpine:3\.22 after 3 attempts/);
  assert.equal(attempts, 3);
});
