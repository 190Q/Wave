import type {
  Bookmark,
  CoversOutcome,
  EditorCutRecord,
  GenerateOutcome,
  GenresOutcome,
  ImportOutcome,
  ImportPlan,
  LoudnessOutcome,
  LyricsOutcome,
  NowPlaying,
  PendingTrack,
  PersistedState,
  PlaylistMode,
  Profiles,
  RecommendationSeeds,
  ScanSummary,
  Session,
  Settings,
  SwellSummary,
  TopSong,
  Track,
  TrackMetadata,
  UpdateInfo,
} from "../../types";
import { artworkJpeg, coverJpeg } from "./artwork";
import type { SimSummary } from "./bridge";
import { buildFixture, buildTracks, makePending, ROOT, savedFrame, sliceIds } from "./fixtures";
import { hashText } from "./hash";
import { silentWav } from "./wav";

/** Extensions the stub hands back as a silent tone rather than as a path. */
const AUDIO_EXTENSIONS = new Set(["mp3", "flac", "m4a", "opus", "ogg", "wav", "aac"]);

const RANKED_LIMIT = 100;

/** Where the frame's lyrics switch is kept, so a reload keeps it. */
const LYRICS_KEY = "wave:sim:lyrics";

interface SimProfiles {
  metadata: Profiles;
  states: Record<string, { tracks: Track[]; persisted: PersistedState }>;
}

const SIM_PROFILES_KEY = "wave:sim:profiles";
function readProfiles(): SimProfiles | null {
  try {
    return JSON.parse(window.sessionStorage.getItem(SIM_PROFILES_KEY) ?? "null") as SimProfiles | null;
  } catch {
    return null;
  }
}

const initialTracks = buildTracks();
const simulatedProfiles: SimProfiles = readProfiles() ?? {
  metadata: { activeId: "default", profiles: [{ id: "default", name: "Default" }], restoreOnSwitch: false },
  states: { default: { tracks: initialTracks, persisted: buildFixture(initialTracks) } },
};
let tracks = simulatedProfiles.states[simulatedProfiles.metadata.activeId].tracks;
let persisted = simulatedProfiles.states[simulatedProfiles.metadata.activeId].persisted;
persisted.settings.generatedPlaylistSongs ??= 50;
persisted.settings.generatedPlaylistRequireYoutubeMatch ??= true;

function saveProfiles(): void {
  simulatedProfiles.states[simulatedProfiles.metadata.activeId] = { tracks, persisted };
  window.sessionStorage.setItem(SIM_PROFILES_KEY, JSON.stringify(simulatedProfiles));
}
let updateAvailable = false;
const simulatedCredentials = new Map<string, { clientId: string; clientSecret: string; countryCode: string }>();
let simulatedSpotifyConnected = false;
let nowPlayingSong: NowPlaying | null = null;
let playlistCount = persisted.playlists.length;
let nextListener = 1;
let nextCallback = 1;
const editorLyrics = new Map<string, string | null>();
const editorCuts = new Map<string, EditorCutRecord>();
const pluginStorage = new Map<string, Record<string, unknown>>();

/** The callbacks the app registered through transformCallback, by id. */
const callbacks = new Map<number, (payload: unknown) => void>();
/** Event name -> listener id -> callback id. */
const listeners = new Map<string, Map<number, number>>();

/** The whole fixture, cloned so the app cannot write into the stub's copy. */
export function snapshot(): PersistedState {
  return structuredClone(persisted);
}

/** A handle the app can call later, which is how the event system is wired. */
export function registerCallback(callback: (payload: unknown) => void, once = false): number {
  const id = nextCallback;
  nextCallback += 1;
  callbacks.set(
    id,
    once
      ? (payload) => {
          callbacks.delete(id);
          callback(payload);
        }
      : callback,
  );
  return id;
}

export function unregisterCallback(id: number): void {
  callbacks.delete(id);
}

/** Delivers a Tauri event to everything listening for it. */
export function emitEvent(event: string, payload: unknown = null): void {
  const held = listeners.get(event);
  if (!held) {
    return;
  }
  for (const [id, callback] of [...held]) {
    callbacks.get(callback)?.({ event, id, payload });
  }
}

/** Drops a listener the app has stopped caring about. */
export function unregisterListener(event: string, id: number): void {
  listeners.get(event)?.delete(id);
}

function lyricsAvailable(): boolean {
  return window.localStorage.getItem(LYRICS_KEY) === "1";
}

export function setLyricsAvailable(on: boolean): void {
  window.localStorage.setItem(LYRICS_KEY, on ? "1" : "0");
}

export function setUpdateAvailable(on: boolean): void {
  updateAvailable = on;
}

export function nowPlaying(): NowPlaying | null {
  return nowPlayingSong;
}

export function summary(): SimSummary {
  return {
    tracks: tracks.length,
    playlists: persisted.playlists.length,
    likes: persisted.likes.length,
  };
}

/**
 * The release the stub offers when the frame asks for one, so the notice, the
 * popup and the settings section can all be seen without a device.
 */
