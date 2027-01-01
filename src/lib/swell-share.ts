import type { SwellSummary } from "../types";
import { formatTotalDuration } from "./format";

interface Rank {
  name: string;
  sub?: string | null;
  plays: number;
}

export function swellText(summary: SwellSummary, title: string): string {
  const heading = `Wave Swell — ${clean(title)}`;
  if (summary.listens === 0) return `${heading}\n\nNothing here yet`;

  const duration = summary.msListened > 0 && summary.msListened < 60_000
    ? "<1 min" : formatTotalDuration(summary.msListened);
  const lines = [
    heading,
    "",
    `Time listened: ${duration}`,
    `${count(summary.listens, "listen")} · ${count(summary.plays, "stream")}`,
    `${count(summary.uniqueTracks, "song")} streamed · ${count(summary.uniqueArtists, "artist")} · ${count(summary.genresExplored, "genre")} explored`,
  ];
  const sections: [string, Rank[]][] = [
    ["Top songs", summary.topSongs.slice(0, 5).map((song) => ({
      name: song.title === song.trackId ? "Unknown song" : song.title,
      sub: song.artist,
      plays: song.plays,
    }))],
    ["Top artists", summary.topArtists.map((artist) => ({ name: artist.artist, plays: artist.plays }))],
    ["Top albums", summary.topAlbums.map((album) => ({ name: album.album, sub: album.albumArtist, plays: album.plays }))],
    ["Top genres", summary.topGenres.map((genre) => ({ name: genre.genre, plays: genre.plays }))],
  ];
  let ranked = false;
  for (const [label, entries] of sections) {
    const items = entries.slice(0, 5).filter((entry) => clean(entry.name));
    if (items.length === 0) continue;
    ranked = true;
    lines.push("", label);
    items.forEach((entry, index) => {
      const name = clean(entry.name);
      const sub = clean(entry.sub ?? "");
      const percent = summary.plays > 0 ? ` · ${(entry.plays / summary.plays * 100).toFixed(1)}%` : "";
      lines.push(`${index + 1}. ${name}${sub ? ` — ${sub}` : ""} (${count(entry.plays, "stream")}${percent})`);
    });
  }
  if (ranked && summary.plays > 0) lines.push("", "Percentages are of all streams in this period.");
  return lines.join("\n");
}

function clean(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function count(value: number, name: string): string {
  return `${value.toLocaleString()} ${name}${value === 1 ? "" : "s"}`;
}
