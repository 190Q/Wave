import type {
  Collection,
  CollectionFilter,
  CollectionSort,
  Playlist,
  SearchAlgorithm,
  Settings,
  Track,
} from "../types";
import { mediaTypeOf } from "./audiobook-identification";
import { songCount } from "./format";
import { scoreItems, type FieldsOf } from "./search";

const FEATURE_SPLIT = /\s+(?:feat\.?|ft\.?|featuring|with|vs\.?)\s+/i;
const LIST_SPLIT = /\s*(?:&|;|,|\band\b)\s*/i;

export const COLLECTION_FILTERS: CollectionFilter[] = ["all", "playlists", "artists", "albums", "genres"];

type MetadataCollectionKind = "artist" | "album" | "genre";
const visibleCache = new WeakMap<Collection[], Collection[]>();

export function isCollectionVisible(collection: Collection, showAutomaticCollections: boolean): boolean {
  return showAutomaticCollections || !["artist", "album", "genre"].includes(collection.kind);
}

export function visibleCollections(collections: Collection[], showAutomaticCollections: boolean): Collection[] {
  if (showAutomaticCollections) return collections;
  let visible = visibleCache.get(collections);
  if (!visible) {
    visible = collections.filter((collection) => isCollectionVisible(collection, false));
    visibleCache.set(collections, visible);
  }
  return visible;
}

export function audiobookCollectionId(trackId: string): string {
  return `audiobook:${trackId}`;
}

export function buildCollections(tracks: Track[], playlists: Playlist[], likes: Set<string>, settings?: Settings): Collection[] {
  const collections: Collection[] = [];
  const heldIds = new Set(tracks.map((track) => track.id));

  const songTracks = tracks.filter((track) => mediaTypeOf(track, settings) !== "audiobook");
  const allIds = songTracks.map((track) => track.id);
  collections.push({
    id: "all",
    kind: "all",
    name: "All songs",
    subtitle: songCount(allIds.length),
    trackIds: allIds,
    entries: allIds,
  });

  const likedIds = tracks.filter((track) => likes.has(track.id)).map((track) => track.id);
  collections.push({
    id: "liked",
    kind: "liked",
    name: "Liked Songs",
    subtitle: `Playlist, ${songCount(likedIds.length)}`,
    trackIds: likedIds,
    entries: likedIds,
  });

  for (const playlist of playlists) {
    const ids = playlist.trackIds.filter((id) => heldIds.has(id));

    if (playlist.kind === "generated") {
      const entries = generatedEntries(playlist, heldIds);
      collections.push({
        id: playlist.id,
        kind: "generated",
        name: playlist.name,
        subtitle: generatedSubtitle(entries, heldIds),
        trackIds: ids,
        entries,
      });
      continue;
    }

    const entries = generatedEntries(playlist, heldIds);
    collections.push({
      id: playlist.id,
      kind: "playlist",
      name: playlist.name,
      subtitle: `Playlist, ${songCount(entries.length)}`,
      trackIds: ids,
      entries,
    });
  }

  if (settings?.audiobookChapters) {
    for (const track of tracks) {
      if (mediaTypeOf(track, settings) !== "audiobook") continue;
      collections.push({
        id: audiobookCollectionId(track.id),
        kind: "audiobook",
        name: track.title,
        subtitle: "Audiobook",
        trackIds: [track.id],
        entries: [track.id],
      });
    }
  }

  const automaticTracks = settings?.audiobooksInAutomaticCollections
    ? tracks
    : songTracks;

  for (const [, group] of groupByArtist(automaticTracks)) {
    const ids = group.tracks.map((track) => track.id);
    collections.push({
      id: collectionId("artist", group.name),
      kind: "artist",
      name: group.name,
      subtitle: `Artist, ${songCount(group.tracks.length)}`,
      trackIds: ids,
      entries: ids,
    });
  }
  addUnknownCollection(collections, automaticTracks, "artist");

  const byAlbum = groupBy(automaticTracks, (track) => track.album);
  for (const [album, grouped] of byAlbum) {
    const ids = grouped.map((track) => track.id);
    collections.push({
      id: collectionId("album", album),
      kind: "album",
      name: album,
      subtitle: `Album, ${songCount(grouped.length)}`,
      trackIds: ids,
      entries: ids,
    });
  }
  addUnknownCollection(collections, automaticTracks, "album");

  for (const [genre, grouped] of groupBy(automaticTracks, (track) => track.genre)) {
    const ids = grouped.map((track) => track.id);
    collections.push({
      id: collectionId("genre", genre),
      kind: "genre",
      name: genre,
      subtitle: `Genre, ${songCount(grouped.length)}`,
      trackIds: ids,
      entries: ids,
    });
  }
  addUnknownCollection(collections, automaticTracks, "genre");

  return collections;
}