function offeredUpdate(): UpdateInfo {
  return {
    version: "0.3.0",
    url: "https://github.com/190Q/Wave/releases/latest",
    features: [
      "Phone updates come from GitHub releases",
      "A notice no longer covers the library",
      "The queue scales with the screen",
    ],
    publishedAt: new Date(Date.now() - 86_400_000).toISOString(),
    assetName: "Wave_0.3.0_arm64.apk",
    assetUrl: "https://example.com/Wave_0.3.0_arm64.apk",
    automatic: true,
  };
}

/**
 * A file URL, standing in for the asset protocol. Audio paths become a silent
 * WAV of the same length, so the element reports a real duration.
 */
export function convertFileSrc(path: string): string {
  if (!AUDIO_EXTENSIONS.has(extensionOf(path))) {
    return path;
  }
  const track = tracks.find((entry) => entry.path === path);
  return silentWav(track?.sourceDurationMs ?? track?.durationMs ?? 180_000);
}

export async function invokeCommand(
  command: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  if (Object.prototype.hasOwnProperty.call(handlers, command)) {
    return handlers[command](args);
  }
  if (command.startsWith("plugin:")) {
    // A plugin command the app reached for and the stub does not model.
    console.warn(`[wave simulator] no stub for ${command}`);
    return null;
  }
  throw new Error(`The simulator has no stub for "${command}".`);
}

type Handler = (args: Record<string, unknown>) => unknown;

