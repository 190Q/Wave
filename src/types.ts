export interface Track {
  id: string;
  path: string;
  title: string;
  /** `null` when the file carries no tag. Never guessed. */
  artist: string | null;
  album: string | null;
  albumArtist: string | null;
  trackNo: number | null;
  discNo: number | null;
  year: number | null;
  genre: string | null;
  durationMs: number;
  sourceDurationMs?: number;
  audioCuts?: AudioCut[];
  audioCutError?: string | null;
  codec: string;
  bitrate: number | null;
  sampleRate: number | null;
  /** Copied sidecar image if the index has one, otherwise extracted tag art. */
  artworkPath: string | null;
  /** Copied lyrics sidecar if the index has one. */
  lyricsPath: string | null;
  hasEmbeddedArt: boolean;
  relativePath: string;
  audioExtension: string | null;
  /** Loudness in LUFS, possibly estimated, or `null` until measured. */
  lufs: number | null;
  /** True peak, linear, or `null` when unknown. */
  peak: number | null;
  /** When the library first filed the song, epoch milliseconds. */
  addedAt: number;
  youtubeId?: string | null;
}

export interface Profiles {
  activeId: string;
  profiles: { id: string; name: string; picture?: string | null }[];
  restoreOnSwitch: boolean;
}

export interface TrackMetadata {
  title: string;
  artist: string | null;
  album: string | null;
  albumArtist: string | null;
  genre: string | null;
  year: number | null;
  trackNo: number | null;
  discNo: number | null;
}

export interface AudioCut {
  startMs: number;
  endMs: number;
}

export interface AudiobookChapter {
  startMs: number;
  title: string | null;
}

export interface Bookmark {
  id: string;
  name: string;
  positionMs: number;
}

export interface EditorLyric {
  id: number;
  timeMs: number | null;
  text: string;
}

export interface EditorCut extends AudioCut {
  ranges: AudioCut[];
  lyricRanges: AudioCut[];
  withLyrics: boolean;
  removedLyrics: { line: EditorLyric; sourceMs: number }[];
}

export interface EditorCutRecord {
  version: 1;
  sourceHash: string;
  cuts: EditorCut[];
  savedLyricIds: number[];
  lyricsSnapshot: string | null;
}

export interface LoadedEditorCuts {
  record: EditorCutRecord | null;
  lyricsMatch: boolean;
}

export type PlaylistKind = "custom" | "generated";
export type PlaylistMode = "taste" | "genre" | "artist";

export interface Playlist {
  id: string;
  name: string;
  kind: PlaylistKind;
  entries: string[];
  trackIds: string[];
  pending: PendingTrack[];
  createdAt: number;
}

/** A song a generated playlist picked that has not been downloaded yet. */
export interface PendingTrack {
  id: string;
  title: string;
  artists: string[];
  album: string;
  albumArtist: string;
  genres: string[];
  isrc: string;
  coverUrl: string | null;
  coverPath: string | null;
  releaseDate: string;
  trackNumber: number | null;
  discNumber: number | null;
  durationMs: number | null;
}

export interface RecommendStatus {
  enough: boolean;
  plays: number;
  artists: number;
  note: string;
}

export interface GenerateOutcome {
  playlistId: string;
  state: PersistedState;
}

/** The shape a band's filter takes, named the way Web Audio names it. */
export type EqBandKind =
  | "peaking"
  | "lowShelf"
  | "highShelf"
  | "lowPass"
  | "highPass"
  | "bandPass"
  | "notch";

/** One band of the equaliser. */
export interface EqBand {
  id: string;
  kind: EqBandKind;
  /** The centre or corner frequency, in hertz. */
  freq: number;
  /** The boost or cut, in decibels. Ignored by the pass and notch shapes. */
  gain: number;
  /** The width, as the filter's Q. */
  q: number;
  /** A band switched off keeps its place and its values, but leaves the chain. */
  enabled: boolean;
}

/** Where a saved curve came from, so an imported one can be told apart. */
export type EqPresetSource = "manual" | "autoeq";

