import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { uiActive } from "./activity";
import { device, type DeviceKind } from "./device";
import * as ipc from "./ipc";
import { getState, jobRunning, player, usesNativePlayback } from "./state";
import { enableStartupTiming } from "./startup-timing";

export interface DiagnosticStatus {
  active: boolean;
  available: boolean;
  bytes: number;
  limitBytes: number;
  maxDurationSeconds: number;
}

// Scheduling counts exclude existing callbacks, workers and native work; IPC counts cover ipc.ts only.
// Callback executions and direct Tauri or plugin calls are not measured.
export interface DiagnosticReport {
  version: 1;
  elapsedMs: number;
  visibility: "visible" | "hidden";
  focused: boolean;
  platform: DeviceKind;
  ready: boolean;
  playing: boolean;
  libraryOpen: boolean;
  queueOpen: boolean;
  scanning: boolean;
  analysing: boolean;
  importing: boolean;
  transferring: boolean;
  lyricsLoading: boolean;
  equaliserEnabled: boolean;
  uiActive: boolean;
  systemMediaControls: boolean;
  discordPresence: boolean;
  localApiEnabled: boolean;
  backgroundPlayback: boolean;
  nativePlayback: boolean;
  hasTracks: boolean;
  hasQueue: boolean;
  timeoutsScheduled: number;
  intervalsScheduled: number;
  animationFramesScheduled: number;
  ipcCalls: number;
}

export interface DiagnosticView {
  status: DiagnosticStatus | null;
  automaticStop: boolean;
  busy: boolean;
  canRecord: boolean;
}

interface Counters {
  timeoutsScheduled: number;
  intervalsScheduled: number;
  animationFramesScheduled: number;
  ipcCalls: number;
}

interface Recording {
  startedAt: number;
  counters: Counters;
  restore: () => void;
  sending: boolean;
}

let status: DiagnosticStatus | null = null;
let automaticStop = false;
let busy = false;
let stopping = false;
let modeRevision = 0;
let modeActive = false;
let canRecord = false;
let recording: Recording | null = null;
let mounted: Promise<void> | null = null;
const listeners = new Set<() => void>();

export function diagnosticView(): DiagnosticView {
  return { status, automaticStop, busy, canRecord };
}