const handlers: Record<string, Handler> = {
  plugin_host_acquire: () => undefined,
  plugin_host_release: () => undefined,
  plugin_startup_mark: () => 0,
  plugin_startup_clear: () => undefined,
  plugin_stop: () => undefined,
  plugin_event: () => undefined,
  plugin_start: () => { throw new Error("The simulator does not run plugin backends."); },
  plugin_download: () => { throw new Error("The plugin catalogue is unavailable in the simulator."); },
  verify_plugin_signature: () => false,
  plugin_storage_get: ({ id, key }) =>
    structuredClone(pluginStorage.get(`${simulatedProfiles.metadata.activeId}:${text(id)}`)?.[text(key)] ?? null),
  plugin_storage_set: ({ id, key, value }) => {
    const name = `${simulatedProfiles.metadata.activeId}:${text(id)}`;
    pluginStorage.set(name, { ...pluginStorage.get(name), [text(key)]: structuredClone(value) });
  },
  plugin_storage_delete: ({ id, key }) => {
    const values = pluginStorage.get(`${simulatedProfiles.metadata.activeId}:${text(id)}`);
    if (values) delete values[text(key)];
  },
  plugin_storage_snapshot: ({ id }) =>
    structuredClone(pluginStorage.get(`${simulatedProfiles.metadata.activeId}:${text(id)}`) ?? {}),
  plugin_storage_restore_profile: ({ profileId, id, values }) => {
    if (isObject(values)) pluginStorage.set(`${text(profileId)}:${text(id)}`, structuredClone(values as Record<string, unknown>));
  },
  plugin_storage_remove: ({ id }) => {
    for (const name of pluginStorage.keys()) if (name.endsWith(`:${text(id)}`)) pluginStorage.delete(name);
  },
  get_profiles: () => structuredClone(simulatedProfiles.metadata),
  create_profile: ({ name }) => {
    const label = text(name).trim();
    if (!label) throw new Error("Enter a profile name.");
    const id = crypto.randomUUID();
    const empty = buildFixture([]);
    empty.playlists = [];
    empty.recentImports = [];
    empty.session.recents = [];
    simulatedProfiles.states[id] = { tracks: [], persisted: empty };
    simulatedProfiles.metadata.profiles.push({ id, name: label });
    saveProfiles();
    return structuredClone(simulatedProfiles.metadata);
  },
  finish_profile_switch: () => undefined,
  finish_profile_window_switch: () => undefined,
  reorder_profiles: ({ profileIds }) => {
    const ids = list(profileIds);
    const current = simulatedProfiles.metadata.profiles;
    if (ids.length !== current.length || new Set(ids).size !== current.length ||
        ids.some((id) => !current.some((profile) => profile.id === id))) {
      throw new Error("The profiles changed; refresh and try again.");
    }
    simulatedProfiles.metadata.profiles = ids.map((id) => current.find((profile) => profile.id === id)!);
    saveProfiles();
    return structuredClone(simulatedProfiles.metadata);
  },
  set_profile_picture: ({ profileId, picture }) => {
    const profile = simulatedProfiles.metadata.profiles.find((entry) => entry.id === text(profileId));
    if (!profile) throw new Error("The profile no longer exists.");
    profile.picture = typeof picture === "string" ? picture : null;
    saveProfiles();
    return structuredClone(simulatedProfiles.metadata);
  },
  delete_profile: ({ profileId }) => {
    const id = text(profileId);
    if (id === "default" || id === simulatedProfiles.metadata.activeId) {
      throw new Error("This profile cannot be deleted.");
    }
    if (!simulatedProfiles.metadata.profiles.some((profile) => profile.id === id)) {
      throw new Error("The profile no longer exists.");
    }
    simulatedProfiles.metadata.profiles = simulatedProfiles.metadata.profiles.filter((profile) => profile.id !== id);
    saveProfiles();
    return structuredClone(simulatedProfiles.metadata);
  },
  rename_profile: ({ profileId, name }) => {
    const profile = simulatedProfiles.metadata.profiles.find((entry) => entry.id === text(profileId));
    const label = text(name).trim();
    if (!profile || !label) throw new Error("Enter a profile name.");
    profile.name = label;
    saveProfiles();
    return structuredClone(simulatedProfiles.metadata);
  },
  switch_profile: ({ profileId }) => {
    const id = text(profileId);
    if (!simulatedProfiles.states[id]) throw new Error("That profile no longer exists.");
    saveProfiles();
    simulatedProfiles.metadata.activeId = id;
    simulatedProfiles.metadata.restoreOnSwitch = true;
    window.sessionStorage.setItem(SIM_PROFILES_KEY, JSON.stringify(simulatedProfiles));
  },
  acknowledge_profile_switch: () => {
    simulatedProfiles.metadata.restoreOnSwitch = false;
    saveProfiles();
  },
  get_state: () => snapshot(),

  audiobook_chapters: () => [],

  audio_stream_base: () => null,

  set_now_playing: ({ song }) => {
    nowPlayingSong = isObject(song) ? (song as unknown as NowPlaying) : null;
  },

  api_report: () => undefined,

  set_settings: ({ settings }) => {
    if (isObject(settings)) {
      persisted.settings = { ...persisted.settings, ...(settings as Partial<Settings>) };
    }
    return snapshot();
  },

  patch_settings: ({ patch }) => handlers.set_settings({ settings: patch }),

  set_session: ({ session }) => {
    if (isObject(session)) {
      persisted.session = session as unknown as Session;
    }
    return snapshot();
  },

  save_window_geometry: () => {
    persisted.window = savedFrame(0);
  },

  reset_window_geometry: () => {
    persisted.window = null;
  },

  save_window_slot: ({ slot }) => {
    const at = count(slot);
    const slots = [...persisted.windowSlots];
    while (slots.length <= at) {
      slots.push(null);
    }
    slots[at] = { ...savedFrame(at), miniPlayer: persisted.settings.miniPlayer };
    persisted.windowSlots = slots;
    return snapshot();
  },

  apply_window_slot: ({ slot }) => {
    if (!persisted.windowSlots[count(slot)]) {
      throw new Error("No window frame is saved for that slot.");
    }
  },

  place_mini_player: ({ corner }) => {
    persisted.settings = { ...persisted.settings, miniPlayer: true, miniCorner: count(corner) };
    return snapshot();
  },

  show_main_window: () => undefined,

  create_playlist: ({ name }) => {
    playlistCount += 1;
    persisted.playlists = [
      ...persisted.playlists,
      {
        id: `pl-${playlistCount}`,
        name: text(name) || "New playlist",
        kind: "custom",
        entries: [],
        trackIds: [],
        pending: [],
        createdAt: Date.now(),
      },
    ];
    return snapshot();
  },

  rename_playlist: ({ id, name }) => {
    const wanted = text(name);
    persisted.playlists = persisted.playlists.map((entry) =>
      entry.id === text(id) && wanted ? { ...entry, name: wanted } : entry,
    );
    return snapshot();
  },

  delete_playlist: ({ id }) => {
    persisted.playlists = persisted.playlists.filter((entry) => entry.id !== text(id));
    return snapshot();
  },

  recommend_status: () => {
    const ranked = rankedPlays();
    const plays = ranked.reduce((total, entry) => total + entry.plays, 0);
    const ms = ranked.reduce((total, entry) => total + entry.plays * entry.track.durationMs, 0);
    const enough = plays >= 20 || ms >= 30 * 60_000;
    const artists = new Set(ranked.map((entry) => entry.track.artist).filter(Boolean)).size;
    const note = enough ? "" : plays / 20 >= ms / (30 * 60_000)
      ? `${plays} of 20 plays`
      : `${Math.round(ms / 60_000)} of 30 minutes`;
    return { enough, plays, artists, note };
  },

  generate_playlist: ({ mode, genre, artist }) => {
    const selected = text(mode);
    return generate(selected === "genre" || selected === "artist" ? selected : "taste", text(selected === "artist" ? artist : genre));
  },

  download_playlist: ({ playlistId, entryIds }) => download(text(playlistId), list(entryIds)),

  add_to_playlist: ({ id, trackIds }) => {
    const wanted = list(trackIds);
    persisted.playlists = persisted.playlists.map((entry) => {
      if (entry.id !== text(id)) {
        return entry;
      }
      const fresh = wanted.filter((trackId) => !entry.trackIds.includes(trackId));
      return { ...entry, trackIds: [...entry.trackIds, ...fresh], entries: [...entry.entries, ...fresh] };
    });
    return snapshot();
  },

  remove_from_playlist: ({ id, trackIds }) => {
    const drop = new Set(list(trackIds));
    persisted.playlists = persisted.playlists.map((entry) =>
      entry.id === text(id)
        ? {
            ...entry,
            trackIds: entry.trackIds.filter((trackId) => !drop.has(trackId)),
            entries: entry.entries.filter((entryId) => !drop.has(entryId)),
          }
        : entry,
    );
    return snapshot();
  },

  reorder_playlist: ({ id, trackIds }) => {
    const order = list(trackIds);
    persisted.playlists = persisted.playlists.map((entry) =>
      entry.id === text(id)
        ? { ...entry, trackIds: order, entries: [...order, ...entry.pending.map((pending) => pending.id)] }
        : entry,
    );
    return snapshot();
  },

  toggle_like: ({ trackId }) => {
    const id = text(trackId);
    persisted.likes = persisted.likes.includes(id)
      ? persisted.likes.filter((entry) => entry !== id)
      : [...persisted.likes, id];
    return snapshot();
  },

  set_likes: ({ trackIds, liked }) => {
    const wanted = new Set(list(trackIds));
    const kept = persisted.likes.filter((entry) => !wanted.has(entry));
    persisted.likes = flag(liked) ? [...kept, ...wanted] : kept;
    return snapshot();
  },

  save_bookmark: ({ trackId, bookmark }) => {
    const id = text(trackId);
    const entry = bookmark as Bookmark;
    persisted.bookmarks[id] = [...(persisted.bookmarks[id] ?? []).filter((item) => item.id !== entry.id), entry];
    return snapshot();
  },

  delete_bookmark: ({ trackId, bookmarkId }) => {
    const id = text(trackId);
    const kept = (persisted.bookmarks[id] ?? []).filter((item) => item.id !== text(bookmarkId));
    if (kept.length) persisted.bookmarks[id] = kept;
    else delete persisted.bookmarks[id];
    return snapshot();
  },

  delete_tracks: ({ trackIds }) => {
    const drop = new Set(list(trackIds));
    tracks = tracks.filter((track) => !drop.has(track.id));
    persisted.likes = persisted.likes.filter((id) => !drop.has(id));
    for (const id of drop) delete persisted.bookmarks[id];
    persisted.playlists = persisted.playlists.map((entry) => ({
      ...entry,
      trackIds: entry.trackIds.filter((id) => !drop.has(id)),
      entries: entry.entries.filter((id) => !drop.has(id)),
    }));
    return snapshot();
  },

  edit_track: ({ trackId, metadata }) => {
    const track = tracks.find((entry) => entry.id === text(trackId));
    if (!track || !isObject(metadata)) {
      throw new Error("That song is no longer in the library.");
    }
    const updated = { ...track, ...(metadata as unknown as TrackMetadata) };
    tracks = tracks.map((entry) => entry.id === track.id ? updated : entry);
    return { track: structuredClone(updated), previousPath: null, cleanupId: null };
  },

  load_editor_cuts: ({ trackId }) => ({
    record: structuredClone(editorCuts.get(text(trackId)) ?? null),
    lyricsMatch: true,
  }),
  editor_waveform: () => Array(2000).fill(0),
  pick_phone_editor_audio: () => null,
  discard_editor_audio: () => undefined,
  cleanup_edited_audio: () => undefined,
  save_song_edit: ({ trackId, expectedPath, expectedLyrics, lyrics, editorCuts: value }) => {
    const id = text(trackId);
    const track = tracks.find((entry) => entry.id === id);
    if (!track || track.path !== expectedPath) throw new Error("That song is no longer in the library.");
    const currentLyrics = editorLyrics.has(id) ? editorLyrics.get(id) : lyricsAvailable() ? lyricsFor(id) : null;
    if (currentLyrics !== expectedLyrics) throw new Error("The lyrics changed while the editor was open.");
    if (typeof lyrics === "string") editorLyrics.set(id, lyrics);
    const record = value as EditorCutRecord;
    const ranges = record.cuts.flatMap((cut) => cut.ranges);
    if (record.cuts.length) {
      editorCuts.set(id, structuredClone({ ...record, lyricsSnapshot: editorLyrics.get(id) ?? currentLyrics ?? null }));
    } else {
      editorCuts.delete(id);
    }
    const sourceDurationMs = track.sourceDurationMs ?? track.durationMs;
    const updated = {
      ...track, sourceDurationMs, audioCuts: ranges,
      durationMs: sourceDurationMs - ranges.reduce((total, cut) => total + cut.endMs - cut.startMs, 0),
    };
    tracks = tracks.map((entry) => entry.id === id ? updated : entry);
    return structuredClone(updated);
  },

  replace_cover: ({ trackId, path }) => {
    const track = tracks.find((entry) => entry.id === text(trackId));
    if (!track || !text(path)) {
      throw new Error("That song is no longer in the library.");
    }
    const updated = { ...track, artworkPath: `${text(path)}-${Date.now()}-${Math.random()}.jpg` };
    tracks = tracks.map((entry) => entry.id === track.id ? updated : entry);
    delete persisted.artworkColours[track.id];
    return structuredClone(updated);
  },

  scan_library: () => scanSummary(),
  cached_library: () => scanSummary(),

  // Left null, so the panels that read it take their own "could not be read" path.
  library_info: () => null,

  library_update_status: () => ({ version: 2, latestVersion: 2, linked: 0, eligible: 0, pending: 0 }),
  update_library: () => ({
    found: 0, unresolved: 0, failed: 0, errors: [], cancelled: false,
    status: { version: 2, latestVersion: 2, linked: 0, eligible: 0, pending: 0 },
  }),
  cancel_library_update: () => false,

  open_library_folder: () => undefined,
  open_app_path: () => undefined,
  open_track_file: () => undefined,
  analyse_loudness: (): LoudnessOutcome => ({ measured: 0, skipped: 0, failures: [] }),

  import_folder: () => importOutcome(["The simulator does not import from disk."]),
  import_picked_files: () => importOutcome(["The simulator does not import from disk."]),
  import_phone_folder: () => null,
  scan_phone_music: () => importOutcome(["The simulator does not import from disk."]),
  spotify_status: () => spotifyStatus(),
  spotify_connect: () => { simulatedSpotifyConnected = true; return true; },
  spotify_cached_account: () => structuredClone(persisted.spotifyAccount),
  spotify_account: ({ connect }) => {
    if (flag(connect)) simulatedSpotifyConnected = true;
    const account = simulatedSpotifyConnected ? {
      id: "simulated-listener",
      name: "Simulated listener",
      avatarUrl: null,
      likedSongs: { tracks: 25, durationMs: 5_400_000 },
      playlists: [
        { id: "simulated1", name: "Favourites", owner: "Simulated listener", tracks: 12, durationMs: 2_940_000 },
        { id: "simulated2", name: "Evening", owner: "Simulated listener", tracks: 8, durationMs: 1_800_000 },
      ],
    } : null;
    if (account) persisted.spotifyAccount = structuredClone(account);
    return account;
  },
  spotify_sign_out: () => { simulatedSpotifyConnected = false; persisted.spotifyAccount = null; },
  spotify_cancel_sign_in: () => undefined,
  load_import_credentials: ({ service }) => simulatedCredentials.get(text(service))
    ?? { clientId: "", clientSecret: "", countryCode: "" },
  save_import_credentials: ({ service, clientId, clientSecret, countryCode }) => {
    const key = text(service);
    simulatedCredentials.set(key, {
      clientId: text(clientId),
      clientSecret: text(clientSecret),
      countryCode: text(countryCode) || simulatedCredentials.get(key)?.countryCode || "",
    });
  },
  open_spotify_config: () => undefined,
  open_import_log: () => undefined,
  import_log_path: () => `${ROOT}\\import.log`,
  spotify_plan: () => plan(),
  spotify_import: () => importOutcome(["The simulator does not download."]),
  deezer_status: () => toolStatus(),
  deezer_plan: () => plan(),
  deezer_import: () => importOutcome(["The simulator does not download."]),
  tidal_status: () => ({
    ...toolStatus(),
    configured: simulatedCredentials.has("tidal"),
    accepted: false,
    message: simulatedCredentials.has("tidal")
      ? "Credentials are set for this simulator session, but are not saved or checked."
      : "The simulator has no Tidal credentials.",
  }),
  tidal_auth_start: () => {
    throw new Error("Tidal subscriber sign-in is not available in the simulator.");
  },
  tidal_auth_finish: () => false,
  tidal_auth_status: () => false,
  tidal_auth_sign_out: () => undefined,
  tidal_account: () => { throw new Error("Tidal subscriber sign-in is not available in the simulator."); },
  playlist_import_actions: ({ playlists }) => Array.isArray(playlists) ? playlists.map((playlist) => {
    const name = isObject(playlist) ? text(playlist.name).trim().toLowerCase() : "";
    const matches = persisted.playlists.filter((entry) => entry.kind === "custom" && entry.name.trim().toLowerCase() === name);
    return matches.length > 1 ? "ambiguous" : matches.length === 1 ? "refresh" : "download";
  }) : [],
  plan_playlist_refresh: () => { throw new Error("Playlist refresh is not available in the simulator."); },
  apply_playlist_refresh: () => importOutcome(["Playlist refresh is not available in the simulator."]),
  tidal_plan: () => plan(),
  tidal_import: () => importOutcome(["The simulator does not download."]),
  youtube_plan: () => plan(),
  youtube_import: () => importOutcome(["The simulator does not download."]),
  youtube_status: () => toolStatus(),
  import_wavelist: () => importOutcome(["The simulator does not download."]),
  export_wavelist: ({ trackIds }) => list(trackIds).length,

  fetch_lyrics: ({ trackIds }) => fetchLyrics(list(trackIds)),
  fetch_covers: ({ trackIds }) => fetchCovers(list(trackIds)),
  fetch_genres: ({ trackIds }) => fetchGenres(list(trackIds)),

  artwork_colour: ({ trackId, path }) => colourFor(text(path) || text(trackId)),
  load_lyrics: ({ trackId }) => editorLyrics.has(text(trackId))
    ? editorLyrics.get(text(trackId)) : lyricsAvailable() ? lyricsFor(text(trackId)) : null,
  artwork_bytes: ({ path }) => artworkJpeg(text(path)),
  cover_bytes: ({ paths }) => coverJpeg(list(paths)),

  analytics_remember_tracks: () => undefined,
  analytics_record_play: () => undefined,
  analytics_record_events: () => undefined,
  analytics_swell: ({ from, to, bucket, timeBucket }) =>
    swellSummary(count(from), count(to), text(bucket), text(timeBucket) || text(bucket)),
  analytics_top_songs: ({ limit }) => topSongs(count(limit) || 10),
  analytics_play_counts: () => playCounts(),
  analytics_recommendation_seeds: (): RecommendationSeeds => emptySeeds(),
  analytics_stats: () => null,
  analytics_clear: () => undefined,
  import_analytics: () => undefined,
  export_analytics: () => undefined,
  export_analytics_window: () => undefined,
  share_analytics_window: () => undefined,
  share_song_audio: () => undefined,
  export_song_audio: () => undefined,
  copy_swell_image: () => undefined,
  share_text: () => undefined,

  check_update: () => {
    persisted.update = updateAvailable ? offeredUpdate() : null;
    return structuredClone(persisted.update);
  },
  update_status: () => structuredClone(persisted.update),
  install_update: () => true,

  "plugin:app|version": () => "0.2.0",
  "plugin:event|listen": ({ event, handler }) => listen(text(event), count(handler)),
  "plugin:event|unlisten": ({ event, eventId }) => {
    unregisterListener(text(event), count(eventId));
  },
  "plugin:event|emit": ({ event, payload }) => emitEvent(text(event), payload),
  "plugin:event|emit_to": ({ event, payload }) => emitEvent(text(event), payload),
  "plugin:window|is_maximized": () => false,
  "plugin:window|is_focused": () => true,
  "plugin:window|minimize": () => undefined,
  "plugin:window|toggle_maximize": () => undefined,
  "plugin:window|close": () => undefined,
  "plugin:window|destroy": () => undefined,
  "plugin:window|set_focus": () => undefined,
  // The pickers are the one thing a browser cannot stand in for, so they cancel.
  "plugin:dialog|open": () => null,
  "plugin:dialog|save": () => null,
  "plugin:opener|open_url": () => undefined,
  "plugin:opener|open_path": () => undefined,
  "plugin:opener|reveal_item_in_dir": () => undefined,
  "plugin:notification|is_permission_granted": () => false,
};

