import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runLinuxScript } from "./helpers/linux-script.mjs";

test("phone build scripts and window-class checks", () => {
  const script = fileURLToPath(new URL("./build-scripts.test.sh", import.meta.url));
  runLinuxScript(script);
});

test("Linux script checks allow slow WSL startup and report startup errors", () => {
  const calls = [];
  runLinuxScript("C:\\wave\\test.sh", {
    platform: "win32",
    run: (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0, stdout: "/mnt/c/wave/test.sh\n" };
    },
  });
  assert.equal(calls[0].options.timeout, 120_000);
  assert.deepEqual(calls[1].args, ["--exec", "sh", "/mnt/c/wave/test.sh"]);

  assert.throws(() => runLinuxScript("test.sh", {
    platform: "win32",
    run: () => ({ status: null, stderr: "startup details", error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) }),
  }), /WSL path conversion timed out after 120 seconds[\s\S]*startup details[\s\S]*timed out/);
});

test("JavaScript scripts parse successfully", () => {
  const scripts = readdirSync(new URL("../scripts/", import.meta.url)).filter((name) => name.endsWith(".mjs"));
  for (const script of scripts) {
    const result = spawnSync(process.execPath, ["--check", fileURLToPath(new URL(`../scripts/${script}`, import.meta.url))], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, `${script}: ${result.stderr}`);
  }
});

test("PowerShell scripts parse successfully", () => {
  const scripts = [
    fileURLToPath(new URL("../install.ps1", import.meta.url)),
    ...readdirSync(new URL("../scripts/", import.meta.url))
      .filter((name) => name.endsWith(".ps1"))
      .map((name) => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url))),
  ];
  const command = process.platform === "win32" ? "powershell.exe" : "pwsh";
  for (const script of scripts) {
    const path = script.replaceAll("'", "''");
    const check = `$tokens = $null; $errors = $null; [System.Management.Automation.Language.Parser]::ParseFile('${path}', [ref]$tokens, [ref]$errors) | Out-Null; if ($errors) { $errors | ForEach-Object { [Console]::Error.WriteLine($_.ToString()) }; exit 1 }`;
    const result = spawnSync(command, ["-NoProfile", "-NonInteractive", "-Command", check], { encoding: "utf8" });
    if (result.error?.code === "ENOENT") assert.fail("PowerShell is required for release script checks");
    assert.equal(result.status, 0, `${script}: ${result.stderr}\n${result.error ?? ""}`);
  }
});

function toolsFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "wave-tools-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  const out = join(root, "src-tauri", "tools");
  mkdirSync(out, { recursive: true });
  copyFileSync(fileURLToPath(new URL("../scripts/tools.mjs", import.meta.url)), join(root, "scripts", "tools.mjs"));
  for (const file of ["ffmpeg", "ffprobe", "deno"]) writeFileSync(join(out, file), file);
  const mock = join(root, "fetch.cjs");
  writeFileSync(mock, `
    const { createHash } = require("node:crypto");
    const payload = Buffer.from("downloaded yt-dlp");
    const hash = createHash("sha256").update(payload).digest("hex");
    globalThis.fetch = async url => {
      if (url.startsWith("https://api.github.com/")) {
        return { ok: true, json: async () => ({
          tag_name: "test-release",
          assets: [
            ...(!process.env.MOCK_MISSING_ASSET ? [{ name: "yt-dlp_linux_aarch64", browser_download_url: "https://example.test/download" }] : []),
            { name: "SHA2-256SUMS", browser_download_url: "https://example.test/checksums" },
          ],
        }) };
      }
      if (url === "https://example.test/download") {
        return { ok: true, arrayBuffer: async () => payload };
      }
      if (url === "https://example.test/checksums") {
        return { ok: true, text: async () => (process.env.MOCK_BAD_HASH ? "0".repeat(64) : hash) + "  yt-dlp_linux_aarch64\\n" };
      }
      throw new Error("Unexpected network request: " + url);
    };
  `);
  const env = { ...process.env, NODE_OPTIONS: `--require "${mock.replaceAll("\\", "/")}"` };
  delete env.GITHUB_TOKEN;
  const run = (args = [], extraEnv = {}) => spawnSync(process.execPath, [
    join(root, "scripts", "tools.mjs"), "--platform", "linux", "--arch", "arm64", ...args,
  ], { cwd: root, env: { ...env, ...extraEnv }, encoding: "utf8" });
  return { out, run };
}

test("download tools are verified, recorded and reused without downloading again", (t) => {
  const { out, run } = toolsFixture(t);
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(readFileSync(join(out, "yt-dlp"), "utf8"), "downloaded yt-dlp");
  const manifest = JSON.parse(readFileSync(join(out, "versions.json"), "utf8"));
  assert.equal(manifest["linux-arm64"]["yt-dlp"].tag, "test-release");
  assert.equal(manifest["linux-arm64"]["yt-dlp"].asset, "yt-dlp_linux_aarch64");
  const cached = run([], { MOCK_MISSING_ASSET: "1" });
  assert.equal(cached.status, 0, cached.stderr);
  assert.match(cached.stdout, /yt-dlp\s+already there/);
});

test("download tools reject missing assets and incorrect checksums", (t) => {
  const { out, run } = toolsFixture(t);
  const missing = run([], { MOCK_MISSING_ASSET: "1" });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /has no yt-dlp_linux_aarch64/);
  const badHash = run([], { MOCK_BAD_HASH: "1" });
  assert.notEqual(badHash.status, 0);
  assert.match(badHash.stderr, /does not match SHA2-256SUMS/);
  assert.throws(() => readFileSync(join(out, "yt-dlp")), { code: "ENOENT" });
});

test("download tools reject unsupported options before downloading", (t) => {
  const { run } = toolsFixture(t);
  const result = run(["--arch", "invalid"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--arch takes x64 or arm64/);
});
