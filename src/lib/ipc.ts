import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";

import type { DiagnosticReport, DiagnosticStatus } from "./diagnostics";
import type { StartupMark } from "./startup-timing";
import type {
  ApiCommand,
  AnalyticsEvent,
  AnalyticsStats,
  AudioCut,
  AudiobookChapter,
  Bookmark,
  CoversOutcome,
  DeezerStatus,
  EditorCutRecord,
  GenerateOutcome,
  GenresOutcome,
  ImportOutcome,
  ImportPlan,
  LibraryInfo,
  LibraryUpdateOutcome,
  LibraryUpdateStatus,
  LinuxNativePlaybackStatus,
  LinuxNativePlaybackSync,
  LoadedEditorCuts,
  LoudnessOutcome,
  LyricsOutcome,
  NowPlaying,
  PersistedState,
  PlayRecord,
  PlayerReport,
  Profiles,
  PlaylistImportAction,
  PlaylistMode,
  PlaylistRefreshPlan,
  QueueTrack,
  RecommendationSeeds,
  RecommendStatus,
  ScanSummary,
  Session,
  Settings,
  SnapPart,
  SpotifyAccount,
  SpotifyStatus,
  SwellBucket,
  SwellSummary,
  TidalAccount,
  TidalStatus,
  TopSong,
  Track,
  TrackMetadata,
  TrackSnapshot,
  UpdateInfo,
  YoutubeStatus,
} from "../types";

const profileWorkCommands = new Set([
  "scan_library", "reread_tags", "update_library", "analyse_loudness", "import_folder",
  "import_picked_files", "import_phone_folder", "scan_phone_music", "spotify_plan", "deezer_plan",
  "tidal_plan", "youtube_plan", "spotify_import", "deezer_import", "tidal_import", "youtube_import",
  "import_wavelist", "export_wavelist", "share_wavelist", "export_song_audio", "share_song_audio", "generate_playlist", "download_playlist", "fetch_lyrics",
  "playlist_import_actions", "plan_playlist_refresh", "apply_playlist_refresh",
  "fetch_covers", "fetch_genres", "edit_track", "save_song_edit", "render_editor_cuts", "trailing_silence_end",
  "replace_cover", "delete_tracks", "import_analytics", "export_analytics", "export_analytics_window",
  "share_analytics_window", "copy_swell_image", "spotify_connect",
]);
let profileWork = 0;
let profileTransition = false;
let profileQuiesced = false;
const pendingProfileCalls = new Set<Promise<unknown>>();
function guardedInvoke<T>(command: string, args?: Parameters<typeof tauriInvoke>[1], options?: Parameters<typeof tauriInvoke>[2]): Promise<T> {
  const work = profileWorkCommands.has(command);
  if ((profileTransition && work) || (profileQuiesced && command !== "switch_profile")) {
    return Promise.reject(new Error("A profile switch is in progress."));
  }
  if (work) profileWork += 1;
  const call = tauriInvoke<T>(command, args, options);
  pendingProfileCalls.add(call);
  return call.finally(() => {
    pendingProfileCalls.delete(call);
    if (work) profileWork -= 1;
  });
}
let invoke: typeof tauriInvoke = guardedInvoke;

export function profileWorkInProgress(): boolean {
  return profileWork > 0;
}

export async function withProfileWork<T>(work: () => Promise<T>): Promise<T> {
  if (profileTransition || profileQuiesced) {
    throw new Error("A profile switch is in progress.");
  }
  profileWork += 1;
  try {
    return await work();
  } finally {
    profileWork -= 1;
  }
}

export function blockProfileWork(blocked: boolean): void {
  profileTransition = blocked;
  if (!blocked) profileQuiesced = false;
}

export async function quiesceProfileIpc(): Promise<void> {
  profileQuiesced = true;
  await Promise.allSettled([...pendingProfileCalls]);
}

export function getProfiles(): Promise<Profiles> {
  return invoke("get_profiles");
}

export function createProfile(name: string): Promise<Profiles> {
  return invoke("create_profile", { name });
}

export function renameProfile(profileId: string, name: string): Promise<Profiles> {
  return invoke("rename_profile", { profileId, name });
}

