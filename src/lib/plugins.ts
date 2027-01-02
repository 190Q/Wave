import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { createStore, get, set, update } from "idb-keyval";
import type { UseStore } from "idb-keyval";
import type { Track } from "../types";
import { activeProfileId, loadProfiles } from "./profiles";
import { editTrack, getState, player, playTrackInContext, setNotice, setVolume, subscribe as subscribeState } from "./state";
import type {
  PluginApi, PluginCatalogue, PluginCatalogueEntry, PluginLog, PluginManager, PluginPreview,
  PluginRecord, PluginValue,
} from "./plugin-contract";
import { compareVersions, decodePluginText, readPluginPackage, safePath, sha256, validateManifest } from "./plugin-package";
import type { PluginPackage } from "./plugin-package";
import { beginUpdate, commitUpdate, finishUpdate, makeUpdateJournal, recoverUpdate } from "./plugin-update-journal";
import type { ProfilePlugin, Repository } from "./plugin-update-journal";

const DEFAULT_CATALOGUE_URL = "https://190q.github.io/Wave-Plugins/catalogue.json";
const CATALOGUE_URL = import.meta.env.VITE_PLUGIN_CATALOGUE_URL || DEFAULT_CATALOGUE_URL;
const RELEASES_URL = "https://api.github.com/repos/190Q/Wave-Plugins/releases?per_page=1";
const PACKAGE_LIMIT = 64 * 1024 * 1024;
const CATALOGUE_LIMIT = 4 * 1024 * 1024;
const store = createStore("wave-plugins", "plugins");
const durableStore: UseStore = (mode, callback) => store("readonly", (existing) => {
  const transaction = existing.transaction.db.transaction(existing.name, mode, { durability: "strict" });
  if (transaction.durability !== "strict") {
    transaction.abort();
    throw new Error("This device cannot safely save plugin update recovery data.");
  }
  return callback(transaction.objectStore(existing.name));
});
const listeners = new Set<() => void>();
const entries = new WeakMap<PluginCatalogueEntry, Promise<PluginPackage>>();
const imports = new WeakMap<File, Promise<PluginPackage>>();
const running = new Map<string, Running>();
const logEntries = new Map<string, PluginLog[]>();

async function inspectStored(pkg: PluginPackage): Promise<PluginPackage> {
  const actual = await readPluginPackage(pkg.raw);
  if (actual.fingerprint !== pkg.fingerprint || actual.manifest.id !== pkg.manifest.id) {
    throw new Error("The installed plugin package has changed.");
  }
  return actual;
}

function approvalToken(profile: string, pkg: PluginPackage): string {
  return `${profile}:${pkg.fingerprint}:${pkg.verification}`;
}
interface Running {
  cleanups: (() => void | Promise<void>)[];
  urls: Map<string, string>;
  failedStop: boolean;
  live: boolean;
  pending: Set<Promise<unknown>>;
  requests: Set<AbortController>;
  settingsListeners: Set<(key: string, value: PluginValue) => void>;
}

let started = false;
let stopping = false;
let hostHeld = false;
let recoveryError: string | null = null;
let safeMode = false;
let safetyChoice: Promise<boolean> | null = null;
let stopEvents: (() => void)[] = [];
let startupTimer: number | undefined;
let serial = Promise.resolve();
let starting: Promise<void> | null = null;

function notify(): void {
  for (const listener of listeners) listener();
}

function log(id: string, level: PluginLog["level"], ...values: unknown[]): void {
  const list = logEntries.get(id) ?? [];
  list.push({ time: Date.now(), level, message: values.map((value) => {
    if (value instanceof Error) return value.stack ?? value.message;
    if (typeof value === "string") return value;
    try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
  }).join(" ") });
  if (list.length > 500) list.shift();
  logEntries.set(id, list);
  notify();
}

function emptyRepo(): Repository {
  return { packages: [], profiles: {} };
}

async function readRepo(): Promise<Repository> {
  return await get<Repository>("repository", store) ?? emptyRepo();
}

async function changeRepo(change: (repo: Repository) => void, durable = false): Promise<void> {
  await update<Repository>("repository", (saved) => {
    const repo = saved ?? emptyRepo();
    change(repo);
    return repo;
  }, durable ? durableStore : store);
}

