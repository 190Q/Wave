import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runLinuxReleasePreflight } from "../scripts/linux-release-preflight.mjs";

test("Linux release preflight tests tracked and new files in the CI browser environment", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "wave-linux-preflight-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "tests"));
  writeFileSync(join(directory, "package-lock.json"), JSON.stringify({
    packages: { "node_modules/playwright": { version: "1.65.1" } },
  }));
  writeFileSync(join(directory, "tests", "new.test.mjs"), "");
  const calls = [];
  const status = await runLinuxReleasePreflight({
    directory,
    ensureDocker: async () => {},
    run: (command, args, options) => {
      calls.push({ command, args, options });
      return command === "git"
        ? { status: 0, stdout: "package-lock.json\0tests/new.test.mjs\0deleted.mjs\0" }
        : { status: 0 };
    },
  });
  assert.equal(status, 0);
  assert.deepEqual(calls.map((call) => call.command), ["git", "docker"]);
  assert.ok(calls[1].args.includes("-i"));
  assert.ok(calls[1].args.includes(`type=bind,source=${directory},target=/source,readonly`));
  assert.ok(calls[1].args.includes("mcr.microsoft.com/playwright:v1.65.1-jammy"));
  assert.match(calls[1].args.at(-1), /node scripts\/run-test-suite\.mjs --test-skip-pattern='PowerShell scripts parse successfully'/);
  assert.doesNotMatch(calls[1].args.at(-1), /tests\/\*\.test\.mjs/);
  assert.match(calls[1].args.at(-1), /node scripts\/release\.mjs sync[\s\S]*npm ci/);
  assert.match(calls[1].args.at(-1), /npm run build/);
  assert.equal(calls[1].options.input, "package-lock.json\0tests/new.test.mjs\0");
});

test("Linux release preflight stops when Docker fails", async () => {
  const status = await runLinuxReleasePreflight({
    ensureDocker: async () => {},
    run: (command) => command === "git" ? { status: 0, stdout: "package.json\0" } : { status: 42 },
  });
  assert.equal(status, 42);
});