function listen(event: string, callback: number): number {
  const id = nextListener;
  nextListener += 1;
  const held = listeners.get(event) ?? new Map<number, number>();
  held.set(id, callback);
  listeners.set(event, held);
  return id;
}

function scanSummary(): ScanSummary {
  return {
    changed: structuredClone(tracks),
    removed: [],
    total: tracks.length,
    root: ROOT,
    skipped: 0,
    errors: [],
  };
}

function generate(mode: PlaylistMode, value: string): GenerateOutcome {
  playlistCount += 1;
  const id = `pl-${playlistCount}`;
  const limit = Math.min(100, Math.max(1, persisted.settings.generatedPlaylistSongs ?? 50));
  const ownedTitles = new Set(tracks
    .filter((track) => track.artist?.toLowerCase() === value.toLowerCase())
    .map((track) => track.title.toLowerCase()));
  const held = mode === "artist" ? [] : sliceIds(tracks, playlistCount * 5, 9, Math.min(5, limit));
  const pending = makePending(mode === "artist" ? 100 : limit - held.length, 200 + playlistCount * 100, 4_242 + playlistCount)
    .filter((entry) => mode !== "artist" || !ownedTitles.has(entry.title.toLowerCase()))
    .slice(0, limit - held.length)
    .map((entry) => mode === "artist" ? { ...entry, artists: [value], albumArtist: value } : entry);

  persisted.playlists = [
    ...persisted.playlists,
    {
      id,
      name: mode !== "taste" && value ? `${value} Mix` : "For You",
      kind: "generated",
      entries: [...held, ...pending.map((entry) => entry.id)],
      trackIds: held,
      pending,
      createdAt: Date.now(),
    },
  ];
  return { playlistId: id, state: snapshot() };
}

