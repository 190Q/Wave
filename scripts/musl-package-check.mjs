#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function runPackageTest(archive, { spawnSyncFn = spawnSync } = {}) {
  const version = readFileSync(join(root, "VERSION"), "utf8").trim();
  const packagePath = resolve(archive ?? join(root, "src-tauri", "target", "musl", `Wave_${version}_aarch64_musl.tar.gz`));
  try {
    if (!statSync(packagePath).isFile()) throw new Error();
  } catch {
    throw new Error(`Phone package not found: ${packagePath}`);
  }

  const diagnostics = mkdtempSync(join(tmpdir(), "wave-phone-smoke-"));
  chmodSync(diagnostics, 0o777);
  const result = spawnSyncFn("docker", [
    "run", "--rm", "--platform", "linux/arm64", "--shm-size", "512m",
    "--env", "WAVE_TEST_WEBKIT_SANDBOX=0",
    "--env", "WAVE_TEST_ARCHIVE=/wave-package.tar.gz",
    "--env", "WAVE_TEST_ARTIFACT_DIR=/wave-diagnostics",
    "--mount", `type=bind,source=${root},target=/wave,readonly`,
    "--mount", `type=bind,source=${packagePath},target=/wave-package.tar.gz,readonly`,
    "--mount", `type=bind,source=${diagnostics},target=/wave-diagnostics`,
    "--workdir", "/wave", "alpine:3.22", "sh", "scripts/musl-runtime-test.sh",
  ], { cwd: root, stdio: "inherit" });
  if (result.status === 0 && !result.error) {
    rmSync(diagnostics, { recursive: true, force: true });
    return 0;
  }
  console.error(`Phone smoke-test diagnostics: ${diagnostics}`);
  if (result.error) console.error(`Could not start Docker: ${result.error.message}`);
  return result.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 0 && (args.length !== 2 || args[0] !== "--archive")) {
    console.error("Usage: node scripts/musl-package-check.mjs [--archive path/to/Wave_aarch64_musl.tar.gz]");
    process.exitCode = 2;
  } else {
    try {
      process.exitCode = runPackageTest(args[1]);
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
