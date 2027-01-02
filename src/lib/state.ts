import { getVersion } from "@tauri-apps/api/app";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import type {
  ApiCommand,
  Collection,
  CollectionFilter,
  CollectionSort,
  AudioCut,
  Bookmark,
  EditorCutRecord,
  CoversOutcome,
  DeezerStatus,
  EqBand,
  EqContextKind,
  EqContextRule,
  EqPreset,
  EqPresetSource,
  GenresOutcome,
  ImportOutcome,
  ImportPlan,
  ImportProgress,
  ImportRecord,
  LibraryInfo,
  LibraryUpdateOutcome,
  LibraryUpdateProgress,
  LibraryUpdateStatus,
  LinuxNativePlaybackStatus,
  LyricLine,
  NativePlaybackTrack,
  LoudnessUpdate,
  LyricsOutcome,
  PendingTrack,
  PersistedState,
  Playback,
  PlayerReport,
  Playlist,
  PlaylistMode,
  PlaylistRefreshPlan,
  RecommendStatus,
  ScanSummary,
  Session,
  Settings,
  SpotifyStatus,
  TidalStatus,
  Track,
  TrackMetadata,
  UpdateInfo,
  UpdateProgress,
  WindowSlot,
  YoutubeStatus,
} from "../types";
import {
  flushAnalytics,
  handoffPlaybackToNative,
  mountAnalytics,
  notePlaybackError,
  noteTrackEnded,
  prepareAnalyticsTransfer,
  reclaimPlaybackOwnership,
  recordEvent,
  rememberTracks,
  suspendAnalytics,
} from "./analytics";
import { uiActive } from "./activity";
import { nearbyArtwork } from "./artwork-priority";
import { AndroidAudioEngine, nextForegroundCut, type NativeSnapshot } from "./android-audio";
import { AudioEngine, trackAudioPath } from "./audio";
import { mountAudioWatchdog } from "./audio-watchdog";
import { audiobookRewindMs, chapterIndex, playbackChapters, type PlaybackChapter } from "./audiobook";
import { mediaTypeOf } from "./audiobook-identification";
import { DEFAULT_AUTOMIX_SETTINGS, effectiveAutomixSampleRate, transitionFor as resolveTransition } from "./automix";
import type { ResolvedTransition } from "./automix";
import type { EqProfile } from "./autoeq";
import { COLLECTION_FILTERS, audiobookCollectionId, buildCollections, findCollection, isUnknownCollection, sortAlbumTracks } from "./collections";
import { FALLBACK_COLOUR, colourFromId, isUsableAccent } from "./colour";
import { device, isAndroidPlatform, isWebKitGtk } from "./device";
import { DEFAULT_EQ_BANDS, EqChain } from "./eq";
import * as ipc from "./ipc";
import { plural } from "./format";
import { gainFor } from "./loudness";
import { LinuxNativeAudioEngine } from "./linux-native-audio";
import { parseLrc } from "./lrc";
import { MAX_VOLUME, MIN_VOLUME, Player, easeOutCubic } from "./player";
import { acknowledgeProfileSwitch, activeProfileId, currentProfiles, loadProfiles, profileStorageKey } from "./profiles";
import { newestSession, readSessionRecovery, SESSION_RECOVERY_KEY } from "./session-recovery";
import { editedTime, sourceTime } from "./song-edit";
import { startupMark } from "./startup-timing";
import { isOverlayShowing } from "../ui/overlay-coordinator";
import { PROFILE_TRANSITION_KEY, showProfileTransition, showProfileTransitionError, showProfileTransitionRetry } from "../ui/startup";

/** Follows whatever the current artwork produced. */
export const ADAPTIVE_THEME = "adaptive";

/** How many custom accents are remembered. */
export const RECENT_THEME_LIMIT = 3;

/** Sent by the backend when it changes a setting without the UI asking. */
const SETTINGS_EVENT = "settings-changed";

/** Follows one link import, track by track, whichever service it came from. */
const SOURCE_PROGRESS_EVENT = "source-import";

/** Sent when the config `.env` is saved, so the setup can be re-checked. */
const CONFIG_EVENT = "config-changed";

/** Follows one lyrics fetch, song by song. */
const LYRICS_PROGRESS_EVENT = "lyrics-fetch";

/** Follows one covers fetch, song by song. */
const COVERS_PROGRESS_EVENT = "covers-fetch";

/** Follows one genre pass, song by song. */
const GENRES_PROGRESS_EVENT = "genres-fetch";

/** Sent as each song is filed into the library, so a download shows up live. */
const LANDED_EVENT = "library-landed";
const FOLDER_PROGRESS_EVENT = "folder-import-progress";

/** Follows one loudness pass, song by song. */
const LOUDNESS_EVENT = "loudness-scan";

/** Follows one playlist generation, phase by phase. */
const GENERATE_PROGRESS_EVENT = "playlist-generate";

/** Follows one update download, so the popup can show how far it has got. */
const UPDATE_PROGRESS_EVENT = "update-progress";
const UPDATE_OFFER_EVENT = "update-offer";

/** Sent when the local API scans or deletes, so the window follows the change. */
const LIBRARY_CHANGED_EVENT = "library-changed";

/** Sent when the local API writes likes, playlists or settings. */
const STATE_CHANGED_EVENT = "state-changed";

const ANALYTICS_CHANGED_EVENT = "analytics-changed";

/** How long a burst of saves is left to settle before re-checking. */
const CONFIG_SETTLE_MS = 400;

/** Where `m` on its own puts the mini player. */
const MINI_CORNER = 4;

export interface AppState {
  ready: boolean;
  /** The version this build is running, empty until the backend has said. */
  appVersion: string;
  scanning: boolean;
  tracks: Track[];
  tracksById: Map<string, Track>;
  collections: Collection[];
  /** Bumped whenever the collections are rebuilt, so a pane can tell cheaply. */
  collectionsRevision: number;
  root: string;
  skipped: number;
  scanErrors: string[];
  /** What the library holds on disk, `null` when it could not be read. */
  libraryInfo: LibraryInfo | null;
  libraryUpdateStatus: LibraryUpdateStatus | null;
  libraryUpdateProgress: LibraryUpdateProgress | null;
  libraryUpdateCancelling: boolean;
  libraryUpdateResult: LibraryUpdateOutcome | null;
  libraryUpdateError: string | null;
  likes: Set<string>;
  bookmarks: Record<string, Bookmark[]>;
  playlists: Playlist[];
  /** Pending entries by id, so a row can be drawn before it is downloaded. */
  pendingById: Map<string, PendingTrack>;
  /** Whether generation is offered yet, `null` until the first read lands. */
  recommend: RecommendStatus | null;
  /** The last few imports, newest first. */
  recentImports: ImportRecord[];
  /** One saved window frame per shortcut slot, `null` while unset. */
  windowSlots: (WindowSlot | null)[];
  /** Track id -> `#rrggbb`, mirrored from the persisted cache. */
  colours: Map<string, string>;
  settings: Settings;
  filter: CollectionFilter;
  query: string;
  sort: CollectionSort;
  /** Track id -> how often it has been streamed, for the orders that need it. */
  playCounts: Map<string, number>;
  analyticsRevision: number;
  libraryOpen: boolean;
  queueOpen: boolean;
  recents: string[];
  search: string;
  lyrics: LyricLine[];
  lyricsTrackId: string | null;
  lyricsLoading: boolean;
  /** Transient message shown in the status strip. */
  notice: string | null;
  noticeOverLibrary: boolean;
  folderImport: string | null;
  localImportResult: string | null;
  /** What the import dialog shows about the Spotify credentials. */
  spotify: SpotifyStatus | null;
  spotifyChecking: boolean;
  /** What it shows about Deezer, which needs the download tools. */
  deezer: DeezerStatus | null;
  deezerChecking: boolean;
  tidal: TidalStatus | null;
  tidalChecking: boolean;
  tidalAuth: boolean | null;
  tidalAuthChecking: boolean;
  tidalAuthError: string | null;
  /** What it shows about a pasted link, which needs the same tools. */
  youtube: YoutubeStatus | null;
  youtubeChecking: boolean;
  /** The link import in flight, `null` when nothing is running. */
  importing: ImportProgress | null;
  transferProgress: ImportProgress | null;
  /** The generation in flight, and its last result. */
  generateProgress: ImportProgress | null;
  /** The download in flight, and its last result. */
  downloadProgress: ImportProgress | null;
  /** The playlist the download in flight is for. */
  downloadPlaylistId: string | null;
  /** The lyrics fetch in flight, and its last result. */
  lyricsProgress: ImportProgress | null;
  /** The covers fetch in flight, and its last result. */
  coversProgress: ImportProgress | null;
  /** The genre pass in flight, and its last result. */
  genresProgress: ImportProgress | null;
  /** How far the loudness pass has got, `null` when nothing is being measured. */
  analysing: { done: number; total: number } | null;
  /** The newer release the last check found, `null` when there is none. */
  update: UpdateInfo | null;
  /** True while a check is in flight. */
  updateChecking: boolean;
  /** How far an update download has got, `null` when nothing is being installed. */
  updateProgress: UpdateProgress | null;
  /** What a check or an install said when it went wrong. */
  updateError: string | null;
}

let profileSwitching = false;
let profileReady = false;

export function profileSwitchInProgress(): boolean {
  return profileSwitching;
}

export function profileInitialised(): boolean {
  return profileReady;
}

export function profileWorkInProgress(): boolean {
  return !profileReady || currentProfiles()?.restoreOnSwitch === true || !state.ready ||
    state.scanning || state.folderImport !== null || state.analysing !== null ||
    state.libraryUpdateProgress !== null || state.updateProgress !== null || loudnessRunning ||
    genresRunning || transferPending || downloading || exporting ||
    [state.importing, state.transferProgress, state.generateProgress, state.downloadProgress,
      state.lyricsProgress, state.coversProgress, state.genresProgress].some(jobRunning) ||
    ipc.profileWorkInProgress();
}

export async function switchProfile(profileId: string): Promise<void> {
  if (profileSwitching || profileWorkInProgress()) {
    throw new Error("Wait for the current work to finish before switching profiles.");
  }
  profileSwitching = true;
  persistenceFlushing = true;
  ipc.blockProfileWork(true);
  let hideTransition = (): void => {};
  let committed = false;
  let pluginsStopped = false;
  const failures = settingsWriteFailures;
  const wasPlaying = player.snapshot().playing;
  try {
    hideTransition = showProfileTransition();
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    if (wasPlaying) {
      nativeAudio?.pauseForProfileSwitch();
      player.pause(false);
      player.finishTransitions();
      if (linuxNativeAudio?.active || linuxNativeAudio?.pending) {
        const paused = await linuxNativeAudio.command(linuxCommand("pause", { flag: false }));
        if (paused.report.playing) throw new Error("Could not pause playback.");
      }
    }
    if (persistTimer !== null) window.clearTimeout(persistTimer);
    if (volumeTimer !== null) window.clearTimeout(volumeTimer);
    if (autosaveTimer !== null) window.clearInterval(autosaveTimer);
    if (checkpointTimer !== null) window.clearInterval(checkpointTimer);
    persistTimer = null;
    volumeTimer = null;
    autosaveTimer = null;
    checkpointTimer = null;
    await Promise.all([settingsWrites, likesWrites, playlistsWrites, bookmarksWrites, audiobookSnapshots]);
    while (volumeUnsaved) {
      if (!(await saveVolume())) throw new Error("Could not save the volume.");
    }
    await flushEq();
    if (eqUnsaved || settingsWriteFailures !== failures) throw new Error("Could not save the settings.");
    suspendAnalytics(true);
    await prepareAnalyticsTransfer();
    await persistSession(true, true);
    if (profileWorkInProgress()) throw new Error("Wait for the current work to finish before switching profiles.");
    if (device() === "desktop") await ipc.saveWindowGeometry();
    try {
      await (await import("./plugins")).stopPluginSystem();
      pluginsStopped = true;
    } catch (error) {
      throw new Error(`Plugins could not be stopped safely. Close and reopen Wave. ${String(error)}`);
    }
    await ipc.quiesceProfileIpc();
    window.sessionStorage.setItem(PROFILE_TRANSITION_KEY, "1");
    await ipc.switchProfile(profileId);
    committed = true;
    window.location.reload();
  } catch (error) {
    if (String(error).includes("PROFILE_SWITCH_RESTART_REQUIRED:")) {
      showProfileTransitionError("The profile could not be switched safely. Close and reopen Wave.");
      return;
    }
    if (committed) {
      showProfileTransitionRetry(error);
      return;
    }
    window.sessionStorage.removeItem(PROFILE_TRANSITION_KEY);
    hideTransition();
    suspendAnalytics(false);
    profileSwitching = false;
    persistenceFlushing = false;
    ipc.blockProfileWork(false);
    if (wasPlaying) player.play();
    if (pluginsStopped) void import("./plugins").then(({ startPluginSystem }) => startPluginSystem()).catch(() => {});
    syncLinuxNativePlayback();
    syncPersistenceTimers();
    throw error;
  }
}

const chapterCache = new Map<string, { track: Track; promise: Promise<PlaybackChapter[]>; chapters: PlaybackChapter[]; loaded: boolean }>();

export function audiobookModesAllowed(track: Track | undefined): boolean {
  return !track || state.settings.audiobookShowShuffleRepeat || mediaTypeOf(track, state.settings) !== "audiobook";
}

export function chaptersFor(track: Track | undefined): readonly PlaybackChapter[] {
  if (!track || !state.settings.audiobookChaptersEnabled || mediaTypeOf(track, state.settings) !== "audiobook") return [];
  const cached = chapterCache.get(track.id);
  return cached?.track === track ? cached.chapters : [];
}

export function loadAudiobookChapters(track: Track): Promise<PlaybackChapter[]> {
  if (!state.settings.audiobookChaptersEnabled || mediaTypeOf(track, state.settings) !== "audiobook") {
    return Promise.resolve([]);
  }
  const cached = chapterCache.get(track.id);
  if (cached?.track === track) return cached.promise;
  const entry = { track, chapters: [] as PlaybackChapter[], loaded: false, promise: Promise.resolve([] as PlaybackChapter[]) };
  entry.promise = ipc.audiobookChapters(track.id).then((chapters) => {
    entry.chapters = playbackChapters(track, chapters);
    entry.loaded = true;
    if (chapterCache.get(track.id) === entry) {
      invalidateNativeQueueTracks();
      emit();
    }
    return entry.chapters;
  }).catch((error: unknown) => {
    if (chapterCache.get(track.id) === entry) chapterCache.delete(track.id);
    throw error;
  });
  chapterCache.set(track.id, entry);
  return entry.promise;
}

export function seekToChapter(index: number): void {
  const chapters = chaptersFor(currentTrack());
  const chapter = chapters[index];
  if (chapter) player.seek(chapter.startMs);
}

function stepAudiobookChapter(direction: number): boolean {
  const chapters = chaptersFor(currentTrack());
  const index = chapterIndex(chapters, player.positionMs);
  if (index < 0) return false;
  const target = index + direction;
  if (target < 0 || target >= chapters.length) return false;
  seekToChapter(target);
  return true;
}

function ensureCurrentChapters(): void {
  const track = currentTrack();
  if (track && state.settings.audiobookChaptersEnabled && mediaTypeOf(track, state.settings) === "audiobook") {
    void loadAudiobookChapters(track).catch(() => {});
  }
}

export function loadImportCredentials(service: "spotify" | "tidal") {
  return ipc.loadImportCredentials(service);
}

export function loadSpotifyAccount(connect: boolean) {
  return ipc.spotifyAccount(connect);
}

export function loadCachedSpotifyAccount() {
  return ipc.cachedSpotifyAccount();
}

export function playlistImportActions(service: "spotify" | "tidal", playlists: { id: string; name: string; accountId?: string }[]) {
  return ipc.playlistImportActions(service, playlists);
}

export function connectSpotify() {
  return ipc.spotifyConnect();
}

export function signOutSpotify() {
  return ipc.spotifySignOut();
}

export function cancelSpotifySignIn() {
  return ipc.spotifyCancelSignIn();
}

export async function saveImportCredentials(
  service: "spotify" | "tidal",
  clientId: string,
  clientSecret: string,
  countryCode: string | null,
): Promise<void> {
  await ipc.saveImportCredentials(service, clientId, clientSecret, countryCode);
  void (service === "spotify" ? refreshSpotifyStatus() : refreshTidalStatus());
}

export async function refreshAnalytics(): Promise<void> {
  await rememberTracks(state.tracks);
  state.analyticsRevision += 1;
  emit();
  await Promise.all([loadPlayCounts(true), refreshRecommendStatus()]);
}

function applyLikes(likes: string[]): void {
  if (!sameLikes(state.likes, likes)) {
    state.likes = new Set(likes);
    refreshCollections();
  }
}

function settingsReadable(): boolean {
  return settingsPending === 0 && eqSaving === 0;
}

function persistedReadToken(): {
  id: number; settings: number; likes: number; playlists: number; bookmarks: number;
  settingsReadable: boolean; likesClean: boolean; playlistsClean: boolean; bookmarksClean: boolean;
} {
  return {
    id: ++persistedRead,
    settings: settingsEpoch,
    likes: likesEpoch,
    playlists: playlistsEpoch,
    bookmarks: bookmarksEpoch,
    settingsReadable: settingsReadable(),
    likesClean: likesPending === 0,
    playlistsClean: playlistsPending === 0,
    bookmarksClean: bookmarksPending === 0,
  };
}

function applyReadState(next: PersistedState, token: ReturnType<typeof persistedReadToken>): void {
  if (token.id !== persistedRead) {
    return;
  }
  const settings = token.settingsReadable && settingsReadable() && token.settings === settingsEpoch;
  const likes = token.likesClean && likesPending === 0 && token.likes === likesEpoch;
  const playlists = token.playlistsClean && playlistsPending === 0 && token.playlists === playlistsEpoch;
  const bookmarks = token.bookmarksClean && bookmarksPending === 0 && token.bookmarks === bookmarksEpoch;
  refreshSettingsAfterWrites ||= !settings;
  refreshLikesAfterWrites ||= !likes;
  refreshPlaylistsAfterWrites ||= !playlists;
  refreshBookmarksAfterWrites ||= !bookmarks;
  applyPersisted(next, settings, likes, playlists, bookmarks);
  refreshAfterWrites();
}

function refreshAfterWrites(): void {
  let refresh = false;
  if (refreshSettingsAfterWrites && settingsReadable()) {
    refreshSettingsAfterWrites = false;
    refresh = true;
  }
  if (refreshLikesAfterWrites && likesPending === 0) {
    refreshLikesAfterWrites = false;
    refresh = true;
  }
  if (refreshPlaylistsAfterWrites && playlistsPending === 0) {
    refreshPlaylistsAfterWrites = false;
    refresh = true;
  }
  if (refreshBookmarksAfterWrites && bookmarksPending === 0) {
    refreshBookmarksAfterWrites = false;
    refresh = true;
  }
  if (refresh) {
    void refreshPersistedState();
  }
}

async function refreshPersistedState(): Promise<void> {
  const token = persistedReadToken();
  try {
    const next = await ipc.loadState();
    applyReadState(next, token);
    emit();
  } catch {
    // The next event or scan can retry.
  }
}

const state: AppState = {
  ready: false,
  appVersion: "",
  scanning: false,
  tracks: [],
  tracksById: new Map(),
  collections: [],
  collectionsRevision: 0,
  root: "",
  skipped: 0,
  scanErrors: [],
  libraryInfo: null,
  libraryUpdateStatus: null,
  libraryUpdateProgress: null,
  libraryUpdateCancelling: false,
  libraryUpdateResult: null,
  libraryUpdateError: null,
  likes: new Set(),
  bookmarks: {},
  playlists: [],
  pendingById: new Map(),
  recommend: null,
  recentImports: [],
  windowSlots: [],
  colours: new Map(),
  settings: {
    theme: ADAPTIVE_THEME,
    tidalQuality: "max",
    volume: 70,
    normalizeVolume: true,
    trimTrailingSilence: false,
    recentColours: [],
    resumeOnLaunch: true,
    resumeCollections: true,
    shuffleMode: "no-repeats",
    generatedPlaylistSongs: 50,
    generatedPlaylistRequireYoutubeMatch: true,
    showAutomaticCollections: true,
    audiobooksInAutomaticCollections: false,
    audiobookMatchMode: "all",
    audiobookIdentifyByGenre: false,
    audiobookIdentifyByLength: false,
    audiobookExtensions: ["m4b"],
    audiobookMinMinutes: 120,
    audiobookChapters: true,
    audiobookChaptersEnabled: true,
    audiobookChapterProgress: false,
    audiobookShowShuffleRepeat: false,
    audiobookMediaButtonsSeek: true,
    audiobookProgressPercentage: false,
    audiobookPercentageOnElapsed: false,
    audiobookRewindEnabled: false,
    audiobookRewindSeconds: 30,
    audiobookIgnoreEq: false,
    audiobookIgnoreNormalisation: false,
    backgroundPlayback: true,
    stopPlaybackOnClose: false,
    headphoneBoost: true,
    reduceMotion: "system",
    font: "alte-haas",
    rememberWindow: true,
    showTitlebar: null,
    alwaysOnTop: false,
    miniPlayer: false,
    miniCorner: 4,
    miniShowShuffleRepeat: false,
    miniCoverBackground: true,
    searchAlgorithm: "substring",
    shortcutSlots: [],
    analyticsEnabled: true,
    systemMediaControls: true,
    ...(isAndroidPlatform ? {} : { discordPresence: false }),
    localApiEnabled: false,
    autoUpdate: true,
    eqEnabled: false,
    eqBands: [],
    eqAutoPreamp: true,
    eqPreampDb: 0,
    eqLimiter: true,
    eqPresets: [],
    eqActivePresetId: null,
    eqContextRules: [],
    automix: {
      ...DEFAULT_AUTOMIX_SETTINGS,
      sampleRate: effectiveAutomixSampleRate(DEFAULT_AUTOMIX_SETTINGS, device() !== "desktop" || isAndroidPlatform),
      profiles: [],
      contextRules: [],
      trackOverrides: {},
    },
  },
  filter: "all",
  query: "",
  sort: "name",
  playCounts: new Map(),
  analyticsRevision: 0,
  libraryOpen: false,
  queueOpen: false,
  recents: [],
  search: "",
  lyrics: [],
  lyricsTrackId: null,
  lyricsLoading: false,
  notice: null,
  noticeOverLibrary: false,
  folderImport: null,
  localImportResult: null,
  spotify: null,
  spotifyChecking: false,
  deezer: null,
  deezerChecking: false,
  tidal: null,
  tidalChecking: false,
  tidalAuth: null,
  tidalAuthChecking: false,
  tidalAuthError: null,
  youtube: null,
  youtubeChecking: false,
  importing: null,
  transferProgress: null,
  generateProgress: null,
  downloadProgress: null,
  downloadPlaylistId: null,
  lyricsProgress: null,
  coversProgress: null,
  genresProgress: null,
  analysing: null,
  update: null,
  updateChecking: false,
  updateProgress: null,
  updateError: null,
};

const listeners = new Set<() => void>();

