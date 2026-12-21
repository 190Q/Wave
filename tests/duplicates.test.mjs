import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
});
after(() => vite.close());

const { duplicateDifferences, duplicateRemovalIds, findDuplicateGroups } =
  await vite.ssrLoadModule("/src/lib/duplicates.ts");

function track(id, values = {}) {
  return {
    id,
    path: `D:\\music\\${id}.flac`,
    relativePath: `songs/${id}/audio.flac`,
    title: "Song",
    artist: "Artist",
    album: "First album",
    albumArtist: null,
    trackNo: 1,
    discNo: 1,
    year: 2020,
    genre: "Rock",
    durationMs: 180_000,
    audioExtension: "flac",
    codec: "FLAC",
    bitrate: 900_000,
    sampleRate: 48_000,
    addedAt: 1,
    ...values,
  };
}

test("matches title and artist after folding accents, case, and punctuation", () => {
  const songs = [
    track("old", { title: "DÉJÀ-Vu!", artist: "Björk", addedAt: 10 }),
    track("new", { title: "deja vu", artist: "bjork", addedAt: 30 }),
    track("other-artist", { title: "deja vu", artist: "Bjork feat. Someone", addedAt: 40 }),
    track("no-artist", { title: "deja vu", artist: null, addedAt: 50 }),
    track("blank-title", { title: "  ", addedAt: 60 }),
  ];

  const groups = findDuplicateGroups(songs);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].tracks.map(({ id }) => id), ["old", "new"]);
  assert.equal(groups[0].oldestId, "old");
  assert.equal(groups[0].latestId, "new");
  assert.deepEqual(songs.map(({ id }) => id), ["old", "new", "other-artist", "no-artist", "blank-title"]);
});

test("orders copies by added date and reports differing track details", () => {
  const group = findDuplicateGroups([
    track("latest", {
      album: "Second album",
      year: 2024,
      genre: "Pop",
      trackNo: 2,
      durationMs: 182_000,
      audioExtension: "mp3",
      codec: "MP3",
      bitrate: 320_000,
      sampleRate: 44_100,
      addedAt: 300,
    }),
    track("earliest", { addedAt: 100 }),
    track("middle", { addedAt: 200 }),
  ])[0];

  assert.deepEqual(group.tracks.map(({ id }) => id), ["earliest", "middle", "latest"]);
  assert.equal(group.oldestId, "earliest");
  assert.equal(group.latestId, "latest");
  assert.deepEqual(duplicateDifferences(group).map(({ label }) => label), [
    "Length", "Album", "Year", "Genre", "Track number", "Format", "Bitrate", "Sample rate",
  ]);
});

test("latest, oldest, and manual selection each leave one chosen copy per group", () => {
  const groups = findDuplicateGroups([
    track("a1", { title: "First", addedAt: 1 }),
    track("a2", { title: "First", addedAt: 2 }),
    track("a3", { title: "First", addedAt: 3 }),
    track("b1", { title: "Second", addedAt: 1 }),
    track("b2", { title: "Second", addedAt: 2 }),
  ]);

  assert.deepEqual(duplicateRemovalIds(groups, "latest", new Map()), ["a1", "a2", "b1"]);
  assert.deepEqual(duplicateRemovalIds(groups, "oldest", new Map()), ["a2", "a3", "b2"]);
  assert.deepEqual(duplicateRemovalIds(groups, "manual", new Map([
    [groups[0].key, "a2"],
    [groups[1].key, "b1"],
  ])), ["a1", "a3", "b2"]);
  assert.deepEqual(duplicateRemovalIds(groups, "manual", new Map([
    [groups[0].key, "not-in-group"],
  ])), ["a1", "a2", "b1"]);
});