export function reorderProfiles(profileIds: string[]): Promise<Profiles> {
  return invoke("reorder_profiles", { profileIds });
}

export function setProfilePicture(profileId: string, picture: string | null): Promise<Profiles> {
  return invoke("set_profile_picture", { profileId, picture });
}

export function deleteProfile(profileId: string): Promise<Profiles> {
  return invoke("delete_profile", { profileId });
}

export function switchProfile(profileId: string): Promise<void> {
  return invoke("switch_profile", { profileId });
}

export function finishProfileSwitch(): Promise<void> {
  return invoke("finish_profile_switch");
}

export function finishProfileWindowSwitch(): Promise<void> {
  return invoke("finish_profile_window_switch");
}

export function acknowledgeProfileSwitch(): Promise<void> {
  return invoke("acknowledge_profile_switch");
}

export function countDiagnosticIpc(count: () => void): () => void {
  const original = invoke;
  const counted: typeof invoke = (command, args, options) => {
    if (!command.startsWith("diagnostic_")) count();
    return original(command, args, options);
  };
  invoke = counted;
  return () => {
    if (invoke === counted) invoke = original;
  };
}


export function loadState(): Promise<PersistedState> {
  return invoke("get_state");
}

export function audiobookChapters(trackId: string): Promise<AudiobookChapter[]> {
  return invoke("audiobook_chapters", { trackId });
}

export function audioStreamBase(): Promise<string> {
  return invoke("audio_stream_base");
}

export function reportPlaybackActivity(playing: boolean): Promise<void> {
  return invoke("report_playback_activity", { playing });
}

/** Tells the system's own controls and Discord what is playing, or that nothing is. */
export function setNowPlaying(song: NowPlaying | null): Promise<void> {
  return invoke("set_now_playing", { song });
}

/** Hands the play order over, for the controls that can offer a queue. */
export function setQueue(tracks: QueueTrack[]): Promise<void> {
  return invoke("set_queue", { tracks });
}

/**
 * Tells the local API what the player is showing. The report carries the id of
 * the command it answers, or `null` when nothing was asked for.
 */
export function reportApiState(report: PlayerReport): Promise<void> {
  return invoke("api_report", { report });
}

export function linuxNativePlaybackSync(sync: LinuxNativePlaybackSync): Promise<LinuxNativePlaybackStatus> {
  return invoke("linux_native_playback_sync", { sync });
}

export function linuxNativePlaybackCommand(command: ApiCommand): Promise<LinuxNativePlaybackStatus> {
  return invoke("linux_native_playback_command", { command });
}

export function linuxNativePlaybackState(): Promise<LinuxNativePlaybackStatus> {
  return invoke("linux_native_playback_state");
}

export function saveSettings(settings: Settings): Promise<PersistedState> {
  return invoke("set_settings", { settings });
}

export function patchSettings(patch: Partial<Settings>): Promise<PersistedState> {
  return invoke("patch_settings", { patch });
}

/** Persists the playback and browsing session. */
export function saveSession(session: Session): Promise<PersistedState> {
  return invoke("set_session", { session });
}

/** Remembers the current window size and position for the next launch. */
export function saveWindowGeometry(): Promise<void> {
  return invoke("save_window_geometry");
}

/** Forgets the remembered window geometry, so the defaults apply again. */
export function resetWindowGeometry(): Promise<void> {
  return invoke("reset_window_geometry");
}

/** Remembers the window's current frame against a `Ctrl+Shift+1..9` slot. */
export function saveWindowSlot(slot: number): Promise<PersistedState> {
  return invoke("save_window_slot", { slot });
}

/** Snaps the window back to the frame saved against a slot, or to one half of it. */
export function applyWindowSlot(slot: number, part: SnapPart): Promise<void> {
  return invoke("apply_window_slot", { slot, part });
}

/** Moves the mini player into a corner, without changing the mini player setting. */
export function placeMiniPlayer(corner: number): Promise<PersistedState> {
  return invoke("place_mini_player", { corner });
}

/** Reveals the main window once the shell is ready to be seen. */
export function showMainWindow(): Promise<void> {
  return invoke("show_main_window");
}