let confirmedSettings: Settings | null = null;
let settingsWrites: Promise<void> = Promise.resolve();
let settingsPending = 0;
let miniPlayerWritesPending = 0;
let miniPlayerExitVersion: number | null = null;
let settingsEpoch = 0;
let settingsVersion = 0;
let settingsWriteFailures = 0;
const settingVersions: Partial<Record<keyof Settings, number>> = {};
let likesWrites: Promise<void> = Promise.resolve();
let likesPending = 0;
let likesEpoch = 0;
let playlistsWrites: Promise<void> = Promise.resolve();
let playlistsPending = 0;
let playlistsEpoch = 0;
let bookmarksWrites: Promise<void> = Promise.resolve();
let bookmarksPending = 0;
let bookmarksEpoch = 0;
let persistedRead = 0;
let refreshSettingsAfterWrites = false;
let refreshLikesAfterWrites = false;
let refreshPlaylistsAfterWrites = false;
let refreshBookmarksAfterWrites = false;

function markSettingsPatch(patch: Partial<Settings>): Partial<Record<keyof Settings, number>> {
  const versions: Partial<Record<keyof Settings, number>> = {};
  for (const key of Object.keys(patch) as (keyof Settings)[]) {
    const version = ++settingsVersion;
    settingVersions[key] = version;
    versions[key] = version;
  }
  settingsEpoch += 1;
  return versions;
}

function currentSettingVersions(patch: Partial<Settings>): Partial<Record<keyof Settings, number>> {
  const versions: Partial<Record<keyof Settings, number>> = {};
  for (const key of Object.keys(patch) as (keyof Settings)[]) {
    versions[key] = settingVersions[key];
  }
  return versions;
}

function applySettingsFields(
  settings: Settings,
  versions: Partial<Record<keyof Settings, number>>,
): void {
  const patch: Partial<Settings> = {};
  for (const key of Object.keys(versions) as (keyof Settings)[]) {
    if (settingVersions[key] === versions[key]) {
      Object.assign(patch, { [key]: settings[key] });
    }
  }
  const previous = state.settings;
  state.settings = {
    ...state.settings,
    ...patch,
    automix: { ...DEFAULT_AUTOMIX_SETTINGS, ...state.settings.automix, ...patch.automix },
  };
  syncAudiobookIdentification(previous);
  if (previous.shuffleMode !== state.settings.shuffleMode) player.refreshShuffle();
  syncNativePlaybackSettings();
  applyEqualiser();
  reloadForSampleRateChange(previous);
  syncTrailingSilenceTrim();
}

function applyPlaylists(playlists: Playlist[]): void {
  if (!samePlaylists(state.playlists, playlists)) {
    state.playlists = playlists;
    state.pendingById = indexPending(playlists);
    refreshCollections();
  }
}

export function miniPlayerTransitionPending(): boolean {
  return miniPlayerWritesPending > 0;
}

export function miniPlayerExitInProgress(): boolean {
  return miniPlayerExitVersion !== null && miniPlayerExitVersion === settingVersions.miniPlayer;
}

export function miniPlayerEntryBlocked(): boolean {
  return state.libraryOpen || state.queueOpen || isOverlayShowing();
}

function queueSettingsWrite(
  patch: Partial<Settings>,
  versions = markSettingsPatch(patch),
  save: (patch: Partial<Settings>) => Promise<PersistedState> = ipc.patchSettings,
  restoreOnFailure = true,
): Promise<void> {
  settingsPending += 1;
  if (patch.miniPlayer !== undefined) miniPlayerWritesPending += 1;
  settingsEpoch += 1;
  const operation = settingsWrites.then(async () => {
    if (patch.miniPlayer === false) miniPlayerExitVersion = versions.miniPlayer ?? null;
    try {
      const next = await save(patch);
      confirmedSettings = next.settings;
      applySettingsFields(next.settings, versions);
      emit();
    } catch (error) {
      settingsWriteFailures += 1;
      if (restoreOnFailure && confirmedSettings) {
        applySettingsFields(confirmedSettings, versions);
        emit();
      }
      throw error;
    } finally {
      if (patch.miniPlayer === false) miniPlayerExitVersion = null;
    }
  }).finally(() => {
    settingsPending -= 1;
    if (patch.miniPlayer !== undefined) {
      miniPlayerWritesPending -= 1;
      emit();
    }
    settingsEpoch += 1;
    refreshAfterWrites();
  });
  settingsWrites = operation.catch(() => {});
  return operation;
}

async function waitForSettingsWrites(): Promise<void> {
  while (settingsPending > 0) {
    await settingsWrites;
  }
}

function queueLikesWrite(write: () => Promise<PersistedState>): Promise<PersistedState> {
  likesPending += 1;
  likesEpoch += 1;
  const operation = likesWrites.then(async () => {
    const next = await write();
    applyLikes(next.likes ?? []);
    return next;
  }).finally(() => {
    likesPending -= 1;
    likesEpoch += 1;
    refreshAfterWrites();
  });
  likesWrites = operation.then(() => {}, () => {});
  return operation;
}

function queuePlaylistWrite(write: () => Promise<PersistedState>): Promise<PersistedState> {
  playlistsPending += 1;
  playlistsEpoch += 1;
  const operation = playlistsWrites.then(async () => {
    const next = await write();
    applyPlaylists(next.playlists ?? []);
    return next;
  }).finally(() => {
    playlistsPending -= 1;
    playlistsEpoch += 1;
    refreshAfterWrites();
  });
  playlistsWrites = operation.then(() => {}, () => {});
  return operation;
}

function queueBookmarkWrite(write: () => Promise<PersistedState>): Promise<PersistedState> {
  bookmarksPending += 1;
  bookmarksEpoch += 1;
  const operation = bookmarksWrites.then(async () => {
    const next = await write();
    state.bookmarks = next.bookmarks ?? {};
    emit();
    return next;
  }).finally(() => {
    bookmarksPending -= 1;
    bookmarksEpoch += 1;
    refreshAfterWrites();
  });
  bookmarksWrites = operation.then(() => {}, () => {});
  return operation;
}

/** Ids whose colour has been requested but not resolved yet. */
const coloursInFlight = new Set<string>();
const colourQueue: string[] = [];
let drainingColours = false;

export type ArtworkTier = "now" | "queue" | "background" | "prefetch" | "idle";
type ArtworkWorkTier = ArtworkTier | "priority";

const TIER_PRIORITY: Record<ArtworkTier, number> = { now: 0, queue: 1, background: 2, prefetch: 3, idle: 4 };
const TIER_CONCURRENCY: Record<ArtworkTier, number> = { now: 1, queue: 7, background: 2, prefetch: 2, idle: 0 };
const PHONE_ARTWORK_READS = 3;
const PHONE_ARTWORK_URLS = 64;
/** Track id -> object URL for its artwork. */
const artworkUrls = new Map<string, string>();
const artworkPending = new Map<string, ArtworkTier>();
const artworkInFlight = new Set<string>();
const artworkRunning: Record<ArtworkTier, number> = { now: 0, queue: 0, background: 0, prefetch: 0, idle: 0 };
let artworkPriority = new Set<string>();
let artworkPriorityNeedsRender = false;
/** Tracks whose artwork could not be read; not retried this session. */
const artworkFailed = new Set<string>();

let emitScheduled = false;

/** The filter chain every element the engine makes is fed through. */
const eq = new EqChain({ latencyHint: "playback" });

/** The chain itself, so the overlay can read the curve and the spectrum. */
export const eqChain = eq;

let corsRetryTrack: string | null = null;
const trailingSilenceResults = new Map<string, Promise<number | null>>();
let activeTrailingSilenceKey: string | null = null;

const audioHandlers = {
  onBeforeLoad: () => {
    syncPlaybackEqualiser();
    if (corsRetryTrack !== null && corsRetryTrack !== player.currentId) {
      corsRetryTrack = null;
      engine.enableCors();
    }
  },
  onEnded: () => {
    noteTrackEnded();
    rememberAudiobookPosition(player.positionMs);
    player.handleEnded();
  },
  onLoaded: () => {
    if (corsRetryTrack !== null && engine.element.readyState >= HTMLMediaElement.HAVE_METADATA) {
      corsRetryTrack = null;
      eq.block("cors");
      if (state.settings.eqEnabled) {
        setNotice("This system will not let Wave read the audio, so the equaliser is off.");
      } else {
        emit();
      }
    }
    player.handleLoaded();
  },
  onPlaying: () => player.handlePlaying(),
  onPause: () => player.handlePaused(),
  onError: () => {
    if (corsRetryTrack !== null) {
      corsRetryTrack = null;
      engine.enableCors();
    }
    const title = currentTrack()?.title;
    setNotice(title
      ? `Could not play "${title}". Check that the audio file is available and supported.`
      : "Could not play this song. Check that the audio file is available and supported.");
    notePlaybackError();
    player.handleError();
  },
  onCorsRefused: handleCorsRefused,
  onBuffering: (durationMs, element) => {
    console.warn(`Audio buffering lasted ${Math.round(durationMs)}ms. ` +
      `Ready ${element.readyState}, network ${element.networkState}, hidden ${document.hidden}.`);
  },
  shouldReplace: (element) => eq.canBypass && eq.hasSource(element),
  onElement: (element, phase) => {
    if (phase === "created") {
      eq.attach(element);
    } else {
      eq.detach(element);
    }
  },
  onCutOutput: (element) => createCutPreviewOutput(element),
} satisfies import("./audio").AudioEngineHandlers;

const nativeAudio = isAndroidPlatform && window.waveNativePlayback
  ? new AndroidAudioEngine(audioHandlers, () => {
    noteTrackEnded();
    rememberAudiobookPosition(player.positionMs);
    if (!uiActive()) return;
    const snapshot = player.snapshot();
    const playback = audiobookModesAllowed(currentTrack()) ? snapshot : { ...snapshot, repeat: "off" };
    if (nextForegroundCut(playback, (id) => state.tracksById.get(id))) player.handleEnded();
  }, (path) => {
    const track = state.tracksById.get(player.currentId ?? "");
    return track?.path === path && audioStreamBase ? audioPath(track) : null;
  }, () => setNotice("Songs with audio cuts pause when Wave is in the background."))
  : null;
const linuxNativeAudio = isWebKitGtk && !isAndroidPlatform && isTauri()
  ? new LinuxNativeAudioEngine(audioHandlers)
  : null;
const engine = nativeAudio ?? linuxNativeAudio ?? new AudioEngine(audioHandlers);
let nativeSnapshot: NativeSnapshot | null = null;
let linuxNativeStatus: LinuxNativePlaybackStatus | null = null;
let applyingLinuxNativeStatus = false;

let nativeBackgroundPlaybackSent: boolean | undefined;
let nativeStopPlaybackOnCloseSent: boolean | undefined;
let nativeHeadphoneBoostSent: boolean | undefined;
let nativeAudiobookRewindSent = "";
let nativeAudiobookMediaButtonsSeekSent: boolean | undefined;

function syncNativePlaybackSettings(): void {
  if (!nativeAudio) return;
  const background = state.settings.backgroundPlayback ?? true;
  if (background !== nativeBackgroundPlaybackSent) {
    nativeBackgroundPlaybackSent = background;
    nativeAudio.send({ type: "background", enabled: background });
  }
  const stopOnClose = state.settings.stopPlaybackOnClose ?? false;
  if (stopOnClose !== nativeStopPlaybackOnCloseSent) {
    nativeStopPlaybackOnCloseSent = stopOnClose;
    nativeAudio.send({ type: "stopOnClose", enabled: stopOnClose });
  }
  const boost = state.settings.headphoneBoost ?? true;
  if (boost !== nativeHeadphoneBoostSent) {
    nativeHeadphoneBoostSent = boost;
    nativeAudio.send({ type: "headphoneBoost", enabled: boost });
  }
  const mediaButtonsSeek = state.settings.audiobookMediaButtonsSeek ?? true;
  if (mediaButtonsSeek !== nativeAudiobookMediaButtonsSeekSent) {
    nativeAudiobookMediaButtonsSeekSent = mediaButtonsSeek;
    nativeAudio.send({ type: "audiobookMediaButtonsSeek", enabled: mediaButtonsSeek });
  }
  const rewind = {
    enabled: state.settings.audiobookRewindEnabled,
    seconds: state.settings.audiobookRewindSeconds,
  };
  const key = JSON.stringify(rewind);
  if (key !== nativeAudiobookRewindSent) {
    nativeAudiobookRewindSent = key;
    nativeAudio.send({ type: "audiobookRewind", settings: rewind });
  }
}

let nativeEqualiserSent = "";
let playbackEqualiserEnabled: boolean | null = null;

function audiobookBypass(track: Track | undefined, enabled: boolean): boolean {
  return enabled && track !== undefined && mediaTypeOf(track, state.settings) === "audiobook";
}

function syncPlaybackEqualiser(force = false): void {
  const enabled = state.settings.eqEnabled && !audiobookBypass(currentTrack(), state.settings.audiobookIgnoreEq);
  if (!force && enabled === playbackEqualiserEnabled) return;
  playbackEqualiserEnabled = enabled;
  eq.apply({ ...state.settings, eqEnabled: enabled });
}

function applyEqualiser(): void {
  syncPlaybackEqualiser(true);
  if (linuxNativeAudio && state.ready) {
    syncLinuxNativePlayback();
  }
  if (!nativeAudio || !state.ready) return;
  const settings = {
    enabled: state.settings.eqEnabled,
    bands: state.settings.eqBands,
    autoPreamp: state.settings.eqAutoPreamp,
    preampDb: state.settings.eqPreampDb,
    limiter: state.settings.eqLimiter,
    ignoreAudiobooks: state.settings.audiobookIgnoreEq,
  };
  const key = JSON.stringify(settings);
  if (key === nativeEqualiserSent) return;
  nativeEqualiserSent = key;
  nativeAudio.send({ type: "equaliser", settings });
}

function reloadForSampleRateChange(previous: Settings): void {
  if (previous.automix.sampleRate === state.settings.automix.sampleRate ||
      nativeAudio || linuxNativeAudio?.active || linuxNativeAudio?.pending || !state.ready) {
    return;
  }
  player.reloadCurrent();
}

let audioStreamBase: string | null = null;

const metadataCleanup = new Map<string, string>();

function cleanMetadataEdits(): void {
  for (const [id, path] of metadataCleanup) {
    if (engine.uses(path)) continue;
    metadataCleanup.delete(id);
    void ipc.cleanupTrackEdit(id).catch(() => {
      window.setTimeout(() => {
        if (!engine.uses(path)) {
          void ipc.cleanupTrackEdit(id).catch(() => {});
        } else {
          metadataCleanup.set(id, path);
        }
      }, 500);
    });
  }
}

engine.onRelease(cleanMetadataEdits);

function audioPath(track: Track): string {
  return trackAudioPath(track.path, track.id, audioStreamBase);
}

export function previewAudioPath(track: Track): string {
  return audioPath(track);
}

export function previewStagedAudioPath(path: string): string {
  const id = /(?:^|[\\/])\.song-editor-([0-9a-f-]+)\.[^.]+$/i.exec(path)?.[1];
  return audioStreamBase && id ? `${audioStreamBase}/editor-${id}` : path;
}

/**
 * A file that will not be handed to Web Audio is loaded again without it, so
 * the equaliser steps aside rather than costing plain playback.
 */
function handleCorsRefused(): void {
  engine.disableCors();
  corsRetryTrack = player.currentId;
  player.reloadCurrent();
}

export const player: Player = new Player(engine, (trackId) => {
  const track = state.tracksById.get(trackId);
  return track
    ? {
      path: nativeAudio || linuxNativeAudio?.active || linuxNativeAudio?.pending ? track.path : audioPath(track),
      durationMs: track.durationMs,
      sourceDurationMs: track.sourceDurationMs,
      audioCuts: track.audioCuts,
      audioCutError: track.audioCutError,
      mediaType: nativeAudio ? mediaTypeOf(track, state.settings) : undefined,
      gain: trackGain(track),
    }
    : undefined;
}, (message) => setNotice(`Could not play this song: ${message}`), (trackId) => {
  if (nativeAudio?.usesNativePlayer || linuxNativeAudio?.active || linuxNativeAudio?.pending) return 0;
  return audiobookRewindMs(state.tracksById.get(trackId), state.settings);
}, (direction) => stepAudiobookChapter(direction), (trackId) => audiobookModesAllowed(state.tracksById.get(trackId)),
  () => state.settings.shuffleMode ?? "no-repeats", (trackId) => state.tracksById.get(trackId),
  (fromId, toId, trigger, shuffled): ResolvedTransition | undefined => {
    if (linuxNativeAudio?.active || linuxNativeAudio?.pending) {
      return undefined;
    }
    const playlistId = player.snapshot().sourceId;
    return resolveTransition(
      state.settings.automix,
      { track: state.tracksById.get(fromId), playlistId },
      { track: state.tracksById.get(toId), playlistId },
      trigger,
      shuffled,
    );
  }, () => {
    noteTrackEnded();
    rememberAudiobookPosition(player.positionMs);
  });

player.onChange(ensureCurrentChapters);
player.onChange(syncTrailingSilenceTrim);
subscribe(ensureCurrentChapters);

eq.onRoutingChange(() => {
  if (eq.canBypass && eq.hasSource(engine.element)) {
    engine.bypass();
  } else {
    engine.cancelBypass();
  }
  if (linuxNativeAudio && state.ready) {
    syncLinuxNativePlayback();
  }
});

if (nativeAudio) {
  nativeAudio.onState((snapshot) => {
    const eqChanged = snapshot.eqActive !== nativeSnapshot?.eqActive ||
      snapshot.eqPreampDb !== nativeSnapshot?.eqPreampDb;
    nativeSnapshot = snapshot;
    if (pendingPlayback && player.snapshot().queueRevision === pendingQueueRevision && snapshot.playback?.order.length) {
      const cursor = snapshot.currentId && snapshot.playback.order[snapshot.playback.cursor] !== snapshot.currentId
        ? snapshot.playback.order.indexOf(snapshot.currentId) : snapshot.playback.cursor;
      pendingPlayback = {
        ...snapshot.playback,
        cursor: cursor < 0 ? snapshot.playback.cursor : cursor,
        positionMs: snapshot.positionMs,
      };
    }
    const track = snapshot.currentId ? state.tracksById.get(snapshot.currentId) : undefined;
    if (state.ready && track && track.path === snapshot.path) {
      if (!pendingPlayback && snapshot.playback?.order?.length && !sameNativeOrder(player.snapshot().order, snapshot.playback.order)) {
        restorePlayback(snapshot.playback, { playing: snapshot.playing }, true);
      }
      player.followNative(track.id, snapshot.playing, snapshot.cursor);
      if (player.currentId === track.id) rememberAudiobookPosition(player.positionMs);
    }
    if (state.ready && eqChanged) emit();
  });
} else if (linuxNativeAudio) {
  linuxNativeAudio.onState((status) => {
    linuxNativeStatus = status;
    if (state.ready) {
      applyLinuxNativeStatus(status);
    }
  });
} else {
  mountAudioWatchdog(engine, player, (message) => {
    console.warn(message);
  });
}

/** The gain a song plays at, or `1` while normalization is switched off. */
function trackGain(track: Track): number {
  return state.settings.normalizeVolume && !audiobookBypass(track, state.settings.audiobookIgnoreNormalisation)
    ? gainFor(track) : 1;
}

function syncTrailingSilenceTrim(): void {
  const track = currentTrack();
  if (!state.ready || !state.settings.trimTrailingSilence || !track ||
      mediaTypeOf(track, state.settings) !== "music") {
    activeTrailingSilenceKey = null;
    if (player.currentId) player.setTrimmedEndMs(player.currentId, null);
    return;
  }

  const sourceKey = JSON.stringify([track.id, track.path, track.sourceDurationMs ?? track.durationMs]);
  const currentKey = JSON.stringify([sourceKey, track.audioCuts ?? []]);
  if (activeTrailingSilenceKey === currentKey) return;
  activeTrailingSilenceKey = currentKey;

  let result = trailingSilenceResults.get(sourceKey);
  if (!result) {
    result = ipc.trailingSilenceEnd(track.id).catch(() => null);
    trailingSilenceResults.set(sourceKey, result);
  }
  void result.then((sourceEnd) => {
    if (sourceEnd === null || activeTrailingSilenceKey !== currentKey ||
        player.currentId !== track.id || !state.settings.trimTrailingSilence) return;
    const editedEnd = editedTime(sourceEnd, track.audioCuts ?? []);
    player.setTrimmedEndMs(track.id, editedEnd < track.durationMs ? editedEnd : null);
  });
}

export function usesNativePlayback(): boolean {
  return nativeAudio !== null || linuxNativeAudio?.active === true;
}

type NativeQueueTrack = NativePlaybackTrack;

let nativeQueueTracks: NativeQueueTrack[] = [];
let nativeQueueTracksKey = "";
let nativeQueueTracksRevision = -1;
let nativeQueueTracksById: Map<string, Track> | null = null;
let nativeQueueColours: Map<string, string> | null = null;
let nativeQueueNormalise: boolean | null = null;
let nativeQueueTrackVersion = 0;
let nativeQueueTracksVersion = -1;
let nativeQueuePlaybackSent = "";
let nativeQueueTracksSent = "";
let linuxNativeQueueSent = "";
let linuxNativeReportSent: PlayerReport | null = null;
let linuxNativePending = "";
let linuxNativeCommandId = 0;
let linuxNativeWired = false;
let linuxNativeWasActive = false;
let linuxNativeFallback: { playback: Playback; playing: boolean; volume: number } | null = null;
let linuxNativeIntent: PlayerReport | null = null;
let linuxNativeDeferredSeek: number | null = null;
let linuxNativeSourceRefresh: { trackId: string; positionMs: number } | null = null;
let linuxNativeOperation = 0;
let linuxNativeActivationBlocked = false;
let linuxNativeActivationBlockedKey = "";
let linuxNativeReportQueueRevision = -1;
let linuxNativeReportOrder: string[] = [];
let linuxNativeReportSourceOrder: string[] = [];

function invalidateNativeQueueTracks(): void {
  nativeQueueTrackVersion += 1;
}

let audiobookSnapshots = Promise.resolve();

function syncAudiobookIdentification(previous: Settings): void {
  const current = state.settings;
  const track = currentTrack();
  const modesPreviouslyAllowed = !track || previous.audiobookShowShuffleRepeat ||
    mediaTypeOf(track, previous) !== "audiobook";
  const unchanged = previous.audiobookMatchMode === current.audiobookMatchMode &&
      previous.audiobookIdentifyByGenre === current.audiobookIdentifyByGenre &&
      previous.audiobookIdentifyByLength === current.audiobookIdentifyByLength &&
      sameList(previous.audiobookExtensions, current.audiobookExtensions) &&
      (!current.audiobookIdentifyByLength || previous.audiobookMinMinutes === current.audiobookMinMinutes);
  if (!unchanged || previous.audiobookChapters !== current.audiobookChapters ||
      previous.audiobooksInAutomaticCollections !== current.audiobooksInAutomaticCollections) {
    refreshCollections();
  }
  if (!unchanged || previous.audiobookIgnoreNormalisation !== current.audiobookIgnoreNormalisation ||
      previous.audiobookChaptersEnabled !== current.audiobookChaptersEnabled ||
      previous.audiobookShowShuffleRepeat !== current.audiobookShowShuffleRepeat) {
    invalidateNativeQueueTracks();
  }
  if (!unchanged || previous.audiobookIgnoreNormalisation !== current.audiobookIgnoreNormalisation ||
      previous.normalizeVolume !== current.normalizeVolume) {
    player.refreshGain();
  }
  player.reconcilePlaybackModes(modesPreviouslyAllowed);
  if ((!unchanged || !previous.analyticsEnabled) && current.analyticsEnabled && state.tracks.length > 0) {
    audiobookSnapshots = audiobookSnapshots.then(async () => {
      await rememberTracks(state.tracks);
      state.analyticsRevision += 1;
      emit();
    });
  }
}

