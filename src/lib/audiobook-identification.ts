import type { MediaType, Settings, Track } from "../types";

type IdentificationSettings = Pick<Settings,
  "audiobookMatchMode" | "audiobookIdentifyByGenre" | "audiobookIdentifyByLength" |
  "audiobookExtensions" | "audiobookMinMinutes"
>;

export const AUDIOBOOK_MINUTES_MIN = 1;
export const AUDIOBOOK_MINUTES_MAX = 1440;

const DEFAULT_IDENTIFICATION: IdentificationSettings = {
  audiobookMatchMode: "all",
  audiobookIdentifyByGenre: false,
  audiobookIdentifyByLength: false,
  audiobookExtensions: ["m4b"],
  audiobookMinMinutes: 120,
};

export function audiobookExtensions(value: string): string[] {
  return [...new Set(value.split(/[\s,;]+/)
    .map((extension) => extension.replace(/^\.+/, "").toLowerCase())
    .filter((extension) => extension.length > 0 && !/[.,;<>:"/\\|?*\s\p{Cc}]/u.test(extension)))];
}

export function mediaTypeOf(track: Track, settings: IdentificationSettings = DEFAULT_IDENTIFICATION): MediaType {
  const path = track.relativePath || track.path;
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  const extension = (track.audioExtension === undefined
    ? (dot < 0 ? "" : name.slice(dot + 1))
    : track.audioExtension ?? "").toLowerCase();
  const genre = (track.genre ?? "").toLowerCase();
  const rules: boolean[] = [];
  if (settings.audiobookExtensions.length) rules.push(settings.audiobookExtensions.includes(extension));
  if (settings.audiobookIdentifyByGenre) rules.push(genre.includes("audiobook"));
  if (settings.audiobookIdentifyByLength) rules.push(track.durationMs >= settings.audiobookMinMinutes * 60_000);
  const matches = rules.filter(Boolean).length;
  if (settings.audiobookMatchMode !== "off" && rules.length > 0 && (settings.audiobookMatchMode === "any" ? matches > 0
    : settings.audiobookMatchMode === "one" ? matches === 1 : matches === rules.length)) {
    return "audiobook";
  }
  if (genre.includes("podcast") || genre.includes("spoken word")) return "podcast";
  return "music";
}