function download(playlistId: string, entryIds: string[]): ImportOutcome {
  const playlist = persisted.playlists.find((entry) => entry.id === playlistId);
  if (!playlist) {
    return importOutcome([`No playlist with the id "${playlistId}".`]);
  }

  const wanted = entryIds.length > 0 ? new Set(entryIds) : null;
  const moving = playlist.pending.filter((entry) => wanted === null || wanted.has(entry.id));
  if (moving.length === 0) {
    return importOutcome([]);
  }

  const arrived = moving.map((entry) => trackFromPending(entry));
  const ids = new Set(arrived.map((track) => track.id));

  tracks = [...tracks, ...arrived];
  persisted.playlists = persisted.playlists.map((entry) =>
    entry.id === playlistId
      ? {
          ...entry,
          trackIds: [...entry.trackIds, ...arrived.map((track) => track.id)],
          pending: entry.pending.filter((pending) => !ids.has(pending.id)),
        }
      : entry,
  );

  return {
    songs: arrived.length,
    images: 0,
    lyrics: 0,
    skipped: 0,
    duplicates: 0,
    similar: 0,
    playlist: playlist.name,
    trackIds: [],
    errors: [],
    state: snapshot(),
  };
}

function trackFromPending(entry: PendingTrack): Track {
  const folder = `${ROOT}\\${entry.albumArtist}\\${entry.album}`;
  return {
    id: entry.id,
    path: `${folder}\\${entry.title}.mp3`,
    title: entry.title,
    artist: entry.artists[0] ?? null,
    album: entry.album,
    albumArtist: entry.albumArtist,
    trackNo: entry.trackNumber,
    discNo: entry.discNumber,
    year: Number(entry.releaseDate.slice(0, 4)) || null,
    genre: entry.genres[0] ?? null,
    durationMs: entry.durationMs ?? 180_000,
    codec: "mp3",
    bitrate: 320,
    sampleRate: 44100,
    artworkPath: `${folder}\\${entry.title}.jpg`,
    lyricsPath: null,
    hasEmbeddedArt: false,
    relativePath: `${entry.album}\\${entry.title}.mp3`,
    audioExtension: "mp3",
    lufs: null,
    peak: null,
    addedAt: Date.now(),
  };
}

