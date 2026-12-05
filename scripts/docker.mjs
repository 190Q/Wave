import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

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