export function reportFrontendStartup(ready: boolean, detail: string): Promise<void> {
  return invoke("report_frontend_startup", { ready, detail });
}

export function diagnosticStatus(): Promise<DiagnosticStatus> {
  return invoke("diagnostic_status");
}

export function diagnosticStart(): Promise<DiagnosticStatus> {
  return invoke("diagnostic_start");
}

export function diagnosticStop(): Promise<DiagnosticStatus> {
  return invoke("diagnostic_stop");
}

export function diagnosticDelete(): Promise<DiagnosticStatus> {
  return invoke("diagnostic_delete");
}

export function diagnosticExport(path: string): Promise<void> {
  return invoke("diagnostic_export", { path });
}

export function diagnosticFrontend(report: DiagnosticReport): Promise<void> {
  return invoke("diagnostic_frontend", { report });
}

export function diagnosticStartup(mark: StartupMark): Promise<void> {
  return invoke("diagnostic_startup", { mark });
}

export async function pickDiagnosticExport(): Promise<string | null> {
  return save({
    title: "Export CPU diagnostic",
    defaultPath: "wave-cpu-diagnostic.jsonl",
    filters: [{ name: "Diagnostic recording", extensions: ["jsonl"] }],
  });
}

export function createPlaylist(name: string): Promise<PersistedState> {
  return invoke("create_playlist", { name });
}

export function renamePlaylist(id: string, name: string): Promise<PersistedState> {
  return invoke("rename_playlist", { id, name });
}

export function deletePlaylist(id: string): Promise<PersistedState> {
  return invoke("delete_playlist", { id });
}

/** Whether the listening record holds enough to generate a playlist from. */
export function recommendStatus(): Promise<RecommendStatus> {
  return invoke("recommend_status");
}

/** Fills a new playlist from the catalogue. */
export function generatePlaylist(mode: PlaylistMode, value: string | null): Promise<GenerateOutcome> {
  return invoke("generate_playlist", {
    mode,
    genre: mode === "genre" ? value : null,
    artist: mode === "artist" ? value : null,
  });
}

/** Downloads a generated playlist's pending entries. An empty list means all of them. */
export function downloadPlaylist(playlistId: string, entryIds: string[]): Promise<ImportOutcome> {
  return invoke("download_playlist", { playlistId, entryIds });
}

export function addToPlaylist(id: string, trackIds: string[]): Promise<PersistedState> {
  return invoke("add_to_playlist", { id, trackIds });
}

export function removeFromPlaylist(id: string, trackIds: string[]): Promise<PersistedState> {
  return invoke("remove_from_playlist", { id, trackIds });
}

export function reorderPlaylist(id: string, trackIds: string[]): Promise<PersistedState> {
  return invoke("reorder_playlist", { id, trackIds });
}

export function toggleLike(trackId: string): Promise<PersistedState> {
  return invoke("toggle_like", { trackId });
}

/** Likes or unlikes several songs in one write. */
export function setLikes(trackIds: string[], liked: boolean): Promise<PersistedState> {
  return invoke("set_likes", { trackIds, liked });
}

export function saveBookmark(trackId: string, bookmark: Bookmark): Promise<PersistedState> {
  return invoke("save_bookmark", { trackId, bookmark });
}

export function deleteBookmark(trackId: string, bookmarkId: string): Promise<PersistedState> {
  return invoke("delete_bookmark", { trackId, bookmarkId });
}

/** Deletes songs from the library, with their copies and their playlist entries. */
export function deleteTracks(trackIds: string[]): Promise<PersistedState> {
  return invoke("delete_tracks", { trackIds });
}

export function editTrack(trackId: string, metadata: TrackMetadata): Promise<{
  track: Track; previousPath: string | null; cleanupId: string | null;
}> {
  return invoke("edit_track", { trackId, metadata });
}

export function cleanupTrackEdit(editId: string): Promise<void> {
  return invoke("cleanup_track_edit", { editId });
}

