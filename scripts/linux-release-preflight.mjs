import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDockerRunning } from "./docker.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = `
  set -e
  tar -C /source --null -T - -cf /tmp/wave-source.tar
  mkdir /work
  tar -C /work -xf /tmp/wave-source.tar
  cd /work
  npm install --prefix /tmp/wave-node --no-save --no-package-lock node@22
  export PATH="/tmp/wave-node/node_modules/node/bin:$PATH"
  node --version
  node scripts/release.mjs sync
  npm ci
  node --test --test-concurrency=2 --test-skip-pattern='PowerShell scripts parse successfully|phone release interactions work in Alpine WebKitGTK' tests/*.test.mjs
  npm run build
`;

export async function runLinuxReleasePreflight({ directory = root, run = spawnSync, ensureDocker = ensureDockerRunning } = {}) {
  await ensureDocker();
  const lock = JSON.parse(readFileSync(resolve(directory, "package-lock.json"), "utf8"));
  const version = lock.packages["node_modules/playwright"].version;
  const files = run("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: directory,
    encoding: "utf8",
  });
  if (files.error) throw files.error;
  if (files.status !== 0) throw new Error("Could not list the release source files.");
  const paths = files.stdout.split("\0").filter((path) => path && existsSync(resolve(directory, path)));
  const result = run("docker", [
    "run", "--rm", "-i", "--platform", "linux/amd64", "--shm-size", "1g",
    "--mount", `type=bind,source=${directory},target=/source,readonly`,
    "--env", "WAVE_RELEASE_PREFLIGHT=1",
    `mcr.microsoft.com/playwright:v${version}-jammy`, "sh", "-c", script,
  ], { cwd: directory, input: `${paths.join("\0")}\0`, stdio: ["pipe", "inherit", "inherit"] });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await runLinuxReleasePreflight();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