function nativeTracksFor(order: readonly string[], revision: number, sourceOrder: readonly string[] = []): NativeQueueTrack[] {
  if (
    revision === nativeQueueTracksRevision &&
    state.tracksById === nativeQueueTracksById &&
    state.colours === nativeQueueColours &&
    state.settings.normalizeVolume === nativeQueueNormalise &&
    nativeQueueTrackVersion === nativeQueueTracksVersion
  ) {
    return nativeQueueTracks;
  }

  const books: Track[] = [];
  const included = new Set([...order, ...sourceOrder]);
  nativeQueueTracks = [...included].flatMap((id) => {
    const track = state.tracksById.get(id);
    if (track && nativeAudio && state.settings.audiobookChaptersEnabled &&
        mediaTypeOf(track, state.settings) === "audiobook" && chapterCache.get(id)?.track !== track) {
      books.push(track);
    }
    return track ? [{
      id,
      path: track.path,
      title: track.title,
      artist: track.artist ?? "",
      album: track.album ?? "",
      albumArtist: track.albumArtist ?? "",
      genre: track.genre ?? "",
      ...(track.trackNo === undefined ? {} : { trackNo: track.trackNo }),
      ...(track.discNo === undefined ? {} : { discNo: track.discNo }),
      year: nativeTrackYear(track.year),
      durationMs: track.durationMs,
      ...(track.sourceDurationMs === undefined ? {} : { sourceDurationMs: track.sourceDurationMs }),
      ...(track.audioCuts?.length ? { audioCuts: track.audioCuts } : {}),
      ...(track.audioCutError != null ? { audioCutError: track.audioCutError } : {}),
      codec: track.codec,
      mediaType: mediaTypeOf(track, state.settings),
      ...(chapterCache.get(track.id)?.track === track && chapterCache.get(track.id)?.loaded
        ? { chapterStartsMs: chaptersFor(track).map((chapter) => chapter.startMs) }
        : state.settings.audiobookChaptersEnabled ? {} : { chapterStartsMs: [] }),
      playbackModesAllowed: audiobookModesAllowed(track),
      artwork: track.artworkPath ?? "",
      colour: colourFor(track),
      gain: trackGain(track),
    }] : [];
  });
  nativeQueueTracksKey = JSON.stringify(nativeQueueTracks);
  nativeQueueTracksRevision = revision;
  nativeQueueTracksById = state.tracksById;
  nativeQueueColours = state.colours;
  nativeQueueNormalise = state.settings.normalizeVolume;
  nativeQueueTracksVersion = nativeQueueTrackVersion;
  if (books.length) prefetchNativeChapters(books);
  return nativeQueueTracks;
}

function nativeTracksForSnapshot(snapshot: ReturnType<Player["snapshot"]>): NativeQueueTrack[] {
  return nativeTracksFor(snapshot.order, snapshot.queueRevision, snapshot.sourceOrder);
}

function nativeTrackYear(year: number | null): number | null {
  return year !== null && Number.isSafeInteger(year) && year >= 0 && year <= 65535 ? year : null;
}

function linuxActivationKey(snapshot: ReturnType<Player["snapshot"]>): string {
  return `${snapshot.queueRevision}|${snapshot.currentId ?? ""}|${snapshot.cursor}|${snapshot.order.length}`;
}

function blockLinuxNativeActivation(): void {
  linuxNativeActivationBlocked = true;
  linuxNativeActivationBlockedKey = linuxActivationKey(player.snapshot());
}

let prefetchingChapters = false;
const nativeChapterPrefetch = new Map<string, Track>();

function prefetchNativeChapters(books: Track[]): void {
  for (const track of books) nativeChapterPrefetch.set(track.id, track);
  if (prefetchingChapters) return;
  prefetchingChapters = true;
  void (async () => {
    try {
      while (nativeChapterPrefetch.size && state.settings.audiobookChaptersEnabled) {
        const [id, track] = nativeChapterPrefetch.entries().next().value!;
        nativeChapterPrefetch.delete(id);
        if (trackById(id) === track && player.snapshot().order.includes(id) &&
            mediaTypeOf(track, state.settings) === "audiobook") {
          await loadAudiobookChapters(track).catch(() => {});
        }
      }
    } finally {
      nativeChapterPrefetch.clear();
      prefetchingChapters = false;
    }
  })();
}

export function syncNativeQueue(): void {
  if (nativeAudio) {
    syncAndroidNativeQueue();
  } else {
    syncLinuxNativePlayback();
  }
}

function syncAndroidNativeQueue(): void {
  if (!nativeAudio || !state.ready) return;
  const snapshot = player.snapshot();
  if (pendingPlayback && snapshot.queueRevision === pendingQueueRevision) return;
  if (!snapshot.currentId && nativeSnapshot?.available) return;
  const playback = {
    sourceId: snapshot.sourceId,
    sourceName: snapshot.sourceName,
    sourceOrder: snapshot.sourceOrder,
    order: snapshot.order,
    cursor: snapshot.cursor,
    positionMs: Math.round(snapshot.positionMs),
    shuffle: snapshot.shuffle,
    shuffleMode: state.settings.shuffleMode ?? "no-repeats",
    repeat: snapshot.repeat,
    muted: snapshot.muted,
  };
  const tracks = nativeTracksForSnapshot(snapshot);
  nativeAudio.rememberTracks(tracks);
  // Native track loads and seeks update the cursor directly, so queue entries stay cached.
  const playbackKey = JSON.stringify({
    sourceId: playback.sourceId,
    sourceName: playback.sourceName,
    queueRevision: snapshot.queueRevision,
    shuffle: playback.shuffle,
    shuffleMode: playback.shuffleMode,
    repeat: playback.repeat,
    muted: playback.muted,
  });
  if (playbackKey === nativeQueuePlaybackSent && nativeQueueTracksKey === nativeQueueTracksSent) return;
  nativeQueuePlaybackSent = playbackKey;
  nativeQueueTracksSent = nativeQueueTracksKey;
  nativeAudio.send({ type: "queue", playback, tracks });
}

function reportForNative(snapshot: ReturnType<Player["snapshot"]>): PlayerReport {
  if (linuxNativeReportQueueRevision !== snapshot.queueRevision) {
    linuxNativeReportQueueRevision = snapshot.queueRevision;
    linuxNativeReportOrder = [...snapshot.order];
    linuxNativeReportSourceOrder = [...snapshot.sourceOrder];
  }
  const refresh = linuxNativeSourceRefresh?.trackId === snapshot.currentId ? linuxNativeSourceRefresh : null;
  return {
    command: null,
    currentId: snapshot.currentId,
    sourceId: snapshot.sourceId,
    sourceName: snapshot.sourceName,
    order: linuxNativeReportOrder,
    sourceOrder: linuxNativeReportSourceOrder,
    cursor: snapshot.cursor,
    positionMs: Math.round(refresh?.positionMs ?? snapshot.positionMs),
    durationMs: Math.round(refresh ? state.tracksById.get(refresh.trackId)?.durationMs ?? snapshot.durationMs : snapshot.durationMs),
    playing: snapshot.playing,
    shuffle: snapshot.shuffle,
    repeat: snapshot.repeat,
    volume: snapshot.volume,
    muted: snapshot.muted,
  };
}

function linuxQueueKey(snapshot: ReturnType<Player["snapshot"]>): string {
  return JSON.stringify({
    queueRevision: snapshot.queueRevision,
    trackVersion: nativeQueueTrackVersion,
    tracksCurrent: state.tracksById === nativeQueueTracksById,
    coloursCurrent: state.colours === nativeQueueColours,
    normalizeVolume: state.settings.normalizeVolume,
    equaliserEnabled: state.settings.eqEnabled,
    shuffleMode: state.settings.shuffleMode ?? "no-repeats",
  });
}

function sameLinuxControls(left: PlayerReport, right: PlayerReport): boolean {
  return left.currentId === right.currentId &&
    left.sourceId === right.sourceId &&
    left.sourceName === right.sourceName &&
    left.cursor === right.cursor &&
    left.playing === right.playing &&
    left.shuffle === right.shuffle &&
    left.repeat === right.repeat &&
    left.volume === right.volume &&
    left.muted === right.muted;
}

function linuxControlKey(report: PlayerReport): string {
  return JSON.stringify({
    currentId: report.currentId,
    sourceId: report.sourceId,
    sourceName: report.sourceName,
    cursor: report.cursor,
    playing: report.playing,
    shuffle: report.shuffle,
    repeat: report.repeat,
    volume: report.volume,
    muted: report.muted,
  });
}

function captureLinuxFallback(snapshot: ReturnType<Player["snapshot"]>): void {
  linuxNativeFallback = {
    playback: {
      sourceId: snapshot.sourceId,
      sourceName: snapshot.sourceName,
      sourceOrder: [...snapshot.sourceOrder],
      order: [...snapshot.order],
      cursor: snapshot.cursor,
      positionMs: Math.round(snapshot.positionMs),
      shuffle: snapshot.shuffle,
      repeat: snapshot.repeat,
      muted: snapshot.muted,
    },
    playing: snapshot.playing,
    volume: snapshot.volume,
  };
}

function linuxCommand(action: ApiCommand["action"], patch: Partial<ApiCommand> = {}): ApiCommand {
  return {
    id: `linux-native-${++linuxNativeCommandId}`,
    action,
    value: null,
    trackId: null,
    trackIds: [],
    sourceId: null,
    sourceName: null,
    startTrackId: null,
    text: null,
    flag: null,
    ...patch,
  };
}

function commandForLinux(previous: PlayerReport, next: PlayerReport): ApiCommand | null {
  const queueChanged = previous.currentId !== next.currentId ||
    previous.sourceId !== next.sourceId ||
    previous.sourceName !== next.sourceName ||
    previous.cursor !== next.cursor;
  if (queueChanged) {
    return null;
  }
  const changes = [
    previous.playing !== next.playing ? "playing" : null,
    previous.shuffle !== next.shuffle ? "shuffle" : null,
    previous.repeat !== next.repeat ? "repeat" : null,
    previous.volume !== next.volume ? "volume" : null,
    previous.muted !== next.muted ? "muted" : null,
  ].filter(Boolean);
  if (changes.length === 0) {
    return null;
  }
  if (changes.length === 1) {
    switch (changes[0]) {
      case "playing":
        return linuxCommand(next.playing ? "play" : "pause");
      case "shuffle":
        return linuxCommand("shuffle", { flag: next.shuffle });
      case "repeat":
        return linuxCommand("repeat", { text: next.repeat });
      case "volume":
        return linuxCommand("volume", { value: next.volume });
      case "muted":
        return linuxCommand("mute", { flag: next.muted });
    }
  }
  if (changes.length === 2 && changes.includes("volume") && changes.includes("muted") && !next.muted) {
    return linuxCommand("volume", { value: next.volume });
  }
  return null;
}

function syncLinuxNativePlayback(): void {
  if (!linuxNativeAudio || !state.ready || applyingLinuxNativeStatus || profileSwitching) {
    return;
  }
  const snapshot = player.snapshot();
  if (pendingPlayback && snapshot.queueRevision === pendingQueueRevision) {
    const native = linuxNativeAudio.status;
    if (!native?.active || !snapshot.currentId || native.report.currentId !== snapshot.currentId) return;
    const report = {
      ...native.report,
      playing: snapshot.playing,
      shuffle: snapshot.shuffle,
      repeat: snapshot.repeat,
      volume: snapshot.volume,
      muted: snapshot.muted,
    };
    const previous = native.report;
    const command = previous.playing !== report.playing ? linuxCommand(report.playing ? "play" : "pause")
      : previous.shuffle !== report.shuffle ? linuxCommand("shuffle", { flag: report.shuffle })
        : previous.repeat !== report.repeat ? linuxCommand("repeat", { text: report.repeat })
          : previous.volume !== report.volume ? linuxCommand("volume", { value: report.volume })
            : previous.muted !== report.muted ? linuxCommand("mute", { flag: report.muted })
              : null;
    if (!command) return;
    const key = `recovery:${linuxControlKey(report)}`;
    if (linuxNativePending === key) return;
    linuxNativePending = key;
    linuxNativeIntent = report;
    void linuxNativeAudio.command(command).then(() => {
      if (linuxNativePending === key) linuxNativePending = "";
      syncLinuxNativePlayback();
    }).catch(() => {
      if (linuxNativePending === key) linuxNativePending = "";
      linuxNativeIntent = null;
    });
    return;
  }
  if (!snapshot.currentId && !linuxNativeAudio.active && !linuxNativeAudio.pending) {
    return;
  }
  const report = reportForNative(snapshot);
  nativeTracksForSnapshot(snapshot);
  const queueKey = linuxQueueKey(snapshot);
  const controlKey = linuxControlKey(report);
  const pendingKey = `${queueKey}|${controlKey}`;
  if (linuxNativeAudio.pending) {
    captureLinuxFallback(snapshot);
  }
  if (pendingKey === linuxNativePending) {
    return;
  }
  if (linuxNativeAudio.active && linuxNativeDeferredSeek !== null && queueKey === linuxNativeQueueSent &&
      linuxNativeSourceRefresh === null &&
      linuxNativeReportSent?.currentId === report.currentId) {
    const positionMs = linuxNativeDeferredSeek;
    linuxNativeDeferredSeek = null;
    linuxNativePending = `${pendingKey}|seek:${positionMs}`;
    void linuxNativeAudio.command(linuxCommand("seek", { value: positionMs })).catch(() => {
      if (linuxNativePending === `${pendingKey}|seek:${positionMs}`) {
        linuxNativePending = "";
      }
    });
    return;
  }
  if (queueKey === linuxNativeQueueSent && linuxNativeReportSent !== null &&
      sameLinuxControls(report, linuxNativeReportSent)) {
    if (linuxNativePending !== "") {
      linuxNativeIntent = report;
    }
    return;
  }
  linuxNativeIntent = report;

  const command = linuxNativeAudio.active && linuxNativeReportSent && queueKey === linuxNativeQueueSent
    ? commandForLinux(linuxNativeReportSent, report)
    : null;
  if (command) {
    linuxNativePending = pendingKey;
    void linuxNativeAudio.command(command).catch(() => {
      linuxNativePending = "";
    });
    return;
  }

  const compatible = !state.settings.eqEnabled;
  if (!compatible) {
    linuxNativeActivationBlocked = false;
    linuxNativeActivationBlockedKey = "";
  } else if (linuxNativeActivationBlocked && linuxActivationKey(snapshot) !== linuxNativeActivationBlockedKey) {
    linuxNativeActivationBlocked = false;
    linuxNativeActivationBlockedKey = "";
  }
  if (compatible && !linuxNativeAudio.active && linuxNativeActivationBlocked) {
    return;
  }
  if (compatible && !linuxNativeAudio.active) {
    captureLinuxFallback(snapshot);
    handoffPlaybackToNative();
    linuxNativeAudio.prepareNative();
  }
  const replace = linuxNativeAudio.active || linuxNativePending !== "";
  linuxNativePending = pendingKey;
  const operation = ++linuxNativeOperation;
  const tracks = nativeTracksForSnapshot(snapshot);
  linuxNativeQueueSent = queueKey;
  linuxNativeReportSent = report;
  linuxNativeSourceRefresh = null;
  void linuxNativeAudio.sync({
    report,
    tracks,
    equaliserEnabled: state.settings.eqEnabled,
    replace,
    shuffleMode: state.settings.shuffleMode ?? "no-repeats",
  }).catch((error) => {
    if (operation !== linuxNativeOperation) {
      return;
    }
    linuxNativePending = "";
    linuxNativeAudio.abortNative();
    const wasApplying = applyingLinuxNativeStatus;
    applyingLinuxNativeStatus = true;
    try {
      restoreLinuxFallback();
    } finally {
      applyingLinuxNativeStatus = wasApplying;
    }
    if (compatible) {
      blockLinuxNativeActivation();
      setNotice(`Native playback returned to WebKit: ${describe(error)}`);
    }
  });
}

function playbackFromNativeReport(report: PlayerReport): Playback | null {
  const order = report.order ?? [];
  const sourceOrder = report.sourceOrder ?? order;
  if (order.length === 0) {
    return null;
  }
  return {
    sourceId: report.sourceId,
    sourceName: report.sourceName,
    sourceOrder,
    order,
    cursor: report.cursor,
    positionMs: Math.round(report.positionMs),
    shuffle: report.shuffle,
    repeat: report.repeat === "all" ? "all" : "off",
    muted: report.muted,
  };
}

function restoreLinuxFallback(report?: PlayerReport): void {
  const saved = linuxNativeFallback;
  const playback = report ? playbackFromNativeReport(report) : null;
  const fallback = playback ?? saved?.playback;
  const playing = report?.playing ?? saved?.playing ?? false;
  const volume = report?.volume ?? saved?.volume;
  linuxNativeFallback = null;
  linuxNativeIntent = null;
  linuxNativeDeferredSeek = null;
  reclaimPlaybackOwnership();
  if (!fallback || !restorePlayback(fallback)) {
    return;
  }
  if (volume !== undefined && player.snapshot().volume !== Math.round(volume)) {
    player.setVolume(volume);
    scheduleVolumeSave();
  }
  if (playing) {
    player.play();
  }
}

function hasLinuxQueueTransition(status: LinuxNativePlaybackStatus): boolean {
  switch (status.transition?.kind) {
    case "sync":
    case "queue":
    case "shuffle":
    case "playTrack":
    case "queueAppend":
    case "queueNext":
    case "queueRemove":
    case "playCollection":
    case "openCollection":
    case "next":
    case "previous":
    case "ended":
      return true;
    default:
      return false;
  }
}

function sameNativeOrder(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function needsLinuxRestore(
  snapshot: ReturnType<Player["snapshot"]>, report: PlayerReport, structural = false,
): boolean {
  return snapshot.currentId !== report.currentId ||
    snapshot.sourceId !== report.sourceId ||
    snapshot.sourceName !== report.sourceName ||
    snapshot.cursor !== report.cursor ||
    snapshot.order.length !== (report.order?.length ?? 0) ||
    snapshot.sourceOrder.length !== (report.sourceOrder?.length ?? 0) ||
    snapshot.shuffle !== report.shuffle ||
    snapshot.repeat !== report.repeat ||
    snapshot.muted !== report.muted ||
    (structural && (!sameNativeOrder(snapshot.order, report.order ?? []) ||
      !sameNativeOrder(snapshot.sourceOrder, report.sourceOrder ?? [])));
}

function applyLinuxNativeStatus(status: LinuxNativePlaybackStatus): void {
  const wasActive = linuxNativeWasActive;
  linuxNativeWasActive = status.active;
  linuxNativePending = "";
  if (!state.ready || !linuxNativeAudio) {
    return;
  }

  applyingLinuxNativeStatus = true;
  try {
    if (status.active) {
      linuxNativeActivationBlocked = false;
      linuxNativeActivationBlockedKey = "";
      handoffPlaybackToNative();
      const playback = playbackFromNativeReport(status.report);
      const before = player.snapshot();
      const fallback = linuxNativeFallback;
      const fallbackCurrentId = fallback?.playback.order[fallback.playback.cursor] ?? null;
      if (fallback && fallbackCurrentId === status.report.currentId &&
          Math.abs(fallback.playback.positionMs - status.report.positionMs) > 250) {
        linuxNativeDeferredSeek = fallback.playback.positionMs;
      }
      if (linuxNativeIntent && sameLinuxControls(status.report, linuxNativeIntent)) {
        linuxNativeIntent = null;
      }
      const preserveIntent = linuxNativeIntent !== null;
      if (!preserveIntent && playback && pendingPlayback && before.queueRevision === pendingQueueRevision) {
        pendingPlayback = playback;
      }
      if (!preserveIntent && status.report.order?.length === 0 &&
          needsLinuxRestore(before, status.report, true)) {
        player.setQueue(status.report.sourceId, status.report.sourceName, []);
        player.setShuffle(status.report.shuffle);
        player.setRepeat(status.report.repeat === "all" ? "all" : "off");
        if (player.snapshot().muted !== status.report.muted) player.toggleMute();
      } else if (!pendingPlayback && playback && playback.order.every((id) => state.tracksById.has(id)) &&
          needsLinuxRestore(before, status.report, hasLinuxQueueTransition(status)) && !preserveIntent) {
        player.restore(playback, { playing: status.report.playing });
      } else if (!preserveIntent && status.report.currentId) {
        player.followNative(status.report.currentId, status.report.playing);
      }
      if (!preserveIntent && player.snapshot().volume !== Math.round(status.report.volume)) {
        player.setVolume(status.report.volume);
        scheduleVolumeSave();
      }
      if (!preserveIntent) {
        linuxNativeFallback = null;
      }
      const snapshot = player.snapshot();
      if (!preserveIntent && status.report.currentId === snapshot.currentId) {
        rememberAudiobookPosition(snapshot.positionMs);
      }
      nativeTracksForSnapshot(snapshot);
      linuxNativeQueueSent = linuxQueueKey(snapshot);
      linuxNativeReportSent = status.report;
    } else if (wasActive || linuxNativeFallback) {
      const compatible = !state.settings.eqEnabled;
      restoreLinuxFallback(status.report);
      if (compatible) {
        blockLinuxNativeActivation();
        if (status.reason) {
          setNotice(`Native playback returned to WebKit: ${status.reason}`);
        }
      }
      const snapshot = player.snapshot();
      nativeTracksForSnapshot(snapshot);
      linuxNativeQueueSent = linuxQueueKey(snapshot);
      linuxNativeReportSent = reportForNative(snapshot);
    } else {
      const snapshot = player.snapshot();
      nativeTracksForSnapshot(snapshot);
      linuxNativeQueueSent = linuxQueueKey(snapshot);
      linuxNativeReportSent = reportForNative(snapshot);
    }
  } finally {
    applyingLinuxNativeStatus = false;
  }
  emit();
}

function wireLinuxNativePlayback(): void {
  if (!linuxNativeAudio || linuxNativeWired) {
    return;
  }
  linuxNativeWired = true;
  player.onChange(syncLinuxNativePlayback);
  player.onSeek(syncLinuxNativePlayback);
  subscribe(syncLinuxNativePlayback);
}

/** One queue step, shared by the arrow keys and the wheel. */
export function stepTrack(direction: number): void {
  if (direction > 0) {
    player.next();
  } else {
    player.previous();
  }
}

export function getState(): AppState {
  return state;
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function createCutPreviewOutput(element: HTMLAudioElement): import("./audio").CutAudioOutput {
  eq.detach(element);
  return eq.acquireDirect();
}

export function connectPreviewAudio(
  element: HTMLAudioElement, trackId: string, originalAudio: () => boolean,
  bypass?: (wanted: boolean) => void,
): () => void {
  const routed = element.crossOrigin === "anonymous";
  if (routed) eq.attach(element);
  const sync = (): void => {
    const track = state.tracksById.get(trackId);
    const gain = originalAudio() && track ? trackGain(track) : 1;
    element.volume = Math.min(Math.max(player.levelForGain(gain), 0), 1);
  };
  const resume = (): void => eq.resume();
  const unsubscribePlayer = player.onChange(sync);
  const unsubscribeState = subscribe(sync);
  const unsubscribeRouting = eq.onRoutingChange(() => bypass?.(eq.canBypass && eq.hasSource(element)));
  element.addEventListener("play", resume);
  sync();
  return () => {
    element.removeEventListener("play", resume);
    unsubscribePlayer();
    unsubscribeState();
    unsubscribeRouting();
    if (routed) eq.detach(element);
  };
}

export function trackById(id: string | null): Track | undefined {
  return id ? state.tracksById.get(id) : undefined;
}

export function collectionById(id: string): Collection | undefined {
  return findCollection(state.collections, id);
}

export function currentTrack(): Track | undefined {
  return trackById(player.currentId);
}

export function adaptiveColour(): string {
  const track = currentTrack();
  return track ? colourFor(track) : FALLBACK_COLOUR;
}

export function themeColour(): string {
  const { theme } = state.settings;
  return theme === ADAPTIVE_THEME ? adaptiveColour() : theme;
}

export function colourFor(track: Track): string {
  return state.colours.get(track.id) ?? colourFromId(track.id);
}

export function artworkUrlFor(track: Track, tier: ArtworkTier = "background"): string | null {
  const path = track.artworkPath;
  if (!path || artworkFailed.has(track.id)) {
    return null;
  }

  const cached = artworkUrls.get(track.id);
  if (cached !== undefined) {
    if (isAndroidPlatform) {
      artworkUrls.delete(track.id);
      artworkUrls.set(track.id, cached);
    }
    return cached;
  }

  if (tier === "idle") {
    return null;
  }

  if (!artworkInFlight.has(track.id) && !artworkPending.has(track.id)) {
    artworkPending.set(track.id, tier);
    pumpArtwork();
  }

  return null;
}

export function artworkReady(track: Track): boolean {
  return !track.artworkPath || artworkUrlFor(track, "queue") !== null || artworkFailed.has(track.id);
}

export function pruneArtworkQueue(window: Set<string>, queue: Set<string>): void {
  for (const [id, tier] of artworkPending) {
    const wanted = artworkPriority.has(id) ||
      (tier === "queue" ? window.has(id) : tier === "prefetch" ? queue.has(id) : true);
    if (!wanted) {
      artworkPending.delete(id);
    }
  }
}

export function prioritizeNearbyArtwork(order: readonly string[], cursor: number, looping: boolean): void {
  artworkPriority = new Set(nearbyArtwork(order, cursor, looping));
  let waiting = false;
  for (const id of artworkPriority) {
    const track = state.tracksById.get(id);
    if (!track?.artworkPath || artworkUrls.has(id) || artworkFailed.has(id)) {
      continue;
    }
    waiting = true;
    if (!artworkInFlight.has(id) && !artworkPending.has(id)) {
      artworkPending.set(id, "queue");
    }
  }
  if (waiting) {
    artworkPriorityNeedsRender = true;
  } else if (artworkPriority.size === 0) {
    artworkPriorityNeedsRender = false;
  } else if (artworkPriorityNeedsRender) {
    scheduleEmit();
  }
  pumpArtwork();
}

export function mayRevealArtwork(trackId: string): boolean {
  return !artworkPriorityNeedsRender || (artworkPriority.has(trackId) && !priorityArtworkPending());
}

function priorityArtworkPending(): boolean {
  for (const id of artworkPriority) {
    if (artworkPending.has(id) || artworkInFlight.has(id)) {
      return true;
    }
  }
  return false;
}

export function prefetchArtwork(trackIds: readonly string[]): void {
  for (const id of trackIds) {
    const track = state.tracksById.get(id);
    if (!track?.artworkPath || artworkUrls.has(id) || artworkFailed.has(id)) {
      continue;
    }
    if (!artworkInFlight.has(id) && !artworkPending.has(id)) {
      artworkPending.set(id, "prefetch");
    }
  }
  pumpArtwork();
}

export function whenArtworkReady(): Promise<void> {
  const snapshot = player.snapshot();
  const phone = device() !== "desktop";
  const ids = phone
    ? nearbyArtwork(snapshot.order, snapshot.cursor, snapshot.repeat !== "off")
    : snapshot.currentId ? [snapshot.currentId] : [];
  if (phone) {
    prioritizeNearbyArtwork(snapshot.order, snapshot.cursor, snapshot.repeat !== "off");
  } else {
    const track = currentTrack();
    if (track) artworkUrlFor(track, "now");
  }

  const ready = (): boolean => ids.every((id) => {
    const track = state.tracksById.get(id);
    return !track?.artworkPath || artworkUrls.has(id) || artworkFailed.has(id);
  });
  if (ready()) {
    emit();
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let timer = 0;
    let unsubscribe = (): void => {};
    let settled = false;

    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      window.clearTimeout(timer);
      unsubscribe();
      emit();
      resolve();
    };

    unsubscribe = subscribe(() => {
      if (ready()) {
        finish();
      }
    });
    timer = window.setTimeout(finish, phone ? 8000 : 1200);

    if (ready()) {
      finish();
    }
  });
}