function fetchLyrics(trackIds: string[]): LyricsOutcome {
  const wanted = new Set(trackIds);
  let fetched = 0;
  tracks = tracks.map((track) => {
    if (!wanted.has(track.id) || track.lyricsPath) {
      return track;
    }
    fetched += 1;
    return { ...track, lyricsPath: `${track.path.replace(/\.[^.]+$/, "")}.lrc` };
  });
  return {
    fetched,
    synced: fetched,
    skipped: trackIds.length - fetched,
    missing: 0,
    untagged: 0,
    errors: [],
  };
}

function fetchCovers(trackIds: string[]): CoversOutcome {
  const wanted = new Set(trackIds);
  const held = tracks.filter((track) => wanted.has(track.id));
  const missing = held.filter((track) => !track.artworkPath);
  return {
    restored: 0,
    embedded: 0,
    online: 0,
    skipped: held.length - missing.length,
    missing: missing.length,
    untagged: 0,
    tagged: 0,
    errors: [],
  };
}

function fetchGenres(trackIds: string[]): GenresOutcome {
  const wanted = new Set(trackIds);
  const held = tracks.filter((track) => wanted.has(track.id));
  return {
    tagged: 0,
    skipped: held.filter((track) => track.genre).length,
    missing: 0,
    untagged: held.filter((track) => !track.artist).length,
    paused: 0,
    gaveUp: false,
    remaining: 0,
    errors: [],
  };
}

