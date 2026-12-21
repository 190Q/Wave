import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const directory = fileURLToPath(new URL("../tests/", import.meta.url));
const files = readdirSync(directory, { recursive: true })
  .filter((path) => path.endsWith(".test.mjs"))
  .sort()
  .map((path) => join(directory, path));
const concurrency = Math.min(2, Math.max(1, availableParallelism() - 1));
const result = spawnSync(process.execPath, [
  "--test", `--test-concurrency=${concurrency}`, ...process.argv.slice(2), ...files,
], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