function profilePlugin(repo: Repository, profile: string, id: string): ProfilePlugin {
  const items = repo.profiles[profile] ?? (repo.profiles[profile] = []);
  let item = items.find((candidate) => candidate.id === id);
  if (!item) {
    item = { id, enabled: false, settings: {} };
    items.push(item);
  }
  return item;
}

function queued<T>(operation: () => Promise<T>): Promise<T> {
  const result = serial.then(operation, operation);
  serial = result.then(() => {}, () => {});
  return result;
}

function requireWritable(profile: string): void {
  if (!hostHeld || recoveryError || stopping || activeProfileId() !== profile) {
    throw new Error(recoveryError ?? "The plugin host or profile is not available.");
  }
}

async function recoverPendingUpdate(): Promise<boolean> {
  if (!hostHeld) throw new Error("The plugin host lock is not held.");
  const profiles = await loadProfiles();
  return recoverUpdate(
    readRepo,
    (change) => changeRepo(change, true),
    readPluginPackage,
    async (profileId, id, values) => {
      if (!profiles.profiles.some((profile) => profile.id === profileId)) {
        throw new Error("The profile for an interrupted plugin update no longer exists.");
      }
      await invoke("plugin_storage_restore_profile", { profileId, id, values });
    },
  );
}

function preview(pkg: PluginPackage): PluginPreview {
  return { manifest: structuredClone(pkg.manifest), verification: pkg.verification };
}

function compatible(pkg: PluginPackage): void {
  const minimum = pkg.manifest.minimumWaveVersion;
  const version = getState().appVersion;
  if (minimum && (!version || compareVersions(version, minimum) < 0)) {
    throw new Error(`This plugin requires Wave ${minimum} or later.`);
  }
}

async function download(url: string, limit: number): Promise<Blob> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new Error("Plugin downloads require an HTTPS URL.");
  const data = await invoke<number[]>("plugin_download", { url: parsed.href, limit });
  return new Blob([new Uint8Array(data)]);
}

function inspectImport(file: File): Promise<PluginPackage> {
  let result = imports.get(file);
  if (!result) { result = readPluginPackage(file); imports.set(file, result); }
  return result;
}

function inspectEntry(entry: PluginCatalogueEntry): Promise<PluginPackage> {
  let result = entries.get(entry);
  if (!result) {
    const { downloadUrl, sha256: expected, manifest } = entry;
    result = (async () => {
      if (!/^[0-9a-f]{64}$/i.test(expected)) throw new Error("The catalogue digest is invalid.");
      const blob = await download(downloadUrl, PACKAGE_LIMIT);
      if ((await sha256(blob)) !== expected.toLowerCase()) throw new Error("The plugin download does not match its catalogue digest.");
      const pkg = await readPluginPackage(blob);
      if (pkg.manifest.id !== manifest.id || pkg.manifest.version !== manifest.version) {
        throw new Error("The downloaded plugin does not match the catalogue entry.");
      }
      return pkg;
    })();
    entries.set(entry, result);
  }
  return result;
}

function safePrompt(failed: number): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = document.createElement("dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.style.cssText = "position:fixed;inset:0;max-width:none;max-height:none;width:100%;height:100%;box-sizing:border-box;border:0;margin:0;background:#111;color:#fff;padding:24px;font:16px system-ui";
    const panel = document.createElement("div");
    panel.style.cssText = "max-width:520px;line-height:1.5;margin:10vh auto";
    const title = document.createElement("h2");
    title.textContent = failed ? "Start Wave in safe mode?" : "Start plugins?";
    const text = document.createElement("p");
    text.textContent = failed
      ? "A previous plugin startup did not finish. Safe mode prevents every plugin from running so you can disable or remove it."
      : "Plugins can change Wave and access your data. Start in safe mode if a plugin caused Wave to freeze or stop working.";
    const safe = document.createElement("button");
    safe.textContent = "Start in safe mode";
    const normal = document.createElement("button");
    normal.textContent = "Start plugins";
    for (const button of [safe, normal]) button.style.cssText = "font:inherit;padding:12px;margin:8px 12px 0 0;cursor:pointer";
    const finish = (normalStart: boolean): void => { overlay.close(); overlay.remove(); resolve(normalStart); };
    safe.onclick = () => finish(false);
    normal.onclick = () => finish(true);
    overlay.oncancel = (event) => { event.preventDefault(); finish(false); };
    panel.append(title, text, safe, normal);
    overlay.append(panel);
    document.body.append(overlay);
    try { overlay.showModal(); safe.focus(); }
    catch { overlay.remove(); resolve(false); }
  });
}

