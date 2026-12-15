import { createStore, get, set } from "idb-keyval";
import type { FontChoice } from "../types";
import { getState, subscribe } from "./state";
import { activeProfileId, loadProfiles, profileStorageKey } from "./profiles";

export const FONT_OPTIONS: { value: Exclude<FontChoice, "custom">; label: string; description: string; family: string }[] = [
  { value: "alte-haas", label: "Alte Haas Grotesk", description: "Wave's original typeface.", family: '"Alte Haas Grotesk"' },
  { value: "inter", label: "Inter", description: "A clear, balanced interface font.", family: '"Inter Variable"' },
  { value: "manrope", label: "Manrope", description: "A rounded, modern sans serif.", family: '"Manrope Variable"' },
  { value: "source-sans", label: "Source Sans 3", description: "An approachable font made for reading on screen.", family: '"Source Sans 3 Variable"' },
];

const FONT_LIMIT = 20 * 1024 * 1024;
const ARCHIVE_LIMIT = 100 * 1024 * 1024;
const ENTRY_LIMIT = 2000;
const CUSTOM_FAMILY = "Wave Custom";
const store = createStore("wave-fonts", "fonts");
const listeners = new Set<() => void>();

interface StoredFont {
  name: string;
  data: ArrayBuffer;
}

export interface FontCandidate {
  name: string;
  read: () => Promise<ArrayBuffer>;
}

let customName: string | null = null;
let customFace: FontFace | null = null;
let generation = 0;
let appliedFamily = "";

export function importedFontName(): string | null {
  return customName;
}

export function subscribeFonts(listener: () => void): void {
  listeners.add(listener);
}

function notify(): void {
  for (const listener of listeners) listener();
}

function applyFont(): void {
  const selected = getState().settings.font;
  const family = selected === "custom" && customFace
    ? `"${CUSTOM_FAMILY}"`
    : FONT_OPTIONS.find((option) => option.value === selected)?.family ?? FONT_OPTIONS[0].family;
  if (family === appliedFamily) return;
  appliedFamily = family;
  document.documentElement.style.setProperty("--font-sans", `${family}, "Segoe UI", system-ui, sans-serif`);
}

async function loadFace(data: ArrayBuffer): Promise<FontFace> {
  if (data.byteLength === 0 || data.byteLength > FONT_LIMIT) {
    throw new Error("Choose a font file smaller than 20 MB.");
  }
  try {
    return await new FontFace(CUSTOM_FAMILY, data).load();
  } catch {
    throw new Error("This file is not a valid font supported by your device.");
  }
}

function installFace(name: string, face: FontFace): void {
  if (customFace) document.fonts.delete(customFace);
  document.fonts.add(face);
  customFace = face;
  customName = name;
  applyFont();
  notify();
}

export function mountFonts(): void {
  subscribe(applyFont);
  applyFont();
  const current = generation;
  void loadProfiles().then(() => get<StoredFont>(profileStorageKey("custom", activeProfileId()), store)).then(async (saved) => {
    if (!saved || typeof saved.name !== "string" || !(saved.data instanceof ArrayBuffer)) return;
    const face = await loadFace(saved.data);
    if (generation === current) installFace(saved.name, face);
  }).catch(() => {});
}

export async function importFont(candidate: FontCandidate): Promise<void> {
  const data = await candidate.read();
  const face = await loadFace(data);
  try {
    await set(profileStorageKey("custom", activeProfileId()), { name: candidate.name, data } satisfies StoredFont, store);
  } catch {
    throw new Error("Could not save the font on this device.");
  }
  generation += 1;
  installFace(candidate.name, face);
}

function isFont(name: string): boolean {
  return /\.(ttf|otf|woff|woff2)$/i.test(name);
}

export async function fontCandidates(file: File): Promise<FontCandidate[]> {
  if (isFont(file.name)) {
    if (file.size === 0 || file.size > FONT_LIMIT) throw new Error("Choose a font file smaller than 20 MB.");
    return [{ name: file.name, read: () => file.arrayBuffer() }];
  }
  if (!/\.zip$/i.test(file.name)) {
    throw new Error("Choose a TTF, OTF, WOFF, WOFF2 or ZIP file.");
  }
  if (file.size === 0 || file.size > ARCHIVE_LIMIT) throw new Error("Choose a ZIP file smaller than 100 MB.");

  const { BlobReader, ZipReader } = await import("@zip.js/zip.js");
  const reader = new ZipReader(new BlobReader(file), { useWebWorkers: false });
  const candidates: FontCandidate[] = [];
  try {
    let count = 0;
    for await (const entry of reader.getEntriesGenerator()) {
      if (++count > ENTRY_LIMIT) throw new Error("This ZIP contains too many files.");
      if (entry.directory || !isFont(entry.filename) || entry.filename.startsWith("__MACOSX/")) continue;
      candidates.push({
        name: entry.filename,
        read: async () => {
          if (entry.encrypted) throw new Error("Password-protected fonts cannot be imported.");
          if (entry.uncompressedSize === 0 || entry.uncompressedSize > FONT_LIMIT) {
            throw new Error("Choose a font file smaller than 20 MB.");
          }
          const chunks: Uint8Array[] = [];
          let size = 0;
          try {
            await entry.getData(new WritableStream<Uint8Array>({
              write(chunk) {
                size += chunk.byteLength;
                if (size > FONT_LIMIT) throw new Error("Choose a font file smaller than 20 MB.");
                chunks.push(chunk);
              },
            }), { useWebWorkers: false, checkCrc32: true });
          } catch {
            throw new Error("Could not read this font from the ZIP file.");
          }
          const data = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) {
            data.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return data.buffer;
        },
      });
    }
  } catch (error) {
    if (error instanceof Error && error.message === "This ZIP contains too many files.") throw error;
    throw new Error("This ZIP file could not be read.");
  } finally {
    await reader.close();
  }
  if (candidates.length === 0) throw new Error("This ZIP does not contain a supported font file.");
  return candidates;
}
