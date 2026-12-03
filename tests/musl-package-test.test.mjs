import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runPackageTest } from "../scripts/musl-package-check.mjs";

test("local phone package checks run the release smoke test in ARM Alpine", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "wave phone package "));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const archive = join(directory, "phone.tar.gz");
  writeFileSync(archive, "test");
  let command;
  const status = runPackageTest(archive, {
    spawnSyncFn: (file, args) => {
      command = { file, args };
      return { status: 0 };
    },
  });
  assert.equal(status, 0);
  assert.equal(command.file, "docker");
  assert.ok(command.args.includes("linux/arm64"));
  assert.ok(command.args.includes("WAVE_TEST_ARCHIVE=/wave-package.tar.gz"));
  assert.ok(command.args.includes(`type=bind,source=${archive},target=/wave-package.tar.gz,readonly`));
  assert.ok(command.args.includes("scripts/musl-runtime-test.sh"));
  const diagnosticMount = command.args.find((arg) => arg.endsWith(",target=/wave-diagnostics"));
  const diagnostics = diagnosticMount.slice("type=bind,source=".length, -",target=/wave-diagnostics".length);
  assert.equal(existsSync(diagnostics), false);
  assert.throws(() => runPackageTest(join(directory, "missing.tar.gz")), /Phone package not found/);
});
