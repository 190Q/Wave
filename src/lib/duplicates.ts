import type { Track } from "../types";

export interface DuplicateGroup {
  key: string;
  title: string;
  artist: string;
  tracks: Track[];
  latestId: string;
  oldestId: string;
}

/** Copies left behind by a bulk latest/oldest choice or manual keepers. */
export function duplicateRemovalIds(
  groups: readonly DuplicateGroup[],
  mode: DuplicateKeepMode,
  manualKeepers: ReadonlyMap<string, string>,
): string[] {
  return groups.flatMap((group) => {
    const manual = manualKeepers.get(group.key);
    const keeper = mode === "oldest"
      ? group.oldestId
      : mode === "manual" && manual && group.tracks.some((track) => track.id === manual)
        ? manual
        : group.latestId;
    return group.tracks.filter((track) => track.id !== keeper).map((track) => track.id);
  });
}

export interface DuplicateDifference {
  label: string;
  values: string[];
}

export type DuplicateKeepMode = "latest" | "oldest" | "manual";

const DIFFERENCE_FIELDS: {
  label: string;
  value: (track: Track) => string;
}[] = [
  { label: "Length", value: (track) => String(track.durationMs) },
  { label: "Album", value: (track) => normalise(track.album ?? "") || "Unknown" },
  { label: "Year", value: (track) => String(track.year ?? "Unknown") },
  { label: "Genre", value: (track) => normalise(track.genre ?? "") || "Unknown" },
  { label: "Track number", value: (track) => String(track.trackNo ?? "Unknown") },
  { label: "Disc number", value: (track) => String(track.discNo ?? "Unknown") },
  {
    label: "Format",
    value: (track) => normalise(`${track.codec} ${track.audioExtension ?? ""}`) || "Unknown",
  },
  { label: "Bitrate", value: (track) => String(track.bitrate ?? "Unknown") },
  { label: "Sample rate", value: (track) => String(track.sampleRate ?? "Unknown") },
];

/** Groups exact title-and-artist matches, folding case, accents and punctuation. */
export function findDuplicateGroups(tracks: readonly Track[]): DuplicateGroup[] {
  const grouped = new Map<string, Track[]>();

  for (const track of tracks) {
    const title = normalise(track.title);
    const artist = normalise(track.artist ?? "");
    if (!title || !artist) continue;

    const key = `${title}\u0000${artist}`;
    const group = grouped.get(key);
    if (group) group.push(track);
    else grouped.set(key, [track]);
  }

  return [...grouped.entries()]
    .filter(([, group]) => group.length > 1)
    .map(([key, group]) => {
      const ordered = [...group].sort((left, right) =>
        addedAt(left) - addedAt(right) || left.id.localeCompare(right.id),
      );
      return {
        key,
        title: group[0].title.trim(),
        artist: group[0].artist?.trim() ?? "",
        tracks: ordered,
        oldestId: ordered[0].id,
        latestId: ordered[ordered.length - 1].id,
      };
    })
    .sort((left, right) =>
      normalise(left.title).localeCompare(normalise(right.title)) ||
      normalise(left.artist).localeCompare(normalise(right.artist)),
    );
}

/** The fields whose values differ across copies, in a stable display order. */
export function duplicateDifferences(group: DuplicateGroup): DuplicateDifference[] {
  return DIFFERENCE_FIELDS.flatMap(({ label, value }) => {
    const values = group.tracks.map(value);
    return new Set(values).size > 1 ? [{ label, values }] : [];
  });
}

function addedAt(track: Track): number {
  return Number.isFinite(track.addedAt) ? track.addedAt : 0;
}

function normalise(value: string): string {
  return value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]/gu, "");
}