export async function pickEditorAudio(): Promise<string | null> {
  const { isAndroidPlatform } = await import("./device");
  if (isAndroidPlatform) return invoke("pick_phone_editor_audio");
  const selected = await open({
    multiple: false,
    title: "Choose replacement audio",
    filters: [{ name: "Audio", extensions: ["mp3", "flac", "m4a", "m4b", "aac", "ogg", "opus", "wav", "aiff", "aif", "wma"] }],
  });
  return typeof selected === "string" ? selected : null;
}

export function stageEditorAudio(path: string): Promise<string> {
  return invoke("stage_editor_audio", { path });
}

export function discardEditorAudio(path: string): Promise<void> {
  return invoke("discard_editor_audio", { path });
}

export function editorWaveform(trackId: string, stagedAudio: string | null): Promise<number[]> {
  return invoke("editor_waveform", { trackId, stagedAudio });
}

export function loadEditorCuts(trackId: string): Promise<LoadedEditorCuts> {
  return invoke("load_editor_cuts", { trackId });
}

export function renderEditorCuts(trackId: string, stagedAudio: string | null, cuts: AudioCut[]): Promise<string> {
  return invoke("render_editor_cuts", { trackId, stagedAudio, cuts });
}

export function saveSongEdit(
  trackId: string,
  expectedPath: string,
  expectedLyrics: string | null,
  lyrics: string | null,
  stagedAudio: string | null,
  cuts: AudioCut[],
  editorCuts: EditorCutRecord | null = null,
): Promise<Track> {
  return invoke("save_song_edit", { trackId, expectedPath, expectedLyrics, lyrics, stagedAudio, cuts, editorCuts });
}

export function cleanupEditedAudio(trackId: string, oldPath: string): Promise<void> {
  return invoke("cleanup_edited_audio", { trackId, oldPath });
}

export function scanLibrary(full: boolean, background = false): Promise<ScanSummary> {
  return invoke("scan_library", { full, background });
}

export function cachedLibrary(): Promise<ScanSummary> {
  return invoke("cached_library");
}

/** Reads every song's tags again, which is what fills in an older library. */
export function rereadTags(): Promise<ScanSummary> {
  return invoke("reread_tags");
}

/** What the library holds on disk, for the settings panel. */
export function libraryInfo(): Promise<LibraryInfo> {
  return invoke("library_info");
}

export function libraryUpdateStatus(): Promise<LibraryUpdateStatus> {
  return invoke("library_update_status");
}

export function updateLibrary(retryChecked: boolean): Promise<LibraryUpdateOutcome> {
  return invoke("update_library", { retryChecked });
}

export function cancelLibraryUpdate(): Promise<boolean> {
  return invoke("cancel_library_update");
}

/** Opens an existing folder or reveals an existing file in its folder. */
export function openAppPath(path: string, reveal: boolean): Promise<void> {
  return invoke("open_app_path", { path, reveal });
}

/** Opens the library folder in the file manager of whatever system this is. */
export function openLibraryFolder(): Promise<void> {
  return invoke("open_library_folder");
}

export function openTrackFile(trackId: string): Promise<void> {
  return invoke("open_track_file", { trackId });
}

/** Measures the loudness of the given songs, so playback can level them. */
export function analyseLoudness(trackIds: string[]): Promise<LoudnessOutcome> {
  return invoke("analyse_loudness", { trackIds });
}

export function trailingSilenceEnd(trackId: string): Promise<number | null> {
  return invoke("trailing_silence_end", { trackId });
}

export function importFolder(
  folder: string,
  createPlaylist: boolean,
  playlistName: string | null,
): Promise<ImportOutcome> {
  return invoke("import_folder", { folder, createPlaylist, playlistName });
}

/** Reads the config and asks Spotify whether the credentials work. */
export function spotifyStatus(): Promise<SpotifyStatus> {
  return invoke("spotify_status");
}

export function spotifyAccount(connect: boolean): Promise<SpotifyAccount | null> {
  return invoke("spotify_account", { connect });
}

export function cachedSpotifyAccount(): Promise<SpotifyAccount | null> {
  return invoke("spotify_cached_account");
}

export function spotifyConnect(): Promise<boolean> {
  return invoke("spotify_connect");
}

export function spotifySignOut(): Promise<void> {
  return invoke("spotify_sign_out");
}

