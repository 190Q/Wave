import { invoke } from "@tauri-apps/api/core";
import type { PluginManifest, PluginPreview, PluginSetting, PluginVerification } from "./plugin-contract";

const PACKAGE_LIMIT = 64 * 1024 * 1024;
const EXPANDED_LIMIT = 128 * 1024 * 1024;
const FILE_LIMIT = 32 * 1024 * 1024;
const FILE_COUNT_LIMIT = 1000;
const TEXT_LIMIT = 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

export interface PluginPackage extends PluginPreview {
  files: Record<string, Uint8Array>;
  raw: Blob;
  fingerprint: string;
}

export function safePath(path: string): boolean {
  return path.length > 0 && path.length <= 512 && !path.startsWith("/") &&
    !path.includes("\\") && !path.includes("\0") && !/^[a-z]:/i.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function semver(version: string): { core: bigint[]; pre: string[] } | null {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!match) return null;
  const pre = match[4]?.split(".") ?? [];
  if (pre.some((part) => /^\d+$/.test(part) && part.length > 1 && part[0] === "0")) return null;
  return { core: [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])], pre };
}

export function compareVersions(left: string, right: string): number {
  const a = semver(left);
  const b = semver(right);
  if (!a || !b) throw new Error("A plugin version is not valid SemVer.");
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1;
  }
  if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    if (a.pre[i] === undefined) return -1;
    if (b.pre[i] === undefined) return 1;
    if (a.pre[i] === b.pre[i]) continue;
    const an = /^\d+$/.test(a.pre[i]);
    const bn = /^\d+$/.test(b.pre[i]);
    if (an && bn) return BigInt(a.pre[i]) > BigInt(b.pre[i]) ? 1 : -1;
    if (an !== bn) return an ? -1 : 1;
    return a.pre[i] > b.pre[i] ? 1 : -1;
  }
  return 0;
}

function string(value: unknown, max = 1000): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function setting(value: unknown): value is PluginSetting {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  return string(s.key, 100) && string(s.label, 200) &&
    (s.description === undefined || string(s.description)) &&
    (s.type === "boolean" && typeof s.default === "boolean" ||
      s.type === "number" && typeof s.default === "number" && Number.isFinite(s.default) ||
      s.type === "text" && typeof s.default === "string");
}

export function validateManifest(value: unknown, files?: Record<string, Uint8Array>): PluginManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The plugin manifest is invalid.");
  const m = value as Record<string, unknown>;
  if (!string(m.id, 128) || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(m.id) ||
      !string(m.name, 200) || !string(m.description, 4000) || !string(m.author, 200) ||
      !string(m.version, 200) || !semver(m.version) || m.apiVersion !== 1 ||
      (m.minimumWaveVersion !== undefined && (!string(m.minimumWaveVersion, 200) || !semver(m.minimumWaveVersion))) ||
      (m.frontend !== undefined && (!string(m.frontend, 512) || !safePath(m.frontend))) ||
      (m.backend !== undefined && (!string(m.backend, 512) || !safePath(m.backend))) ||
      (m.styles !== undefined && (!Array.isArray(m.styles) || !m.styles.every((v) => string(v, 512) && safePath(v)))) ||
      (m.capabilities !== undefined && (!Array.isArray(m.capabilities) || !m.capabilities.every((v) => string(v, 200)))) ||
      (m.settings !== undefined && (!Array.isArray(m.settings) || !m.settings.every(setting) ||
        new Set(m.settings.map((s: PluginSetting) => s.key)).size !== m.settings.length)) ||
      (m.homepage !== undefined && !string(m.homepage, 2000)) ||
      (m.documentation !== undefined && !string(m.documentation, 2000))) {
    throw new Error("The plugin manifest is invalid or requires an unsupported API version.");
  }
  const manifest = value as PluginManifest;
  if (files && [manifest.frontend, manifest.backend, ...(manifest.styles ?? [])].some((path) => path && !files[path])) {
    throw new Error("A plugin entry or stylesheet is missing from the package.");
  }
  return manifest;
}

