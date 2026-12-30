import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

globalThis.crypto ??= webcrypto;
const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
});
after(() => vite.close());

const { beginUpdate, commitUpdate, finishUpdate, makeUpdateJournal, recoverUpdate } =
  await vite.ssrLoadModule("/src/lib/plugin-update-journal.ts");

function fixture() {
  const old = {
    manifest: { id: "wave.notes", version: "1.0.0" },
    fingerprint: "a".repeat(64), verification: "official",
    raw: new Blob(["old"]), files: {},
  };
  const next = {
    manifest: { id: "wave.notes", version: "2.0.0" },
    fingerprint: "b".repeat(64), verification: "official",
    raw: new Blob(["next"]), files: {},
  };
  const oldRecord = { package: old, source: "import" };
  let repo = {
    packages: [oldRecord],
    profiles: { default: [{
      id: "wave.notes", enabled: true, approval: `default:${old.fingerprint}:official`,
      settings: { colour: "blue" },
    }] },
  };
  let storage = { note: "before" };
  const journal = makeUpdateJournal(repo, oldRecord, next, "catalogue", "default", storage);
  const read = async () => structuredClone(repo);
  const change = async (callback) => {
    const copy = structuredClone(repo);
    callback(copy);
    repo = copy;
  };
  const readPackage = async (raw) => {
    const text = await raw.text();
    return text === "old" ? old : text === "next" ? next : { ...next, fingerprint: "d".repeat(64) };
  };
  const restore = async (profile, id, values) => {
    assert.equal(profile, "default");
    assert.equal(id, "wave.notes");
    storage = structuredClone(values);
  };
  return {
    old, next, journal, read, change, readPackage, restore,
    get repo() { return repo; },
    get storage() { return storage; },
    changeStorage(value) { storage = value; },
  };
}

test("replays a crash after journalling but before replacing the package", async () => {
  const f = fixture();
  await f.change((repo) => beginUpdate(repo, f.journal));
  f.changeStorage({ note: "changed" });
  assert.equal(await recoverUpdate(f.read, f.change, f.readPackage, f.restore), true);
  assert.equal(f.repo.packages[0].package.fingerprint, f.old.fingerprint);
  assert.equal(f.repo.profiles.default[0].approval, `default:${f.old.fingerprint}:official`);
  assert.deepEqual(f.repo.profiles.default[0].settings, { colour: "blue" });
  assert.deepEqual(f.storage, { note: "before" });
  assert.equal(f.repo.pendingUpdate, undefined);
});

test("replays a crash after replacing the package and preserves other profiles", async () => {
  const f = fixture();
  f.repo.profiles.other = [{ id: "wave.notes", enabled: false, settings: { colour: "red" } }];
  await f.change((repo) => beginUpdate(repo, f.journal));
  await f.change((repo) => commitUpdate(repo, f.journal, { package: f.next, source: "catalogue" }));
  f.changeStorage({ note: "new version" });
  await recoverUpdate(f.read, f.change, f.readPackage, f.restore);
  assert.equal(f.repo.packages[0].source, "import");
  assert.equal(f.repo.packages[0].package.fingerprint, f.old.fingerprint);
  assert.deepEqual(f.repo.profiles.other[0].settings, { colour: "red" });
  assert.deepEqual(f.storage, { note: "before" });
});

test("retains the journal if storage restoration fails, and retries safely", async () => {
  const f = fixture();
  await f.change((repo) => beginUpdate(repo, f.journal));
  await f.change((repo) => commitUpdate(repo, f.journal, { package: f.next, source: "catalogue" }));
  await assert.rejects(recoverUpdate(f.read, f.change, f.readPackage, async () => {
    throw new Error("storage failed");
  }), /storage failed/);
  assert.ok(f.repo.pendingUpdate);
  assert.equal(f.repo.packages[0].package.fingerprint, f.next.fingerprint);
  await recoverUpdate(f.read, f.change, f.readPackage, f.restore);
  assert.equal(f.repo.pendingUpdate, undefined);
  assert.equal(f.repo.packages[0].package.fingerprint, f.old.fingerprint);
});

test("replays again if repository restoration fails after storage was restored", async () => {
  const f = fixture();
  await f.change((repo) => beginUpdate(repo, f.journal));
  await f.change((repo) => commitUpdate(repo, f.journal, { package: f.next, source: "catalogue" }));
  f.changeStorage({ note: "new version" });
  await assert.rejects(recoverUpdate(f.read, async () => {
    throw new Error("database failed");
  }, f.readPackage, f.restore), /database failed/);
  assert.ok(f.repo.pendingUpdate);
  assert.deepEqual(f.storage, { note: "before" });
  await recoverUpdate(f.read, f.change, f.readPackage, f.restore);
  assert.equal(f.repo.packages[0].package.fingerprint, f.old.fingerprint);
  assert.equal(f.repo.pendingUpdate, undefined);
});

test("does not overwrite a newer package or changed profile", async () => {
  for (const mutation of [
    (repo) => { repo.packages[0].package.fingerprint = "c".repeat(64); },
    (repo) => { repo.packages[0].package.raw = new Blob(["newer"]); },
    (repo) => { repo.packages[0].source = "import"; },
    (repo) => { repo.profiles.default[0].settings.colour = "green"; },
  ]) {
    const f = fixture();
    await f.change((repo) => beginUpdate(repo, f.journal));
    await f.change((repo) => commitUpdate(repo, f.journal, { package: f.next, source: "catalogue" }));
    await f.change(mutation);
    let restored = false;
    await assert.rejects(recoverUpdate(f.read, f.change, f.readPackage, async () => { restored = true; }), /changed/);
    assert.equal(restored, false);
    assert.ok(f.repo.pendingUpdate);
  }
});

test("a successful update clears the journal and oversized snapshots are refused", async () => {
  const f = fixture();
  await f.change((repo) => beginUpdate(repo, f.journal));
  await f.change((repo) => commitUpdate(repo, f.journal, { package: f.next, source: "catalogue" }));
  await f.change((repo) => finishUpdate(repo, f.journal));
  assert.equal(f.repo.pendingUpdate, undefined);
  assert.equal(f.repo.packages[0].package.fingerprint, f.next.fingerprint);
  assert.equal(await recoverUpdate(f.read, f.change, f.readPackage, f.restore), false);
  assert.throws(() => makeUpdateJournal(f.repo, f.repo.packages[0], f.old, "import", "default", {
    note: "x".repeat(1024 * 1024),
  }), /too large/);
});

test("invalid journal or backup fails before restoring storage", async () => {
  for (const invalid of ["journal", "backup"]) {
    const f = fixture();
    await f.change((repo) => beginUpdate(repo, f.journal));
    if (invalid === "journal") f.repo.pendingUpdate.id = undefined;
    const readPackage = invalid === "backup"
      ? async (raw) => await raw.text() === "old" ? { ...f.old, fingerprint: "d".repeat(64) } : f.next
      : f.readPackage;
    if (invalid === "backup") {
      await f.change((repo) => commitUpdate(repo, f.journal, { package: f.next, source: "catalogue" }));
    }
    let restored = false;
    await assert.rejects(recoverUpdate(f.read, f.change, readPackage, async () => { restored = true; }), /invalid/);
    assert.equal(restored, false);
    assert.ok(f.repo.pendingUpdate);
  }
});
