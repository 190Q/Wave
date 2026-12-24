import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { runLinuxPlaybackTests } from "../scripts/linux-playback-check.mjs";

test("Node test discovery excludes Docker checks and stale build tests", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "wave-playback-discovery-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const scripts = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts;
  const runner = scripts["test:linux-playback"].match(/^node (.+)$/)?.[1];
  const suite = scripts.test.match(/^node (scripts\/[^ ]+) && node --test (scripts\/[^ ]+) && npm run test:linux-playback$/);
  const webkit = suite?.[2];
  assert.ok(runner);
  assert.ok(suite);
  assert.ok(webkit);
  assert.ok(scripts["test:build-scripts"].endsWith(`&& node --test ${webkit}`));
  mkdirSync(join(directory, "scripts"));
  mkdirSync(join(directory, "tests"));
  for (const path of [runner, suite[1], webkit]) {
    copyFileSync(new URL(`../${path}`, import.meta.url), join(directory, "scripts", basename(path)));
  }
  writeFileSync(join(directory, "tests", "smoke.test.mjs"), 'import { test } from "node:test"; test("smoke", () => {});');
  mkdirSync(join(directory, "tests", "nested"));
  writeFileSync(join(directory, "tests", "nested", "nested.test.mjs"), 'import { test } from "node:test"; test("nested smoke", () => {});');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--test"], { cwd: directory, encoding: "utf8", env });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const stale = join(directory, "src-tauri", "target", "old", "tests");
  mkdirSync(stale, { recursive: true });
  writeFileSync(join(stale, "stale.test.mjs"), 'throw new Error("Stale build tests must not run");');
  const selected = spawnSync(process.execPath, [suite[1]], { cwd: directory, encoding: "utf8", env });
  assert.equal(selected.status, 0, selected.stdout + selected.stderr);
  assert.match(selected.stdout, /nested smoke/);
});

test("Linux playback checks run the CI Rust suite in Docker", async () => {
  const calls = [];
  const status = await runLinuxPlaybackTests({
    directory: "/wave test",
    ensureDocker: async () => {},
    run: (command, args) => {
      calls.push({ command, args });
      return { status: 0 };
    },
  });
  assert.equal(status, 0);
  assert.deepEqual(calls.map((call) => call.args[0]), ["build", "run"]);
  assert.ok(calls[1].args.includes("type=bind,source=/wave test,target=/source,readonly"));
  assert.ok(calls[1].args.some((arg) => arg.includes("source=wave-linux-playback-") && arg.endsWith(",target=/cache")));
  assert.ok(calls[1].args.at(-1).includes(`TAURI_CONFIG='{"bundle":{"resources":[]}}'`));
  assert.match(calls[1].args.at(-1), /cargo --config .* test --manifest-path src-tauri\/Cargo\.toml --locked --lib linux_playback::/);
});

test("Linux playback checks propagate Docker failures", async () => {
  for (const failureAt of [0, 1]) {
    let calls = 0;
    const status = await runLinuxPlaybackTests({
      ensureDocker: async () => {},
      run: () => ({ status: calls++ === failureAt ? 42 : 0 }),
    });
    assert.equal(status, 42);
    assert.equal(calls, failureAt + 1);
  }
});