function addUnknownCollection(
  collections: Collection[],
  tracks: Track[],
  kind: MetadataCollectionKind,
): void {
  const ids = tracks.filter((track) => !track[kind]?.trim()).map((track) => track.id);
  if (ids.length === 0) {
    return;
  }

  collections.push({
    id: collectionId(kind, ""),
    kind,
    name: `Unknown ${kind}`,
    subtitle: `${kind[0].toUpperCase()}${kind.slice(1)}, ${songCount(ids.length)}`,
    trackIds: ids,
    entries: ids,
  });
}

export function isUnknownCollection(collection: Collection): boolean {
  return (
    (collection.kind === "artist" || collection.kind === "album" || collection.kind === "genre") &&
    collection.id === collectionId(collection.kind, "")
  );
}

export function playlistGenres(collections: Collection[]): string[] {
  return collections
    .filter((collection) => collection.kind === "genre" && !isUnknownCollection(collection))
    .map((collection) => collection.name);
}

/** A generated playlist's entries, keeping the ones the library or the pending list still holds. */
function generatedEntries(playlist: Playlist, heldIds: Set<string>): string[] {
  const pendingIds = new Set((playlist.pending ?? []).map((entry) => entry.id));
  return (playlist.entries ?? playlist.trackIds).filter(
    (id) => heldIds.has(id) || pendingIds.has(id),
  );
}

/** `Generated, 50 songs, 47 to download`. */
function generatedSubtitle(entries: string[], heldIds: Set<string>): string {
  const parts = ["Generated", songCount(entries.length)];
  const toDownload = entries.filter((id) => !heldIds.has(id)).length;
  if (toDownload > 0) {
    parts.push(`${toDownload} to download`);
  }
  return parts.join(", ");
}

/** Sorts an album the way the disc would have played. */
export function sortAlbumTracks(trackIds: string[], tracksById: Map<string, Track>): string[] {
  return [...trackIds].sort((left, right) => {
    const a = tracksById.get(left);
    const b = tracksById.get(right);
    if (!a || !b) {
      return 0;
    }
    return (
      (a.discNo ?? 0) - (b.discNo ?? 0) ||
      (a.trackNo ?? 0) - (b.trackNo ?? 0) ||
      a.title.localeCompare(b.title)
    );
  });
}

const collectionFields: FieldsOf<Collection> = (collection) => [collection.name];

/** What the orders that look past a collection's name have to read. */
export interface CollectionOrdering {
  /** Track id -> the song, for the order by when it was filed. */
  tracksById: ReadonlyMap<string, Track>;
  /** Track id -> how often it was streamed, for the order by plays. */
  plays: ReadonlyMap<string, number>;
}

export function filterCollections(
  collections: Collection[],
  filter: CollectionFilter,
  query: string,
  sort: CollectionSort,
  algorithm: SearchAlgorithm = "substring",
  ordering: CollectionOrdering = { tracksById: new Map(), plays: new Map() },
): Collection[] {
  const candidates = collections.filter((collection) => matchesFilter(collection, filter));
  const order = collectionOrder(sort, candidates, ordering);

  // Relevance outranks the chosen order, but the pinned rows still come first.
  return scoreItems(candidates, query, algorithm, collectionFields, collections)
    .sort(
      (a, b) =>
        Number(isPinned(b.item)) - Number(isPinned(a.item)) ||
        b.score - a.score ||
        order(a.item, b.item),
    )
    .map((entry) => entry.item);
}

/**
 * The comparator for the chosen order. What each collection is ranked by is
 * worked out once, up front, because a collection can hold hundreds of songs.
 */
