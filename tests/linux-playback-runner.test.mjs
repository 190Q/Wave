import assert from "node:assert/strict";
import { test } from "node:test";
import { runLinuxPlaybackTests } from "../scripts/linux-playback-test.mjs";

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
