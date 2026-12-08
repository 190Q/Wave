import type { AudiobookChapter, Settings, Track } from "../types";
import { mediaTypeOf } from "./analytics";
import { editedTime } from "./song-edit";

export const REWIND_SECONDS_MIN = 1;
export const REWIND_SECONDS_MAX = 300;

export interface PlaybackChapter {
  startMs: number;
  endMs: number;
  title: string;
}

export function playbackChapters(track: Track, chapters: readonly AudiobookChapter[]): PlaybackChapter[] {
  const cuts = track.audioCuts ?? [];
  const mapped = chapters.map((chapter, index) => ({
    startMs: index === 0 ? 0 : editedTime(chapter.startMs, cuts),
    title: chapter.title?.trim() || `Chapter ${index + 1}`,
  }));
  const starts = mapped.filter((chapter, index) =>
    chapter.startMs < track.durationMs && chapter.startMs < (mapped[index + 1]?.startMs ?? Infinity));
  return starts.map((chapter, index) => ({
    ...chapter,
    endMs: starts[index + 1]?.startMs ?? track.durationMs,
  }));
}

export function chapterIndex(chapters: readonly PlaybackChapter[], positionMs: number): number {
  if (!chapters.length) return -1;
  let index = chapters.length - 1;
  while (index > 0 && positionMs < chapters[index].startMs) index -= 1;
  return index;
}

export function audiobookRewindMs(track: Track | undefined, settings: Settings): number {
  if (!track || !settings.audiobookRewindEnabled || mediaTypeOf(track, settings) !== "audiobook") return 0;
  return Math.min(Math.max(settings.audiobookRewindSeconds, REWIND_SECONDS_MIN), REWIND_SECONDS_MAX) * 1000;
}