function retainArtwork(): void {
  for (const [trackId, url] of artworkUrls) {
    if (!state.tracksById.has(trackId)) {
      URL.revokeObjectURL(url);
      artworkUrls.delete(trackId);
    }
  }
}

function trimArtwork(): void {
  if (!isAndroidPlatform) {
    return;
  }
  for (const [id, url] of artworkUrls) {
    if (artworkUrls.size <= PHONE_ARTWORK_URLS) {
      break;
    }
    if (artworkPriority.has(id) || id === player.currentId) {
      continue;
    }
    artworkUrls.delete(id);
    URL.revokeObjectURL(url);
  }
}

/** Starts as many pending reads as the per-tier limits allow, best tier first. */
function pumpArtwork(): void {
  for (const id of artworkPriority) {
    if (isAndroidPlatform && artworkInFlight.size >= PHONE_ARTWORK_READS) {
      break;
    }
    if (artworkPending.has(id)) {
      artworkPending.delete(id);
      startArtwork(id, "priority");
    }
  }

  if (artworkPriorityNeedsRender || priorityArtworkPending()) {
    return;
  }

  for (;;) {
    if (isAndroidPlatform && artworkInFlight.size >= PHONE_ARTWORK_READS) {
      return;
    }
    let chosen: string | null = null;
    let chosenTier: ArtworkTier = "background";

    for (const [id, tier] of artworkPending) {
      if (artworkRunning[tier] >= TIER_CONCURRENCY[tier]) {
        continue;
      }
      if (chosen === null || TIER_PRIORITY[tier] < TIER_PRIORITY[chosenTier]) {
        chosen = id;
        chosenTier = tier;
      }
    }

    if (chosen === null) {
      return;
    }

    artworkPending.delete(chosen);
    startArtwork(chosen, chosenTier);
  }
}

function startArtwork(trackId: string, tier: ArtworkWorkTier): void {
  const path = state.tracksById.get(trackId)?.artworkPath;
  if (!path) {
    if (artworkPriority.has(trackId)) {
      scheduleEmit();
    }
    return;
  }

  artworkInFlight.add(trackId);
  if (tier !== "priority") {
    artworkRunning[tier] += 1;
  }

  void ipc
    .artworkBytes(path)
    .then(async (buffer) => {
      if (state.tracksById.get(trackId)?.artworkPath !== path) {
        return;
      }
      const url = URL.createObjectURL(new Blob([buffer], { type: imageMime(path, buffer) }));
      try {
        await decodeArtwork(url);
      } catch (error) {
        URL.revokeObjectURL(url);
        throw error;
      }
      if (state.tracksById.get(trackId)?.artworkPath !== path) {
        URL.revokeObjectURL(url);
        return;
      }
      artworkUrls.set(trackId, url);
      trimArtwork();
      if (artworkPriority.has(trackId)) {
        artworkPriorityNeedsRender = true;
      }
      scheduleEmit();
    })
    .catch(() => {
      if (state.tracksById.get(trackId)?.artworkPath !== path) {
        return;
      }
      // Recorded so a failed read is not retried on every re-render.
      artworkFailed.add(trackId);
      if (artworkPriority.has(trackId)) {
        artworkPriorityNeedsRender = true;
      }
      scheduleEmit();
    })
    .finally(() => {
      artworkInFlight.delete(trackId);
      if (tier !== "priority") {
        artworkRunning[tier] -= 1;
      }
      if (state.tracksById.get(trackId)?.artworkPath !== path && state.tracksById.has(trackId)) {
        artworkPending.set(trackId, tier === "priority" ? "now" : tier);
      }
      pumpArtwork();
    });
}

function decodeArtwork(url: string): Promise<void> {
  const image = new Image();
  if (typeof image.decode === "function") {
    image.src = url;
    return image.decode();
  }
  return new Promise((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error("Could not decode artwork"));
    image.src = url;
  });
}

/** Collection cover key -> object URL for its composed image. */
const coverUrls = new Map<string, string>();
const coverPending = new Map<string, string[]>();
const coversInFlight = new Set<string>();
const coverWaiters = new Map<string, ((url: string | null) => void)[]>();
let coversRunning = 0;
const COVER_CONCURRENCY = 1;

export function cachedCoverUrl(paths: string[]): string | null {
  const usable = paths.filter(Boolean).slice(0, 4);
  if (usable.length === 0) {
    return null;
  }
  return coverUrls.get(usable.join("|")) ?? null;
}

export function coverUrl(paths: string[]): Promise<string | null> {
  const usable = paths.filter(Boolean).slice(0, 4);
  if (usable.length === 0) {
    return Promise.resolve(null);
  }

  const key = usable.join("|");
  const cached = coverUrls.get(key);
  if (cached !== undefined) {
    return Promise.resolve(cached);
  }

  return new Promise((resolve) => {
    const waiters = coverWaiters.get(key) ?? [];
    waiters.push(resolve);
    coverWaiters.set(key, waiters);

    if (!coversInFlight.has(key) && !coverPending.has(key)) {
      coverPending.set(key, usable);
      pumpCovers();
    }
  });
}

function pumpCovers(): void {
  while (coversRunning < COVER_CONCURRENCY) {
    const next = coverPending.entries().next();
    if (next.done) {
      return;
    }
    const [key, paths] = next.value;
    coverPending.delete(key);
    startCover(key, paths);
  }
}

function startCover(key: string, paths: string[]): void {
  coversInFlight.add(key);
  coversRunning += 1;

  void ipc
    .coverBytes(paths)
    .then((buffer) => {
      const url = URL.createObjectURL(new Blob([buffer], { type: "image/jpeg" }));
      coverUrls.set(key, url);
      resolveCover(key, url);
    })
    .catch(() => {
      // Left uncached, so a later request gets another try.
      resolveCover(key, null);
    })
    .finally(() => {
      coversInFlight.delete(key);
      coversRunning -= 1;
      pumpCovers();
    });
}

function resolveCover(key: string, url: string | null): void {
  const waiters = coverWaiters.get(key);
  coverWaiters.delete(key);
  for (const resolve of waiters ?? []) {
    resolve(url);
  }
}

function imageMime(path: string, buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  switch (path.split(".").pop()?.toLowerCase()) {
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "bmp":
      return "image/bmp";
    default:
      return "image/jpeg";
  }
}

/**
 * Queues an artwork colour. Requests run one at a time: a 250 track queue would
 * otherwise fire 250 image decodes and 250 state writes at once.
 */
export function ensureColour(track: Track): void {
  if (!track.artworkPath || state.colours.has(track.id) || coloursInFlight.has(track.id)) {
    return;
  }
  coloursInFlight.add(track.id);
  colourQueue.push(track.id);
  void drainColours();
}

async function drainColours(): Promise<void> {
  if (drainingColours) {
    return;
  }
  drainingColours = true;

  while (colourQueue.length > 0) {
    const id = colourQueue.shift();
    if (id === undefined) {
      break;
    }

    const track = state.tracksById.get(id);
    if (!track?.artworkPath) {
      coloursInFlight.delete(id);
      continue;
    }

    try {
      const hex = await ipc.artworkColour(id, track.artworkPath);
      if (state.tracksById.get(id)?.artworkPath === track.artworkPath) {
        if (state.colours.get(id) !== hex) {
          state.colours.set(id, hex);
          invalidateNativeQueueTracks();
        }
      }
    } catch (error) {
      // Session-only fallback; the failure is not persisted, so a later launch retries.
      if (state.tracksById.get(id)?.artworkPath === track.artworkPath) {
        if (state.colours.get(id) !== FALLBACK_COLOUR) {
          state.colours.set(id, FALLBACK_COLOUR);
          invalidateNativeQueueTracks();
        }
      }
    }
    coloursInFlight.delete(id);
    const current = state.tracksById.get(id);
    if (current && current.artworkPath !== track.artworkPath) {
      ensureColour(current);
    }
    scheduleEmit();
  }

  drainingColours = false;
}

/** Colours and artwork arrive in a stream, so re-render on a trailing edge. */
function scheduleEmit(): void {
  if (emitScheduled) {
    return;
  }
  emitScheduled = true;
  window.setTimeout(() => {
    emitScheduled = false;
    emit();
    if (artworkPriorityNeedsRender && !priorityArtworkPending()) {
      artworkPriorityNeedsRender = false;
      pumpArtwork();
      scheduleEmit();
    }
  }, 150);
}

let startupScanPending = false;
let startupScanFull = false;
let startupScanTask: Promise<void> | null = null;

export function reconcileAfterStartup(): Promise<void> {
  if (!startupScanPending) return startupScanTask ?? Promise.resolve();
  startupScanPending = false;
  const full = startupScanFull;
  startupScanFull = false;
  startupMark("scan_started");
  startupScanTask = rescan(full, false, true).finally(() => startupMark("scan_finished"));
  return startupScanTask;
}

export async function init(onStateLoaded?: () => void): Promise<string | null> {
  watchSettings();
  watchSources();
  watchLoudness();
  watchUpdate();
  watchExternalChanges();
  wireEq();
  mountAnalytics({
    player,
    trackById,
    collectionById,
    enabled: () => state.settings.analyticsEnabled,
    settings: () => state.settings,
    ownsPlayback: () => linuxNativeAudio?.active !== true,
  });
  let startupError: string | null = null;
  try {
    const [profiles, , , , streamBase, persisted] = await Promise.all([
      loadProfiles(),
      readAppVersion(),
      nativeAudio?.connect().then((snapshot) => { nativeSnapshot ??= snapshot; }) ?? Promise.resolve(),
      linuxNativeAudio?.connect().then((status) => { linuxNativeStatus ??= status; }) ?? Promise.resolve(),
      isAndroidPlatform || isWebKitGtk
        ? ipc.audioStreamBase().catch((error) => {
          setNotice(`Could not start audio streaming: ${describe(error)}`);
          return null;
        })
        : Promise.resolve(null),
      ipc.loadState(),
    ]);
    audioStreamBase = streamBase;
    if (profiles.restoreOnSwitch) {
      nativeSnapshot = null;
      linuxNativeStatus = null;
    }
    const recovery = phoneRecoveryStorage();
    const session = newestSession(persisted.session, recovery ? readSessionRecovery(recovery, profiles.activeId) : null);
    lastSessionSavedAt = Math.max(persisted.session?.savedAt ?? 0, session?.savedAt ?? 0);
    applyPersisted(persisted, true, true, true, true);
    applySession(session);
    emit();
    startupMark("settings_loaded");
    onStateLoaded?.();
    if (!nativeSnapshot?.live && !linuxNativeStatus?.active) player.setVolume(state.settings.volume);
    const cacheSequence = scanSequence;
    const cacheChanges = new Map<string, Track | null>();
    const cacheLoudness = new Map<string, { lufs: number; peak: number | null }>();
    changesDuringScan = cacheChanges;
    loudnessDuringScan = cacheLoudness;
    try {
      const cached = await ipc.cachedLibrary();
      if (cacheSequence !== scanSequence) throw new Error("The library changed while loading.");
      mergeScanChanges(cached, cacheChanges, cacheLoudness);
      changesDuringScan = null;
      loudnessDuringScan = null;
      await applyScan(cached, true, cacheSequence, true);
    } catch {
      startupScanFull = true;
    } finally {
      if (changesDuringScan === cacheChanges) changesDuringScan = null;
      if (loudnessDuringScan === cacheLoudness) loudnessDuringScan = null;
    }
    const linuxPlayback = linuxNativeStatus?.active
      ? playbackFromNativeReport(linuxNativeStatus.report)
      : null;
    const resumable = linuxPlayback ?? (nativeSnapshot?.available && nativeSnapshot.playback?.order?.length
      ? nativeSnapshot.playback
      : session?.playback);
    const nativeLive = nativeSnapshot?.live === true || linuxNativeStatus?.active === true;
    if (state.settings.resumeOnLaunch || nativeLive || profiles.restoreOnSwitch) {
      const native = nativeSnapshot?.available ? nativeSnapshot : null;
      const nativeCurrentId = linuxNativeStatus?.active
        ? linuxNativeStatus.report.currentId
        : native?.currentId;
      const nativePositionMs = linuxNativeStatus?.active
        ? linuxNativeStatus.report.positionMs
        : native?.positionMs ?? 0;
      const nativePlaying = linuxNativeStatus?.active
        ? { playing: linuxNativeStatus.report.playing }
        : native?.live ? native : null;
      const index = nativeCurrentId
        ? resumable?.order[resumable.cursor] === nativeCurrentId ? resumable.cursor : resumable?.order.indexOf(nativeCurrentId) ?? -1
        : -1;
      const playback = resumable && native && index >= 0
        ? { ...resumable, cursor: index, positionMs: nativePositionMs }
        : resumable;
      const currentId = playback?.order[playback.cursor];
      const incomplete = playback &&
        [...playback.order, ...playback.sourceOrder].some((id) => !state.tracksById.has(id));
      if (incomplete) {
        if (currentId && state.tracksById.has(currentId)) {
          restorePlayback(playback, nativePlaying);
        }
        pendingPlayback = playback;
        pendingQueueRevision = player.snapshot().queueRevision;
      } else {
        restorePlayback(playback, nativePlaying);
      }
    }
    if (!player.currentId && !pendingPlayback) {
      repairQueue();
    }
    if (nativeSnapshot?.live) player.setVolume(state.settings.volume);
    wirePersistence();
    state.ready = true;
    syncTrailingSilenceTrim();
    seedEqOrigin();
    wireLinuxNativePlayback();
    if (linuxNativeStatus) {
      applyLinuxNativeStatus(linuxNativeStatus);
      if (!linuxNativeStatus.active) {
        linuxNativeQueueSent = "";
        linuxNativeReportSent = null;
        syncLinuxNativePlayback();
      }
    } else {
      syncLinuxNativePlayback();
    }
    applyEqualiser();
    startupScanPending = true;
    profileReady = true;
    startupMark("player_ready");
  } catch (error) {
    startupError = describe(error);
    state.notice = startupError;
    state.ready = true;
  }
  emit();
  return startupError ?? state.scanErrors[0] ?? null;
}

let backgroundServicesStarted = false;

export function startBackgroundServices(): void {
  if (backgroundServicesStarted) return;
  backgroundServicesStarted = true;
  void refreshSpotifyStatus();
  void refreshTidalStatus();
  void refreshTidalAuthStatus();
  if (!isAndroidPlatform) {
    void refreshDeezerStatus();
    void refreshYoutubeStatus();
  }
  void refreshRecommendStatus();
  void loadPlayCounts();
  void startUpdater();
}

/** The version the binary reports, which is what a release is compared against. */
async function readAppVersion(): Promise<void> {
  try {
    state.appVersion = await getVersion();
  } catch {
    // Not running inside Tauri, for example `npm run dev` in a browser.
  }
}

async function readLibraryInfo(): Promise<void> {
  try {
    state.libraryInfo = await ipc.libraryInfo();
  } catch {
    state.libraryInfo = null;
  }
}

export async function refreshLibraryUpdateStatus(): Promise<void> {
  try {
    state.libraryUpdateStatus = await ipc.libraryUpdateStatus();
    state.libraryUpdateError = null;
  } catch (error) {
    state.libraryUpdateStatus = null;
    state.libraryUpdateError = describe(error);
  }
  emit();
}

let libraryUpdateStarted = false;
let cancelLibraryUpdateOnStart = false;

export async function updateLibrary(): Promise<void> {
  if (state.libraryUpdateProgress) return;
  const status = state.libraryUpdateStatus;
  const retryChecked = !!status && status.pending === 0 && status.version >= status.latestVersion && status.eligible > 0;
  libraryUpdateStarted = false;
  cancelLibraryUpdateOnStart = false;
  state.libraryUpdateCancelling = false;
  state.libraryUpdateProgress = { done: 0, total: 0, found: 0, title: "", startedAt: Date.now() };
  state.libraryUpdateResult = null;
  state.libraryUpdateError = null;
  emit();
  try {
    const outcome = await ipc.updateLibrary(retryChecked);
    state.libraryUpdateStatus = outcome.status;
    state.libraryUpdateResult = outcome;
    setNotice(`Library update ${outcome.cancelled ? "cancelled" : "finished"}: ${plural(outcome.found, "source")} found, ${plural(outcome.unresolved, "song")} unmatched${outcome.failed ? `, ${plural(outcome.failed, "song")} could not be checked` : ""}.`);
  } catch (error) {
    state.libraryUpdateError = describe(error);
    setNotice(`Could not finish the library update: ${state.libraryUpdateError}`);
    try {
      state.libraryUpdateStatus = await ipc.libraryUpdateStatus();
    } catch {
      state.libraryUpdateStatus = null;
    }
  } finally {
    state.libraryUpdateProgress = null;
    state.libraryUpdateCancelling = false;
    cancelLibraryUpdateOnStart = false;
    emit();
  }
}

export async function cancelLibraryUpdate(): Promise<void> {
  if (!state.libraryUpdateProgress || state.libraryUpdateCancelling) return;
  state.libraryUpdateCancelling = true;
  emit();
  try {
    if (!(await ipc.cancelLibraryUpdate()) && state.libraryUpdateProgress) {
      if (libraryUpdateStarted) await ipc.cancelLibraryUpdate();
      else cancelLibraryUpdateOnStart = true;
    }
  } catch (error) {
    state.libraryUpdateCancelling = false;
    state.libraryUpdateError = `Could not cancel the library update: ${describe(error)}`;
    emit();
  }
}

let scanSequence = 0;
let activeScanSequence = 0;
let loudnessDuringScan: Map<string, { lufs: number; peak: number | null }> | null = null;
let changesDuringScan: Map<string, Track | null> | null = null;

function mergeScanChanges(
  summary: ScanSummary,
  changes: Map<string, Track | null>,
  loudness: Map<string, { lufs: number; peak: number | null }>,
): void {
  summary.changed = [
    ...summary.changed.filter((track) => !changes.has(track.id)),
    ...[...changes.values()].filter((track): track is Track => track !== null),
  ];
  summary.removed = [
    ...summary.removed.filter((id) => !changes.has(id)),
    ...[...changes.entries()].filter(([, track]) => track === null).map(([id]) => id),
  ];
  for (const track of summary.changed) {
    const reading = loudness.get(track.id);
    if (reading) {
      track.lufs = reading.lufs;
      track.peak = reading.peak;
    }
  }
}

export async function rescan(
  forceFull = false,
  deferQueueRepair = false,
  background = false,
): Promise<void> {
  const sequence = ++scanSequence;
  activeScanSequence = sequence;
  loudnessDuringScan = new Map();
  changesDuringScan = new Map();
  state.scanning = true;
  emit();

  try {
    const known = state.libraryInfo?.tracks;
    const full =
      forceFull || state.tracksById.size === 0 || (known !== undefined && state.tracksById.size !== known);
    const summary = await ipc.scanLibrary(full, background);
    if (sequence !== scanSequence) {
      if (activeScanSequence === sequence) return rescan(true, deferQueueRepair, background);
      return;
    }
    mergeScanChanges(summary, changesDuringScan ?? new Map(), loudnessDuringScan ?? new Map());
    loudnessDuringScan = null;
    changesDuringScan = null;
    await applyScan(summary, full, sequence, deferQueueRepair, background);
  } catch (error) {
    if (sequence === scanSequence) {
      state.scanErrors = [describe(error)];
    }
  }

  if (sequence !== scanSequence) {
    if (activeScanSequence === sequence) return rescan(true, deferQueueRepair, background);
    return;
  }
  activeScanSequence = 0;
  loudnessDuringScan = null;
  changesDuringScan = null;
  state.scanning = false;
  emit();
  if (background && state.scanErrors.length > 0) {
    setNotice(`Could not finish scanning the library: ${state.scanErrors[0]}`);
  }

  if (profileReady && currentProfiles()?.restoreOnSwitch && state.scanErrors.length === 0 && !pendingPlayback) {
    try {
      await acknowledgeProfileSwitch();
    } catch (error) {
      setNotice(`Could not finish restoring the profile: ${describe(error)}`);
    }
  }

  if (!isAndroidPlatform) {
    void analyseLoudness();
  }
}