function spotifyStatus() {
  return {
    envPath: `${ROOT}\\..\\config\\.env`,
    redirectUri: "http://127.0.0.1:45678",
    configured: simulatedCredentials.has("spotify"),
    accepted: simulatedCredentials.has("spotify"),
    ytDlp: false,
    ytDlpSource: "",
    ffmpeg: false,
    deno: false,
    denoSource: "",
    message: simulatedCredentials.has("spotify")
      ? "Credentials are set for this simulator session, but are not saved or checked."
      : "The simulator has no Spotify credentials.",
  };
}

function toolStatus() {
  return {
    envPath: `${ROOT}\\..\\config\\.env`,
    ytDlp: false,
    ytDlpSource: "",
    ffmpeg: false,
    deno: false,
    denoSource: "",
    message: "The simulator has no download tools.",
  };
}

function plan(): ImportPlan {
  return { name: "Simulated playlist", total: 12, duplicates: 0, examples: [] };
}

function importOutcome(errors: string[]): ImportOutcome {
  return {
    songs: 0,
    images: 0,
    lyrics: 0,
    skipped: 0,
    duplicates: 0,
    similar: 0,
    playlist: null,
    trackIds: [],
    errors,
    state: snapshot(),
  };
}

/** Lyrics timed against a song of at least a hundred seconds. */
function lyricsFor(trackId: string): string {
  const title = tracks.find((track) => track.id === trackId)?.title ?? "Untitled";
  const lines = [
    title,
    "The lights are on in every window",
    "and the harbour keeps its own time",
    "I counted every slow machine",
    "until the static turned to rain",
    "Nothing here is in a hurry",
    "so I let the evening run",
    "and the last of the amber",
    "faded out with the tide",
  ];
  return lines.map((line, at) => `[00:${String(at * 6 + 2).padStart(2, "0")}.00] ${line}`).join("\n");
}

/** A usable accent, kept bright enough that the app will not discard it. */
function colourFor(seed: string): string {
  const value = hashText(seed || "wave");
  const red = 80 + (value & 0x3f);
  const green = 90 + ((value >> 6) & 0x3f);
  const blue = 110 + ((value >> 12) & 0x3f);
  return `#${channel(red)}${channel(green)}${channel(blue)}`;
}

function channel(value: number): string {
  return value.toString(16).padStart(2, "0");
}

function playCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  tracks.forEach((track, at) => {
    if (at % 3 === 0) {
      counts[track.id] = 1 + ((at * 7) % 24);
    }
  });
  return counts;
}

interface RankedPlay {
  track: Track;
  plays: number;
}

interface RankedName {
  name: string;
  plays: number;
  ms: number;
}