async function unzip(blob: Blob, outer: boolean): Promise<Record<string, Uint8Array>> {
  if (!blob.size || blob.size > PACKAGE_LIMIT) throw new Error("The plugin package must be smaller than 64 MiB.");
  const { BlobReader, ZipReader } = await import("@zip.js/zip.js");
  const files: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
  const names = new Set<string>();
  const reader = new ZipReader(new BlobReader(blob), { useWebWorkers: false });
  let count = 0;
  let total = 0;
  try {
    for await (const entry of reader.getEntriesGenerator()) {
      if (++count > FILE_COUNT_LIMIT) throw new Error("The plugin contains too many files.");
      const name = entry.directory ? entry.filename.replace(/\/$/, "") : entry.filename;
      if (!safePath(name) || names.has(name)) throw new Error("The plugin contains an invalid or duplicate path.");
      names.add(name);
      if (entry.directory) continue;
      const limit = outer && name === "payload.waveplugin" ? PACKAGE_LIMIT : FILE_LIMIT;
      if (entry.encrypted || entry.uncompressedSize > limit ||
          (total += entry.uncompressedSize) > EXPANDED_LIMIT) throw new Error("The plugin contains an encrypted or oversized file.");
      const chunks: Uint8Array[] = [];
      let size = 0;
      await entry.getData(new WritableStream<Uint8Array>({
        write(chunk) {
          size += chunk.length;
          if (size > limit || size > entry.uncompressedSize) throw new Error("A plugin file is too large.");
          chunks.push(chunk);
        },
      }), { useWebWorkers: false, checkCrc32: true });
      if (size !== entry.uncompressedSize) throw new Error("A plugin file has an invalid size.");
      const data = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
      files[name] = data;
    }
    if (outer && (files["payload.waveplugin"] || files["signature.json"]) && names.size !== 2) {
      throw new Error("The signed package must contain only its payload and signature.");
    }
    return files;
  } finally {
    await reader.close();
  }
}

function parseJson(bytes: Uint8Array | undefined): unknown {
  if (!bytes || bytes.length > TEXT_LIMIT) throw new Error("The plugin metadata is missing or too large.");
  try { return JSON.parse(decoder.decode(bytes)) as unknown; }
  catch { throw new Error("The plugin metadata is not valid UTF-8 JSON."); }
}

function unwrapPluginFolder(files: Record<string, Uint8Array>): Record<string, Uint8Array> {
  if (files["manifest.json"]) return files;
  const paths = Object.keys(files);
  const slash = paths[0]?.indexOf("/") ?? -1;
  if (slash < 1) return files;
  const prefix = paths[0].slice(0, slash + 1);
  if (!files[`${prefix}manifest.json`] || paths.some((path) => !path.startsWith(prefix))) return files;
  const unwrapped: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
  for (const path of paths) unwrapped[path.slice(prefix.length)] = files[path];
  return unwrapped;
}

export async function readPluginPackage(blob: Blob): Promise<PluginPackage> {
  if (!blob.size || blob.size > PACKAGE_LIMIT) throw new Error("The plugin package must be smaller than 64 MiB.");
  const fingerprint = await sha256(blob);
  let files = await unzip(blob, true);
  let verification: PluginVerification = "unverified";
  if (files["payload.waveplugin"] || files["signature.json"]) {
    if (Object.keys(files).length !== 2 || !files["payload.waveplugin"] || !files["signature.json"]) {
      throw new Error("The signed package must contain only its payload and signature.");
    }
    const signature = parseJson(files["signature.json"]);
    if (!signature || typeof signature !== "object" || Array.isArray(signature)) throw new Error("The plugin signature is invalid.");
    const s = signature as Record<string, unknown>;
    if (s.version !== 1 || !string(s.keyId, 200) || !string(s.signature, 1000)) throw new Error("The plugin signature is invalid.");
    const payload = files["payload.waveplugin"];
    try {
      verification = await invoke<boolean>("verify_plugin_signature", {
        payload: Array.from(payload), keyId: s.keyId, signature: s.signature,
      }) ? "official" : "invalid";
    } catch {
      verification = "invalid";
    }
    files = await unzip(new Blob([payload.slice().buffer]), false);
  }
  files = unwrapPluginFolder(files);
  const manifest = validateManifest(parseJson(files["manifest.json"]), files);
  return { manifest, verification, files, raw: blob, fingerprint };
}

export function decodePluginText(bytes: Uint8Array): string {
  try { return decoder.decode(bytes); }
  catch { throw new Error("A plugin entry is not valid UTF-8."); }
}

export async function sha256(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
