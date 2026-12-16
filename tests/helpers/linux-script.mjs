import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

export function runLinuxScript(script, { platform = process.platform, run = spawnSync } = {}) {
  let command = "sh";
  let args = [script];
  if (platform === "win32") {
    const path = run("wsl.exe", ["--exec", "wslpath", "-a", script], { encoding: "utf8", timeout: 120_000 });
    const message = path.error?.code === "ETIMEDOUT"
      ? "WSL path conversion timed out after 120 seconds"
      : "WSL could not resolve the Linux test script path";
    assert.equal(path.status, 0, `${message}\n${path.stderr ?? ""}\n${path.error ?? ""}`);
    assert.ok(path.stdout?.trim(), "WSL returned an empty Linux test script path");
    command = "wsl.exe";
    args = ["--exec", "sh", path.stdout.trim()];
  } else if (platform !== "linux") {
    assert.fail("A Linux shell with Python 3 is required for release script checks");
  }
  const result = run(command, args, { encoding: "utf8", timeout: 120_000 });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}\n${result.error ?? ""}`);
}