/**
 * Applies a scan's summary, whether the window ran the scan or the local API
 * did. Shared so the two paths can never drift apart.
 */
async function applyScan(
  summary: ScanSummary,
  full = false,
  sequence?: number,
  deferQueueRepair = false,
  startupReconciliation = false,
): Promise<void> {
  const previousCurrent = currentTrack();
  const discovered = startupReconciliation
    ? new Set(state.tracksById.size > 0
      ? summary.changed.filter((track) => !state.tracksById.has(track.id)).map((track) => track.id)
      : [])
    : undefined;
  // Only what moved is merged in, so a scan that changed nothing does not have
  // to rebuild the whole listing.
  if (full || summary.changed.length > 0 || summary.removed.length > 0) {
    const byId = full && summary.errors.length === 0 ? new Map<string, Track>() : new Map(state.tracksById);
    for (const id of summary.removed) {
      byId.delete(id);
    }
    for (const track of summary.changed) {
      byId.set(track.id, track);
    }

    state.tracksById = byId;
    state.tracks = [...byId.values()].sort((left, right) =>
      left.title.toLowerCase().localeCompare(right.title.toLowerCase()),
    );
    const current = currentTrack();
    if (previousCurrent && current &&
        (JSON.stringify(previousCurrent.audioCuts ?? []) !== JSON.stringify(current.audioCuts ?? []) ||
         previousCurrent.audioCutError !== current.audioCutError || previousCurrent.path !== current.path)) {
      const sourcePosition = sourceTime(player.positionMs, previousCurrent.audioCuts ?? []);
      invalidateNativeQueueTracks();
      refreshEditedCurrent(current, editedTime(sourcePosition, current.audioCuts ?? []));
    }
    if (previousCurrent && current &&
        (mediaTypeOf(previousCurrent, state.settings) !== mediaTypeOf(current, state.settings) ||
         previousCurrent.lufs !== current.lufs || previousCurrent.peak !== current.peak)) {
      syncPlaybackEqualiser();
      player.refreshGain();
    }
  }

  artworkFailed.clear();
  retainArtwork();
  state.root = summary.root;
  state.skipped = summary.skipped;
  state.scanErrors = summary.errors;
  await readLibraryInfo();
  if (sequence !== undefined && sequence !== scanSequence) {
    return;
  }
  refreshCollections();
  if (pendingPlayback && sequence !== undefined && summary.errors.length === 0) {
    const snapshot = player.snapshot();
    const playback = currentSession().playback;
    pendingPlayback = undefined;
    pendingQueueRevision = null;
    const native = linuxNativeStatus?.active ? { playing: linuxNativeStatus.report.playing }
      : nativeSnapshot?.live ? { playing: nativeSnapshot.playing } : null;
    restorePlayback(playback, native, true);
    if (snapshot.playing && snapshot.currentId === player.currentId) {
      player.play();
    }
  } else if (pendingPlayback && !player.currentId) {
    const currentId = pendingPlayback.order[pendingPlayback.cursor];
    if (currentId && state.tracksById.has(currentId)) {
      // restore() increments the queue revision before notifying listeners.
      pendingQueueRevision = player.snapshot().queueRevision + 1;
      const native = linuxNativeStatus?.active ? { playing: linuxNativeStatus.report.playing }
        : nativeSnapshot?.live ? { playing: nativeSnapshot.playing } : null;
      restorePlayback(pendingPlayback, native);
      pendingQueueRevision = player.snapshot().queueRevision;
    }
  }
  if (!pendingPlayback) {
    for (const id of summary.removed) {
      if (!state.tracksById.has(id)) player.removeFromQueue(id);
    }
  }
  if (!deferQueueRepair && !pendingPlayback) {
    repairQueue();
  }
  if (summary.changed.length > 0) {
    rememberTracks(summary.changed);
  }
  const token = persistedReadToken();
  const persisted = await ipc.loadState();
  if (sequence !== undefined && sequence !== scanSequence) {
    return;
  }
  applyReadState(persisted, token);
  if (!pendingPlayback) {
    adoptSource(discovered);
  }
}

/** Rescans, then fills in the genre of any song that has none. */
export async function rescanLibrary(): Promise<void> {
  await rescan();
  await backfillGenres();
}

export async function rereadTags(): Promise<string | null> {
  setNotice("Refreshing song information from your music files...");
  try {
    await applyScan(await ipc.rereadTags());
    setNotice(`Refreshed information for ${plural(state.tracks.length, "song")}.`);
    return null;
  } catch (error) {
    const message = `Could not refresh song information: ${describe(error)}`;
    setNotice(message);
    return message;
  }
}

export async function fixTagsAndCovers(): Promise<void> {
  const failure = await rereadTags();

  const ids = state.tracks.map((track) => track.id);
  if (ids.length === 0) {
    setNotice(failure ?? "Your library is empty. Import some music before looking for missing song information.");
    return;
  }

  const parts = [failure ?? "", await fillCovers(ids), await fillGenres(ids)];
  setNotice(joinNotices(parts) || "No song information was updated.");
}

/** Set while a pass is running, so a second one cannot start on top of it. */
let loudnessRunning = false;
/** Set when a pass is asked for while one is already running. */
let loudnessAgain = false;

async function analyseLoudness(): Promise<void> {
  if (state.tracks.length === 0) {
    return;
  }
  if (loudnessRunning) {
    // Whatever arrived since is picked up by the run that follows this one.
    loudnessAgain = true;
    return;
  }
  loudnessRunning = true;

  try {
    do {
      loudnessAgain = false;
      await ipc.analyseLoudness([]);
    } while (loudnessAgain);
  } catch {
    // A song with no reading simply plays at its own level.
  } finally {
    loudnessRunning = false;
    state.analysing = null;
    emit();
  }
}

async function completeImport(outcome: ImportOutcome): Promise<string> {
  const ids = outcome.trackIds;
  if (ids.length === 0) {
    return "";
  }

  setNotice(`Looking for missing cover art and genres for ${plural(ids.length, "song")}...`);
  const owned = ids.filter((id) => {
    const track = state.tracksById.get(id);
    return track && !track.relativePath.endsWith(".wave-link");
  });
  const parts = [await fillCovers(ids), ...(owned.length > 0 ? [await fillGenres(owned)] : [])];
  return joinNotices(parts);
}

/** The one-line summary both import paths finish with. */
function importSummary(outcome: ImportOutcome, waitingForAudio = false): string {
  const parts = [outcome.songs > 0 ? `${plural(outcome.songs, "song")} imported.` : "No new songs were imported."];
  if (outcome.duplicates > 0) {
    parts.push(`${plural(outcome.duplicates, "song")} already in your library.`);
  }
  if (outcome.similar > 0) {
    parts.push(`${plural(outcome.similar, "song")} added with matching song details but different audio.`);
  }
  if (outcome.images > 0) {
    parts.push(`Cover art added for ${plural(outcome.images, "song")}.`);
  }
  if (outcome.lyrics > 0) {
    parts.push(`Lyrics added for ${plural(outcome.lyrics, "song")}.`);
  }
  if (outcome.playlist) {
    parts.push(`Playlist "${outcome.playlist}" created.`);
  }
  if (waitingForAudio && outcome.skipped > 0) {
    parts.push(`${plural(outcome.skipped, "song")} still waiting to be downloaded.`);
  }
  if (outcome.errors.length > 0) {
    parts.push(`${plural(outcome.errors.length, "problem")} encountered.`);
  }
  return parts.join(" ");
}

function importNotice(outcome: ImportOutcome, found = ""): string {
  const failure = outcome.errors.find((error) => error.includes("playlists could not be refreshed:")) ??
    outcome.errors[0];
  return joinNotices([importSummary(outcome), found, failure ?? ""]);
}

function joinNotices(parts: string[]): string {
  return parts.filter(Boolean).map((part) => /[.!?]$/.test(part) ? part : `${part}.`).join(" ");
}

function beginLocalImport(message: string): boolean {
  if (state.folderImport !== null) {
    return false;
  }
  state.localImportResult = null;
  state.folderImport = message;
  setNotice(null);
  return true;
}

function finishLocalImport(message: string): void {
  state.localImportResult = message;
  setNotice(message);
}

export async function importFolder(choose: () => Promise<boolean | null>): Promise<void> {
  if (!beginLocalImport("Choose a music folder to import...")) {
    return;
  }
  try {
    const folder = await ipc.pickFolder();
    if (!folder) {
      return;
    }
    const createPlaylist = await choose();
    if (createPlaylist === null) {
      return;
    }

    state.folderImport = "Reading the selected folder...";
    emit();
    const outcome = await ipc.importFolder(folder, createPlaylist, null);
    applyPersisted(outcome.state);
    state.folderImport = "Refreshing your library...";
    emit();
    await rescan(true);
    state.folderImport = "Looking up song information...";
    emit();
    const found = await completeImport(outcome);
    finishLocalImport(importNotice(outcome, found));
  } catch (error) {
    finishLocalImport(`Could not finish importing the folder: ${describe(error)}`);
  } finally {
    state.folderImport = null;
    emit();
  }
}

/** Imports the files a picker handed back. On Android those are content URIs. */
export async function importPickedFiles(): Promise<void> {
  if (!beginLocalImport("Choose music files to import...")) {
    return;
  }
  try {
    const paths = await (isAndroidPlatform ? ipc.pickPhoneAudioFiles() : ipc.pickAudioFiles());
    if (!paths || paths.length === 0) {
      return;
    }

    state.folderImport = "Importing music...";
    emit();
    const outcome = await ipc.importPickedFiles(paths);
    applyPersisted(outcome.state);
    state.folderImport = "Refreshing your library...";
    emit();
    await rescan(true);
    state.folderImport = "Looking up song information...";
    emit();
    const found = await completeImport(outcome);
    finishLocalImport(importNotice(outcome, found));
  } catch (error) {
    finishLocalImport(`Could not finish importing the selected files: ${describe(error)}`);
  } finally {
    state.folderImport = null;
    emit();
  }
}

export async function importPhoneFolder(): Promise<void> {
  if (!beginLocalImport("Choose a music folder to import...")) {
    return;
  }
  try {
    const outcome = await ipc.importPhoneFolder();
    if (!outcome) {
      return;
    }
    applyPersisted(outcome.state);
    state.folderImport = "Refreshing your library...";
    emit();
    await rescan(true);
    finishLocalImport(importNotice(outcome));
  } catch (error) {
    finishLocalImport(`Could not finish importing the folder: ${describe(error)}`);
  } finally {
    state.folderImport = null;
    emit();
  }
}

/** Imports what the phone's own music folders hold. */
export async function importPhoneMusic(): Promise<void> {
  if (!beginLocalImport("Looking through your music folders...")) {
    return;
  }
  try {
    const outcome = await ipc.scanPhoneMusic();
    applyPersisted(outcome.state);
    state.folderImport = "Refreshing your library...";
    emit();
    await rescan(true);
    state.folderImport = "Looking up song information...";
    emit();
    const found = await completeImport(outcome);
    finishLocalImport(importNotice(outcome, found));
  } catch (error) {
    finishLocalImport(`Could not finish importing music from your phone: ${describe(error)}`);
  } finally {
    state.folderImport = null;
    emit();
  }
}

let transferPending = false;

async function refreshImportedLyrics(outcome: ImportOutcome, forceFull = false): Promise<void> {
  await rescan(forceFull || outcome.lyrics > 0);
  const track = state.lyricsTrackId && state.tracksById.get(state.lyricsTrackId);
  if (outcome.lyrics > 0 && track) {
    state.lyricsTrackId = null;
    await ensureLyrics(track);
  }
}

export async function importWaveList(choose: () => Promise<boolean | null>): Promise<void> {
  if (transferPending || jobRunning(state.transferProgress)) {
    return;
  }
  transferPending = true;
  try {
    const path = await ipc.pickWaveList();
    if (!path) {
      return;
    }
    const createPlaylist = await choose();
    if (createPlaylist === null) {
      return;
    }
    state.transferProgress = {
      phase: "resolving", done: 0, total: 0, label: "",
      message: "Reading the Wave playlist...", failures: [], reused: 0,
      startedAt: Date.now(),
    };
    emit();
    const outcome = await ipc.importWaveList(path, createPlaylist);
    applyPersisted(outcome.state);
    await refreshImportedLyrics(outcome, true);
    const message = importSummary(outcome, isAndroidPlatform || Boolean(outcome.playlistId));
    setNotice(message);
    state.transferProgress = {
      phase: outcome.errors.length ? "failed" : "done",
      done: state.transferProgress?.done ?? 0,
      total: state.transferProgress?.total ?? 0,
      label: "", message, failures: outcome.errors,
      reused: state.transferProgress?.reused ?? 0,
      startedAt: state.transferProgress?.startedAt ?? Date.now(),
    };
    if (isAndroidPlatform && outcome.playlistId && outcome.skipped > 0) {
      void downloadPending(outcome.playlistId, []);
    }
  } catch (error) {
    const message = `Could not finish importing the Wave playlist: ${describe(error)}`;
    state.transferProgress = failedProgress(message);
    setNotice(message);
  } finally {
    transferPending = false;
    emit();
  }
}

let exporting = false;

export async function exportCollection(collectionId: string, showInLibrary = false): Promise<void> {
  const collection = collectionById(collectionId);
  if (!collection || !collection.entries.length || exporting) {
    return;
  }
  exporting = true;
  try {
    const playlistId = collection.kind === "playlist" || collection.kind === "generated" ? collection.id : null;
    const count = await ipc.exportWaveList(collection.name, collection.entries, playlistId);
    if (count !== null) {
      setNotice(`Exported ${plural(count, "song")} to a Wave playlist.`, showInLibrary);
    }
  } catch (error) {
    setNotice(`Could not finish exporting the playlist: ${describe(error)}`, showInLibrary);
  } finally {
    exporting = false;
  }
}

let spotifyStatusRequest = 0;

/** Re-reads the config and asks Spotify whether the credentials work. */
export async function refreshSpotifyStatus(): Promise<void> {
  const request = ++spotifyStatusRequest;
  state.spotifyChecking = true;
  emit();

  try {
    const status = await ipc.spotifyStatus();
    if (request !== spotifyStatusRequest) return;
    state.spotify = status;
  } catch (error) {
    if (request !== spotifyStatusRequest) return;
    state.spotify = {
      envPath: "",
      redirectUri: "",
      configured: false,
      accepted: false,
      ytDlp: false,
      ytDlpSource: "",
      ffmpeg: false,
      deno: false,
      denoSource: "",
      message: describe(error),
    };
  }

  state.spotifyChecking = false;
  emit();
}

/** Re-reads the config and reports what Deezer needs: the download tools. */
export async function refreshDeezerStatus(): Promise<void> {
  state.deezerChecking = true;
  emit();

  try {
    state.deezer = await ipc.deezerStatus();
  } catch (error) {
    state.deezer = {
      envPath: "",
      ytDlp: false,
      ytDlpSource: "",
      ffmpeg: false,
      deno: false,
      denoSource: "",
      message: describe(error),
    };
  }

  state.deezerChecking = false;
  emit();
}

let tidalStatusRequest = 0;

export async function refreshTidalStatus(): Promise<void> {
  const request = ++tidalStatusRequest;
  state.tidalChecking = true;
  emit();
  try {
    const status = await ipc.tidalStatus();
    if (request !== tidalStatusRequest) return;
    state.tidal = status;
  } catch (error) {
    if (request !== tidalStatusRequest) return;
    state.tidal = {
      envPath: "",
      configured: false,
      accepted: false,
      ytDlp: false,
      ytDlpSource: "",
      ffmpeg: false,
      deno: false,
      denoSource: "",
      message: describe(error),
    };
  }
  state.tidalChecking = false;
  emit();
}

let tidalAuthRequest = 0;

export async function refreshTidalAuthStatus(): Promise<void> {
  const request = ++tidalAuthRequest;
  state.tidalAuthChecking = true;
  state.tidalAuthError = null;
  emit();
  try {
    const signedIn = await ipc.tidalAuthStatus();
    if (request !== tidalAuthRequest) return;
    state.tidalAuth = signedIn;
  } catch (error) {
    if (request !== tidalAuthRequest) return;
    state.tidalAuth = null;
    state.tidalAuthError = describe(error);
  }
  state.tidalAuthChecking = false;
  emit();
}

export function startTidalAuth(): Promise<string> {
  return ipc.tidalAuthStart();
}

export function loadTidalAccount(): ReturnType<typeof ipc.tidalAccount> {
  return ipc.tidalAccount();
}

export async function finishTidalAuth(redirectUrl: string): Promise<boolean> {
  const signedIn = await ipc.tidalAuthFinish(redirectUrl);
  tidalAuthRequest += 1;
  state.tidalAuth = signedIn;
  state.tidalAuthChecking = false;
  state.tidalAuthError = null;
  emit();
  return signedIn;
}

export async function signOutTidal(): Promise<void> {
  await ipc.tidalAuthSignOut();
  tidalAuthRequest += 1;
  state.tidalAuth = false;
  state.tidalAuthChecking = false;
  state.tidalAuthError = null;
  emit();
}

/** Re-reads the config and reports what a pasted link needs. */
export async function refreshYoutubeStatus(): Promise<void> {
  state.youtubeChecking = true;
  emit();

  try {
    state.youtube = await ipc.youtubeStatus();
  } catch (error) {
    state.youtube = {
      envPath: "",
      ytDlp: false,
      ytDlpSource: "",
      ffmpeg: false,
      deno: false,
      denoSource: "",
      message: describe(error),
    };
  }

  state.youtubeChecking = false;
  emit();
}

export type LinkService = "spotify" | "deezer" | "tidal" | "youtube";

export function serviceOf(link: string): LinkService {
  const value = link.trim().toLowerCase();
  if (value.includes("deezer.") || value.startsWith("deezer:")) {
    return "deezer";
  }
  if (value.includes("tidal.") || value.startsWith("tidal:")) {
    return "tidal";
  }
  if (value.includes("youtube.") || value.includes("youtu.be")) {
    return "youtube";
  }
  return "spotify";
}

/** A background job is only in the way while it is actually running. */
export function jobRunning(progress: ImportProgress | null): boolean {
  return progress !== null && progress.phase !== "done" && progress.phase !== "failed";
}

/** The one-line summary a finished covers fetch leaves behind. */
function coversSummary(outcome: CoversOutcome): string {
  const parts = [outcome.restored > 0 ? `Cover art added for ${plural(outcome.restored, "song")}.` : "No cover art was added."];
  if (outcome.tagged > 0) {
    parts.push(`Missing song information added for ${plural(outcome.tagged, "song")}.`);
  }
  if (outcome.skipped > 0) {
    parts.push(`${plural(outcome.skipped, "song")} already had cover art.`);
  }
  if (outcome.untagged > 0) {
    parts.push(`${plural(outcome.untagged, "song")} had no artist. Add an artist and try again.`);
  }
  if (outcome.missing > 0) {
    parts.push(`No cover art found for ${plural(outcome.missing, "song")}.`);
  }
  if (outcome.errors.length > 0) {
    parts.push(`${plural(outcome.errors.length, "problem")} while looking for cover art.`);
  }
  return parts.join(" ");
}

/** Restores missing cover art for every song in a collection. */
export async function fetchCovers(collectionId: string): Promise<void> {
  const collection = collectionById(collectionId);
  if (collection) {
    await fillCovers(collection.trackIds);
  }
}

/** Restores missing cover art for a set of songs, and answers with its summary. */
async function fillCovers(trackIds: string[]): Promise<string> {
  if (trackIds.length === 0 || jobRunning(state.coversProgress)) {
    return "";
  }

  state.coversProgress = {
    phase: "covers",
    done: 0,
    total: trackIds.length,
    label: "",
    message: "Starting...",
    failures: [],
    reused: 0,
    startedAt: Date.now(),
  };
  emit();

  let message = "";
  try {
    const outcome = await ipc.fetchCovers(trackIds);
    await rescan(true);

    message = coversSummary(outcome);
    setNotice(message);
    state.coversProgress = {
      phase: "done",
      done: trackIds.length,
      total: trackIds.length,
      label: "",
      message,
      failures: outcome.errors,
      reused: 0,
      startedAt: Date.now(),
    };
  } catch (error) {
    message = `Could not finish looking for cover art: ${describe(error)}`;
    setNotice(message);
    state.coversProgress = failedProgress(message);
  }
  return message;
}

/** The one-line summary a finished genre pass leaves behind. */
function genresSummary(outcome: GenresOutcome): string {
  const parts = [outcome.tagged > 0 ? `Genres added for ${plural(outcome.tagged, "song")}.` : "No genres were added."];
  if (outcome.skipped > 0) {
    parts.push(`${plural(outcome.skipped, "song")} already had a genre.`);
  }
  if (outcome.untagged > 0) {
    parts.push(`${plural(outcome.untagged, "song")} had no artist. Add an artist and try again.`);
  }
  if (outcome.missing > 0) {
    parts.push(`No genre found for ${plural(outcome.missing, "song")}.`);
  }
  if (outcome.paused > 0) {
    parts.push("The music service asked Wave to slow down.");
  }
  if (outcome.errors.length > 0) {
    parts.push(`${plural(outcome.errors.length, "problem")} while looking for genres.`);
  }
  if (outcome.gaveUp) {
    parts.push(
      outcome.remaining > 0
        ? `The search stopped early with ${plural(outcome.remaining, "song")} left to check. Try again to continue.`
        : "The search stopped early. Try again.",
    );
  }
  return parts.join(" ");
}

/** Writes the genre of every song in a collection into its file. */
export async function fetchGenres(collectionId: string): Promise<void> {
  const collection = collectionById(collectionId);
  if (collection) {
    await fillGenres(collection.trackIds);
  }
}

/** Writes the genre of a set of songs into their files, and answers with a summary. */
async function fillGenres(trackIds: string[]): Promise<string> {
  if (trackIds.length === 0 || jobRunning(state.genresProgress)) {
    return "";
  }

  state.genresProgress = {
    phase: "genres",
    done: 0,
    total: trackIds.length,
    label: "",
    message: "Starting...",
    failures: [],
    reused: 0,
    startedAt: Date.now(),
  };
  emit();

  let message = "";
  try {
    const outcome = await ipc.fetchGenres(trackIds);
    await rescan(true);

    message = genresSummary(outcome);
    setNotice(message);
    // Only what the pass got through, so a pass that stopped early says so.
    const handled = Math.max(trackIds.length - outcome.remaining, 0);
    state.genresProgress = {
      phase: "done",
      done: handled,
      total: trackIds.length,
      label: "",
      message,
      failures: outcome.errors,
      reused: 0,
      startedAt: Date.now(),
    };
  } catch (error) {
    message = `Could not finish looking for genres: ${describe(error)}`;
    setNotice(message);
    state.genresProgress = failedProgress(message);
  }
  emit();
  return message;
}