/** A saved curve, with the settings that go with it. */
export interface EqPreset {
  id: string;
  name: string;
  source: EqPresetSource;
  bands: EqBand[];
  /** Levels the curve so its loudest point sits at full scale. */
  autoPreamp: boolean;
  /** A trim added on top of the automatic preamp, in decibels. */
  preampDb: number;
  /** The safety limiter after the equaliser. */
  limiter: boolean;
}

/** What a rule keys on, so a curve can follow what is playing. */
export type EqContextKind = "album" | "artist" | "playlist" | "genre";

export type TidalQuality = "low96" | "low320" | "high" | "max";

export type ShuffleMode = "no-repeats" | "true-random" | "true-random-all" | "artist-mix" | "album-order" | "genre-order" | "artist-order";

export type AutomixTransitionType = "remove-silence" | "remove-silence-crossfade" | "crossfade" | "fade-then-cut";
export type AutomixFadeMode = "none" | "default" | "advanced";
export type AutomixFadeCurve = "linear" | "smoothstep" | "equal-power";
export type AutomixBeatMode = "off" | "frequent-subtle" | "rare-pronounced" | "custom";
export type AutomixSampleRate = "automatic" | "not-converted" | "44100" | "48000" | "88200" | "96000" | "176400" | "192000";
export type AutomixContextKind = "track" | "album" | "artist" | "playlist" | "genre";

export interface AutomixOptions {
  transitionType: AutomixTransitionType;
  fadeInMs: number;
  fadeOutMs: number;
  curve: AutomixFadeCurve;
  silenceThresholdDb: number;
  minSilenceMs: number;
  maxLeadingSilenceMs: number;
  maxTrailingSilenceMs: number;
  beatMode: AutomixBeatMode;
  tempoTolerancePercent: number;
  beatConfidencePercent: number;
  mixLengthBeats: number;
}

export interface AutomixProfile {
  id: string;
  name: string;
  options: Partial<AutomixOptions>;
}

export interface AutomixContextRule {
  kind: Exclude<AutomixContextKind, "track">;
  value: string;
  profileId: string;
}

export interface AutomixTrackOverride {
  enabled?: boolean;
  options: Partial<AutomixOptions>;
}

export interface AutomixSettings extends AutomixOptions {
  fadeMode: AutomixFadeMode;
  enabled: boolean;
  durationMs: number;
  linkFades: boolean;
  transitionLeadMs: number;
  automaticNext: boolean;
  manualSkip: boolean;
  queueJump: boolean;
  shortTrackLimitMs: number;
  preserveSameAlbum: boolean;
  preserveSameArtist: boolean;
  preserveShuffledAlbum: boolean;
  sampleRate: AutomixSampleRate;
  profiles: AutomixProfile[];
  contextRules: AutomixContextRule[];
  trackOverrides: Record<string, AutomixTrackOverride>;
}

/** A curve that is picked automatically for one album, artist, playlist or genre. */
export interface EqContextRule {
  kind: EqContextKind;
  /** The album or artist name, the playlist id, or the genre. */
  value: string;
  presetId: string;
}