function collectionOrder(
  sort: CollectionSort,
  collections: Collection[],
  ordering: CollectionOrdering,
): (a: Collection, b: Collection) => number {
  const byName = (a: Collection, b: Collection): number => a.name.localeCompare(b.name);

  switch (sort) {
    case "size":
      return (a, b) => b.entries.length - a.entries.length || byName(a, b);
    case "plays":
    case "recent": {
      const rank = new Map<string, number>();
      for (const collection of collections) {
        rank.set(
          collection.id,
          sort === "plays"
            ? totalPlays(collection, ordering.plays)
            : newestAdded(collection, ordering.tracksById),
        );
      }
      return (a, b) => (rank.get(b.id) ?? 0) - (rank.get(a.id) ?? 0) || byName(a, b);
    }
    default:
      return byName;
  }
}

/** The streams a collection's songs have between them. */
function totalPlays(collection: Collection, plays: ReadonlyMap<string, number>): number {
  let total = 0;
  for (const id of collection.entries) {
    total += plays.get(id) ?? 0;
  }
  return total;
}

/** When the newest song in a collection was filed into the library. */
function newestAdded(collection: Collection, tracksById: ReadonlyMap<string, Track>): number {
  let newest = 0;
  for (const id of collection.entries) {
    newest = Math.max(newest, tracksById.get(id)?.addedAt ?? 0);
  }
  return newest;
}

export function isPinned(collection: Collection): boolean {
  return collection.kind === "all" || collection.kind === "liked";
}

export function findCollection(collections: Collection[], id: string): Collection | undefined {
  return collections.find((collection) => collection.id === id);
}

function matchesFilter(collection: Collection, filter: CollectionFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "playlists":
      return collection.kind === "playlist" || collection.kind === "generated";
    case "artists":
      return collection.kind === "artist";
    case "albums":
      return collection.kind === "album";
    case "genres":
      return collection.kind === "genre";
  }
}

function collectionId(kind: string, name: string): string {
  return `${kind}:${name.toLowerCase()}`;
}

interface ArtistGroup {
  name: string;
  tracks: Track[];
}

function featuredNames(artist: string): string[] {
  return artist
    .split(FEATURE_SPLIT)
    .map((part) => part.trim())
    .filter(Boolean);
}

function nameCandidates(name: string): string[] {
  return name
    .split(LIST_SPLIT)
    .map((part) => part.trim())
    .filter(Boolean);
}

function resolveArtist(name: string, known: Set<string>, guest: boolean): string[] {
  const candidates = nameCandidates(name);
  if (candidates.length < 2) {
    return [name];
  }
  if (guest || candidates.some((candidate) => known.has(candidate.toLowerCase()))) {
    return candidates;
  }
  return [name];
}

function groupByArtist(tracks: Track[]): Map<string, ArtistGroup> {
  const credits = tracks.map((track) => ({
    track,
    names: featuredNames(track.artist ?? ""),
  }));

  const spellings = new Map<string, Set<string>>();
  const known = new Set<string>();
  for (const credit of credits) {
    for (const name of credit.names) {
      const candidates = nameCandidates(name);
      if (candidates.length < 2) {
        known.add(name.toLowerCase());
      }
      const spelling = candidates
        .map((candidate) => candidate.toLowerCase())
        .sort()
        .join("\u0000");
      for (const candidate of candidates) {
        const key = candidate.toLowerCase();
        const seen = spellings.get(key) ?? new Set<string>();
        seen.add(spelling);
        spellings.set(key, seen);
      }
    }
  }
  for (const [name, seen] of spellings) {
    if (seen.size > 1) {
      known.add(name);
    }
  }

  const groups = new Map<string, ArtistGroup>();
  for (const credit of credits) {
    const credited = new Map<string, string>();
    credit.names.forEach((name, position) => {
      for (const artist of resolveArtist(name, known, position > 0)) {
        credited.set(artist.toLowerCase(), artist);
      }
    });

    for (const artist of credited.values()) {
      const key = artist.toLowerCase();
      const group = groups.get(key);
      if (group) {
        group.tracks.push(credit.track);
      } else {
        groups.set(key, { name: artist, tracks: [credit.track] });
      }
    }
  }

  return new Map([...groups.entries()].sort(([, a], [, b]) => a.name.localeCompare(b.name)));
}

function groupBy(tracks: Track[], key: (track: Track) => string | null): Map<string, Track[]> {
  const groups = new Map<string, Track[]>();
  for (const track of tracks) {
    const value = key(track)?.trim();
    if (!value) {
      continue;
    }
    const existing = groups.get(value);
    if (existing) {
      existing.push(track);
    } else {
      groups.set(value, [track]);
    }
  }
  return new Map([...groups.entries()].sort(([a], [b]) => a.localeCompare(b)));
}