export function spotifyCancelSignIn(): Promise<void> {
  return invoke("spotify_cancel_sign_in");
}

export function loadImportCredentials(
  service: "spotify" | "tidal",
): Promise<{ clientId: string; clientSecret: string; countryCode: string }> {
  return invoke("load_import_credentials", { service });
}

export function saveImportCredentials(
  service: "spotify" | "tidal",
  clientId: string,
  clientSecret: string,
  countryCode: string | null,
): Promise<void> {
  return invoke("save_import_credentials", { service, clientId, clientSecret, countryCode });
}

/** Opens the folder holding the config `.env`, writing the template first. */
export function openSpotifyConfig(): Promise<void> {
  return invoke("open_spotify_config");
}

/**
 * Opens the download log. It holds the last YouTube-based download's yt-dlp
 * output, which is where a song that would not download says why.
 */
export function openImportLog(): Promise<void> {
  return invoke("open_import_log");
}

/** Where that log lives, so the dialog can say. */
export function importLogPath(): Promise<string> {
  return invoke("import_log_path");
}

/**
 * Reads a Spotify link and reports which of its tracks the library already has,
 * so the dialog can ask about them before anything is downloaded.
 */
export function spotifyPlan(url: string): Promise<ImportPlan> {
  return invoke("spotify_plan", { url });
}

/** Downloads a Spotify playlist or track into the library. */
export function importSpotify(url: string, downloadDuplicates: boolean): Promise<ImportOutcome> {
  return invoke("spotify_import", { url, downloadDuplicates });
}

/** Reads the config and reports what Deezer needs: the download tools, nothing else. */
export function deezerStatus(): Promise<DeezerStatus> {
  return invoke("deezer_status");
}

/**
 * Reads a Deezer link and reports which of its tracks the library already has,
 * so the dialog can ask about them before anything is downloaded.
 */
export function deezerPlan(url: string): Promise<ImportPlan> {
  return invoke("deezer_plan", { url });
}

/** Downloads a Deezer playlist, album or track into the library. */
export function importDeezer(url: string, downloadDuplicates: boolean): Promise<ImportOutcome> {
  return invoke("deezer_import", { url, downloadDuplicates });
}

export function tidalStatus(): Promise<TidalStatus> {
  return invoke("tidal_status");
}

export function tidalAuthStart(): Promise<string> {
  return invoke("tidal_auth_start");
}

export function tidalAuthFinish(redirectUrl: string): Promise<boolean> {
  return invoke("tidal_auth_finish", { redirectUrl });
}

export function tidalAuthStatus(): Promise<boolean> {
  return invoke("tidal_auth_status");
}

export function tidalAuthSignOut(): Promise<void> {
  return invoke("tidal_auth_sign_out");
}

export function tidalAccount(): Promise<TidalAccount> {
  return invoke("tidal_account");
}

export function playlistImportActions(
  service: "spotify" | "tidal",
  playlists: { id: string; name: string; accountId?: string }[],
): Promise<PlaylistImportAction[]> {
  return invoke("playlist_import_actions", { service, playlists });
}

export function planPlaylistRefresh(service: "spotify" | "tidal", id: string, accountId?: string): Promise<PlaylistRefreshPlan> {
  return invoke("plan_playlist_refresh", { service, id, accountId });
}

export function applyPlaylistRefresh(token: string): Promise<ImportOutcome> {
  return invoke("apply_playlist_refresh", { token });
}

export function tidalPlan(url: string): Promise<ImportPlan> {
  return invoke("tidal_plan", { url });
}

export function importTidal(url: string, downloadDuplicates: boolean): Promise<ImportOutcome> {
  return invoke("tidal_import", { url, downloadDuplicates });
}

/**
 * Reads a YouTube link and reports which of its videos the library already has.
 */
export function youtubePlan(url: string): Promise<ImportPlan> {
  return invoke("youtube_plan", { url });
}

/** Downloads the exact videos a pasted YouTube link points at. */
export function importYoutube(url: string, downloadDuplicates: boolean): Promise<ImportOutcome> {
  return invoke("youtube_import", { url, downloadDuplicates });
}

