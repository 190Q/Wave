import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestServer } from "./helpers/vite.mjs";

test("test servers load dependencies without changing the shared Vite cache", async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), "wave-vite-test-"));
  const sentinel = join(cacheDir, "deps", "sentinel");
  mkdirSync(join(cacheDir, "deps"));
  writeFileSync(sentinel, "existing cache");
  const servers = [];
  t.after(async () => {
    await Promise.all(servers.map((server) => server.close()));
    rmSync(cacheDir, { recursive: true, force: true });
  });

  for (const name of ["app", "audio"]) {
    servers.push(await createTestServer({
      configFile: false,
      root: fileURLToPath(new URL("..", import.meta.url)),
      cacheDir,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
      plugins: [{ name: `test-${name}` }],
    }));
  }
  await Promise.all(servers.map((server) => server.listen()));
  await Promise.all(servers.map(async (server) => {
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    const response = await fetch(`${origin}/src/lib/state.ts`);
    assert.equal(response.status, 200);
    const source = await response.text();
    const dependency = source.match(/"(\/node_modules\/@tauri-apps\/api\/app\.js(?:\?[^"]*)?)"/)?.[1];
    assert.ok(dependency);
    assert.equal((await fetch(new URL(dependency, origin))).status, 200);
  }));
  assert.equal(readFileSync(sentinel, "utf8"), "existing cache");
});
