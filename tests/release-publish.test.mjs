import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "wave-publish-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  for (const name of ["release.mjs", "release-assets.mjs"]) {
    copyFileSync(fileURLToPath(new URL(`../scripts/${name}`, import.meta.url)), join(root, "scripts", name));
  }
  writeFileSync(join(root, ".github", "workflows", "release.yml"), "");
  writeFileSync(join(root, "VERSION"), "1.2.3\n");
  writeFileSync(join(root, "package.json"), '{\n  "version": "1.0.0"\n}\n');

  const mock = join(root, "mock.cjs");
  writeFileSync(mock, `
    const child = require("node:child_process");
    const fs = require("node:fs");
    const log = entry => fs.appendFileSync(process.env.MOCK_LOG, JSON.stringify(entry) + "\\n");
    child.execFileSync = (file, args) => {
      log({ file, args });
      if (file === "gh") return "";
      if (file !== "git") throw new Error("unexpected command " + file);
      if (args[0] === "status") return " M package.json";
      if (args[0] === "rev-parse") return "main";
      return "";
    };
    child.execSync = (command, options) => {
      log({ command, strict: options.env?.WAVE_RELEASE_PREFLIGHT });
      if (command === process.env.MOCK_FAILURE) throw new Error("check failed");
      return "";
    };
    require("node:module").syncBuiltinESMExports();
  `);
  const log = join(root, "commands.jsonl");
  const run = (args, failure = "") => spawnSync(process.execPath, ["scripts/release.mjs", ...args], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_OPTIONS: `--require "${mock.replaceAll("\\", "/")}"`,
      MOCK_FAILURE: failure,
      MOCK_LOG: log,
    },
  });
  const commands = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) : [];
  const version = () => JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  return { run, commands, version };
}

test("publish checks scripts and builds locally before changing Git", (t) => {
  const { run, commands, version } = fixture(t);
  const result = run(["publish"]);
  assert.equal(result.status, 0, result.stderr);
  const calls = commands();
  const testIndex = calls.findIndex((entry) => entry.command === "npm test");
  const buildIndex = calls.findIndex((entry) => entry.command === "npm run build");
  const linuxIndex = calls.findIndex((entry) => entry.command === "node scripts/linux-release-preflight.mjs");
  const addIndex = calls.findIndex((entry) => entry.file === "git" && entry.args[0] === "add");
  assert.ok(testIndex >= 0 && testIndex < buildIndex && buildIndex < linuxIndex && linuxIndex < addIndex);
  assert.equal(calls[testIndex].strict, "1");
  assert.equal(version(), "1.2.3");
  assert.ok(calls.some((entry) => entry.file === "gh" && entry.args[0] === "workflow"));
});

test("failed local checks stop publish before syncing or changing Git", (t) => {
  for (const failure of ["npm test", "npm run build", "node scripts/linux-release-preflight.mjs"]) {
    const { run, commands, version } = fixture(t);
    const result = run(["publish", "--no-publish"], failure);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /local release checks failed/);
    assert.equal(version(), "1.0.0");
    assert.ok(!commands().some((entry) =>
      entry.file === "git" && ["add", "commit", "push"].includes(entry.args[0]) ||
      entry.file === "git" && entry.args[0] === "tag" && entry.args[1] !== "--list" ||
      entry.file === "gh" && entry.args[0] === "workflow"));
  }
});

test("publish dry runs only print the local checks", (t) => {
  const { run, commands, version } = fixture(t);
  const result = run(["publish", "--dry-run"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /run the tests and frontend build locally/);
  assert.match(result.stdout, /run the Linux release tests in Docker/);
  assert.deepEqual(commands(), []);
  assert.equal(version(), "1.0.0");
});
