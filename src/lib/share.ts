import type { Collection, PendingTrack, Track } from "../types";
import { formatDuration, plural, songCount } from "./format";

export const ANDROID_SHARE_TEXT_LIMIT = 200_000;

export function trackYoutubeLink(track: Track): string | null {
  const id = track.youtubeId;
  return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
}

export function trackText(track: Track): string {
  const fields: [string, string | number | null | undefined][] = [
    ["Title", track.title],
    ["Artist", track.artist],
    ["Album", track.album],
    ["Album artist", track.albumArtist],
    ["Year", track.year],
    ["Genre", track.genre],
    ["Track", track.trackNo],
    ["Disc", track.discNo],
    ["Duration", track.durationMs > 0 ? formatDuration(track.durationMs) : null],
    ["YouTube", trackYoutubeLink(track)],
  ];
  return fields
    .filter(([, value]) => value !== null && value !== undefined && String(value).trim() !== "")
    .map(([label, value]) => `${label}: ${clean(String(value))}`)
    .join("\n");
}

export function collectionText(
  collection: Collection,
  tracks: ReadonlyMap<string, Track>,
  pending: ReadonlyMap<string, PendingTrack>,
): string {
  const lines = collection.entries.map((id, index) => {
    const track = tracks.get(id);
    const waiting = pending.get(id);
    if (!track && !waiting) {
      throw new Error("A song is no longer available. Reopen the collection and try again.");
    }
    const title = clean(track?.title ?? waiting?.title ?? "");
    const artist = clean(track?.artist ?? waiting?.artists?.join(", ") ?? "");
    return `${index + 1}. ${artist ? `${artist} - ` : ""}${title}`;
  });
  const count = collection.kind === "audiobook"
    ? plural(lines.length, "audiobook")
    : songCount(lines.length);
  return [clean(collection.name), count, "", ...lines].join("\n");
}

function clean(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}