export interface Settings {
  /** `adaptive`, or a `#rrggbb` the user picked. */
  theme: string;
  tidalQuality: TidalQuality;
  volume: number;
  /** Levels every song to the same loudness when it plays. */
  normalizeVolume: boolean;
  /** Skips a long quiet tail when music reaches its end. */
  trimTrailingSilence: boolean;
  /** The last few custom accents, most recent first. */
  recentColours: string[];
  /** Restores the queue, cursor and position on the next launch. */
  resumeOnLaunch: boolean;
  /** Remembers the queue, cursor and position for each collection. */
  resumeCollections: boolean;
  shuffleMode: ShuffleMode;
  generatedPlaylistSongs: number;
  generatedPlaylistRequireYoutubeMatch: boolean;
  showAutomaticCollections: boolean;
  audiobooksInAutomaticCollections: boolean;
  audiobookMatchMode: AudiobookMatchMode;
  audiobookIdentifyByGenre: boolean;
  audiobookIdentifyByLength: boolean;
  audiobookExtensions: string[];
  audiobookMinMinutes: number;
  audiobookChapters: boolean;
  audiobookChaptersEnabled: boolean;
  audiobookChapterProgress: boolean;
  audiobookShowShuffleRepeat: boolean;
  audiobookMediaButtonsSeek: boolean;
  audiobookProgressPercentage: boolean;
  audiobookPercentageOnElapsed: boolean;
  audiobookRewindEnabled: boolean;
  audiobookRewindSeconds: number;
  audiobookIgnoreEq: boolean;
  audiobookIgnoreNormalisation: boolean;
  /** Allows Android playback and media resumption while Wave is not visible. */
  backgroundPlayback: boolean;
  stopPlaybackOnClose: boolean;
  /** Boosts Android headphone and Bluetooth playback. */
  headphoneBoost?: boolean;
  /** Overrides the system animation preference. */
  reduceMotion: ReduceMotionMode;
  font: FontChoice;
  /** Remembers the window size and position between launches. */
  rememberWindow: boolean;
  /** `null` follows the device default. */
  showTitlebar: boolean | null;
  /** Keeps the window above the others. Toggled by `t`. */
  alwaysOnTop: boolean;
  /** The smallest frame, in a corner of the screen, above the others. */
  miniPlayer: boolean;
  /** Which corner the mini player sits in: 1 to 4, clockwise from the top left. */
  miniCorner: number;
  miniShowShuffleRepeat: boolean;
  miniCoverBackground: boolean;
  /** Which matcher every search field uses. */
  searchAlgorithm: SearchAlgorithm;
  /** Nine `Ctrl+Shift+1..9` slots, an action id each. Saved, not yet wired. */
  shortcutSlots: string[];
  analyticsEnabled: boolean;
  /** Shows the song in the system's own controls: the Windows media flyout and the media keys, or MPRIS on Linux. */
  systemMediaControls: boolean;
  /** Desktop only: shows the song on the Discord profile. */
  discordPresence?: boolean;
  localApiEnabled: boolean;
  /** Looks for a newer release on launch. */
  autoUpdate: boolean;
  /** Whether the equaliser is in the signal path at all. */
  eqEnabled: boolean;
  /** The bands being edited. Empty means a flat curve. */
  eqBands: EqBand[];
  /** Levels the curve so a boost cannot push it into clipping. */
  eqAutoPreamp: boolean;
  /** A trim added on top of the automatic preamp, in decibels. */
  eqPreampDb: number;
  /** The safety limiter after the equaliser. */
  eqLimiter: boolean;
  /** Saved curves. */
  eqPresets: EqPreset[];
  /** The preset the bands were last taken from, `null` when they were not. */
  eqActivePresetId: string | null;
  /** Album, artist, playlist or genre -> preset id. */
  eqContextRules: EqContextRule[];
  /** Per-profile song transition behaviour. */
  automix: AutomixSettings;
}

/** What the system's own controls and Discord are told about the song playing. */
export interface NowPlaying {
  trackId: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  positionMs: number;
  playing: boolean;
  /** Where the cover sits on disk, empty when the song has none. */
  artwork: string;
  /** The song's `#rrggbb`, which the phone's notification is tinted with. */
  colour: string;
}

/** One song of the play order, as the system's own controls show it. */
export interface QueueTrack {
  id: string;
  title: string;
  artist: string;
  durationMs: number;
}

// Seek values are milliseconds, volume is 0-100, and skipToQueueItem is a queue index.
export interface MediaControl {
  action:
    | "play"
    | "pause"
    | "toggle"
    | "next"
    | "previous"
    | "stop"
    | "seekBy"
    | "seekTo"
    | "skipToQueueItem"
    | "volume"
    | "raise";
  value: number | null;
}

/**
 * Something the local API asked for. Which fields an action reads depends on the
 * action: `value` carries milliseconds or a volume, `text` a repeat mode, `flag`
 * a switch, and the rest name tracks or a collection.
 */
export interface ApiCommand {
  /** Matched to the report that answers it. */
  id: string;
  action:
    | "play"
    | "pause"
    | "toggle"
    | "next"
    | "previous"
    | "stop"
    | "seek"
    | "seekBy"
    | "volume"
    | "mute"
    | "shuffle"
    | "repeat"
    | "playTrack"
    | "playCollection"
    | "openCollection"
    | "queue"
    | "queueAppend"
    | "queueNext"
    | "queueRemove";
  value: number | null;
  trackId: string | null;
  trackIds: string[];
  sourceId: string | null;
  sourceName: string | null;
  startTrackId: string | null;
  text: string | null;
  flag: boolean | null;
}

