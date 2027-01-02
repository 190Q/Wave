import type { Track, TrackMetadata } from "../types";
import type { PlayerSnapshot } from "./player";

export type PluginValue = null | boolean | number | string | PluginValue[] | { [key: string]: PluginValue };

export interface PluginSetting {
  key: string;
  label: string;
  description?: string;
  type: "boolean" | "number" | "text";
  default: boolean | number | string;
}

export interface PluginManifest {
  id: string;
  name: string;
  description: string;
  author: string;
  version: string;
  apiVersion: 1;
  minimumWaveVersion?: string;
  frontend?: string;
  backend?: string;
  styles?: string[];
  capabilities?: string[];
  settings?: PluginSetting[];
  homepage?: string;
  documentation?: string;
}

export type PluginVerification = "official" | "unverified" | "invalid";

export interface PluginPreview {
  manifest: PluginManifest;
  verification: PluginVerification;
}

export interface PluginRecord extends PluginPreview {
  source: "catalogue" | "import";
  enabled: boolean;
  status: "disabled" | "running" | "error" | "safe-mode";
  approvalToken: string;
  error?: string;
}

export interface PluginCatalogueEntry {
  manifest: PluginManifest;
  downloadUrl: string;
  sha256: string;
}

export interface PluginCatalogue {
  plugins: PluginCatalogueEntry[];
  cached: boolean;
  unpublished?: boolean;
  error?: string;
}

export interface PluginLog {
  time: number;
  level: "info" | "warn" | "error";
  message: string;
}

export interface PluginApi {
  id: string;
  apiVersion: 1;
  supports(feature: string): boolean;
  log(...values: unknown[]): void;
  player: {
    snapshot(): PlayerSnapshot;
    play(): void;
    pause(): void;
    next(): void;
    previous(): void;
    seek(positionMs: number): void;
    setVolume(volume: number): void;
    playTrack(id: string): void;
  };
  queue: {
    append(id: string): void;
    playNext(id: string): void;
    remove(id: string): void;
    replace(ids: string[], startId?: string): void;
  };
  library: {
    tracks(): Track[];
    editTrack(id: string, metadata: TrackMetadata): Promise<void>;
  };
  ui: {
    notify(message: string): void;
    registerTrackAction(label: string, action: (tracks: Track[]) => void | Promise<void>): () => void;
  };
  network: {
    fetch(url: string, options?: RequestInit): Promise<Response>;
  };
  files: {
    openText(): Promise<string | null>;
    saveText(suggestedName: string, text: string): Promise<boolean>;
  };
  backend: {
    call(command: string, payload?: PluginValue): Promise<PluginValue>;
  };
  storage: {
    get(key: string): Promise<PluginValue | null>;
    set(key: string, value: PluginValue): Promise<void>;
    delete(key: string): Promise<void>;
  };
  settings: {
    get(key: string): Promise<PluginValue | null>;
    onChange(listener: (key: string, value: PluginValue) => void): () => void;
  };
  assets: {
    url(path: string): string;
  };
  on(event: "player" | "library", listener: () => void): () => void;
}

export interface PluginManager {
  listInstalled(): Promise<PluginRecord[]>;
  catalogue(refresh?: boolean, cacheOnly?: boolean): Promise<PluginCatalogue>;
  inspectPackage(file: File): Promise<PluginPreview>;
  inspectCatalogue(entry: PluginCatalogueEntry): Promise<PluginPreview>;
  importPackage(file: File, allowUpdate?: boolean): Promise<void>;
  installCatalogue(entry: PluginCatalogueEntry, allowUpdate?: boolean): Promise<void>;
  setEnabled(id: string, enabled: boolean, expectedToken?: string): Promise<void>;
  remove(id: string, removeData: boolean): Promise<void>;
  reload(id: string): Promise<void>;
  getSafeMode(): Promise<boolean>;
  setSafeMode(enabled: boolean): Promise<void>;
  getSettings(id: string): Promise<Record<string, PluginValue>>;
  setSetting(id: string, key: string, value: PluginValue): Promise<void>;
  logs(id: string): Promise<PluginLog[]>;
  subscribe(listener: () => void): () => void;
}
