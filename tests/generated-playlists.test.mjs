import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

globalThis.window = { sessionStorage: { getItem: () => null } };

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
});
after(() => vite.close());

const { invokeCommand } = await vite.ssrLoadModule("/src/lib/mock/commands.ts");

test("generated playlists follow the saved song count in every mode", async () => {
  const initial = await invokeCommand("get_state");
  assert.equal(initial.settings.generatedPlaylistSongs, 50);
  assert.equal(initial.settings.generatedPlaylistRequireYoutubeMatch, true);

  await invokeCommand("patch_settings", { patch: { generatedPlaylistRequireYoutubeMatch: false } });
  assert.equal((await invokeCommand("get_state")).settings.generatedPlaylistRequireYoutubeMatch, false);

  for (const count of [1, 25, 100]) {
    await invokeCommand("patch_settings", { patch: { generatedPlaylistSongs: count } });
    for (const mode of ["taste", "genre", "artist"]) {
      const result = await invokeCommand("generate_playlist", { mode, genre: "Rock", artist: "New Artist" });
      const playlist = result.state.playlists.find((entry) => entry.id === result.playlistId);
      assert.equal(playlist.entries.length, count, `${mode}: ${count}`);
      assert.equal(new Set(playlist.entries).size, count);
    }
  }
});