export function subscribeDiagnostics(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(): void {
  for (const listener of listeners) listener();
}

function monitor(): Recording {
  const counters: Counters = {
    timeoutsScheduled: 0,
    intervalsScheduled: 0,
    animationFramesScheduled: 0,
    ipcCalls: 0,
  };
  const originalTimeout = window.setTimeout;
  const originalInterval = window.setInterval;
  const originalFrame = window.requestAnimationFrame;
  const countedTimeout: typeof window.setTimeout = function (this: Window, ...args) {
    counters.timeoutsScheduled++;
    return originalTimeout.apply(this, args);
  };
  const countedInterval: typeof window.setInterval = function (this: Window, ...args) {
    counters.intervalsScheduled++;
    return originalInterval.apply(this, args);
  };
  const countedFrame: typeof window.requestAnimationFrame = function (this: Window, ...args) {
    counters.animationFramesScheduled++;
    return originalFrame.apply(this, args);
  };
  window.setTimeout = countedTimeout;
  window.setInterval = countedInterval;
  window.requestAnimationFrame = countedFrame;

  const restoreIpc = ipc.countDiagnosticIpc(() => { counters.ipcCalls++; });

  return {
    startedAt: performance.now(),
    counters,
    sending: false,
    restore: () => {
      if (window.setTimeout === countedTimeout) window.setTimeout = originalTimeout;
      if (window.setInterval === countedInterval) window.setInterval = originalInterval;
      if (window.requestAnimationFrame === countedFrame) window.requestAnimationFrame = originalFrame;
      restoreIpc();
    },
  };
}

function setMode(active: boolean): void {
  const wasActive = modeActive;
  modeActive = active;
  if (active && !wasActive) automaticStop = false;
  if (active && canRecord && !recording) {
    recording = monitor();
  } else if (!active && recording) {
    recording.restore();
    recording = null;
  }
  if (!active && wasActive && !stopping) automaticStop = true;
  if (status) status = { ...status, active };
}

function applyStatus(next: DiagnosticStatus): void {
  if (next.active !== modeActive) modeRevision++;
  setMode(next.active);
  status = next;
  if (!next.available && !next.active) automaticStop = false;
  notify();
}

export async function refreshDiagnosticStatus(): Promise<void> {
  if (!isTauri()) return;
  const revision = modeRevision;
  try {
    const next = await ipc.diagnosticStatus();
    if (revision !== modeRevision && next.active !== modeActive) {
      return refreshDiagnosticStatus();
    }
    applyStatus(next);
  } catch {
    // A browser preview or older backend may not support diagnostics.
  }
}

function report(session: Recording): DiagnosticReport {
  const state = getState();
  const playback = player.snapshot();
  return {
    version: 1,
    elapsedMs: Math.round(Math.max(0, performance.now() - session.startedAt)),
    visibility: document.hidden ? "hidden" : "visible",
    focused: document.hasFocus(),
    platform: device(),
    ready: state.ready,
    playing: playback.playing,
    libraryOpen: state.libraryOpen,
    queueOpen: state.queueOpen,
    scanning: state.scanning,
    analysing: state.analysing !== null,
    importing: state.folderImport !== null || jobRunning(state.importing),
    transferring: jobRunning(state.transferProgress),
    lyricsLoading: state.lyricsLoading,
    equaliserEnabled: state.settings.eqEnabled,
    uiActive: uiActive(),
    systemMediaControls: state.settings.systemMediaControls,
    discordPresence: state.settings.discordPresence === true,
    localApiEnabled: state.settings.localApiEnabled === true,
    backgroundPlayback: state.settings.backgroundPlayback ?? true,
    nativePlayback: usesNativePlayback(),
    hasTracks: state.tracks.length > 0,
    hasQueue: playback.order.length > 0,
    ...session.counters,
  };
}

function sample(): void {
  const session = recording;
  if (!session || session.sending) return;
  session.sending = true;
  void ipc.diagnosticFrontend(report(session)).catch(() => {}).finally(() => {
    session.sending = false;
  });
}

export function mountDiagnostics(): Promise<void> {
  if (mounted) return mounted;
  mounted = (async () => {
    if (!isTauri()) {
      enableStartupTiming(false);
      return;
    }
    const subscriptions = await Promise.all([
      listen<boolean>("diagnostics-mode", (event) => {
        if (typeof event.payload !== "boolean") return;
        modeRevision++;
        setMode(event.payload);
        notify();
        void refreshDiagnosticStatus();
      }).then(() => true, () => false),
      listen("diagnostics-sample", sample).then(() => true, () => false),
    ]);
    canRecord = subscriptions.every(Boolean);
    setMode(modeActive);
    notify();
    await refreshDiagnosticStatus();
    enableStartupTiming(status?.active === true);
  })();
  return mounted;
}

export async function changeDiagnostics(action: "start" | "stop" | "delete"): Promise<void> {
  if (busy) return;
  busy = true;
  stopping = action === "stop";
  modeRevision++;
  notify();
  try {
    await mountDiagnostics();
    if (action === "start" && !canRecord) throw new Error("Diagnostic events are unavailable.");
    const revision = modeRevision;
    const next = await (action === "start" ? ipc.diagnosticStart()
      : action === "stop" ? ipc.diagnosticStop()
      : ipc.diagnosticDelete());
    if (revision === modeRevision || next.active === modeActive) applyStatus(next);
    else await refreshDiagnosticStatus();
  } finally {
    stopping = false;
    busy = false;
    notify();
  }
}

export async function exportDiagnostics(): Promise<boolean> {
  if (busy) return false;
  busy = true;
  notify();
  try {
    const path = await ipc.pickDiagnosticExport();
    if (!path) return false;
    await ipc.diagnosticExport(path);
    return true;
  } finally {
    busy = false;
    notify();
  }
}