/** Set while the library-wide pass is running, so a second one cannot start. */
let genresRunning = false;

async function backfillGenres(): Promise<void> {
  if (state.tracks.length === 0 || genresRunning) {
    return;
  }
  genresRunning = true;

  try {
    const outcome = await ipc.fetchGenres(state.tracks.map((track) => track.id));
    // The genres are written into the files, so the songs need re-reading.
    await rescan();
    setNotice(genresSummary(outcome));
  } catch (error) {
    setNotice(`Could not finish looking for genres: ${describe(error)}`);
  } finally {
    genresRunning = false;
    state.genresProgress = null;
    emit();
  }
}

/** The one-line summary a finished lyrics fetch leaves behind. */
function lyricsSummary(outcome: LyricsOutcome): string {
  const parts = [outcome.fetched > 0 ? `Lyrics added for ${plural(outcome.fetched, "song")}.` : "No lyrics were added."];
  if (outcome.synced > 0) {
    parts.push(`${plural(outcome.synced, "song")} ${outcome.synced === 1 ? "has" : "have"} lyrics that follow the music.`);
  }
  if (outcome.skipped > 0) {
    parts.push(`${plural(outcome.skipped, "song")} already had lyrics.`);
  }
  if (outcome.untagged > 0) {
    parts.push(`${plural(outcome.untagged, "song")} had no artist. Add an artist and try again.`);
  }
  if (outcome.missing > 0) {
    parts.push(`No lyrics found for ${plural(outcome.missing, "song")}.`);
  }
  if (outcome.errors.length > 0) {
    parts.push(`${plural(outcome.errors.length, "problem")} while looking for lyrics.`);
  }
  return parts.join(" ");
}

/** Looks lyrics up for every song in a collection and files them. */
export async function fetchLyrics(collectionId: string): Promise<void> {
  const collection = collectionById(collectionId);
  if (!collection || collection.trackIds.length === 0 || jobRunning(state.lyricsProgress)) {
    return;
  }

  state.lyricsProgress = {
    phase: "lyrics",
    done: 0,
    total: collection.trackIds.length,
    label: "",
    message: "Starting...",
    failures: [],
    reused: 0,
    startedAt: Date.now(),
  };
  emit();

  try {
    const outcome = await ipc.fetchLyrics(collection.trackIds);
    // The new sidecars are linked in the index, so the songs need re-reading.
    await rescan();

    const message = lyricsSummary(outcome);
    setNotice(message);
    state.lyricsProgress = {
      phase: "done",
      done: collection.trackIds.length,
      total: collection.trackIds.length,
      label: "",
      message,
      failures: outcome.errors,
      reused: 0,
      startedAt: Date.now(),
    };
  } catch (error) {
    const message = `Could not finish looking for lyrics: ${describe(error)}`;
    setNotice(message);
    state.lyricsProgress = failedProgress(message);
  }
  emit();
}

/** Opens a song's file through its library record. */
export async function openTrackFile(trackId: string): Promise<void> {
  try {
    await ipc.openTrackFile(trackId);
  } catch (error) {
    setNotice(`Could not open the audio file: ${describe(error)}`);
  }
}

export async function openSpotifyConfig(): Promise<void> {
  try {
    await ipc.openSpotifyConfig();
  } catch (error) {
    setNotice(`Could not open the configuration folder: ${describe(error)}`);
  }
}

/** Opens the log every download writes, so a failed one can be read back. */
export async function openImportLog(): Promise<void> {
  try {
    await ipc.openImportLog();
  } catch (error) {
    setNotice(`Could not open the download log: ${describe(error)}`);
  }
}

/** Where that log lives. Empty when it cannot be placed. */
export async function importLogPath(): Promise<string> {
  try {
    return await ipc.importLogPath();
  } catch {
    return "";
  }
}

function finishedProgress(
  phase: "done" | "failed",
  message: string,
  failures: string[] = [],
): ImportProgress {
  return {
    phase,
    done: 0,
    total: 0,
    label: "",
    message,
    failures,
    reused: 0,
    startedAt: Date.now(),
  };
}

/** A failure that stays on screen, rather than a notice that times out. */
function failedProgress(message: string, failures: string[] = []): ImportProgress {
  return finishedProgress("failed", message, failures);
}

export async function planLink(url: string): Promise<ImportPlan | null> {
  const link = url.trim();
  if (!link || jobRunning(state.importing)) {
    return null;
  }

  // The backend refines this from here; it is the first paint.
  state.importing = {
    phase: "resolving",
    done: 0,
    total: 0,
    label: "",
    message: "Checking your library...",
    failures: [],
    reused: 0,
    startedAt: Date.now(),
  };
  emit();

  try {
    const service = serviceOf(link);
    const plan =
      service === "spotify"
        ? await ipc.spotifyPlan(link)
        : service === "deezer"
          ? await ipc.deezerPlan(link)
          : service === "tidal"
            ? await ipc.tidalPlan(link)
            : await ipc.youtubePlan(link);
    state.importing = null;
    emit();
    return plan;
  } catch (error) {
    const message = `Could not check this link: ${describe(error)}`;
    setNotice(message);
    state.importing = failedProgress(message);
    emit();
    return null;
  }
}

export async function planPlaylistRefresh(service: "spotify" | "tidal", id: string, accountId?: string): Promise<PlaylistRefreshPlan | null> {
  if (jobRunning(state.importing) || jobRunning(state.downloadProgress)) return null;
  state.importing = {
    phase: "resolving", done: 0, total: 0, label: "",
    message: "Checking the playlist for changes...", failures: [], reused: 0, startedAt: Date.now(),
  };
  emit();
  try {
    const plan = await ipc.planPlaylistRefresh(service, id, accountId);
    state.importing = null;
    emit();
    return plan;
  } catch (error) {
    const message = `Could not check the playlist: ${describe(error)}`;
    setNotice(message);
    state.importing = failedProgress(message);
    emit();
    return null;
  }
}

export async function applyPlaylistRefresh(token: string): Promise<void> {
  if (jobRunning(state.importing) || jobRunning(state.downloadProgress)) return;
  state.importing = {
    phase: "downloading", done: 0, total: 0, label: "",
    message: "Updating the playlist...", failures: [], reused: 0, startedAt: Date.now(),
  };
  emit();
  try {
    const outcome = await ipc.applyPlaylistRefresh(token);
    applyPersisted(outcome.state);
    await rescan();
    const message = outcome.errors.length
      ? "Playlist updated, but some songs could not be downloaded. They can be retried from the playlist."
      : `Playlist updated.${outcome.songs ? ` ${plural(outcome.songs, "song")} downloaded.` : ""}`;
    setNotice(message);
    state.importing = outcome.errors.length ? failedProgress(message, outcome.errors) : finishedProgress("done", message);
  } catch (error) {
    const message = `Could not refresh the playlist: ${describe(error)}`;
    setNotice(message);
    state.importing = failedProgress(message);
  }
  emit();
}

/** Downloads a playlist, album or track from a supported link. */
export async function importLink(url: string, downloadDuplicates: boolean): Promise<void> {
  const link = url.trim();
  if (!link || jobRunning(state.importing)) {
    return;
  }

  // The backend sends its own updates from here; this is the first paint.
  state.importing = {
    phase: "resolving",
    done: 0,
    total: 0,
    label: "",
    message: "Starting...",
    failures: [],
    reused: 0,
    startedAt: Date.now(),
  };
  emit();

  try {
    const service = serviceOf(link);
    const outcome =
      service === "spotify"
        ? await ipc.importSpotify(link, downloadDuplicates)
        : service === "deezer"
          ? await ipc.importDeezer(link, downloadDuplicates)
          : service === "tidal"
            ? await ipc.importTidal(link, downloadDuplicates)
            : await ipc.importYoutube(link, downloadDuplicates);
    applyPersisted(outcome.state);
    await rescan();
    const message = importSummary(outcome);
    setNotice(message);
    state.importing =
      outcome.errors.length > 0
        ? failedProgress(message, outcome.errors)
        : finishedProgress("done", message);
  } catch (error) {
    const message = `Could not finish importing from this link: ${describe(error)}`;
    setNotice(message);
    state.importing = failedProgress(message);
  }
  emit();
}

export function setFilter(filter: CollectionFilter): void {
  state.filter = filter;
  schedulePersist();
  emit();
}

export function setQuery(query: string): void {
  state.query = query;
  emit();
}

/** Set while the play counts are being read, so a second read waits its turn. */
let countsReading = false;
let countsRequest = 0;

/** Reads how often each song has been streamed, for the orders that need it. */
async function loadPlayCounts(force = false): Promise<void> {
  if (countsReading && !force) {
    return;
  }
  countsReading = true;
  const request = ++countsRequest;

  try {
    const counts = await ipc.analyticsPlayCounts();
    if (request === countsRequest) {
      state.playCounts = new Map(Object.entries(counts));
      emit();
    }
  } catch {
    // Left as it stands; every song simply counts as unplayed.
  } finally {
    if (request === countsRequest) countsReading = false;
  }
}

export function setSort(sort: CollectionSort): void {
  state.sort = sort;
  if (sort === "plays") {
    // The counts move as songs are listened to, so they are read again here.
    void loadPlayCounts();
  }
  schedulePersist();
  emit();
}

export function setSearch(search: string): void {
  state.search = search;
  emit();
}

export function toggleLibrary(open?: boolean): void {
  state.libraryOpen = open ?? !state.libraryOpen;
  emit();
}

export function toggleQueue(open?: boolean): void {
  state.queueOpen = open ?? !state.queueOpen;
  schedulePersist();
  emit();
}

export function setNotice(notice: string | null, showInLibrary = false): void {
  state.notice = notice;
  state.noticeOverLibrary = notice !== null && showInLibrary;
  emit();
}

/** Loads a collection into the queue, preserving playback unless requested otherwise. */
export function openCollection(id: string, startTrackId?: string, playing?: boolean): void {
  const collection = findCollection(state.collections, id);
  if (!collection || collection.trackIds.length === 0) {
    return;
  }

  player.setQueue(collection.id, collection.name, queueOrder(collection), startTrackId, playing);
  state.recents = [id, ...state.recents.filter((entry) => entry !== id)].slice(0, 3);
  schedulePersist();
  emit();
}

/** The order a collection's songs are queued in. */
function queueOrder(collection: Collection): string[] {
  return collection.kind === "album" && !isUnknownCollection(collection)
    ? sortAlbumTracks(collection.trackIds, state.tracksById)
    : collection.trackIds;
}

/** Used by search results and card clicks: load the collection and start there. */
export function playFromCollection(id: string, trackId: string): void {
  const collection = findCollection(state.collections, id);
  if (collection?.trackIds.includes(trackId)) {
    openCollection(id, trackId, true);
  } else {
    const track = state.tracksById.get(trackId);
    if (track && mediaTypeOf(track, state.settings) === "audiobook") {
      const book = findCollection(state.collections, audiobookCollectionId(trackId));
      if (book) {
        openCollection(book.id, trackId, true);
      } else {
        player.setQueue(null, track.title, [trackId], trackId, true);
      }
      return;
    }
    openCollection(id, trackId);
    player.playTrack(trackId);
  }
}

export function playTrackInContext(trackId: string): void {
  const { sourceId } = player.snapshot();
  const source = sourceId ? findCollection(state.collections, sourceId) : undefined;
  if (source && source.trackIds.includes(trackId)) {
    playFromCollection(source.id, trackId);
    return;
  }
  playFromCollection("all", trackId);
}

export function playAudiobookChapter(id: string, index: number): void {
  const collection = findCollection(state.collections, id);
  const track = collection?.kind === "audiobook" ? state.tracksById.get(collection.trackIds[0]) : undefined;
  const chapter = chaptersFor(track)[index];
  if (!track || !chapter) return;
  if (player.snapshot().sourceId !== id || player.currentId !== track.id) {
    openCollection(id, track.id, false);
  }
  if (player.currentId === track.id) {
    player.seek(chapter.startMs);
    player.play();
  }
}

/** Starts a collection, or pauses it when that collection is already playing. */
export function playCollection(id: string): void {
  const collection = findCollection(state.collections, id);
  const snapshot = player.snapshot();
  if (snapshot.sourceId === id && snapshot.order.length > 0) {
    player.toggle();
    return;
  }
  if (collection?.kind === "audiobook" && snapshot.currentId === collection.trackIds[0]) {
    rememberAudiobookPosition(snapshot.positionMs);
  }
  const saved = (collection?.kind === "audiobook" || state.settings.resumeCollections) && snapshot.sourceId !== id
    ? collectionPlayback[id]
    : undefined;
  const playback = collection && saved ? {
    ...saved, sourceId: id, sourceName: collection.name, repeat: snapshot.repeat, muted: snapshot.muted,
  } : undefined;
  const incomplete = playback && (state.scanErrors.length > 0 || startupScanPending || state.scanning) &&
    [...playback.order, ...playback.sourceOrder].some((trackId) => !state.tracksById.has(trackId));
  const currentId = playback?.order[playback.cursor];
  if (incomplete && currentId && !state.tracksById.has(currentId)) {
    setNotice("Could not resume this playlist while its song is unavailable. Rescan the library and try again.");
    return;
  }
  if (collection?.trackIds.length && playback && restorePlayback(playback)) {
    if (incomplete) {
      pendingPlayback = playback;
      pendingQueueRevision = player.snapshot().queueRevision;
    }
    state.recents = [id, ...state.recents.filter((entry) => entry !== id)].slice(0, 3);
    schedulePersist();
    emit();
    player.play();
    return;
  }
  openCollection(id);
  player.play();
}

/** Loads a collection, turns shuffle on and starts it. */
export function shuffleCollection(id: string): void {
  openCollection(id);
  player.setShuffle(true);
  player.play();
}

export async function toggleLikeTrack(trackId: string): Promise<void> {
  try {
    await queueLikesWrite(() => ipc.toggleLike(trackId));
    recordEvent(state.likes.has(trackId) ? "like" : "unlike", { trackIds: [trackId] });
    emit();
  } catch (error) {
    setNotice(`Could not finish updating liked songs: ${describe(error)}`);
  }
}

/** Likes or unlikes a whole selection, in one write rather than one per song. */
export async function setTracksLiked(trackIds: string[], liked: boolean): Promise<void> {
  if (trackIds.length === 0) {
    return;
  }

  try {
    await queueLikesWrite(() => ipc.setLikes(trackIds, liked));
    recordEvent(liked ? "like" : "unlike", { trackIds });
    emit();
  } catch (error) {
    setNotice(`Could not finish updating liked songs: ${describe(error)}`);
  }
}

export async function saveBookmark(trackId: string, bookmark: Bookmark): Promise<boolean> {
  try {
    await queueBookmarkWrite(() => ipc.saveBookmark(trackId, bookmark));
    return true;
  } catch (error) {
    setNotice(`Could not save bookmark: ${describe(error)}`);
    return false;
  }
}

export async function deleteBookmark(trackId: string, bookmarkId: string): Promise<boolean> {
  try {
    await queueBookmarkWrite(() => ipc.deleteBookmark(trackId, bookmarkId));
    return true;
  } catch (error) {
    setNotice(`Could not delete bookmark: ${describe(error)}`);
    return false;
  }
}

export async function createPlaylist(name: string): Promise<void> {
  try {
    await queuePlaylistWrite(() => ipc.createPlaylist(name));
    emit();
  } catch (error) {
    setNotice(`Could not finish creating the playlist: ${describe(error)}`);
  }
}

export async function createPlaylistWithTracks(name: string, trackIds: string[]): Promise<void> {
  try {
    await queuePlaylistWrite(async () => {
      const before = new Set(state.playlists.map((playlist) => playlist.id));
      const next = await ipc.createPlaylist(name);
      const created = next.playlists.find((playlist) => !before.has(playlist.id));
      if (created && trackIds.length > 0) {
        try {
          const added = await ipc.addToPlaylist(created.id, trackIds);
          recordEvent("playlist_add", { trackIds, playlistId: created.id, value: created.name });
          return added;
        } catch (error) {
          applyPlaylists(next.playlists);
          throw error;
        }
      }
      return next;
    });
    emit();
  } catch (error) {
    setNotice(`Could not finish creating the playlist: ${describe(error)}`);
  }
}

export async function renamePlaylist(id: string, name: string): Promise<void> {
  try {
    await queuePlaylistWrite(() => ipc.renamePlaylist(id, name));
    emit();
  } catch (error) {
    setNotice(`Could not finish renaming the playlist: ${describe(error)}`);
  }
}

export async function deletePlaylist(id: string): Promise<void> {
  const name = state.playlists.find((playlist) => playlist.id === id)?.name ?? null;
  try {
    await queuePlaylistWrite(() => ipc.deletePlaylist(id));
    recordEvent("playlist_remove", { playlistId: id, value: name });
    state.recents = state.recents.filter((entry) => entry !== id);
    emit();
  } catch (error) {
    setNotice(`Could not finish deleting the playlist: ${describe(error)}`);
  }
}

function removeDeletedTracks(trackIds: string[]): void {
  scanSequence += 1;
  const removed = new Set(trackIds);
  likesEpoch += 1;
  applyLikes([...state.likes].filter((id) => !removed.has(id)));
  state.tracks = state.tracks.filter((track) => !removed.has(track.id));
  state.tracksById = new Map(state.tracks.map((track) => [track.id, track]));
  retainArtwork();
  refreshCollections();
  for (const id of trackIds) {
    player.removeFromQueue(id);
  }
  emit();
}

export async function deleteTracks(trackIds: string[]): Promise<void> {
  if (trackIds.length === 0) {
    return;
  }

  const title = trackIds.length === 1 ? state.tracksById.get(trackIds[0])?.title : undefined;

  try {
    await queuePlaylistWrite(() => queueLikesWrite(() => queueBookmarkWrite(() => ipc.deleteTracks(trackIds))));
    removeDeletedTracks(trackIds);
    await rescan();
    setNotice(title ? `Deleted "${title}".` : `${plural(trackIds.length, "song")} deleted.`);
  } catch (error) {
    const message = describe(error);
    if (message.startsWith("The changes were saved, but the playlists could not be refreshed:")) {
      removeDeletedTracks(trackIds);
    }
    const before = [...state.tracksById.keys()];
    await rescan(true);
    for (const id of before) {
      if (!state.tracksById.has(id)) {
        player.removeFromQueue(id);
      }
    }
    const scanFailure = state.scanErrors[0];
    setNotice(scanFailure ? `${message} Library rescan: ${scanFailure}` : message);
  }
}

export async function editTrack(trackId: string, metadata: TrackMetadata): Promise<void> {
  const { track, previousPath, cleanupId } = await ipc.editTrack(trackId, metadata);
  scanSequence += 1;
  state.tracksById = new Map(state.tracksById).set(track.id, track);
  state.tracks = [...state.tracksById.values()].sort((left, right) =>
    left.title.toLowerCase().localeCompare(right.title.toLowerCase()),
  );
  if (player.currentId === trackId) {
    syncPlaybackEqualiser();
    player.refreshGain();
    if (track.path.startsWith("content://")) {
      refreshEditedCurrent(track, player.positionMs);
    }
  }
  refreshCollections();
  rememberTracks([track]);
  invalidateNativeQueueTracks();
  if (previousPath && cleanupId) {
    metadataCleanup.set(cleanupId, trackAudioPath(previousPath, trackId, audioStreamBase));
    cleanMetadataEdits();
  }
  emit();
  await rescan();
  setNotice(`Updated "${track.title}".`);
}

export async function saveEditedSong(
  trackId: string,
  expectedPath: string,
  expectedLyrics: string | null,
  lyrics: string | null,
  stagedAudio: string | null,
  cuts: AudioCut[],
  editorCuts: EditorCutRecord | null = null,
): Promise<void> {
  const previous = state.tracksById.get(trackId);
  const track = await ipc.saveSongEdit(trackId, expectedPath, expectedLyrics, lyrics, stagedAudio, cuts, editorCuts);
  const cutsChanged = JSON.stringify(previous?.audioCuts ?? []) !== JSON.stringify(track.audioCuts ?? []) ||
    previous?.audioCutError !== track.audioCutError;
  const sourcePosition = player.currentId === trackId
    ? sourceTime(player.positionMs, previous?.audioCuts ?? [])
    : 0;
  scanSequence += 1;
  state.tracksById = new Map(state.tracksById).set(track.id, track);
  state.tracks = state.tracks.map((entry) => entry.id === track.id ? track : entry);
  if (player.currentId === trackId) {
    syncPlaybackEqualiser();
    player.refreshGain();
  }
  refreshCollections();
  rememberTracks([track]);
  invalidateNativeQueueTracks();
  if (player.currentId === trackId && (track.path !== expectedPath || stagedAudio !== null || cutsChanged)) {
    const position = stagedAudio === null ? editedTime(sourcePosition, track.audioCuts ?? []) : 0;
    refreshEditedCurrent(track, position);
  }
  if (state.lyricsTrackId === trackId) {
    state.lyricsTrackId = null;
    void ensureLyrics(track);
  }
  emit();
  if (track.path !== expectedPath) {
    try {
      await ipc.cleanupEditedAudio(trackId, expectedPath);
    } catch {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 500));
      try {
        await ipc.cleanupEditedAudio(trackId, expectedPath);
      } catch {
        setNotice("Saved, but the old library copy could not be removed. The original is also in audio-backups.");
        return;
      }
    }
  }
  setNotice(`Audio and lyrics saved for "${track.title}".`);
}

function refreshEditedCurrent(track: Track, positionMs: number): void {
  if (linuxNativeAudio?.active || linuxNativeAudio?.pending) {
    linuxNativeDeferredSeek = null;
    linuxNativeSourceRefresh = { trackId: track.id, positionMs };
  }
  player.refreshCurrentSource(positionMs);
  player.finishTransitions();
}

export async function replaceTrackCover(trackId: string): Promise<void> {
  try {
    const path = await ipc.pickCover();
    if (!path) {
      return;
    }
    const track = await ipc.replaceCover(trackId, path);
    scanSequence += 1;
    state.tracksById = new Map(state.tracksById).set(track.id, track);
    state.tracks = state.tracks.map((entry) => entry.id === track.id ? track : entry);
    const oldUrl = artworkUrls.get(track.id);
    if (oldUrl) {
      URL.revokeObjectURL(oldUrl);
      artworkUrls.delete(track.id);
    }
    artworkFailed.delete(track.id);
    if (state.colours.delete(track.id)) {
      invalidateNativeQueueTracks();
    }
    refreshCollections();
    ensureColour(track);
    emit();
    await rescan();
    setNotice(`Cover updated for "${track.title}".`);
  } catch (error) {
    setNotice(describe(error));
  }
}

export async function addTracksToPlaylist(id: string, trackIds: string[]): Promise<void> {
  try {
    await queuePlaylistWrite(() => ipc.addToPlaylist(id, trackIds));
    recordEvent("playlist_add", {
      trackIds,
      playlistId: id,
      value: state.playlists.find((playlist) => playlist.id === id)?.name ?? null,
    });
    emit();
  } catch (error) {
    setNotice(`Could not finish adding songs to the playlist: ${describe(error)}`);
  }
}

export async function removeTracksFromPlaylist(id: string, trackIds: string[]): Promise<void> {
  try {
    await queuePlaylistWrite(() => ipc.removeFromPlaylist(id, trackIds));
    recordEvent("playlist_remove", {
      trackIds,
      playlistId: id,
      value: state.playlists.find((playlist) => playlist.id === id)?.name ?? null,
    });
    emit();
  } catch (error) {
    setNotice(`Could not finish removing songs from the playlist: ${describe(error)}`);
  }
}

