import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("phone release interactions work in Alpine WebKitGTK", { timeout: 300_000 }, () => {
  const docker = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], {
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(docker.status, 0, `Docker must be running for the WebKit release test.\n${docker.stderr}\n${docker.error ?? ""}`);
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/webkit-popup-check.mjs", import.meta.url))], {
    encoding: "utf8",
    timeout: 270_000,
    env: {
      ...process.env,
      WAVE_WEBKIT_TEST_PLATFORM: process.env.WAVE_WEBKIT_TEST_PLATFORM
        ?? (process.arch === "arm64" ? "linux/arm64" : "linux/amd64"),
    },
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}\n${result.error ?? ""}`);
});
