import type { Settings, Track } from "../types";
import { mediaTypeOf } from "./analytics";

export const REWIND_SECONDS_MIN = 1;
export const REWIND_SECONDS_MAX = 300;

export function audiobookRewindMs(track: Track | undefined, settings: Settings): number {
  if (!track || !settings.audiobookRewindEnabled || mediaTypeOf(track, settings) !== "audiobook") return 0;
  return Math.min(Math.max(settings.audiobookRewindSeconds, REWIND_SECONDS_MIN), REWIND_SECONDS_MAX) * 1000;
}
