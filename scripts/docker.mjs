import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

export function defaultWebkitTestPlatform(arch = process.arch) {
  return arch === "arm64" ? "linux/arm64" : "linux/amd64";
}

export async function ensureDockerRunning({ run = spawnSync, platform = process.platform, env = process.env } = {}) {
  const options = { encoding: "utf8", timeout: 15_000, windowsHide: true, env };
  const version = () => run("docker", ["version", "--format", "{{.Server.Version}}"], options);
  let docker = version();
  if (docker.status === 0) return;

  if ((platform === "win32" || platform === "darwin") && !env.DOCKER_HOST && docker.error?.code !== "ENOENT") {
    const context = run("docker", ["context", "show"], options);
    if (context.status === 0 && ["default", "desktop-linux"].includes(context.stdout.trim())) {
      const start = run("docker", ["desktop", "start", "--timeout", "120"], { ...options, timeout: 125_000 });
      if (start.status !== 0) {
        docker = version();
        if (docker.status === 0) return;
        throw new Error(`Docker Desktop could not be started.\n${start.stderr ?? ""}\n${start.error ?? ""}`);
      }

      const deadline = Date.now() + 30_000;
      do {
        docker = version();
        if (docker.status === 0) return;
        await delay(2_000);
      } while (Date.now() < deadline);
    }
  }

  throw new Error(`Docker must be running for the WebKit release test.\n${docker.stderr ?? ""}\n${docker.error ?? ""}`);
}

export async function ensureDockerImage(image, platform, { run = spawnSync, wait = delay } = {}) {
  const inspect = run("docker", [
    "image", "inspect", "--format", "{{.Os}}/{{.Architecture}}{{if .Variant}}/{{.Variant}}{{end}}", image,
  ], { encoding: "utf8", timeout: 15_000, windowsHide: true });
  const available = (inspect.stdout ?? "").trim().split("/");
  if (inspect.status === 0 && platform.split("/").every((part, index) => part === available[index])) return;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const pull = run("docker", ["pull", "--platform", platform, image], {
      stdio: "inherit", timeout: 60_000, windowsHide: true,
    });
    if (pull.status === 0) return;
    if (attempt < 3) {
      console.error(`Docker could not pull ${image}; retrying (${attempt}/3).`);
      await wait(attempt * 5_000);
    }
  }
  throw new Error(`Docker could not pull ${image} after 3 attempts.`);
}

export function buildDockerImage(image, platform, baseImage, dockerfile, context, { run = spawnSync } = {}) {
  const build = run("docker", [
    "build", "--platform", platform, "--build-arg", `BASE_IMAGE=${baseImage}`,
    "--tag", image, "--file", dockerfile, context,
  ], { stdio: "inherit", timeout: 1_200_000, windowsHide: true });
  if (build.status === 0) return;
  if (build.error) throw build.error;
  throw new Error(`Docker could not build ${image}.`);
}
