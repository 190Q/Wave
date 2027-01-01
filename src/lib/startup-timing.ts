import * as ipc from "./ipc";

type StartupStage =
  | "frontend_loaded"
  | "ui_mounted"
  | "settings_loaded"
  | "shell_frame"
  | "player_ready"
  | "artwork_finished"
  | "scan_started"
  | "scan_finished";

export interface StartupMark {
  stage: StartupStage;
  elapsedMs: number;
  timeOriginMs: number;
}

let enabled: boolean | undefined;
let pending: StartupMark[] = [];

function send(mark: StartupMark): void {
  void ipc.diagnosticStartup(mark).catch(() => {});
}

export function startupMark(stage: StartupStage): void {
  if (enabled === false) return;
  const mark = { stage, elapsedMs: performance.now(), timeOriginMs: performance.timeOrigin };
  if (enabled) send(mark);
  else pending.push(mark);
}

export function enableStartupTiming(active: boolean): void {
  enabled = active;
  if (active) pending.forEach(send);
  pending = [];
}