/** The songs that have been streamed, most played first. */
function rankedPlays(): RankedPlay[] {
  const counts = playCounts();
  const ranked: RankedPlay[] = [];
  for (const [trackId, plays] of Object.entries(counts)) {
    const track = tracks.find((entry) => entry.id === trackId);
    if (track) {
      ranked.push({ track, plays });
    }
  }
  return ranked.sort((left, right) => right.plays - left.plays);
}

function topSongs(limit: number): TopSong[] {
  return rankedPlays()
    .slice(0, limit)
    .map((entry) => ({
      trackId: entry.track.id,
      title: entry.track.title,
      artist: entry.track.artist,
      album: entry.track.album,
      plays: entry.plays,
      ms: entry.plays * entry.track.durationMs,
    }));
}

function rankBy(ranked: RankedPlay[], name: (entry: RankedPlay) => string): RankedName[] {
  const groups = new Map<string, RankedName>();
  for (const entry of ranked) {
    const key = name(entry);
    const held = groups.get(key) ?? { name: key, plays: 0, ms: 0 };
    held.plays += entry.plays;
    held.ms += entry.plays * entry.track.durationMs;
    groups.set(key, held);
  }
  return [...groups.values()].sort((left, right) => right.plays - left.plays);
}

function swellSummary(from: number, to: number, bucket: string, timeBucket: string): SwellSummary {
  const ranked = rankedPlays();
  const plays = ranked.reduce((total, entry) => total + entry.plays, 0);
  const msListened = ranked.reduce((total, entry) => total + entry.plays * entry.track.durationMs, 0);

  const topArtists = rankBy(ranked, (entry) => entry.track.artist ?? "Unknown artist");
  const topGenres = rankBy(ranked, (entry) => entry.track.genre ?? "Unknown genre");
  const topAlbums = rankBy(ranked, (entry) => entry.track.album ?? "Unknown album");

  return {
    from,
    to,
    minutesListened: Math.round(msListened / 60_000),
    msListened,
    plays,
    listens: plays,
    uniqueTracks: ranked.length,
    uniqueArtists: topArtists.length,
    firstPlayAt: from,
    lastPlayAt: to,
    byMediaType: [{ mediaType: "music", plays, ms: msListened }],
    topSongs: topSongs(RANKED_LIMIT),
    topArtists: topArtists.map((entry) => ({ artist: entry.name, plays: entry.plays, ms: entry.ms })),
    listeningTime: mockListeningTime(from, to, timeBucket, msListened),
    artistSprint: topArtists.slice(0, 5).map((entry) => ({
      artist: entry.name,
      points: mockBucketKeys(from, to, bucket).map((key, index) => ({
        key,
        count: Math.max(1, Math.round((entry.plays * ((index % 5) + 1)) / 15)),
      })),
    })),
    topGenres: topGenres.map((entry) => ({ genre: entry.name, plays: entry.plays, ms: entry.ms })),
    genresExplored: topGenres.length,
    topAlbums: topAlbums.map((entry) => ({
      album: entry.name,
      albumArtist: null,
      plays: entry.plays,
      ms: entry.ms,
    })),
  };
}

function mockListeningTime(from: number, to: number, bucket: string, totalMs: number): { key: string; ms: number }[] {
  const keys = mockBucketKeys(from, to, bucket);
  const weights = keys.map((_, index) => (index % 5) + 1);
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  return keys.map((key, index) => ({
    key,
    ms: totalWeight > 0 ? Math.round((totalMs * weights[index]) / totalWeight) : 0,
  }));
}

function mockBucketKeys(from: number, to: number, bucket: string): string[] {
  const end = new Date(Math.min(to, Date.now()));
  const start = from <= 0
    ? new Date(end.getFullYear() - 2, 0, 1)
    : new Date(Math.max(from, 0));
  const cursor = bucket === "day"
    ? new Date(start.getFullYear(), start.getMonth(), start.getDate())
    : bucket === "year"
      ? new Date(start.getFullYear(), 0, 1)
      : new Date(start.getFullYear(), start.getMonth(), 1);
  const keys: string[] = [];

  while (cursor.getTime() < end.getTime() && keys.length < 400) {
    keys.push(mockTimeKey(cursor, bucket));
    if (bucket === "day") cursor.setDate(cursor.getDate() + 1);
    else if (bucket === "year") cursor.setFullYear(cursor.getFullYear() + 1);
    else cursor.setMonth(cursor.getMonth() + 1);
  }

  return keys;
}

function mockTimeKey(date: Date, bucket: string): string {
  const year = date.getFullYear();
  if (bucket === "year") return String(year);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return bucket === "day"
    ? `${year}-${month}-${String(date.getDate()).padStart(2, "0")}`
    : `${year}-${month}`;
}

function emptySeeds(): RecommendationSeeds {
  return { artists: [], genres: [], tracks: [], coPlayed: [], liked: [], skipped: [], recent: [] };
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function list(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function flag(value: unknown): boolean {
  return value === true;
}

function isObject(value: unknown): boolean {
  return typeof value === "object" && value !== null;
}

function extensionOf(path: string): string {
  const dot = path.lastIndexOf(".");
  return dot < 0 ? "" : path.slice(dot + 1).toLowerCase();
}
