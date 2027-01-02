import { cardGradient, colourFromId, darken } from "../lib/colour";
import { isUnknownCollection } from "../lib/collections";
import { isAndroidPlatform } from "../lib/device";
import { escapeHtml } from "../lib/format";
import { artworkUrlFor, colourFor, type ArtworkTier } from "../lib/state";
import type { Collection, PendingTrack, Track } from "../types";

export function coverStyle(track: Track, tier: ArtworkTier = "background", reveal = true): string {
  const colour = colourFor(track);
  const url = reveal ? artworkUrlFor(track, tier) : null;
  if (!url) {
    return `background-color: ${colour}; background-image: ${cardGradient(colour)};`;
  }
  return `background-color: ${colour}; background-image: linear-gradient(180deg, rgb(0 0 0 / 0.08) 40%, rgb(0 0 0 / 0.62) 100%), ${cssUrl(url)};`;
}

export function plainCoverStyle(track: Track, tier: ArtworkTier = "background"): string {
  const colour = colourFor(track);
  const url = artworkUrlFor(track, tier);
  if (!url) {
    return `background-color: ${colour}; background-image: ${cardGradient(colour)};`;
  }
  return `background-color: ${colour}; background-image: ${cssUrl(url)};`;
}

export function loadingCoverStyle(track: Track): string {
  const colour = darken(colourFor(track), 0.5);
  return `background-color: ${colour}; background-image: ${cardGradient(colour)};`;
}

export function collectionCoverHtml(
  collection: Collection,
  tracksById: Map<string, Track>,
  tier: ArtworkTier = "background",
  pendingById?: Map<string, PendingTrack>,
): string {
  const ids = collection.kind === "album" && !isUnknownCollection(collection)
    ? collection.trackIds.slice(0, 1)
    : collection.kind === "playlist" || collection.kind === "generated"
      ? collection.entries
      : collection.trackIds;
  return mosaicHtml(ids, tracksById, tier, pendingById);
}

export function mosaicHtml(
  trackIds: string[],
  tracksById: Map<string, Track>,
  tier: ArtworkTier = "background",
  pendingById?: Map<string, PendingTrack>,
): string {
  const { tracks, marker, multiple } = mosaicTracks(trackIds, tracksById, pendingById);
  return buildMosaic(tracks, marker, isAndroidPlatform || multiple
    ? (track) => {
        const colour = colourFor(track);
        return `background-color: ${colour}; background-image: ${cardGradient(colour)};`;
      }
    : (track) => plainCoverStyle(track, tier));
}

export function resultCoverHtml(
  collection: Collection,
  tracksById: Map<string, Track>,
  pendingById?: Map<string, PendingTrack>,
): string {
  const ids = collection.kind === "album" && !isUnknownCollection(collection)
    ? collection.trackIds.slice(0, 1)
    : collection.kind === "playlist" || collection.kind === "generated"
      ? collection.entries
      : collection.trackIds;
  const { tracks, marker } = mosaicTracks(ids, tracksById, pendingById);
  return buildMosaic(tracks, marker, colourCoverStyle);
}

function mosaicTracks(
  trackIds: string[],
  tracksById: Map<string, Track>,
  pendingById?: Map<string, PendingTrack>,
): { tracks: (Track | undefined)[]; marker: string; multiple: boolean } {
  const tracks: (Track | undefined)[] = [];
  const fallback: Track[] = [];
  const paths = new Set<string>();
  for (const id of trackIds) {
    const track = tracksById.get(id);
    if (track && fallback.length < 4) {
      fallback.push(track);
    }
    const path = track?.artworkPath ?? pendingById?.get(id)?.coverPath;
    if (!path || paths.has(path)) continue;
    paths.add(path);
    if (tracks.length < 4) tracks.push(track);
  }

  const marker = paths.size > 0 ? ` data-cover="${escapeHtml([...paths].join("|"))}"` : "";

  return { tracks: paths.size > 0 ? tracks : fallback, marker, multiple: paths.size > 1 };
}

function buildMosaic(tracks: (Track | undefined)[], marker: string, styleOf: (track: Track) => string): string {
  if (tracks.length === 0) {
    return `<span class="mosaic mosaic-empty"></span>`;
  }

  const layout = tracks.length === 1 ? "mosaic single" : tracks.length === 2 ? "mosaic pair"
    : tracks.length === 3 ? "mosaic triple" : "mosaic";
  const tiles = tracks
    .map((track) => `<span class="mosaic-cell"${track ? ` style="${styleOf(track)}"` : ""}></span>`)
    .join("");

  return `<span class="${layout}"${marker}>${tiles}</span>`;
}

/** The song's own colour, for a cover that must not wait on loaded artwork. */
function colourCoverStyle(track: Track): string {
  const colour = colourFromId(track.id);
  return `background-color: ${colour}; background-image: ${cardGradient(colour)};`;
}

function cssUrl(url: string): string {
  return `url('${url.replace(/'/g, "%27")}')`;
}