/** Reads the config and reports what a pasted link needs: the download tools. */
export function youtubeStatus(): Promise<YoutubeStatus> {
  return invoke("youtube_status");
}

export async function pickWaveList(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    title: "Import a Wave playlist",
    filters: [{ name: "Wave playlist", extensions: ["wavelist"] }],
  });
  return typeof selected === "string" ? selected : null;
}

export function importWaveList(path: string, createPlaylist: boolean): Promise<ImportOutcome> {
  return invoke("import_wavelist", { path, createPlaylist });
}

export async function exportWaveList(name: string, trackIds: string[], playlistId: string | null = null): Promise<number | null> {
  const safeName = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/, "") || "Playlist";
  const path = await save({
    title: "Export a Wave playlist",
    defaultPath: `${safeName}.wavelist`,
    filters: [{ name: "Wave playlist", extensions: ["wavelist"] }],
  });
  if (!path) {
    return null;
  }
  return invoke("export_wavelist", { path, name, trackIds, playlistId });
}

export function shareText(text: string): Promise<void> {
  return invoke("share_text", { text });
}

export function shareWaveList(name: string, trackIds: string[], playlistId: string | null): Promise<void> {
  return invoke("share_wavelist", { name, trackIds, playlistId });
}

export function pickSongAudio(name: string, extension: string): Promise<string | null> {
  const safeName = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/, "") || "Song";
  return save({
    title: "Export the audio file",
    defaultPath: `${safeName}.${extension}`,
    filters: [{ name: "Audio", extensions: [extension] }],
  });
}

export function exportSongAudio(trackId: string, path: string, rendered: boolean): Promise<void> {
  return invoke("export_song_audio", { trackId, path, rendered });
}

export function shareSongAudio(trackId: string): Promise<void> {
  return invoke("share_song_audio", { trackId });
}

export function shareAnalyticsWindow(name: string, from: number, to: number): Promise<void> {
  return invoke("share_analytics_window", { name, from, to });
}

export function copySwellImage(data: string): Promise<void> {
  return invoke("copy_swell_image", { data });
}

export function pickSwellAnalytics(name: string): Promise<string | null> {
  return save({
    title: "Export the analytics database",
    defaultPath: `${safeSwellName(name)}.db`,
    filters: [{ name: "SQLite database", extensions: ["db"] }],
  });
}

function safeSwellName(name: string): string {
  return name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/, "") || "Wave Swell";
}

/** Looks lyrics up for the given songs and files them with the library. */
export function fetchLyrics(trackIds: string[]): Promise<LyricsOutcome> {
  return invoke("fetch_lyrics", { trackIds });
}

/** Restores missing cover art for the given songs. */
export function fetchCovers(trackIds: string[]): Promise<CoversOutcome> {
  return invoke("fetch_covers", { trackIds });
}

/** Looks the genre of the given songs up and writes it into their files. */
export function fetchGenres(trackIds: string[]): Promise<GenresOutcome> {
  return invoke("fetch_genres", { trackIds });
}

export function artworkColour(trackId: string, path: string): Promise<string> {
  return invoke("artwork_colour", { trackId, path });
}

export function loadLyrics(trackId: string): Promise<string | null> {
  return invoke("load_lyrics", { trackId });
}

/** Native folder picker. Returns `null` when the user cancels. */
export async function pickFolder(): Promise<string | null> {
  const selected = await open({
    directory: true,
    multiple: false,
    title: "Add a music folder",
  });
  return typeof selected === "string" ? selected : null;
}

export async function pickPhoneAudioFiles(): Promise<string[] | null> {
  const selected = await invoke<string[]>("pick_phone_audio_files");
  return selected.length > 0 ? selected : null;
}

/** Native picker for audio files on desktop. */
export async function pickAudioFiles(): Promise<string[] | null> {
  const selected = await open({
    multiple: true,
    title: "Import music",
    filters: [
      {
        name: "Audio",
        extensions: ["mp3", "flac", "m4a", "m4b", "aac", "ogg", "opus", "wav", "aiff", "aif", "wma"],
      },
    ],
  });
  if (!selected) {
    return null;
  }
  return Array.isArray(selected) ? selected : [selected];
}