export async function reorderPlaylist(id: string, trackIds: string[]): Promise<void> {
  try {
    await queuePlaylistWrite(() => ipc.reorderPlaylist(id, trackIds));
    emit();
  } catch (error) {
    setNotice(`Could not finish reordering the playlist: ${describe(error)}`);
  }
}

/** Reads whether the listening record holds enough to generate a playlist from. */
export async function refreshRecommendStatus(): Promise<void> {
  try {
    state.recommend = await ipc.recommendStatus();
    emit();
  } catch {
    // Left as it stands; the sheet only reads it to name the reason.
  }
}

/** Fills a new playlist from the catalogue. */
export async function generatePlaylist(mode: PlaylistMode, value: string | null): Promise<void> {
  if (jobRunning(state.generateProgress)) {
    return;
  }

  // The backend sends its own phases from here; this is the first paint.
  state.generateProgress = {
    phase: mode === "taste" ? "taste" : "catalogue",
    done: 0,
    total: 0,
    label: "",
    message: "Starting...",
    failures: [],
    reused: 0,
    startedAt: Date.now(),
  };
  emit();

  try {
    await settingsWrites;
    const outcome = await ipc.generatePlaylist(mode, value);
    applyPersisted(outcome.state);
    await refreshPersistedState();
    const playlist = outcome.state.playlists.find((entry) => entry.id === outcome.playlistId);
    setNotice(
      playlist
        ? `Created "${playlist.name}" with ${plural(playlist.entries.length, "song")}.`
        : "Playlist created.",
    );
    state.generateProgress = null;
  } catch (error) {
    const message = `Could not finish creating the playlist: ${describe(error)}`;
    setNotice(message);
    state.generateProgress = failedProgress(message);
  }
  emit();
}

/** Set while the source-import event is reporting a playlist download. */
let downloading = false;

/** The one-line summary a finished playlist download leaves behind. */
function downloadSummary(outcome: ImportOutcome): string {
  const parts = [outcome.songs > 0 ? `${plural(outcome.songs, "song")} downloaded.` : "No new songs were downloaded."];
  if (outcome.duplicates > 0) {
    parts.push(`${plural(outcome.duplicates, "song")} already in your library.`);
  }
  if (outcome.errors.length > 0) {
    parts.push(`${plural(outcome.errors.length, "problem")} encountered. Check the download details.`);
  }
  return parts.join(" ");
}

/** Fetches a generated playlist's pending entries, an empty list meaning all of them. */
export async function downloadPending(playlistId: string, entryIds: string[]): Promise<void> {
  if (jobRunning(state.downloadProgress)) {
    setNotice("Another playlist is already downloading. Download the waiting songs when it finishes.");
    return;
  }

  state.downloadPlaylistId = playlistId;
  state.downloadProgress = {
    phase: "downloading",
    done: 0,
    total: entryIds.length,
    label: "",
    message: "Starting...",
    failures: [],
    reused: 0,
    startedAt: Date.now(),
  };
  downloading = true;
  emit();

  try {
    const outcome = await ipc.downloadPlaylist(playlistId, entryIds);
    applyPersisted(outcome.state, false, false, true);
    await refreshImportedLyrics(outcome);
    const message = downloadSummary(outcome);
    setNotice(message);
    // Only a failure stays on screen; a clean run needs no line left behind.
    state.downloadProgress =
      outcome.errors.length > 0
        ? failedProgress(message, outcome.errors)
        : null;
  } catch (error) {
    const message = `Could not finish downloading the playlist: ${describe(error)}`;
    setNotice(message);
    state.downloadProgress = failedProgress(message);
  } finally {
    downloading = false;
    emit();
  }
}

let queuedRecentColours: string[] | null = null;
let themesPending = 0;
let themeFallback: Settings | null = null;

export async function setTheme(theme: string): Promise<void> {
  const previous = queuedRecentColours ?? state.settings.recentColours;
  const recentColours =
    theme === ADAPTIVE_THEME
      ? previous
      : [theme, ...previous.filter((colour) => colour !== theme)].slice(
          0,
          RECENT_THEME_LIMIT,
        );

  if (themesPending === 0) {
    themeFallback = state.settings;
  }
  queuedRecentColours = recentColours;
  themesPending += 1;
  const patch = { theme, recentColours };
  const versions = markSettingsPatch(patch);
  const saving = queueSettingsWrite(patch, versions);
  state.settings = { ...state.settings, ...patch };
  emit();
  try {
    await saving;
  } catch (error) {
    if (!confirmedSettings && themeFallback) {
      applySettingsFields(themeFallback, versions);
      emit();
    }
    setNotice(describe(error));
  } finally {
    themesPending -= 1;
    if (themesPending === 0) {
      queuedRecentColours = null;
      themeFallback = null;
    }
  }
}

/** Remembers the window as it stands now against a shortcut slot. */
export async function captureWindowSlot(slot: number): Promise<void> {
  try {
    applyPersisted(await ipc.saveWindowSlot(slot));
    emit();
  } catch (error) {
    setNotice(`Could not save the window position and size for this shortcut: ${describe(error)}`);
  }
}

/** Flips the always-on-top setting, for the shortcut slots. */
export async function toggleAlwaysOnTop(): Promise<void> {
  await updateSettings({ alwaysOnTop: !state.settings.alwaysOnTop });
}

export async function toggleMiniPlayer(corner?: number): Promise<void> {
  const { miniPlayer } = state.settings;

  if (miniPlayer && corner !== undefined) {
    try {
      await queueSettingsWrite({ miniCorner: corner }, undefined, () => ipc.placeMiniPlayer(corner));
    } catch (error) {
      setNotice(describe(error));
    }
    return;
  }

  if (miniPlayer) {
    await updateSettings({ miniPlayer: false });
    return;
  }

  await updateSettings({ miniPlayer: true, miniCorner: corner ?? MINI_CORNER });
}

let configTimer: number | null = null;

/** Follows the link import and the config file, for the dialog. */
function watchSources(): void {
  void listen<LibraryUpdateProgress>("library-update-progress", (event) => {
    if (state.libraryUpdateProgress) {
      libraryUpdateStarted = true;
      state.libraryUpdateProgress = event.payload;
      if (cancelLibraryUpdateOnStart) {
        cancelLibraryUpdateOnStart = false;
        void ipc.cancelLibraryUpdate().catch((error) => {
          state.libraryUpdateCancelling = false;
          state.libraryUpdateError = `Could not cancel the library update: ${describe(error)}`;
          emit();
        });
      }
      scheduleEmit();
    }
  }).catch(() => {});
  void listen<string>(FOLDER_PROGRESS_EVENT, (event) => {
    if (state.folderImport !== null) {
      state.folderImport = event.payload;
      scheduleEmit();
    }
  }).catch(() => {});
  void listen<string>("phone-folder-import", (event) => {
    if (state.folderImport !== null) {
      state.folderImport = event.payload;
      scheduleEmit();
    }
  }).catch(() => {});
  void listen<ImportProgress>("wavelist-import", (event) => {
    state.transferProgress = event.payload;
    scheduleEmit();
  }).catch(() => {
    // A plain browser has no Tauri event bridge.
  });
  void listen<ImportProgress>(SOURCE_PROGRESS_EVENT, (event) => {
    state.importing = event.payload;
    // A playlist download reports on this event too, so the sheet can follow it.
    if (downloading) {
      state.downloadProgress = event.payload;
    }
    scheduleEmit();
  }).catch(() => {
    // Not running inside Tauri, for example `npm run dev` in a browser.
  });

  void listen<ImportProgress>(GENERATE_PROGRESS_EVENT, (event) => {
    state.generateProgress = event.payload;
    scheduleEmit();
  }).catch(() => {
    // Same as above.
  });

  void listen<ImportProgress>(LYRICS_PROGRESS_EVENT, (event) => {
    state.lyricsProgress = event.payload;
    scheduleEmit();
  }).catch(() => {
    // Same as above.
  });

  void listen<ImportProgress>(COVERS_PROGRESS_EVENT, (event) => {
    state.coversProgress = event.payload;
    scheduleEmit();
  }).catch(() => {
    // Same as above.
  });

  void listen<ImportProgress>(GENRES_PROGRESS_EVENT, (event) => {
    state.genresProgress = event.payload;
    scheduleEmit();
  }).catch(() => {
    // Same as above.
  });

  void listen<Track[]>(LANDED_EVENT, (event) => {
    mergeLanded(event.payload ?? []);
  }).catch(() => {
    // Same as above.
  });

  void listen(CONFIG_EVENT, () => {
    // One save can arrive as several events, so wait for the dust to settle.
    if (configTimer !== null) {
      return;
    }
    configTimer = window.setTimeout(() => {
      configTimer = null;
      void refreshSpotifyStatus();
      void refreshTidalStatus();
      if (!isAndroidPlatform) {
        void refreshDeezerStatus();
        void refreshYoutubeStatus();
      }
    }, CONFIG_SETTLE_MS);
  }).catch(() => {
    // Same as above: the browser has no config watcher.
  });
}

/** Adds the songs a running download has just filed into the library. */
function mergeLanded(landed: Track[]): void {
  if (landed.length === 0) {
    return;
  }

  const arrived = new Set(landed.map((track) => track.id));
  for (const track of landed) {
    state.tracksById.set(track.id, track);
    changesDuringScan?.set(track.id, track);
  }
  invalidateNativeQueueTracks();

  // Kept in the order a scan leaves the library in.
  state.tracks = [...state.tracks.filter((track) => !arrived.has(track.id)), ...landed].sort(
    (a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()),
  );

  recomputeCollections();
  adoptSource();
  scheduleEmit();
}

/** Follows a loudness pass, so each reading lands as soon as it is measured. */
function watchLoudness(): void {
  void listen<LoudnessUpdate>(LOUDNESS_EVENT, (event) => {
    const { id, lufs, peak, done, total } = event.payload;

    loudnessDuringScan?.set(id, { lufs, peak });
    const track = state.tracksById.get(id);
    if (track) {
      track.lufs = lufs;
      track.peak = peak;
      invalidateNativeQueueTracks();
    }
    state.analysing = { done, total };

    if (player.currentId === id) {
      player.refreshGain();
    }
    scheduleEmit();
  }).catch(() => {
    // Not running inside Tauri, for example `npm run dev` in a browser.
  });
  if (isAndroidPlatform) {
    void listen("loudness-finished", () => {
      state.analysing = null;
      scheduleEmit();
    }).catch(() => {});
  }
}

function watchSettings(): void {
  void listen<Settings>(SETTINGS_EVENT, () => {
    void refreshPersistedState();
  }).catch(() => {
    // Not running inside Tauri, for example `npm run dev` in a browser.
  });
}

function watchExternalChanges(): void {
  void listen(ANALYTICS_CHANGED_EVENT, () => {
    void refreshAnalytics();
  }).catch(() => {});

  void listen<ScanSummary>(LIBRARY_CHANGED_EVENT, (event) => {
    for (const id of event.payload.removed) changesDuringScan?.set(id, null);
    for (const track of event.payload.changed) changesDuringScan?.set(track.id, track);
    void applyScan(event.payload)
      .then(() => emit())
      .catch(() => {
        // The window keeps what it holds; the API's own reply says what happened.
      });
  }).catch(() => {
    // Not running inside Tauri, for example `npm run dev` in a browser.
  });

  void listen<PersistedState>(STATE_CHANGED_EVENT, () => {
    void refreshPersistedState();
  }).catch(() => {
    // Same as above.
  });
}

/** Steps through Adaptive and the remembered colours. */
export function cycleAccent(): void {
  const { theme, recentColours } = state.settings;
  const choices = [ADAPTIVE_THEME, ...recentColours];
  const next = choices[choices.indexOf(theme) + 1] ?? ADAPTIVE_THEME;
  void setTheme(next);
}

export async function updateSettings(patch: Partial<Settings>): Promise<boolean> {
  const previousMini = state.settings.miniPlayer;
  if (device() === "desktop" && patch.miniPlayer === true && !previousMini && miniPlayerEntryBlocked()) {
    setNotice("Close the open panel before using the mini player.");
    return false;
  }
  const operation = queueSettingsWrite(patch);
  const miniVersion = settingVersions.miniPlayer;
  if (patch.miniPlayer !== undefined && patch.miniPlayer !== previousMini) {
    state.settings = { ...state.settings, miniPlayer: patch.miniPlayer };
    emit();
  }
  try {
    await operation;
    emit();
    return true;
  } catch (error) {
    if (!confirmedSettings && patch.miniPlayer !== undefined && settingVersions.miniPlayer === miniVersion) {
      state.settings = { ...state.settings, miniPlayer: previousMini };
      emit();
    }
    setNotice(`Could not finish saving your settings: ${describe(error)}`);
    return false;
  }
}

/** Looks up releases and keeps the newer one, if there is one. */
export async function checkForUpdates(): Promise<void> {
  if (state.updateChecking || state.updateProgress !== null) {
    return;
  }

  state.updateChecking = true;
  state.updateError = null;
  emit();

  try {
    const found = await ipc.checkUpdate();
    state.update = found;
  } catch (error) {
    state.updateError = describe(error);
  }

  state.updateChecking = false;
  emit();
}

/** Downloads the newer release and starts its installer. */
export async function installUpdate(): Promise<void> {
  if (state.updateProgress !== null || state.updateChecking) {
    return;
  }

  state.updateProgress = { received: 0, total: 0 };
  state.updateChecking = true;
  state.updateError = null;
  emit();

  try {
    await waitForSettingsWrites();
    const handedOff = await ipc.installUpdate();
    if (handedOff) {
      state.updateProgress = null;
    }
  } catch (error) {
    state.updateProgress = null;
    state.updateError = describe(error);
  } finally {
    state.updateChecking = false;
    emit();
  }
}

/** The one check the app makes on its own, on the way in. */
async function startUpdater(): Promise<void> {
  try {
    state.update = await ipc.updateStatus();
  } catch {
    // Nothing stored reads as nothing found.
  }
  emit();

  if (state.settings.autoUpdate) {
    await checkForUpdates();
  }
}

/** Follows an update download, so the popup can show how far it has got. */
function watchUpdate(): void {
  void listen<UpdateInfo | null>(UPDATE_OFFER_EVENT, (event) => {
    if (state.updateProgress !== null) {
      state.update = event.payload;
      state.updateChecking = false;
      scheduleEmit();
    }
  }).catch(() => {});

  void listen<UpdateProgress>(UPDATE_PROGRESS_EVENT, (event) => {
    if (state.updateProgress !== null) {
      state.updateProgress = event.payload;
      scheduleEmit();
    }
  }).catch(() => {
    // Not running inside Tauri, for example `npm run dev` in a browser.
  });
}

export function setVolume(volume: number): void {
  player.setVolume(volume);
  scheduleVolumeSave();
}

/** How long a burst of volume changes is left to settle before it is written. */
const VOLUME_SAVE_MS = 400;
let volumeTimer: number | null = null;
let volumeUnsaved = false;

/** The volume is written once, after a burst of changes has settled. */
function scheduleVolumeSave(): void {
  volumeUnsaved = true;
  syncPersistenceTimers();
  markSettingsPatch({ volume: player.snapshot().volume });
  if (volumeTimer !== null) {
    window.clearTimeout(volumeTimer);
  }
  volumeTimer = window.setTimeout(() => {
    volumeTimer = null;
    void saveVolume();
  }, VOLUME_SAVE_MS);
}

async function saveVolume(): Promise<boolean> {
  if (!volumeUnsaved) {
    await settingsWrites;
    return true;
  }
  const patch = { volume: player.snapshot().volume };
  const versions = currentSettingVersions(patch);
  try {
    await queueSettingsWrite(patch, versions, ipc.patchSettings, false);
    if (settingVersions.volume === versions.volume) {
      volumeUnsaved = false;
    }
    refreshAfterWrites();
    return true;
  } catch {
    // Volume is cosmetic; a failed write is not worth interrupting playback.
    return false;
  } finally {
    syncPersistenceTimers();
  }
}

/** How far one volume step moves. The player clamps the result. */
const VOLUME_STEP = 10;

/** How long one step takes to run its course. */
const VOLUME_RAMP_MS = 200;

let volumeRamp: number | null = null;

export function stepVolume(direction: number): void {
  const from = player.snapshot().volume;
  const to = Math.min(Math.max(from + direction * VOLUME_STEP, MIN_VOLUME), MAX_VOLUME);

  if (to === from) {
    setVolume(to);
    return;
  }

  if (volumeRamp !== null) {
    window.cancelAnimationFrame(volumeRamp);
    volumeRamp = null;
  }

  const startedAt = performance.now();
  const run = (now: number): void => {
    const progress = Math.min((now - startedAt) / VOLUME_RAMP_MS, 1);
    setVolume(from + (to - from) * easeOutCubic(progress));
    volumeRamp = progress < 1 ? requestAnimationFrame(run) : null;
  };
  volumeRamp = requestAnimationFrame(run);
}

let lyricsSequence = 0;

/**
 * Reads the lyrics for a track. The backend resolves the file it recorded, or a
 * sidecar sitting beside the audio. Empty when there is neither.
 */
export async function ensureLyrics(track: Track | undefined): Promise<void> {
  const trackId = track?.id ?? null;
  if (state.lyricsTrackId === trackId) {
    return;
  }

  const sequence = ++lyricsSequence;
  state.lyricsTrackId = trackId;
  state.lyrics = [];
  state.lyricsLoading = Boolean(track);
  emit();

  if (!track) {
    return;
  }

  try {
    const raw = await ipc.loadLyrics(track.id);
    if (sequence !== lyricsSequence) {
      return; // a newer track was requested while this one was loading
    }
    state.lyrics = raw ? parseLrc(raw) : [];
  } catch {
    if (sequence !== lyricsSequence) {
      return;
    }
    state.lyrics = [];
  }
  state.lyricsLoading = false;
  emit();
}

function applyPersisted(next: PersistedState, settings = false, likes = false, playlists = false, bookmarks = false): void {
  let previousSettings: Settings | null = null;
  if (settings && next.settings) {
    confirmedSettings = next.settings;
    const previous = state.settings;
    previousSettings = previous;
    state.settings = {
      ...next.settings,
      automix: {
        ...DEFAULT_AUTOMIX_SETTINGS,
        ...next.settings.automix,
        sampleRate: effectiveAutomixSampleRate({
          ...DEFAULT_AUTOMIX_SETTINGS,
          ...next.settings.automix,
        }, device() !== "desktop" || isAndroidPlatform),
        profiles: next.settings.automix?.profiles ?? [],
        contextRules: next.settings.automix?.contextRules ?? [],
        trackOverrides: next.settings.automix?.trackOverrides ?? {},
      },
      ...eqUnsaved,
      ...(volumeUnsaved ? { volume: player.snapshot().volume } : {}),
    };
    syncAudiobookIdentification(previous);
    if (previous.shuffleMode !== state.settings.shuffleMode) player.refreshShuffle();
    syncNativePlaybackSettings();
    if (!volumeUnsaved && next.settings.volume !== player.snapshot().volume) {
      player.setVolume(next.settings.volume);
    }
    syncTrailingSilenceTrim();
  }

  // Replacing these only when they actually moved is what lets the collections
  // below be left alone, so a volume save does not re-group the library.
  if (playlists) {
    applyPlaylists(next.playlists ?? []);
  }

  if (likes) {
    applyLikes(next.likes ?? []);
  }

  if (bookmarks) {
    state.bookmarks = next.bookmarks ?? {};
  }

  state.windowSlots = next.windowSlots ?? [];
  state.recentImports = next.recentImports ?? [];
  state.spotify = next.spotify ?? null;
  state.update = next.update ?? null;
  applyColours(next.artworkColours ?? {});
  refreshCollections();
  applyEqualiser();
  if (previousSettings) reloadForSampleRateChange(previousSettings);
}

/** True when two sets of likes hold the same songs. */
function sameLikes(current: Set<string>, next: string[]): boolean {
  return current.size === next.length && next.every((id) => current.has(id));
}

/** True when two sets of playlists hold the same songs in the same order. */
function samePlaylists(current: Playlist[], next: Playlist[]): boolean {
  if (current === next) {
    return true;
  }
  if (current.length !== next.length) {
    return false;
  }

  return current.every((before, at) => {
    const after = next[at];
    return (
      before.id === after.id &&
      before.name === after.name &&
      before.kind === after.kind &&
      sameList(before.trackIds, after.trackIds) &&
      sameList(before.entries, after.entries) &&
      samePending(before.pending, after.pending)
    );
  });
}

function sameList(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, at) => value === right[at]);
}

function samePending(left: PendingTrack[], right: PendingTrack[]): boolean {
  return (
    left.length === right.length &&
    left.every((entry, at) => entry.id === right[at].id && entry.coverPath === right[at].coverPath)
  );
}

let coloursRead = -1;

function applyColours(next: Record<string, string>): void {
  const entries = Object.entries(next);
  if (entries.length === coloursRead) {
    return;
  }
  coloursRead = entries.length;
  state.colours = new Map(entries.filter(([, hex]) => isUsableAccent(hex)));
}

let collectionsFrom: { tracks: Track[]; playlists: Playlist[]; likes: Set<string>; audiobookSettings: string } | null = null;

function chaptersAudiobookSettings(): string {
  const settings = state.settings;
  return JSON.stringify([
    settings.audiobookChapters, settings.audiobooksInAutomaticCollections,
    settings.audiobookMatchMode, settings.audiobookIdentifyByGenre,
    settings.audiobookIdentifyByLength, settings.audiobookExtensions, settings.audiobookMinMinutes,
  ]);
}

function recomputeCollections(): void {
  state.collections = buildCollections(state.tracks, state.playlists, state.likes, state.settings);
  state.collectionsRevision += 1;
  collectionsFrom = {
    tracks: state.tracks, playlists: state.playlists, likes: state.likes,
    audiobookSettings: chaptersAudiobookSettings(),
  };
}

/** Rebuilds the collections only when something they are built from moved. */
function refreshCollections(): void {
  if (
    collectionsFrom !== null &&
    collectionsFrom.tracks === state.tracks &&
    collectionsFrom.playlists === state.playlists &&
    collectionsFrom.likes === state.likes &&
    collectionsFrom.audiobookSettings === chaptersAudiobookSettings()
  ) {
    return;
  }
  recomputeCollections();
}

/** Every pending entry the playlists hold, keyed by id. */
function indexPending(playlists: Playlist[]): Map<string, PendingTrack> {
  const entries = new Map<string, PendingTrack>();
  for (const playlist of playlists) {
    for (const entry of playlist.pending ?? []) {
      entries.set(entry.id, entry);
    }
  }
  return entries;
}

function repairQueue(): void {
  const currentId = player.currentId;
  if (currentId && state.tracksById.has(currentId)) {
    return;
  }

  if (findCollection(state.collections, "all")?.trackIds.length) {
    openCollection("all");
  }
}

/** Adds songs the collection a queue came from has gained, without interrupting it. */
function adoptSource(discovered?: ReadonlySet<string>): void {
  const { sourceId, sourceOrder } = player.snapshot();
  const source = sourceId ? findCollection(state.collections, sourceId) : undefined;
  if (source) {
    const order = queueOrder(source);
    if (discovered) {
      const held = new Set(sourceOrder);
      player.adoptSource(order.filter((id) => held.has(id) || discovered.has(id)));
    } else {
      player.adoptSource(order);
    }
  }
}

