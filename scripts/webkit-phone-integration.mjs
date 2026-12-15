import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("phone release interactions work in Alpine WebKitGTK", { timeout: 510_000 }, () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("./webkit-popup-check.mjs", import.meta.url))], {
    stdio: "inherit",
    timeout: 480_000,
    env: {
      ...process.env,
      WAVE_WEBKIT_TEST_PLATFORM: process.env.WAVE_WEBKIT_TEST_PLATFORM
        ?? (process.arch === "arm64" ? "linux/arm64" : "linux/amd64"),
    },
  });
  assert.equal(result.status, 0, `WebKit check failed: ${result.error ?? result.signal ?? result.status}`);
});