/** What the window tells the local API about the player. */
export interface PlayerReport {
  /** The id of the command just applied, `null` for a plain update. */
  command: string | null;
  currentId: string | null;
  sourceId: string | null;
  sourceName: string;
  order?: string[];
  sourceOrder?: string[];
  cursor: number;
  positionMs: number;
  durationMs: number;
  playing: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  volume: number;
  muted: boolean;
}

/** One full queue entry the Linux native player needs to run without WebKit. */
export interface NativePlaybackTrack {
  id: string;
  path: string;
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  genre: string;
  trackNo?: number | null;
  discNo?: number | null;
  year: number | null;
  durationMs: number;
  sourceDurationMs?: number;
  audioCuts?: AudioCut[];
  audioCutError?: string | null;
  codec: string;
  mediaType: MediaType;
  chapterStartsMs?: number[];
  playbackModesAllowed: boolean;
  artwork: string;
  colour: string;
  gain: number;
}

/** Linux native playback's authoritative state. */
export interface LinuxNativePlaybackStatus {
  active: boolean;
  reason: string | null;
  report: PlayerReport;
  revision: number;
  transition?: {
    kind: string;
    previousTrackId: string | null;
    currentTrackId: string | null;
  } | null;
}

/** Reconciles the frontend player with Linux native playback. */
export interface LinuxNativePlaybackSync {
  report: PlayerReport;
  tracks: NativePlaybackTrack[];
  equaliserEnabled: boolean;
  replace: boolean;
  shuffleMode?: ShuffleMode;
}

/** How far a listen got, and how it ended. */
export type PlayReason = "open" | "ended" | "skipped" | "stopped" | "error";

/** Which of the three things that play a clock is running against. */
export type MediaType = "music" | "audiobook" | "podcast";

export type AudiobookMatchMode = "all" | "any" | "one" | "off";

/** One listen, as it is written to the local record. */
export interface PlayRecord {
  /** Generated by the client, so a long song can be checkpointed and then closed. */
  listenId: string;
  trackId: string;
  /** Epoch milliseconds. */
  startedAt: number;
  endedAt: number | null;
  /** Wall-clock time actually listened to, which is not the same as position. */
  msPlayed: number;
  durationMs: number;
  /** The song ran to its natural end. */
  completed: boolean;
  reason: PlayReason;
  sourceId: string | null;
  sourceName: string | null;
  /** The kind of collection the queue came from: `all`, `playlist`, `album`, ... */
  sourceKind: string | null;
  shuffle: boolean;
  repeat: string | null;
}

/** A signal that is not a play: a like, a playlist edit, and so on. */
export type AnalyticsEventKind =
  | "like"
  | "unlike"
  | "playlist_add"
  | "playlist_remove"
  | "queue_add"
  | "queue_next";

export interface AnalyticsEvent {
  /** Epoch milliseconds. */
  at: number;
  kind: AnalyticsEventKind;
  trackId: string | null;
  playlistId: string | null;
  value: string | null;
}

/** What the library knows about a song, kept so history outlives the file. */
export interface TrackSnapshot {
  id: string;
  title: string;
  artist: string | null;
  album: string | null;
  albumArtist: string | null;
  genre: string | null;
  year: number | null;
  durationMs: number;
  mediaType: MediaType;
  codec: string;
}

/** Minutes and plays for one kind of media. */
export interface MediaTotal {
  mediaType: string;
  plays: number;
  ms: number;
}

/** One song in the year's ranking, with how often it was streamed. */
export interface TopSong {
  trackId: string;
  title: string;
  artist: string | null;
  album: string | null;
  plays: number;
  ms: number;
}

export interface TopArtist {
  artist: string;
  plays: number;
  ms: number;
}

export interface TopGenre {
  genre: string;
  plays: number;
  ms: number;
}

export interface TopAlbum {
  album: string;
  albumArtist: string | null;
  plays: number;
  ms: number;
}

/** Which window Wave Swell is showing. */
export type SwellPeriod = "month" | "year" | "all";

/** How the swell charts group the window. */
export type SwellBucket = "day" | "month" | "year";

