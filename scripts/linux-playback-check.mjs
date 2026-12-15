import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDockerRunning } from "./docker.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const image = "wave-linux-playback-tests";
const script = `
  set -e
  tar -C /source -cf /tmp/wave-source.tar \
    --exclude=src-tauri/target --exclude=src-tauri/tools --exclude=src-tauri/gen \
    src-tauri .cargo tests/fixtures
  tar -C /work -xf /tmp/wave-source.tar
  TAURI_CONFIG="$(cat src-tauri/tauri.slim.conf.json)" \
    cargo --config 'profile.dev.package."*".opt-level=0' test --manifest-path src-tauri/Cargo.toml --locked --lib linux_playback::
`;

export async function runLinuxPlaybackTests({ directory = root, run = spawnSync, ensureDocker = ensureDockerRunning } = {}) {
  await ensureDocker();
  const cache = createHash("sha256").update(directory).digest("hex").slice(0, 12);
  const commands = [
    ["build", "--tag", image, "--file", "scripts/linux-playback-test.Dockerfile", "."],
    [
      "run", "--rm",
      "--mount", `type=bind,source=${directory},target=/source,readonly`,
      "--mount", `type=volume,source=wave-linux-playback-${cache},target=/cache`,
      "--env", "CARGO_HOME=/cache/cargo",
      "--env", "CARGO_TARGET_DIR=/cache/target",
      "--workdir", "/work",
      image, "sh", "-c", script,
    ],
  ];
  for (const args of commands) {
    const result = run("docker", args, { cwd: directory, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await runLinuxPlaybackTests();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
