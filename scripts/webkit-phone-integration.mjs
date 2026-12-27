import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultWebkitTestPlatform } from "./docker.mjs";

const WEBKIT_CHECK_TIMEOUT_MS = 1_500_000;

test("phone release interactions work in Alpine WebKitGTK", { timeout: WEBKIT_CHECK_TIMEOUT_MS + 30_000 }, () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("./webkit-popup-check.mjs", import.meta.url))], {
    stdio: "inherit",
    timeout: WEBKIT_CHECK_TIMEOUT_MS,
    env: {
      ...process.env,
      WAVE_WEBKIT_TEST_PLATFORM: process.env.WAVE_WEBKIT_TEST_PLATFORM
        ?? defaultWebkitTestPlatform(),
    },
  });
  assert.equal(result.status, 0, `WebKit check failed: ${result.error ?? result.signal ?? result.status}`);
});