/** One bucket of an artist's activity. */
export interface SprintPoint {
  /** `2026-03-14`, `2026-03` or `2026`, depending on the bucket. */
  key: string;
  count: number;
}

/** Time listened in one day, month or year. */
export interface SwellTimePoint {
  key: string;
  ms: number;
}

/** One artist's streams, bucket by bucket, for the ranking-over-time chart. */
export interface ArtistSprint {
  artist: string;
  points: SprintPoint[];
}

/** Everything the Wave Swell pane shows for one window of time. */
export interface SwellSummary {
  from: number;
  to: number;
  minutesListened: number;
  msListened: number;
  plays: number;
  listens: number;
  uniqueTracks: number;
  uniqueArtists: number;
  firstPlayAt: number | null;
  lastPlayAt: number | null;
  byMediaType: MediaTotal[];
  /** The top hundred, each with its stream count. */
  topSongs: TopSong[];
  topArtists: TopArtist[];
  listeningTime: SwellTimePoint[];
  artistSprint: ArtistSprint[];
  topGenres: TopGenre[];
  genresExplored: number;
  topAlbums: TopAlbum[];
}

/** One row of an affinity ranking, with a recency-weighted score. */
export interface Affinity {
  name: string;
  plays: number;
  ms: number;
  score: number;
}

export interface TrackAffinity {
  trackId: string;
  title: string;
  artist: string | null;
  album: string | null;
  plays: number;
  ms: number;
  score: number;
}

export interface CoPlayed {
  a: string;
  b: string;
  count: number;
}

export interface RecommendationSeeds {
  artists: Affinity[];
  genres: Affinity[];
  tracks: TrackAffinity[];
  /** Track pairs heard in the same sitting, most often first. */
  coPlayed: CoPlayed[];
  liked: string[];
  /** Songs abandoned early, most often first. */
  skipped: string[];
  recent: string[];
}

/** What the local listening record holds. */
export interface AnalyticsStats {
  /** Where the database lives, empty when it could not be opened. */
  path: string;
  sizeBytes: number;
  plays: number;
  tracks: number;
  sessions: number;
  events: number;
  msListened: number;
  firstPlayAt: number | null;
  lastPlayAt: number | null;
}

/** How the OS animation preference is treated. */
export type ReduceMotionMode = "system" | "on" | "off";

export type FontChoice = "alte-haas" | "inter" | "manrope" | "source-sans" | "custom";

/** The matchers offered for the search fields. */
export type SearchAlgorithm =
  | "exact"
  | "substring"
  | "prefix"
  | "fuzzy"
  | "ngram"
  | "indexed"
  | "phonetic";

/** The playback session, so a restart resumes where the user left off. */
export interface Playback {
  sourceId: string | null;
  sourceName: string;
  sourceOrder: string[];
  order: string[];
  cursor: number;
  positionMs: number;
  shuffle: boolean;
  repeat: RepeatMode;
  muted: boolean;
}

/** The parts of the browsing session worth remembering between launches. */
export interface Session {
  playback: Playback;
  collectionPlayback?: Record<string, Playback>;
  recents: string[];
  filter: CollectionFilter;
  sort: CollectionSort;
  queueOpen: boolean;
  savedAt?: number;
}

/** Which part of a saved window frame a `Ctrl+Shift+<slot>` snap restores. */
export type SnapPart = "frame" | "size" | "position";

/** Where the window sat when it was last closed. */
export interface WindowGeometry {
  width: number;
  height: number;
  x: number;
  y: number;
  monitor: string | null;
  maximized: boolean;
}

export interface WindowSlot extends WindowGeometry {
  miniPlayer?: boolean;
}

/** A newer release than the one running, as the last check found it. */
export interface UpdateInfo {
  /** The release version, without the leading `v`. */
  version: string;
  /** The release page. */
  url: string;
  /** Release notes from stable releases newer than the installed version. */
  features: string[];
  /** When it was published, RFC 3339. */
  publishedAt: string;
  /** The slim installer for this platform, empty when the release has none. */
  assetName: string;
  assetUrl: string;
  /** Whether this build can install it by itself. */
  automatic: boolean;
}

/** How far an update download has got, in bytes. `total` is `0` when unknown. */
export interface UpdateProgress {
  received: number;
  total: number;
  installing?: boolean;
}