async function chooseSafety(): Promise<boolean> {
  if (safetyChoice) return safetyChoice;
  safetyChoice = (async () => {
    let failed: number;
    try {
      failed = await invoke<number>("plugin_startup_mark");
    } catch {
      safeMode = true;
      return false;
    }
    const normal = await safePrompt(failed);
    safeMode = !normal;
    if (!normal) await invoke("plugin_startup_clear").catch(() => {});
    else startupTimer = window.setTimeout(() => { void invoke("plugin_startup_clear").catch(() => {}); }, 15000);
    notify();
    return normal;
  })();
  return safetyChoice;
}

function mime(path: string): string {
  const extension = path.split(".").pop()?.toLowerCase();
  return ({
    js: "text/javascript", css: "text/css", svg: "image/svg+xml", png: "image/png",
    jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif",
    woff: "font/woff", woff2: "font/woff2", json: "application/json", map: "application/json",
  } as Record<string, string>)[extension ?? ""] ?? "application/octet-stream";
}

function assetUrl(pkg: PluginPackage, active: Running, path: string): string {
  if (!safePath(path) || !pkg.files[path]) throw new Error(`Plugin asset not found: ${path}`);
  let url = active.urls.get(path);
  if (!url) {
    let content: BlobPart = pkg.files[path].slice().buffer;
    if (path === pkg.manifest.frontend) {
      const source = decodePluginText(pkg.files[path]);
      content = source.replace(/(\/\/[#@]\s*sourceMappingURL=)(\S+)(?=\s*$)/, (match, prefix: string, reference: string) => {
        try {
          const mapPath = cssPath(path, reference);
          if (mapPath && mapPath !== path && pkg.files[mapPath]) return prefix + assetUrl(pkg, active, mapPath);
        } catch {}
        return match;
      });
    }
    url = URL.createObjectURL(new Blob([content], { type: mime(path) }));
    active.urls.set(path, url);
  }
  return url;
}

function cssPath(base: string, value: string): string | null {
  const input = value.trim().replace(/^["']|["']$/g, "");
  if (/^(?:data:|https?:|blob:|#)/i.test(input)) return null;
  const parts = base.split("/").slice(0, -1);
  for (const part of input.split("/")) {
    if (part === "..") { if (!parts.length) throw new Error("Invalid stylesheet asset path."); parts.pop(); }
    else if (part !== "." && part) parts.push(part);
  }
  return parts.join("/");
}

function makeApi(pkg: PluginPackage, active: Running): PluginApi {
  const id = pkg.manifest.id;
  const profile = activeProfileId();
  function checkLive(): void {
    if (!active.live || activeProfileId() !== profile) throw new Error("The plugin is no longer running.");
  }
  function checkTrack(trackId: string): void {
    checkLive();
    if (!getState().tracksById.has(trackId)) throw new Error("The song is not in the current library.");
  }
  function pending<T>(operation: () => Promise<T>): Promise<T> {
    let promise: Promise<T>;
    try {
      checkLive();
      promise = operation();
    } catch (error) { return Promise.reject(error); }
    active.pending.add(promise);
    void promise.then(() => active.pending.delete(promise), () => active.pending.delete(promise));
    return promise;
  }
  const storage = {
    get: (key: string) => pending(() => invoke<PluginValue | null>("plugin_storage_get", { id, key })),
    set: (key: string, value: PluginValue) => pending(() => invoke<void>("plugin_storage_set", { id, key, value })),
    delete: (key: string) => pending(() => invoke<void>("plugin_storage_delete", { id, key })),
  };
  return {
    id,
    apiVersion: 1,
    supports: (feature) => ["player", "queue", "library", "ui", "backend", "storage", "settings", "settings.onChange", "network", "files"].includes(feature),
    log: (...values) => log(id, "info", ...values),
    player: {
      snapshot: () => { checkLive(); const snapshot = player.snapshot(); return { ...snapshot, order: [...snapshot.order], sourceOrder: [...snapshot.sourceOrder] }; },
      play: () => { checkLive(); player.play(); },
      pause: () => { checkLive(); player.pause(); },
      next: () => { checkLive(); player.next(); },
      previous: () => { checkLive(); player.previous(); },
      seek: (positionMs) => { checkLive(); if (!Number.isFinite(positionMs)) throw new Error("The position is invalid."); player.seek(positionMs); },
      setVolume: (volume) => { checkLive(); if (!Number.isFinite(volume)) throw new Error("The volume is invalid."); setVolume(volume); },
      playTrack: (trackId) => { checkTrack(trackId); playTrackInContext(trackId); },
    },
    queue: {
      append: (trackId) => { checkTrack(trackId); player.appendToQueue(trackId); },
      playNext: (trackId) => { checkTrack(trackId); player.insertAfterCurrent(trackId); },
      remove: (trackId) => { checkLive(); player.removeFromQueue(trackId); },
      replace(trackIds, startId) {
        checkLive();
        if (!Array.isArray(trackIds) || !trackIds.every((trackId) => getState().tracksById.has(trackId)) ||
            (startId !== undefined && !trackIds.includes(startId))) throw new Error("The queue contains an unavailable song.");
        player.setQueue(null, pkg.manifest.name, [...trackIds], startId);
      },
    },
    library: {
      tracks: () => { checkLive(); return structuredClone(getState().tracks); },
      editTrack: (trackId, metadata) => pending(() => { checkTrack(trackId); return editTrack(trackId, structuredClone(metadata)); }),
    },
    ui: {
      notify: (message) => { checkLive(); setNotice(String(message)); },
      registerTrackAction(label, action) {
        checkLive();
        if (!label || typeof action !== "function") throw new Error("The track action is invalid.");
        const item = { id, label, action };
        trackActions.add(item);
        const remove = () => { trackActions.delete(item); };
        active.cleanups.push(remove);
        return remove;
      },
    },
    network: { fetch(url, options) {
      return pending(() => {
        const controller = new AbortController();
        const signal = options?.signal;
        const abort = () => controller.abort();
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
        active.requests.add(controller);
        return fetch(url, { ...options, signal: controller.signal }).finally(() => {
          active.requests.delete(controller);
          signal?.removeEventListener("abort", abort);
        });
      });
    } },
    files: {
      openText: () => pending(async () => {
        const selected = await open({ multiple: false, title: `Open a file for ${pkg.manifest.name}` });
        checkLive();
        return typeof selected === "string" ? invoke<string>("plugin_read_text", { path: selected }) : null;
      }),
      saveText: (suggestedName, text) => pending(async () => {
        if (typeof text !== "string" || new TextEncoder().encode(text).length > 1024 * 1024) {
          throw new Error("The text file is too large.");
        }
        const name = String(suggestedName).replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/, "") || "plugin.txt";
        const path = await save({ title: `Save a file for ${pkg.manifest.name}`, defaultPath: name });
        checkLive();
        if (!path) return false;
        await invoke("plugin_write_text", { path, text });
        return true;
      }),
    },
    backend: { async call(command, payload = null) {
      try { return await pending(() => invoke<PluginValue>("plugin_call", { id, command, payload })); }
      catch (error) { log(id, "error", error); throw error; }
    } },
    storage,
    settings: {
      get: (key) => pending(async () => {
        const values = await plugins.getSettings(id);
        checkLive();
        return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : null;
      }),
      onChange(listener) {
        checkLive();
        if (typeof listener !== "function") throw new Error("The settings listener is invalid.");
        active.settingsListeners.add(listener);
        const off = () => { active.settingsListeners.delete(listener); };
        active.cleanups.push(off);
        return off;
      },
    },
    assets: { url: (path) => { checkLive(); return assetUrl(pkg, active, path); } },
    on(event, listener) {
      checkLive();
      const call = () => { try { listener(); } catch (error) { log(id, "error", error); } };
      let tracks = getState().tracks;
      const off = event === "player" ? player.onChange(call) : subscribeState(() => {
        const next = getState().tracks;
        if (next !== tracks) { tracks = next; call(); }
      });
      active.cleanups.push(off);
      return off;
    },
  };
}

const trackActions = new Set<{ id: string; label: string; action: (tracks: Track[]) => void | Promise<void> }>();

function ensureEvents(): void {
  if (stopEvents.length) return;
  let tracks = getState().tracks;
  stopEvents = [
    player.onChange((snapshot) => { void invoke("plugin_event", { event: "player", payload: snapshot }).catch(() => {}); }),
    subscribeState(() => {
      const next = getState().tracks;
      if (next !== tracks) {
        tracks = next;
        void invoke("plugin_event", { event: "library", payload: null }).catch(() => {});
      }
    }),
  ];
}

async function deactivate(id: string): Promise<void> {
  const active = running.get(id);
  let cleanupError: unknown;
  if (active) {
    for (const request of active.requests) request.abort();
    for (const cleanup of active.cleanups.splice(0).reverse()) {
      try { await cleanup(); } catch (error) { cleanupError ??= error; log(id, "error", error); }
    }
    active.live = false;
    await Promise.allSettled([...active.pending]);
    for (const url of active.urls.values()) URL.revokeObjectURL(url);
    active.urls.clear();
  }
  try { await invoke("plugin_stop", { id }); }
  catch (error) {
    if (active) active.failedStop = true;
    throw error;
  }
  running.delete(id);
  if (cleanupError) throw new Error(`The plugin cleanup failed: ${String(cleanupError)}`);
}

async function activate(pkg: PluginPackage): Promise<void> {
  if (!started || !await chooseSafety()) throw new Error("Plugins are disabled in safe mode.");
  compatible(pkg);
  const id = pkg.manifest.id;
  const existing = running.get(id);
  if (existing?.failedStop) throw new Error("The previous plugin backend has not stopped; restart Wave.");
  if (existing) return;
  const active: Running = {
    cleanups: [], urls: new Map(), failedStop: false, live: true,
    pending: new Set(), requests: new Set(), settingsListeners: new Set(),
  };
  running.set(id, active);
  try {
    if (pkg.manifest.backend) {
      await invoke("plugin_start", {
        id, source: decodePluginText(pkg.files[pkg.manifest.backend]), settings: await plugins.getSettings(id),
      });
    }
    for (const path of pkg.manifest.styles ?? []) {
      let css = decodePluginText(pkg.files[path]);
      css = css.replace(/url\(\s*([^)]+)\s*\)/g, (match, value: string) => {
        const resolved = cssPath(path, value);
        return resolved ? `url("${assetUrl(pkg, active, resolved)}")` : match;
      });
      const style = document.createElement("style");
      style.textContent = css;
      document.head.append(style);
      active.cleanups.push(() => style.remove());
    }
    if (pkg.manifest.frontend) {
      const url = assetUrl(pkg, active, pkg.manifest.frontend);
      const module = await import(/* @vite-ignore */ url) as { activate?: (api: PluginApi) => unknown };
      if (typeof module.activate !== "function") throw new Error("The frontend entry must export activate(api).");
      const cleanup = await module.activate(makeApi(pkg, active));
      if (typeof cleanup === "function") active.cleanups.push(cleanup as () => void | Promise<void>);
    }
    ensureEvents();
    log(id, "info", `Started ${pkg.manifest.name} ${pkg.manifest.version}.`);
  } catch (error) {
    await deactivate(id).catch((cleanupError) => log(id, "error", cleanupError));
    log(id, "error", error);
    throw error;
  }
}

async function install(pkg: PluginPackage, source: "catalogue" | "import", allowUpdate: boolean, profile: string): Promise<void> {
  requireWritable(profile);
  compatible(pkg);
  const id = pkg.manifest.id;
  const before = await readRepo();
  if (before.pendingUpdate) throw new Error("An interrupted plugin update must be recovered first.");
  const old = before.packages.find((item) => item.package.manifest.id === id);
  const wasEnabled = before.profiles[profile]?.find((item) => item.id === id)?.enabled ?? false;
  if (old && !allowUpdate) throw new Error("Confirm the plugin update before replacing it.");
  if (old && old.package.verification === "official" && pkg.verification !== "official") {
    throw new Error("An unverified package cannot replace an official plugin.");
  }
  if (old && compareVersions(pkg.manifest.version, old.package.manifest.version) <= 0) {
    throw new Error("The update must have a newer version.");
  }
  if (!old) {
    await changeRepo((repo) => {
      requireWritable(profile);
      if (repo.pendingUpdate || repo.packages.some((item) => item.package.manifest.id === id)) {
        throw new Error("The installed plugins changed; inspect the package again.");
      }
      repo.packages.push({ package: pkg, source });
      profilePlugin(repo, profile, id);
    });
    notify();
    return;
  }
  const restartOld = wasEnabled && started && !safeMode;
  try {
    const storage = await invoke<Record<string, PluginValue>>("plugin_storage_snapshot", { id });
    const journal = makeUpdateJournal(before, old, pkg, source, profile, storage);
    await changeRepo((repo) => { requireWritable(profile); beginUpdate(repo, journal); }, true);
    if (restartOld) await deactivate(id);
    await changeRepo((repo) => { requireWritable(profile); commitUpdate(repo, journal, { package: pkg, source }); }, true);
    if (restartOld) await activate(pkg);
    await changeRepo((repo) => { requireWritable(profile); finishUpdate(repo, journal); }, true);
  } catch (error) {
    try {
      if ((await readRepo()).pendingUpdate && running.has(id)) await deactivate(id);
      await recoverPendingUpdate();
    } catch (recovery) {
      recoveryError = `Plugin update recovery failed: ${String(recovery)}`;
      started = false;
      safeMode = true;
      notify();
      throw new Error(`${String(error)} ${recoveryError}`);
    }
    if (restartOld && started && !stopping && !safeMode) {
      try { await activate(await inspectStored(old.package)); }
      catch (restartError) {
        throw new Error(`${String(error)} The previous plugin could not restart: ${String(restartError)}`);
      }
    }
    throw error;
  }
  notify();
}

export const plugins: PluginManager = {
  async listInstalled() {
    await loadProfiles();
    const repo = await readRepo();
    const profile = activeProfileId();
    return Promise.all(repo.packages.map(async ({ package: stored, source }): Promise<PluginRecord> => {
      let pkg: PluginPackage;
      let readError: string | undefined;
      try { pkg = await inspectStored(stored); }
      catch (error) {
        readError = String(error);
        pkg = { ...stored, verification: "invalid" };
      }
      const enabled = repo.profiles[profile]?.find((item) => item.id === pkg.manifest.id)?.enabled ?? false;
      const active = running.get(pkg.manifest.id);
      const status = !enabled ? "disabled" : safeMode ? "safe-mode" : active && !active.failedStop ? "running" : "error";
      const errors = (logEntries.get(pkg.manifest.id) ?? []).filter((entry) => entry.level === "error");
      const latest = errors[errors.length - 1];
      return { ...preview(pkg), source, enabled, status, approvalToken: approvalToken(profile, pkg),
        ...(recoveryError ? { error: recoveryError } : readError ? { error: readError }
          : status === "error" && latest ? { error: latest.message } : {}) };
    }));
  },
  async catalogue(refresh = false, cacheOnly = false): Promise<PluginCatalogue> {
    const cached = await get<PluginCatalogueEntry[]>("catalogue", store);
    if (!refresh && cached) return { plugins: cached, cached: true };
    if (cacheOnly) return { plugins: [], cached: false, error: "No saved catalogue is available. Check for updates to try again." };
    try {
      const blob = await download(CATALOGUE_URL, CATALOGUE_LIMIT);
      const data: unknown = JSON.parse(await blob.text());
      if (!data || typeof data !== "object" || !Array.isArray((data as PluginCatalogue).plugins)) throw new Error("The catalogue is invalid.");
      const items = (data as PluginCatalogue).plugins;
      if (items.length > 5000) throw new Error("The catalogue contains too many plugins.");
      for (const item of items) {
        validateManifest(item.manifest);
        if (typeof item.downloadUrl !== "string" || !/^https:\/\//i.test(item.downloadUrl) ||
            typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(item.sha256)) throw new Error("A catalogue entry is invalid.");
      }
      await set("catalogue", items, store);
      return { plugins: items, cached: false };
    } catch (error) {
      if (!cached?.length && CATALOGUE_URL === DEFAULT_CATALOGUE_URL &&
          String(error).includes("HTTP status client error (404 Not Found) for url")) {
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 5000);
        try {
          const response = await fetch(RELEASES_URL, { cache: "no-store", credentials: "omit", signal: controller.signal });
          if (response.ok) {
            const releases: unknown = await response.json();
            if (Array.isArray(releases) && releases.length === 0) {
              return { plugins: [], cached: false, unpublished: true };
            }
          }
        } catch {} finally {
          window.clearTimeout(timer);
        }
      }
      return { plugins: cached ?? [], cached: Boolean(cached), error: `The plugin catalogue is unavailable. ${String(error)}` };
    }
  },
  async inspectPackage(file) { return preview(await inspectImport(file)); },
  async inspectCatalogue(entry) { return preview(await inspectEntry(entry)); },
  async importPackage(file, allowUpdate = false) {
    await loadProfiles();
    const profile = activeProfileId();
    const pkg = await inspectImport(file);
    return queued(() => install(pkg, "import", allowUpdate, profile));
  },
  async installCatalogue(entry, allowUpdate = false) {
    await loadProfiles();
    const profile = activeProfileId();
    const pkg = await inspectEntry(entry);
    return queued(() => install(pkg, "catalogue", allowUpdate, profile));
  },
  async setEnabled(id, enabled, expectedToken) {
    await loadProfiles();
    const requestedProfile = activeProfileId();
    return queued(async () => {
      const profile = activeProfileId();
      if (profile !== requestedProfile) throw new Error("The profile changed; review the plugin again.");
      requireWritable(profile);
      const repo = await readRepo();
      const item = repo.packages.find((candidate) => candidate.package.manifest.id === id);
      if (!item) throw new Error("The plugin is not installed.");
      if (enabled) {
        if (!started || safeMode) throw new Error("Restart Wave normally before enabling plugins.");
        const pkg = await inspectStored(item.package);
        if (!expectedToken || expectedToken !== approvalToken(profile, pkg) || activeProfileId() !== profile) {
          throw new Error("The plugin or profile changed; review it again before enabling.");
        }
        await changeRepo((current) => {
          requireWritable(profile);
          const installed = current.packages.find((candidate) => candidate.package.manifest.id === id);
          if (!installed || installed.package.fingerprint !== pkg.fingerprint || stopping || activeProfileId() !== profile) {
            throw new Error("The plugin or profile changed; review it again before enabling.");
          }
          const state = profilePlugin(current, profile, id);
          state.enabled = true;
          state.approval = expectedToken;
        });
        try { await activate(pkg); }
        catch (error) {
          await changeRepo((current) => {
            const installed = current.packages.find((candidate) => candidate.package.manifest.id === id);
            if (installed?.package.fingerprint === pkg.fingerprint) profilePlugin(current, profile, id).enabled = false;
          });
          throw error;
        }
      } else {
        await deactivate(id);
        await changeRepo((current) => {
          requireWritable(profile);
          profilePlugin(current, profile, id).enabled = false;
        });
      }
      notify();
    });
  },
  async remove(id, removeData) {
    await loadProfiles();
    const profile = activeProfileId();
    return queued(async () => {
      requireWritable(profile);
      await deactivate(id);
      await changeRepo((repo) => {
        requireWritable(profile);
        repo.packages = repo.packages.filter((item) => item.package.manifest.id !== id);
        for (const profile of Object.keys(repo.profiles)) {
          if (removeData) repo.profiles[profile] = repo.profiles[profile].filter((item) => item.id !== id);
          else for (const item of repo.profiles[profile]) if (item.id === id) item.enabled = false;
        }
      });
      if (removeData) await invoke("plugin_storage_remove", { id });
      notify();
    });
  },
  async reload(id) {
    await loadProfiles();
    const profile = activeProfileId();
    return queued(async () => {
      requireWritable(profile);
      const repo = await readRepo();
      const item = repo.packages.find((candidate) => candidate.package.manifest.id === id);
      const state = profilePlugin(repo, profile, id);
      if (!item || !state.enabled) throw new Error("The plugin is not enabled.");
      const pkg = await inspectStored(item.package);
      if (state.approval !== approvalToken(profile, pkg)) throw new Error("The plugin changed; review and enable it again.");
      await deactivate(id);
      await activate(pkg);
      notify();
    });
  },
  async getSettings(id) {
    await loadProfiles();
    const repo = await readRepo();
    const item = repo.packages.find((candidate) => candidate.package.manifest.id === id);
    if (!item) throw new Error("The plugin is not installed.");
    const saved = profilePlugin(repo, activeProfileId(), id).settings;
    return Object.fromEntries((item.package.manifest.settings ?? []).map((setting) => {
      const value = Object.prototype.hasOwnProperty.call(saved, setting.key) ? saved[setting.key] : undefined;
      const expected = setting.type === "text" ? "string" : setting.type;
      return [setting.key, value !== undefined && typeof value === expected && (typeof value !== "number" || Number.isFinite(value))
        ? value : setting.default];
    }));
  },
  async setSetting(id, key, value) {
    await loadProfiles();
    const profile = activeProfileId();
    await queued(async () => {
      let hasBackend = false;
      await changeRepo((repo) => {
        requireWritable(profile);
        const manifest = repo.packages.find((item) => item.package.manifest.id === id)?.package.manifest;
        const setting = manifest?.settings?.find((item) => item.key === key);
        if (!setting || typeof value !== (setting.type === "text" ? "string" : setting.type) ||
            (typeof value === "number" && !Number.isFinite(value))) throw new Error("The plugin setting is invalid.");
        hasBackend = Boolean(manifest?.backend);
        profilePlugin(repo, profile, id).settings = { ...profilePlugin(repo, profile, id).settings, [key]: value };
      });
      const active = running.get(id);
      if (!active?.live || activeProfileId() !== profile) return;
      if (hasBackend) {
        try { await invoke("plugin_setting_change", { id, key, value }); }
        catch (error) { log(id, "error", error); }
      }
      if (!active.live || activeProfileId() !== profile) return;
      for (const listener of active.settingsListeners) {
        try { void Promise.resolve(listener(key, value)).catch((error) => log(id, "error", error)); }
        catch (error) { log(id, "error", error); }
      }
    });
    notify();
  },
  async logs(id) { return [...(logEntries.get(id) ?? [])]; },
  subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
};

export function startPluginSystem(): Promise<void> {
  if ((stopping && hostHeld) || (!started && running.size)) {
    return Promise.reject(new Error("The plugin host has not stopped safely; restart Wave."));
  }
  if (!starting) {
    stopping = false;
    starting = startPluginSystemOnce().finally(() => { starting = null; });
  }
  return starting;
}

async function startPluginSystemOnce(): Promise<void> {
  await loadProfiles();
  if (started || stopping) return;
  try {
    await invoke("plugin_host_acquire");
    hostHeld = true;
    await recoverPendingUpdate();
    recoveryError = null;
    safeMode = false;
  } catch (error) {
    recoveryError = `Plugin recovery could not complete: ${String(error)}`;
    safeMode = true;
    notify();
    throw new Error(recoveryError);
  }
  if (stopping) return;
  started = true;
  const repo = await readRepo();
  const enabled = repo.profiles[activeProfileId()]?.filter((item) => item.enabled) ?? [];
  if (!enabled.length) return;
  if (!await chooseSafety()) return;
  if (stopping) return;
  for (const setting of enabled) {
    const item = repo.packages.find((candidate) => candidate.package.manifest.id === setting.id);
    if (item) {
      try {
        const pkg = await inspectStored(item.package);
        if (setting.approval !== approvalToken(activeProfileId(), pkg)) {
          throw new Error("The plugin or its verification changed. Review and enable it again.");
        }
        await activate(pkg);
      }
      catch (error) { log(setting.id, "error", error); }
    }
  }
  notify();
}

export async function stopPluginSystem(): Promise<void> {
  stopping = true;
  started = false;
  if (starting) await starting.catch(() => {});
  started = false;
  await serial;
  for (const off of stopEvents.splice(0)) off();
  for (const id of [...running.keys()]) await deactivate(id);
  if (hostHeld) {
    await recoverPendingUpdate();
    await invoke("plugin_host_release");
    hostHeld = false;
  }
  if (startupTimer !== undefined) window.clearTimeout(startupTimer);
  await invoke("plugin_startup_clear").catch(() => {});
  startupTimer = undefined;
  safetyChoice = null;
  safeMode = false;
  recoveryError = null;
  notify();
}

export function trackPluginActions(trackIds: string[]): { label: string; action: () => void }[] {
  const tracks = structuredClone(trackIds.map((id) => getState().tracksById.get(id)).filter((track): track is Track => Boolean(track)));
  return [...trackActions].map(({ id, label, action }) => ({
    label,
    action: () => { try { void Promise.resolve(action(tracks)).catch((error) => log(id, "error", error)); } catch (error) { log(id, "error", error); } },
  }));
}
