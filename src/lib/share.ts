import type { Collection, PendingTrack, Track } from "../types";
import { plural, songCount } from "./format";

export const ANDROID_SHARE_TEXT_LIMIT = 200_000;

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