export interface PersistedState {
  settings: Settings;
  playlists: Playlist[];
  likes: string[];
  bookmarks: Record<string, Bookmark[]>;
  /** Track id -> `#rrggbb`. */
  artworkColours: Record<string, string>;
  session: Session;
  window: WindowGeometry | null;
  windowSlots: (WindowSlot | null)[];
  /** The last few imports, newest first. */
  recentImports: ImportRecord[];
  /** The last Spotify setup answer, so a restart does not start from nothing. */
  spotify: SpotifyStatus | null;
  spotifyAccount: SpotifyAccount | null;
  /** The newer release the last check found, so it is not looked up twice. */
  update: UpdateInfo | null;
}

/** One entry in the import history. */
export interface ImportRecord {
  /** Where it came from. */
  source: "spotify" | "deezer" | "tidal" | "youtube" | "folder" | "wavelist" | "files" | "phone";
  /** The playlist or folder it brought in. */
  name: string;
  /** A short summary, such as `12 songs`. */
  detail: string;
}

export interface SpotifyAccount {
  id: string;
  name: string;
  avatarUrl?: string | null;
  likedSongs?: SpotifyPlaylistSummary | null;
  playlists: SpotifyPlaylist[];
}

export type TidalAccount = SpotifyAccount;

export interface SpotifyPlaylistSummary {
  tracks: number | null;
  durationMs?: number | null;
}

export interface SpotifyPlaylist extends SpotifyPlaylistSummary {
  id: string;
  name: string;
  owner: string;
}

export type PlaylistImportAction = "download" | "refresh" | "ambiguous";

export interface PlaylistRefreshPlan {
  token: string;
  playlistName: string;
  legacyMatch: boolean;
  added: string[];
  removed: string[];
  reordered: boolean;
  waiting: number;
}

/** What the backend reports about the Spotify credentials and the tools. */
export interface SpotifyStatus {
  /** Where the config `.env` has to live. */
  envPath: string;
  /** The Redirect URI the Spotify app has to list, character for character. */
  redirectUri: string;
  /** Both variables are present in the file. */
  configured: boolean;
  /** Spotify accepted the client ID and secret. */
  accepted: boolean;
  ytDlp: boolean;
  /** How yt-dlp was found, empty when it was not. */
  ytDlpSource: string;
  ffmpeg: boolean;
  deno: boolean;
  /** How Deno was found, empty when it was not. */
  denoSource: string;
  /** What to tell the user, in one line. */
  message: string;
}

/** What the backend reports about Deezer, which needs no credentials. */
export interface DeezerStatus {
  /** Where the config `.env` has to live, for the tool overrides. */
  envPath: string;
  ytDlp: boolean;
  /** How yt-dlp was found, empty when it was not. */
  ytDlpSource: string;
  ffmpeg: boolean;
  deno: boolean;
  /** How Deno was found, empty when it was not. */
  denoSource: string;
  /** What to tell the user, in one line. */
  message: string;
}

export interface TidalStatus extends DeezerStatus {
  configured: boolean;
  accepted: boolean;
}

/** What the backend reports about the tools a pasted link needs. */
export interface YoutubeStatus {
  /** Where the config `.env` has to live, for the tool overrides. */
  envPath: string;
  ytDlp: boolean;
  /** How yt-dlp was found, empty when it was not. */
  ytDlpSource: string;
  ffmpeg: boolean;
  deno: boolean;
  /** How Deno was found, empty when it was not. */
  denoSource: string;
  /** What to tell the user, in one line. */
  message: string;
}

/** How far along a link import is. */
export interface ImportProgress {
  phase:
    | "authorising"
    | "resolving"
    | "downloading"
    | "importing"
    | "lyrics"
    | "covers"
    | "genres"
    | "taste"
    | "catalogue"
    | "ranking"
    | "done"
    | "failed";
  /** Tracks handled so far, including the one underway. */
  done: number;
  total: number;
  /** The track being worked on. */
  label: string;
  message: string;
  failures: string[];
  /** Tracks left alone because the library already had them. */
  reused: number;
  /** When the pass being counted began, so the rest can be estimated. */
  startedAt: number;
}

