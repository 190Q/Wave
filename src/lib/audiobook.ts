import type { Settings, Track } from "../types";
import { mediaTypeOf } from "./analytics";

export const REWIND_SECONDS_MIN = 1;
export const REWIND_SECONDS_MAX = 300;
export const REWIND_MINUTES_MIN = 1;
export const REWIND_MINUTES_MAX = 1440;

export function audiobookRewindMs(track: Track | undefined, durationMs: number, settings: Settings): number {
  if (!track || !settings.audiobookRewindEnabled || mediaTypeOf(track) !== "audiobook") return 0;
  if (settings.audiobookRewindLongOnly && durationMs <= settings.audiobookRewindMinMinutes * 60_000) return 0;
  return Math.min(Math.max(settings.audiobookRewindSeconds, REWIND_SECONDS_MIN), REWIND_SECONDS_MAX) * 1000;
}