export async function pickCover(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    title: "Replace cover",
    filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png", "webp", "gif", "bmp"] }],
  });
  return typeof selected === "string" ? selected : null;
}

export function replaceCover(trackId: string, path: string): Promise<Track> {
  return invoke("replace_cover", { trackId, path });
}

/** Copies files the picker handed back into the library, tags and all. */
export function importPickedFiles(paths: string[]): Promise<ImportOutcome> {
  return invoke("import_picked_files", { paths });
}

/** Walks the phone's own music folders and imports what it finds. */
export function scanPhoneMusic(): Promise<ImportOutcome> {
  return invoke("scan_phone_music");
}

export function importPhoneFolder(): Promise<ImportOutcome | null> {
  return invoke("import_phone_folder");
}

/** Raw artwork bytes, delivered over IPC rather than as a file URL. */
export function artworkBytes(path: string): Promise<ArrayBuffer> {
  return invoke("artwork_bytes", { path });
}

/** Composed cover for a collection, from up to four artwork paths. */
export function coverBytes(paths: string[]): Promise<ArrayBuffer> {
  return invoke("cover_bytes", { paths });
}

export function rememberTracks(tracks: TrackSnapshot[]): Promise<void> {
  return invoke("analytics_remember_tracks", { tracks });
}

/** Writes a listen, or updates the row the same listen already has. */
export function recordPlay(play: PlayRecord): Promise<void> {
  return invoke("analytics_record_play", { play });
}

/** Records signals that are not plays: likes, playlist edits and the like. */
export function recordAnalyticsEvents(events: AnalyticsEvent[]): Promise<void> {
  return invoke("analytics_record_events", { events });
}

export function analyticsSwell(
  from: number,
  to: number,
  bucket: SwellBucket,
  timeBucket: SwellBucket = bucket,
): Promise<SwellSummary> {
  return invoke("analytics_swell", { from, to, bucket, timeBucket });
}

/** The ranked songs in a window, each with its stream count. */
export function analyticsTopSongs(
  from: number,
  to: number,
  limit?: number,
): Promise<TopSong[]> {
  return invoke("analytics_top_songs", { from, to, limit });
}

/** How often each song has been streamed, over the whole record. */
export function analyticsPlayCounts(): Promise<Record<string, number>> {
  return invoke("analytics_play_counts");
}

/** The affinity data a recommender would start from. */
export function analyticsRecommendationSeeds(limit?: number): Promise<RecommendationSeeds> {
  return invoke("analytics_recommendation_seeds", { limit });
}

/** What the local listening record holds. */
export function analyticsStats(): Promise<AnalyticsStats> {
  return invoke("analytics_stats");
}

/** Drops every row of the listening record. */
export function clearAnalytics(): Promise<void> {
  return invoke("analytics_clear");
}

export async function pickAnalyticsImport(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    title: "Import a listening record",
    filters: [{ name: "Wave listening record", extensions: ["waveanalytics"] }],
  });
  return typeof selected === "string" ? selected : null;
}

export async function pickAnalyticsExport(): Promise<string | null> {
  return save({
    title: "Export the listening record",
    defaultPath: "listening-record.waveanalytics",
    filters: [{ name: "Wave listening record", extensions: ["waveanalytics"] }],
  });
}

export function importAnalytics(path: string): Promise<void> {
  return invoke("import_analytics", { path });
}

export function exportAnalytics(path: string): Promise<void> {
  return invoke("export_analytics", { path });
}

export function exportAnalyticsWindow(path: string, from: number, to: number): Promise<void> {
  return invoke("export_analytics_window", { path, from, to });
}

/**
 * Looks the releases up and returns a newer one, or `null` when this build is
 * the newest. What it finds is kept, so it is not looked up twice.
 */
export function checkUpdate(): Promise<UpdateInfo | null> {
  return invoke("check_update");
}

/** The update the last check found, without going near the network. */
export function updateStatus(): Promise<UpdateInfo | null> {
  return invoke("update_status");
}

/** Returns whether the installer was handed off without restarting Wave. */
export function installUpdate(): Promise<boolean> {
  return invoke("install_update");
}