/** How a lyrics fetch went. */
export interface LyricsOutcome {
  /** Looked up and written. */
  fetched: number;
  /** Of those, the ones with timings, which the player can scroll. */
  synced: number;
  /** Already had lyrics, so they were left alone. */
  skipped: number;
  /** LRCLIB had nothing for them. */
  missing: number;
  /** No artist tag to look them up by. */
  untagged: number;
  errors: string[];
}

/** How a covers fetch went. */
export interface CoversOutcome {
  /** Written and linked. */
  restored: number;
  /** Of those, the ones the file already carried. */
  embedded: number;
  /** Of those, fetched from a service. */
  online: number;
  /** Already had a cover, so they were left alone. */
  skipped: number;
  /** Nothing found anywhere. */
  missing: number;
  /** No artist to look them up by. */
  untagged: number;
  /** Given the artist and album a lookup found, which the file did not carry. */
  tagged: number;
  errors: string[];
}

/** How a genre lookup went. */
export interface GenresOutcome {
  /** Looked up and written into the file. */
  tagged: number;
  /** Already carried a genre, so they were left alone. */
  skipped: number;
  /** iTunes had nothing for them. */
  missing: number;
  /** No artist tag to look them up by. */
  untagged: number;
  /** How many times the pass waited the rate limit out instead of moving on. */
  paused: number;
  /** The pass stopped early rather than working through everything. */
  gaveUp: boolean;
  /** Songs the pass never reached, because it stopped early. */
  remaining: number;
  errors: string[];
}

/** What a Spotify link holds, and how much of it the library already has. */
export interface ImportPlan {
  name: string;
  total: number;
  /** Tracks matched in the library on title, artist and album. */
  duplicates: number;
  /** A few of them, so the prompt can name what it found. */
  examples: string[];
}

export interface ScanSummary {
  changed: Track[];
  removed: string[];
  total: number;
  root: string;
  skipped: number;
  errors: string[];
}

export interface LibraryInfo {
  formatVersion: number;
  tracks: number;
  missing: number;
  dbBytes: number;
}

export interface LibraryUpdateStatus {
  version: number;
  latestVersion: number;
  linked: number;
  eligible: number;
  pending: number;
}

export interface LibraryUpdateProgress {
  done: number;
  total: number;
  found: number;
  title: string;
  startedAt: number;
}

export interface LibraryUpdateOutcome {
  found: number;
  unresolved: number;
  failed: number;
  errors: { title: string; message: string }[];
  cancelled: boolean;
  status: LibraryUpdateStatus;
}

export interface ImportOutcome {
  songs: number;
  images: number;
  lyrics: number;
  skipped: number;
  duplicates: number;
  similar: number;
  playlist: string | null;
  playlistId?: string | null;
  /** The songs that landed, which are the ones still missing their metadata. */
  trackIds: string[];
  errors: string[];
  state: PersistedState;
}

/** One song's loudness, sent as soon as it is measured. */
export interface LoudnessUpdate {
  id: string;
  lufs: number;
  peak: number | null;
  /** Songs handled so far, including this one. */
  done: number;
  /** How many songs needed a reading when the pass started. */
  total: number;
  /** Songs the library already had a reading for. */
  skipped: number;
  failures: string[];
}

/** How a loudness pass went. */
export interface LoudnessOutcome {
  /** Measured this time. */
  measured: number;
  /** Left alone, because the library already had a reading for them. */
  skipped: number;
  failures: string[];
}

export type RepeatMode = "off" | "all";

export type CollectionKind =
  | "all"
  | "liked"
  | "playlist"
  | "generated"
  | "artist"
  | "album"
  | "audiobook"
  | "genre";

export interface Collection {
  id: string;
  kind: CollectionKind;
  name: string;
  subtitle: string;
  trackIds: string[];
  entries: string[];
}

export interface LyricLine {
  timeMs: number;
  text: string;
}

/** Which slice of the library the sheet is showing. */
export type CollectionFilter = "all" | "playlists" | "artists" | "albums" | "genres";

/** Which order the sheet lists collections in. */
export type CollectionSort = "name" | "size" | "plays" | "recent";

export interface ThemeDefinition {
  id: string;
  name: string;
  /** `null` means "follow the current track's artwork". */
  colour: string | null;
}