/** Restores the browsing bits of the session: history, filter and sort. */
function applySession(session: Session | undefined): void {
  if (!session) {
    return;
  }
  collectionPlayback = { ...session.collectionPlayback };
  state.recents = session.recents ?? [];
  state.filter = knownFilter(session.filter);
  state.sort = knownSort(session.sort);
  state.queueOpen = session.queueOpen ?? false;
}

function knownFilter(value: string | undefined): CollectionFilter {
  return COLLECTION_FILTERS.find((filter) => filter === value) ?? "all";
}

/** A saved order, kept only when this build still knows it. */
function knownSort(value: string | undefined): CollectionSort {
  switch (value) {
    case "size":
    case "plays":
    case "recent":
      return value;
    default:
      return "name";
  }
}

let pendingPlayback: Playback | undefined;
let pendingQueueRevision: number | null = null;
let collectionPlayback: Record<string, Playback> = {};

function restorePlayback(
  playback: Playback | undefined, native: { playing: boolean } | null = null, preserveCurrent = false,
): boolean {
  if (!playback || playback.order.length === 0) {
    return false;
  }

  const currentId = playback.order[playback.cursor] ?? null;
  const order = playback.order.filter((id) => state.tracksById.has(id));
  if (order.length === 0) {
    return false;
  }

  const sourceOrder = playback.sourceOrder.filter((id) => state.tracksById.has(id));
  const index = currentId && state.tracksById.has(currentId)
    ? playback.order.slice(0, playback.cursor).filter((id) => state.tracksById.has(id)).length
    : -1;
  player.restore({
    ...playback,
    order,
    sourceOrder,
    cursor: Math.max(index, 0),
    positionMs: index < 0 ? 0 : playback.positionMs,
  }, native && index >= 0 ? { playing: native.playing } : undefined, preserveCurrent);
  return true;
}

/** How long changes are coalesced before the session is written. */
const PERSIST_DELAY_MS = 350;

const AUTOSAVE_MS = 15_000;
const PHONE_CHECKPOINT_MS = 2_000;

let persistTimer: number | null = null;
let autosaveTimer: number | null = null;
let checkpointTimer: number | null = null;
let autosaving = false;
let persistenceWired = false;
let persistenceFlushing = false;
let lastSessionContent: string | null = null;
let lastSessionSavedAt = 0;

/** The session as it was last written, so an unchanged one is not rewritten. */
let savedSession: string | null = null;
let sessionWrites: Promise<void> = Promise.resolve();
let sessionRevision = 0;
let failedSession: { session: Session; encoded: string; revision: number } | null = null;

/** Persists the session on every playback change, and on a slow timer. */
function wirePersistence(): void {
  if (persistenceWired) {
    return;
  }
  persistenceWired = true;
  player.onBeforeQueueChange(rememberCurrentCollection);
  player.onProgress(rememberAudiobookPosition);
  player.onChange((_snapshot, change) => {
    if (change !== "volume") schedulePersist();
  });
  player.onSeek(schedulePersist);
  if (isAndroidPlatform || device() !== "desktop") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) void persistSession(true);
    });
    window.addEventListener("pagehide", () => void persistSession(true));
  }
  syncPersistenceTimers();
}

function syncPersistenceTimers(): void {
  if (!persistenceWired || persistenceFlushing) {
    return;
  }
  const playing = player.snapshot().playing;
  const autosaveNeeded = playing || volumeUnsaved || failedSession !== null;
  if (autosaveNeeded && autosaveTimer === null) {
    autosaveTimer = window.setInterval(() => void autosave(), AUTOSAVE_MS);
  } else if (!autosaveNeeded && autosaveTimer !== null) {
    window.clearInterval(autosaveTimer);
    autosaveTimer = null;
  }
  const checkpointNeeded = playing && (isAndroidPlatform || device() !== "desktop");
  if (checkpointNeeded && checkpointTimer === null) {
    checkpointTimer = window.setInterval(() => {
      if (state.ready && player.snapshot().playing && !checkpointSession().stored) {
        void persistSession(true);
      }
    }, PHONE_CHECKPOINT_MS);
  } else if (!checkpointNeeded && checkpointTimer !== null) {
    window.clearInterval(checkpointTimer);
    checkpointTimer = null;
  }
}

/** Writes the session soon, coalescing a burst of changes into one write. */
function schedulePersist(): void {
  if (!profileReady || !state.ready || profileSwitching) {
    return;
  }
  sessionRevision += 1;
  failedSession = null;
  syncPersistenceTimers();
  if (pendingPlayback && player.snapshot().queueRevision !== pendingQueueRevision) {
    pendingPlayback = undefined;
    pendingQueueRevision = null;
  }
  if (isAndroidPlatform || device() !== "desktop") {
    checkpointSession();
  }
  if (persistTimer !== null) {
    return;
  }
  persistTimer = window.setTimeout(() => {
    persistTimer = null;
    void persistSession(true);
  }, PERSIST_DELAY_MS);
}

async function autosave(): Promise<void> {
  if (!state.ready || autosaving) {
    return;
  }
  const playing = player.snapshot().playing;
  const retryingSession = failedSession !== null;
  if (!playing && !volumeUnsaved && !retryingSession) {
    return;
  }
  autosaving = true;
  try {
    await saveVolume();
    if (playing || retryingSession) {
      await persistSession(playing);
    }
    if (playing) {
      if (device() === "desktop" && !document.hidden) {
        await ipc.saveWindowGeometry();
      }
    }
  } catch {
    // Best effort; the next tick tries again.
  } finally {
    autosaving = false;
    syncPersistenceTimers();
  }
}

function currentPlayback(): Playback {
  const snapshot = player.snapshot();
  const nativeCurrent = linuxNativeStatus?.active ? linuxNativeStatus.report.currentId
    : nativeSnapshot?.live ? nativeSnapshot.currentId : null;
  if (pendingPlayback && snapshot.queueRevision === pendingQueueRevision &&
      nativeCurrent && nativeCurrent !== snapshot.currentId) {
    return { ...pendingPlayback, positionMs: Math.round(engine.positionMs) };
  }
  let pendingCursor = -1;
  if (snapshot.currentId && pendingPlayback) {
    let occurrence = snapshot.order.slice(0, snapshot.cursor + 1)
      .filter((id) => id === snapshot.currentId).length;
    pendingCursor = pendingPlayback.order.findIndex((id) => id === snapshot.currentId && --occurrence === 0);
  }
  return pendingPlayback && (!snapshot.currentId || pendingCursor >= 0) ? {
    ...pendingPlayback,
    ...(pendingCursor >= 0 ? {
      cursor: pendingCursor,
      positionMs: Math.round(snapshot.positionMs),
      shuffle: snapshot.shuffle,
      repeat: snapshot.repeat,
      muted: snapshot.muted,
    } : {}),
  } : {
    sourceId: snapshot.sourceId,
    sourceName: snapshot.sourceName,
    sourceOrder: [...snapshot.sourceOrder],
    order: [...snapshot.order],
    cursor: snapshot.cursor,
    positionMs: Math.round(snapshot.positionMs),
    shuffle: snapshot.shuffle,
    repeat: snapshot.repeat,
    muted: snapshot.muted,
  };
}

function rememberCurrentCollection(): void {
  if (!state.ready) {
    return;
  }
  const playback = currentPlayback();
  rememberAudiobookPosition(playback.positionMs);
  const source = playback.sourceId ? findCollection(state.collections, playback.sourceId) : undefined;
  if (state.settings.resumeCollections && source && source.kind !== "audiobook" && playback.order.length > 0) {
    collectionPlayback[source.id] = playback;
  }
}

function rememberAudiobookPosition(positionMs: number): void {
  if (!state.ready || !state.settings.audiobookChapters) return;
  const track = player.currentId ? state.tracksById.get(player.currentId) : undefined;
  if (!track || mediaTypeOf(track, state.settings) !== "audiobook") return;
  if ((nativeAudio && nativeAudio.positionPath !== track.path) ||
      (linuxNativeAudio?.active && linuxNativeAudio.positionPath !== track.path)) return;
  const snapshot = player.snapshot();
  const id = audiobookCollectionId(track.id);
  collectionPlayback[id] = {
    sourceId: id,
    sourceName: track.title,
    sourceOrder: [track.id],
    order: [track.id],
    cursor: 0,
    positionMs: Math.round(positionMs),
    shuffle: snapshot.shuffle,
    repeat: snapshot.repeat,
    muted: snapshot.muted,
  };
}

function currentSession(): Session {
  rememberCurrentCollection();
  return {
    playback: currentPlayback(),
    collectionPlayback: { ...collectionPlayback },
    recents: [...state.recents],
    filter: state.filter,
    sort: state.sort,
    queueOpen: state.queueOpen,
  };
}

function phoneRecoveryStorage(): Storage | null {
  if (!isAndroidPlatform && device() === "desktop") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function checkpointSession(): { session: Session; encoded: string; stored: boolean } {
  const session = currentSession();
  const content = JSON.stringify(session);
  if (content !== lastSessionContent) {
    lastSessionContent = content;
    lastSessionSavedAt = Math.max(Date.now(), lastSessionSavedAt + 1);
  }
  session.savedAt = lastSessionSavedAt;
  const encoded = JSON.stringify(session);
  let stored = false;
  try {
    const storage = phoneRecoveryStorage();
    if (storage) {
      storage.setItem(profileStorageKey(SESSION_RECOVERY_KEY, activeProfileId()), encoded);
      stored = true;
    }
  } catch {
    // The backend save remains available when web storage is full or disabled.
  }
  return { session, encoded, stored };
}

async function persistSession(current = false, strict = false): Promise<void> {
  if (!profileReady || !state.ready || (profileSwitching && !strict)) {
    return;
  }
  const retry = current ? null : failedSession;
  const { session, encoded } = retry ?? checkpointSession();
  const revision = retry?.revision ?? sessionRevision;
  const operation = sessionWrites.then(async () => {
    if (encoded === savedSession) {
      if (revision === sessionRevision) {
        failedSession = null;
      }
      return;
    }
    try {
      await ipc.saveSession(session);
      savedSession = encoded;
      if (revision === sessionRevision) {
        failedSession = null;
      }
    } catch (error) {
      // Persistence is best-effort; a failed write must not disturb playback.
      if (revision === sessionRevision) {
        failedSession = { session, encoded, revision };
      }
      if (strict) throw error;
    }
  });
  sessionWrites = operation.catch(() => {});
  await operation;
  syncPersistenceTimers();
}

export async function flushSession(): Promise<void> {
  persistenceFlushing = true;
  try {
    await flushSessionWrites();
  } finally {
    persistenceFlushing = false;
  }
}

async function flushSessionWrites(): Promise<void> {
  if (persistTimer !== null) {
    window.clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (volumeTimer !== null) {
    window.clearTimeout(volumeTimer);
    volumeTimer = null;
  }
  if (autosaveTimer !== null) {
    window.clearInterval(autosaveTimer);
    autosaveTimer = null;
  }
  if (checkpointTimer !== null) {
    window.clearInterval(checkpointTimer);
    checkpointTimer = null;
  }
  while (volumeUnsaved) {
    if (!(await saveVolume())) {
      break;
    }
    if (volumeTimer !== null) {
      window.clearTimeout(volumeTimer);
      volumeTimer = null;
    }
  }
  await settingsWrites;
  await persistSession(true);
  await flushEq();
  // The listen still running is written down before the window goes.
  await flushAnalytics();
}

/** A preset picked by hand, which holds until what is playing moves on. */
let eqManual: { presetId: string; key: string } | null = null;

/** The origin that last set the bands, so the same one is not applied twice. */
let eqApplied: string | null = null;

/** How long a burst of changes is left to settle before the curve is written. */
const EQ_SAVE_MS = 400;
let eqTimer: number | null = null;
let eqUnsaved: Partial<Settings> | null = null;
let eqSaving = 0;
let eqWired = false;

/** Where the curve in force came from, so the overlay can say what picked it. */
export interface EqOrigin {
  kind: EqContextKind | "preset" | "manual";
  /** The album, artist, playlist or genre the rule matched. */
  label: string;
  presetId: string;
}

/** Everything the overlay reads about the chain and the rules. */
export interface EqStatus {
  blocked: "unsupported" | "cors" | null;
  live: boolean;
  spectrumAvailable: boolean;
  preampDb: number;
  autoPreampDb: number;
  origin: EqOrigin | null;
}

export function eqStatus(): EqStatus {
  const nativePreamp = nativeSnapshot?.eqPreampDb ?? 0;
  return {
    blocked: nativeAudio ? null : eq.blockedReason,
    live: nativeAudio ? nativeSnapshot?.eqActive === true : eq.live,
    spectrumAvailable: !nativeAudio,
    preampDb: nativeAudio ? nativePreamp : eq.preampDb,
    autoPreampDb: nativeAudio ? nativePreamp - state.settings.eqPreampDb : eq.autoPreampDb(),
    origin: eqOrigin(),
  };
}

/** Changes the curve, applies it at once and writes it a moment later. */
function applyEqPatch(patch: Partial<Settings>): void {
  markSettingsPatch(patch);
  state.settings = { ...state.settings, ...patch };
  applyEqualiser();
  scheduleEqSave(patch);
  emit();
}

function scheduleEqSave(patch: Partial<Settings>): void {
  eqUnsaved = { ...eqUnsaved, ...patch };
  if (eqTimer !== null) {
    window.clearTimeout(eqTimer);
  }
  eqTimer = window.setTimeout(() => {
    eqTimer = null;
    void saveEq();
  }, EQ_SAVE_MS);
}

async function saveEq(): Promise<boolean> {
  const patch = eqUnsaved;
  eqUnsaved = null;
  if (!patch) {
    await settingsWrites;
    return true;
  }
  const versions = currentSettingVersions(patch);
  eqSaving += 1;
  try {
    await queueSettingsWrite(patch, versions, ipc.patchSettings, false);
    return true;
  } catch {
    // The curve matters less than playback, so a failed write is not announced.
    const retry: Partial<Settings> = {};
    for (const key of Object.keys(patch) as (keyof Settings)[]) {
      if (settingVersions[key] === versions[key]) {
        Object.assign(retry, { [key]: patch[key] });
      }
    }
    if (Object.keys(retry).length > 0) {
      eqUnsaved = Object.assign({}, retry, eqUnsaved);
    }
    return false;
  } finally {
    eqSaving -= 1;
    refreshAfterWrites();
  }
}

/** Writes anything the equaliser still owes, for a window that is going away. */
async function flushEq(): Promise<void> {
  if (eqTimer !== null) {
    window.clearTimeout(eqTimer);
    eqTimer = null;
  }
  await settingsWrites;
  await Promise.resolve();
  while (eqUnsaved !== null) {
    if (!(await saveEq())) {
      break;
    }
    if (eqTimer !== null) {
      window.clearTimeout(eqTimer);
      eqTimer = null;
    }
  }
  await settingsWrites;
}

/** Follows what is playing, so a rule can pick a curve. */
function wireEq(): void {
  if (eqWired) {
    return;
  }
  eqWired = true;
  player.onChange(() => syncPlaybackEqualiser());
  player.onChange(syncEqOrigin);
  player.onChange(() => eq.resume());
  window.addEventListener("pointerdown", () => eq.resume(), true);
  window.addEventListener("keydown", () => eq.resume(), true);
}

export function setEqEnabled(on: boolean): void {
  applyEqPatch({ eqEnabled: on });
  syncEqOrigin();
}

export function setEqAutoPreamp(on: boolean): void {
  applyEqPatch({ eqAutoPreamp: on });
}

export function setEqPreampDb(db: number): void {
  applyEqPatch({ eqPreampDb: Math.min(Math.max(db, -24), 24) });
}

export function setEqLimiter(on: boolean): void {
  applyEqPatch({ eqLimiter: on });
}

/** Fills an empty curve with the bands a flat one starts from. */
export function seedEqBands(): void {
  if (state.settings.eqBands.length > 0) {
    return;
  }
  applyEqPatch({ eqBands: DEFAULT_EQ_BANDS.map((band) => ({ ...band })) });
}

export function addEqBand(): void {
  applyEqPatch({
    eqBands: [
      ...state.settings.eqBands,
      { id: newEqId(), kind: "peaking", freq: 1000, gain: 0, q: 1, enabled: true },
    ],
  });
}

export function removeEqBand(id: string): void {
  applyEqPatch({ eqBands: state.settings.eqBands.filter((band) => band.id !== id) });
}

export function updateEqBand(id: string, patch: Partial<EqBand>): void {
  applyEqPatch({
    eqBands: state.settings.eqBands.map((band) =>
      band.id === id ? { ...band, ...patch } : band,
    ),
  });
}

/** Puts the bands back to a flat line, without touching the saved curves. */
export function flattenEq(): void {
  applyEqPatch({
    eqBands: state.settings.eqBands.map((band) => ({ ...band, gain: 0 })),
    eqPreampDb: 0,
  });
}

/** How many curves are kept. Saving one more than this replaces the oldest. */
export const EQ_PRESET_LIMIT = 10;

function filePreset(
  name: string,
  source: EqPresetSource,
  bands: EqBand[],
  autoPreamp: boolean,
  preampDb: number,
  limiter: boolean,
): { presets: EqPreset[]; preset: EqPreset } {
  const trimmed = name.trim() || "Untitled curve";
  const existing = state.settings.eqPresets.find(
    (entry) => entry.name.toLowerCase() === trimmed.toLowerCase(),
  );

  const preset: EqPreset = {
    id: existing?.id ?? newEqId(),
    name: trimmed,
    // An edit keeps the provenance the curve was filed under.
    source: existing?.source ?? source,
    bands,
    autoPreamp,
    preampDb,
    limiter,
  };

  const presets = existing
    ? state.settings.eqPresets.map((entry) => (entry.id === existing.id ? preset : entry))
    : [...state.settings.eqPresets.slice(1 - EQ_PRESET_LIMIT), preset];

  return { presets, preset };
}

export function saveEqPreset(name: string): void {
  const filed = filePreset(
    name,
    "manual",
    state.settings.eqBands.map((band) => ({ ...band })),
    state.settings.eqAutoPreamp,
    state.settings.eqPreampDb,
    state.settings.eqLimiter,
  );
  markManual(filed.preset.id);
  applyEqPatch({ eqPresets: filed.presets, eqActivePresetId: filed.preset.id });
}

/** Files an imported profile as a curve and puts it in force. */
export function importEqProfile(profile: EqProfile, name: string): void {
  const filed = filePreset(
    name,
    "autoeq",
    profile.bands.map((band) => ({ ...band })),
    true,
    0,
    true,
  );
  markManual(filed.preset.id);
  applyEqPatch({
    eqPresets: filed.presets,
    eqBands: filed.preset.bands.map((band) => ({ ...band })),
    eqAutoPreamp: filed.preset.autoPreamp,
    eqPreampDb: filed.preset.preampDb,
    eqLimiter: filed.preset.limiter,
    eqActivePresetId: filed.preset.id,
    eqEnabled: true,
  });
}

export function deleteEqPreset(id: string): void {
  applyEqPatch({
    eqPresets: state.settings.eqPresets.filter((preset) => preset.id !== id),
    eqContextRules: state.settings.eqContextRules.filter((rule) => rule.presetId !== id),
    eqActivePresetId: state.settings.eqActivePresetId === id
      ? null
      : state.settings.eqActivePresetId,
  });
}

/** Puts a saved curve in force. A hand-picked one holds until the song moves on. */
export function applyEqPreset(presetId: string, byHand = true): void {
  const preset = presetById(presetId);
  if (!preset) {
    return;
  }
  if (byHand) {
    markManual(preset.id);
  }
  applyEqPatch({
    eqBands: preset.bands.map((band) => ({ ...band })),
    eqAutoPreamp: preset.autoPreamp,
    eqPreampDb: preset.preampDb,
    eqLimiter: preset.limiter,
    eqActivePresetId: preset.id,
    eqEnabled: true,
  });
}

/**
 * Notes a curve as the one picked by hand, so no rule puts another over it
 * until what is playing moves on.
 */
function markManual(presetId: string): void {
  eqManual = { presetId, key: eqContextKey() };
  eqApplied = "";
}

export function setEqContextRule(kind: EqContextKind, value: string, presetId: string): void {
  const rest = state.settings.eqContextRules.filter(
    (rule) => !(rule.kind === kind && rule.value === value),
  );
  const rule: EqContextRule = { kind, value, presetId };
  applyEqPatch({ eqContextRules: [...rest, rule] });
  syncEqOrigin();
}

export function removeEqContextRule(kind: EqContextKind, value: string): void {
  applyEqPatch({
    eqContextRules: state.settings.eqContextRules.filter(
      (rule) => !(rule.kind === kind && rule.value === value),
    ),
  });
  syncEqOrigin();
}

function presetById(id: string | null): EqPreset | undefined {
  return id ? state.settings.eqPresets.find((preset) => preset.id === id) : undefined;
}

/** What the current song and queue key a rule on. */
function eqContextKey(): string {
  const track = currentTrack();
  const snapshot = player.snapshot();
  return [
    snapshot.sourceId ?? "",
    track?.album ?? "",
    track?.artist ?? "",
    track?.genre ?? "",
  ].join("\u0000");
}

/**
 * The rule that picks a curve for what is playing, or `null` when none does.
 * Only a rule is ever applied on its own; the active preset says where the
 * curve came from, and the bands themselves are what the user is working on.
 */
function eqRule(): EqOrigin | null {
  const track = currentTrack();
  const sourceId = player.snapshot().sourceId;
  const candidates: { kind: EqContextKind; value: string | null | undefined }[] = [
    { kind: "playlist", value: sourceId },
    { kind: "album", value: track?.album },
    { kind: "artist", value: track?.artist },
    { kind: "genre", value: track?.genre },
  ];

  for (const candidate of candidates) {
    if (!candidate.value) {
      continue;
    }
    const rule = state.settings.eqContextRules.find(
      (entry) => entry.kind === candidate.kind && entry.value === candidate.value,
    );
    if (rule && presetById(rule.presetId)) {
      return { kind: candidate.kind, label: candidate.value, presetId: rule.presetId };
    }
  }

  return null;
}

/** What picked the curve in force, or `null` when nothing did. */
export function eqOrigin(): EqOrigin | null {
  const manual = presetById(eqManual?.presetId ?? null);
  if (manual) {
    return { kind: "manual", label: manual.name, presetId: manual.id };
  }

  const rule = eqRule();
  if (rule) {
    return rule;
  }

  const active = presetById(state.settings.eqActivePresetId);
  return active ? { kind: "preset", label: active.name, presetId: active.id } : null;
}

/** Follows what is playing, so a rule picks the curve that goes with it. */
function syncEqOrigin(): void {
  if (!state.ready) return;
  const key = eqContextKey();
  if (eqManual && eqManual.key !== key) {
    eqManual = null;
  }

  const rule = eqManual ? null : eqRule();
  const signature = rule ? `${rule.kind}\u0000${rule.presetId}` : "";
  if (signature === eqApplied) {
    return;
  }
  eqApplied = signature;
  if (rule && state.settings.eqActivePresetId !== rule.presetId) {
    applyEqPreset(rule.presetId, false);
  }
}

/**
 * Notes the rule already in force at launch, so opening the app leaves the
 * curve where it was left rather than putting a preset back over the edits.
 */
function seedEqOrigin(): void {
  const rule = eqRule();
  if (rule && rule.presetId !== state.settings.eqActivePresetId) {
    eqApplied = null;
    syncEqOrigin();
  } else {
    eqApplied = rule ? `${rule.kind}\u0000${rule.presetId}` : "";
  }
}

function newEqId(): string {
  return `eq-${Math.random().toString(36).slice(2, 10)}`;
}

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
