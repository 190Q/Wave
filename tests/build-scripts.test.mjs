import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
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

function toolsFixture(t, providerVersions = {}, pluginEntries = null) {
  const root = mkdtempSync(join(tmpdir(), "wave-tools-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  const out = join(root, "src-tauri", "tools");
  mkdirSync(out, { recursive: true });
  copyFileSync(fileURLToPath(new URL("../scripts/tools.mjs", import.meta.url)), join(root, "scripts", "tools.mjs"));
  for (const file of ["ffmpeg", "ffprobe", "deno"]) writeFileSync(join(out, file), file);
  const pluginZip = zipFixture(pluginEntries ?? [
    ["yt_dlp_plugins/extractor/getpot_bgutil.py", `__version__ = '${providerVersions.plugin ?? "test-pot"}'\n`],
  ]);
  const sourceZip = zipFixture([
    ["bgutil-test/server/deno.json", "{}"],
    ["bgutil-test/server/src/main.ts", "export {};"],
    ["bgutil-test/server/src/utils.ts", `export const VERSION = "${providerVersions.server ?? "test-pot"}";`],
    ["bgutil-test/LICENSE", "GNU GENERAL PUBLIC LICENSE"],
  ]);
  const mock = join(root, "fetch.cjs");
  const installLog = join(root, "provider-install.json");
  writeFileSync(mock, `
    const { createHash } = require("node:crypto");
    const payload = Buffer.from("downloaded yt-dlp");
    const hash = createHash("sha256").update(payload).digest("hex");
    const plugin = Buffer.from("${pluginZip.toString("base64")}", "base64");
    const source = Buffer.from("${sourceZip.toString("base64")}", "base64");
    const arrayBuffer = value => {
      const bytes = Buffer.from(value);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    };
    globalThis.fetch = async url => {
      if (url.endsWith("/zipball/test-pot")) {
        return { ok: true, arrayBuffer: async () => arrayBuffer(source) };
      }
      if (url.startsWith("https://api.github.com/")) {
        if (url.includes("Brainicism/bgutil-ytdlp-pot-provider")) {
          return { ok: true, json: async () => ({
            tag_name: "test-pot",
            assets: [{
              name: "bgutil-ytdlp-pot-provider.zip",
              browser_download_url: "https://example.test/provider-plugin",
              digest: "sha256:" + (process.env.MOCK_BAD_PLUGIN_HASH ? "0".repeat(64) : createHash("sha256").update(plugin).digest("hex")),
            }],
          }) };
        }
        return { ok: true, json: async () => ({
          tag_name: "test-release",
          assets: [
            ...(!process.env.MOCK_MISSING_ASSET ? [{ name: "yt-dlp_linux_aarch64", browser_download_url: "https://example.test/download" }] : []),
            { name: "SHA2-256SUMS", browser_download_url: "https://example.test/checksums" },
          ],
        }) };
      }
      if (url === "https://example.test/provider-plugin") {
        return { ok: true, arrayBuffer: async () => arrayBuffer(plugin) };
      }
      if (url === "https://example.test/download") {
        return { ok: true, arrayBuffer: async () => payload };
      }
      if (url === "https://example.test/checksums") {
        return { ok: true, text: async () => (process.env.MOCK_BAD_HASH ? "0".repeat(64) : hash) + "  yt-dlp_linux_aarch64\\n" };
      }
      throw new Error("Unexpected network request: " + url);
    };
    const childProcess = require("node:child_process");
    const originalExecFileSync = childProcess.execFileSync;
    childProcess.execFileSync = function(command, args, options) {
      if (String(command).toLowerCase().includes("npm") && args?.[0] === "ci") {
        const fs = require("node:fs");
        const path = require("node:path");
        fs.writeFileSync(process.env.MOCK_INSTALL_LOG, JSON.stringify({ command, args, shell: Boolean(options.shell) }));
        fs.mkdirSync(path.join(options.cwd, "node_modules", "canvas"), { recursive: true });
        const bin = path.join(options.cwd, "node_modules", ".bin");
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(path.join(bin, "tldts"), "shim");
        const nestedBin = path.join(options.cwd, "node_modules", "jsdom", "node_modules", ".bin");
        fs.mkdirSync(nestedBin, { recursive: true });
        fs.writeFileSync(path.join(nestedBin, "escodegen"), "shim");
        return Buffer.alloc(0);
      }
      return originalExecFileSync.call(this, command, args, options);
    };
    require("node:module").syncBuiltinESMExports();
  `);
  const env = {
    ...process.env,
    NODE_OPTIONS: `--require "${mock.replaceAll("\\", "/")}"`,
    MOCK_INSTALL_LOG: installLog,
  };
  delete env.GITHUB_TOKEN;
  const run = (args = [], extraEnv = {}) => spawnSync(process.execPath, [
    join(root, "scripts", "tools.mjs"), "--platform", "linux", "--arch", "arm64", ...args,
  ], { cwd: root, env: { ...env, ...extraEnv }, encoding: "utf8" });
  return { out, installLog, run };
}

function zipFixture(entries) {
  const localFiles = [];
  const centralEntries = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const filename = Buffer.from(name);
    const data = Buffer.from(content);
    const compressed = deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    localFiles.push(local, filename, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralEntries.push(central, filename);
    offset += local.length + filename.length + compressed.length;
  }

  const centralSize = centralEntries.reduce((size, part) => size + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localFiles, ...centralEntries, end]);
}

test("download tools are verified, recorded and reused without downloading again", (t) => {
  const { out, installLog, run } = toolsFixture(t);
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(readFileSync(join(out, "yt-dlp"), "utf8"), "downloaded yt-dlp");
  const manifest = JSON.parse(readFileSync(join(out, "versions.json"), "utf8"));
  assert.equal(manifest["linux-arm64"]["yt-dlp"].tag, "test-release");
  assert.equal(manifest["linux-arm64"]["yt-dlp"].asset, "yt-dlp_linux_aarch64");
  assert.equal(manifest["linux-arm64"]["pot-provider"].tag, "test-pot");
  assert.match(manifest["linux-arm64"]["pot-provider"].plugin_sha256, /^[a-f0-9]{64}$/);
  assert.equal(manifest["linux-arm64"]["pot-provider"].dependency_layout, "npm-ci-production-v2");
  assert.equal(readFileSync(join(out, "bgutil", "server", "src", "main.ts"), "utf8"), "export {};");
  assert.equal(readFileSync(join(out, "bgutil", "VERSION"), "utf8"), "test-pot\n");
  assert.equal(existsSync(join(out, "bgutil", "server", "node_modules", "canvas")), true);
  assert.equal(existsSync(join(out, "bgutil", "server", "node_modules", "swc-node")), false);
  assert.equal(existsSync(join(out, "bgutil", "server", "node_modules", ".bin")), false);
  assert.equal(existsSync(join(out, "bgutil", "server", "node_modules", "jsdom", "node_modules", ".bin")), false);
  assert.equal(existsSync(join(out, "yt-dlp-plugins", "bgutil-ytdlp-pot-provider.zip")), true);
  const install = JSON.parse(readFileSync(installLog, "utf8"));
  assert.deepEqual(install.args, ["ci", "--omit=dev", "--no-audit", "--no-fund"]);
  assert.equal(install.command, process.platform === "win32" ? "npm.cmd" : "npm");
  assert.equal(install.shell, process.platform === "win32");
  const cached = run([], { MOCK_MISSING_ASSET: "1" });
  assert.equal(cached.status, 0, cached.stderr);
  assert.match(cached.stdout, /yt-dlp\s+already there/);
  assert.match(cached.stdout, /PO-token provider already there \(test-pot\)/);

  delete manifest["linux-arm64"]["pot-provider"].dependency_layout;
  writeFileSync(join(out, "versions.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const rebuilt = run([], { MOCK_MISSING_ASSET: "1" });
  assert.equal(rebuilt.status, 0, rebuilt.stderr);
  assert.doesNotMatch(rebuilt.stdout, /PO-token provider already there/);
  assert.equal(JSON.parse(readFileSync(installLog, "utf8")).args[0], "ci");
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

test("provider-only builds prepare matching resources without fetching yt-dlp", (t) => {
  const { out, run } = toolsFixture(t);
  const result = run(["--providers-only"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Fetching PO-token resources/);
  assert.doesNotMatch(result.stdout, /yt-dlp_linux_aarch64/);
  assert.equal(readFileSync(join(out, "bgutil", "LICENSE"), "utf8"), "GNU GENERAL PUBLIC LICENSE");
  assert.throws(() => readFileSync(join(out, "yt-dlp")), { code: "ENOENT" });
});

test("provider downloads reject a release digest mismatch", (t) => {
  const { run } = toolsFixture(t);
  const result = run(["--providers-only"], { MOCK_BAD_PLUGIN_HASH: "1" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not match its release digest/);
});

test("provider downloads reject archives that escape the extraction directory", (t) => {
  const { run } = toolsFixture(t, {}, [
    ["yt_dlp_plugins/extractor/getpot_bgutil.py", "__version__ = 'test-pot'\n"],
    ["../plugin-escape/payload.txt", "unexpected file"],
  ]);
  const result = run(["--providers-only"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /which escapes the archive/);
});

test("provider builds reject mismatched plugin and server versions", (t) => {
  const { run } = toolsFixture(t, { plugin: "test-plugin" });
  const result = run(["--providers-only"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /plugin and server versions do not match/);
});

test("download tools reject unsupported options before downloading", (t) => {
  const { run } = toolsFixture(t);
  const result = run(["--arch", "invalid"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--arch takes x64 or arm64/);
});
