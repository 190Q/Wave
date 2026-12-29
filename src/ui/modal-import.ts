import { iconMarkup, type IconName } from "../assets/icons/index";
import { openUrl } from "@tauri-apps/plugin-opener";
import { visibleCollections } from "../lib/collections";
import { device } from "../lib/device";
import { escapeHtml, formatTotalDuration } from "../lib/format";
import { remainingLabel } from "../lib/progress";
import { scoreItems, type FieldsOf } from "../lib/search";
import {
  collectionById,
  applyPlaylistRefresh,
  cancelSpotifySignIn,
  connectSpotify,
  fetchCovers,
  fetchGenres,
  fetchLyrics,
  finishTidalAuth,
  fixTagsAndCovers,
  getState,
  importFolder,
  importLogPath,
  importPhoneFolder,
  importPhoneMusic,
  importPickedFiles,
  importWaveList,
  importLink,
  jobRunning,
  loadCachedSpotifyAccount,
  loadImportCredentials,
  loadSpotifyAccount,
  loadTidalAccount,
  openImportLog,
  openSpotifyConfig,
  planLink,
  planPlaylistRefresh,
  playlistImportActions,
  refreshDeezerStatus,
  refreshSpotifyStatus,
  refreshTidalAuthStatus,
  refreshTidalStatus,
  refreshYoutubeStatus,
  saveImportCredentials,
  serviceOf,
  setNotice,
  signOutTidal,
  signOutSpotify,
  startTidalAuth,
  subscribe,
  updateSettings,
  type AppState,
} from "../lib/state";
import type {
  Collection,
  ImportPlan,
  ImportProgress,
  PlaylistImportAction,
  SearchAlgorithm,
  SpotifyAccount,
  SpotifyPlaylist,
  TidalAccount,
  TidalQuality,
} from "../types";
import { choiceDialog, confirmDialog } from "./popup-confirm";
import { createPanel } from "./drop";
import { dialogFits } from "./fit";
import { highlightHtml } from "./highlight";
import { fillIcons } from "./icons";
import { animateNavigation, onHorizontalSwipe } from "./modal-navigation";
import { placePicker, windowFrame } from "./picker";
import { claimOverlay, listenForBackdropPress, releaseOverlay, withOverlayOpen } from "./overlay-coordinator";
import { createSelector } from "./selector";
import { pathLinkHtml } from "./path-links";

const DIALOG_MS = 220;
const LIKED_SONGS_ID = "liked-songs";
const IMPORT_TABS = ["local", "link", "spotify-account", "tidal-account", "spotify-setup", "tidal-setup", "tools"] as const;
type ImportTab = typeof IMPORT_TABS[number];

/** How many collections a selector offers at once. */
const PROPOSAL_LIMIT = 5;

/** Set while the dialog is mounted, so the topbar and the sheet can open it. */
let openPanel: ((anchor?: HTMLElement) => void) | null = null;

/** Where the download log is, once the backend has said. Empty until then. */
let logPath = "";

/** Opens the import dialog, anchored on the button that asked for it. */
export function openImport(anchor?: HTMLElement): void {
  openPanel?.(anchor);
}

function spotifyAccountSection(): string {
  return section("Spotify account", `<div id="spotify-account-content" aria-live="polite"></div>
    <div id="spotify-account-progress" aria-live="polite"></div>`);
}

function tidalAccountSection(): string {
  return section("Tidal account", `${tidalAuthHtml()}
    <div id="tidal-account-content" aria-live="polite"></div>
    <div id="tidal-account-progress" aria-live="polite"></div>`);
}

function accountAction(action: string, icon: IconName, label: string): string {
  return `<button class="spotify-account-action" type="button" data-import="${action}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${iconMarkup(icon)}</button>`;
}

function playlistDetails(tracks?: number | null, durationMs?: number | null, owner?: string): string {
  return [
    owner,
    tracks == null ? "Song count unavailable" : `${tracks} ${tracks === 1 ? "song" : "songs"}`,
    durationMs == null ? "Duration unavailable" : formatTotalDuration(durationMs),
  ].filter(Boolean).join(" · ");
}

function accountPlaylistRow(service: "spotify" | "tidal", playlist: SpotifyPlaylist, action?: PlaylistImportAction): string {
  const details = playlistDetails(playlist.tracks, playlist.durationMs, playlist.owner);
  const label = action === "refresh" ? `Refresh ${playlist.name}`
    : action === "download" ? `Download ${playlist.name}`
    : action === "ambiguous" ? `Cannot determine which Wave playlist matches ${playlist.name}`
    : `Checking ${playlist.name}`;
  return `<div class="account-playlist-row">
    <div class="import-row">
      <span class="import-row-text"><span class="import-row-label">${escapeHtml(playlist.name)}</span><span class="import-row-hint">${escapeHtml(details)}</span>${action === "ambiguous" ? `<span class="import-row-hint">Multiple Wave playlists match. Rename or remove the extra playlists.</span>` : ""}</span>
    </div>
    <button class="spotify-account-action account-playlist-action" type="button" data-playlist-action="${service}" data-playlist-id="${escapeHtml(playlist.id)}" data-playlist-action-state="${action ?? "checking"}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}"${action === "download" || action === "refresh" ? "" : " disabled"}>${iconMarkup(action === "download" ? "download" : "refresh")}</button>
  </div>`;
}

function spotifyAvatar(url?: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password ? parsed.href : null;
  } catch {
    return null;
  }
}

function tidalStateHtml(state: AppState): string {
  const progress = state.importing;
  return `${jobRunning(progress) ? "" : tidalStatusHtml(state)}${progress ? progressHtml(progress) : ""}`;
}

function tidalStatusHtml(state: AppState): string {
  const status = state.tidal;
  const credentialsReady = status?.configured === true && status.accepted;
  const ready = credentialsReady && state.tidalAuth === true;
  const message = state.tidalChecking
    ? "Checking the Tidal developer credentials..."
    : credentialsReady
      ? `Tidal developer credentials accepted. ${state.tidalAuthChecking || state.tidalAuth === null
        ? "Tidal subscriber status is not known yet."
        : state.tidalAuth ? "Tidal subscriber signed in." : "Tidal subscriber sign-in is needed for audio."}`
      : serviceMessage("Tidal", status?.message ?? "Developer credentials have not been checked yet.");
  const dot = state.tidalChecking || status === null || state.tidalAuthChecking || (credentialsReady && state.tidalAuth === null)
    ? "" : ready ? " is-ok" : " is-warn";
  return `
    <div class="import-status">
      <span class="import-dot${dot}" aria-hidden="true"></span>
      <span class="import-status-text">${escapeHtml(message)}</span>
    </div>`;
}

function serviceMessage(name: "Spotify" | "Tidal", message: string): string {
  return message.toLowerCase().includes(name.toLowerCase()) ? message : `${name}: ${message}`;
}

export function mountImportDialog(): void {
  const dialog = element<HTMLDialogElement>("import-dialog");
  const fallback = element("import-open");
  const closeButton = element("import-close");
  const body = element("import-body");
  const dropToggle = element("import-toggle");
  const dropList = element("import-drop-list");
  const nav = element("import-nav");
  const overview = element("import-phone-overview");
  const heading = element("import-section-heading");
  const title = element("import-title");
  const backButton = element<HTMLButtonElement>("import-back");

  if (!dialog || !fallback || !closeButton || !body || !dropToggle || !dropList) {
    return;
  }

  /** What the pop animation grows from. */
  let anchor = fallback;
  let closeTimer: number | null = null;

  /** The selector whose list is down, if any. */
  let combo: {
    key: string;
    input: HTMLInputElement;
    picker: HTMLElement;
    proposals: Collection[];
    active: number;
  } | null = null;

  /** The collection each fetch section points at, by picker key. */
  const picked = new Map<string, string>();

  let setupService: "spotify" | "tidal" | null = null;
  let setupRevision = 0;
  let setupSaved = { clientId: "", clientSecret: "", countryCode: "" };
  let linkOnly = false;
  let selectedTab: ImportTab = "local";
  let showingDetail = false;
  let fullTab: ImportTab = "local";
  let fullDetail = false;
  const scrollPositions = new Map<ImportTab, number>();
  let navigationScrollTop = 0;
  let linkOnlyScrollTop = 0;
  let spotifyAccount: SpotifyAccount | null = null;
  let accountLoading = false;
  let accountConnecting = false;
  let accountSigningOut = false;
  let accountError = "";
  let accountRevision = 0;
  let renderedAccount: SpotifyAccount | null = null;
  let renderedAccountContent: HTMLElement | null = null;
  let tidalAccount: TidalAccount | null = null;
  let tidalAccountLoading = false;
  let tidalAccountError = "";
  let tidalAccountRevision = 0;
  let renderedTidalContent: HTMLElement | null = null;
  let renderedTidalState = "";
  let authUrl = "";
  let authBusy = false;
  let authMessage = "";
  let authRevision = 0;
  let playlistActionBusy = false;
  let refreshingPlaylist: { service: "spotify" | "tidal"; id: string } | null = null;
  const playlistActions: Record<"spotify" | "tidal", {
    account: SpotifyAccount | null | undefined;
    local: AppState["playlists"] | null;
    values: Map<string, PlaylistImportAction>;
    error: string;
    revision: number;
  }> = {
    spotify: { account: undefined, local: null, values: new Map(), error: "", revision: 0 },
    tidal: { account: undefined, local: null, values: new Map(), error: "", revision: 0 },
  };
  let lowBitrate: "96" | "320" = getState().settings.tidalQuality === "low96" ? "96" : "320";
  let qualityPending = 0;
  let qualitySave: Promise<boolean> = Promise.resolve(true);
  let bitrateScrollTop = 0;
  const bitratePicker = createSelector(dialog, { frame: () => dialog.getBoundingClientRect() });

  const setOrigin = (): void => {
    const dialogRect = dialog.getBoundingClientRect();
    const rect = anchor.getBoundingClientRect();
    const x = rect.left + rect.width / 2 - dialogRect.left;
    const y = rect.top + rect.height / 2 - dialogRect.top;
    dialog.style.transformOrigin = `${x}px ${y}px`;
  };

  const checkPlaylistActions = (service: "spotify" | "tidal", force = false): void => {
    const status = playlistActions[service];
    const account = service === "spotify" ? spotifyAccount : tidalAccount;
    const local = getState().playlists;
    if (!force && status.account === account && status.local === local) return;
    status.account = account;
    status.local = local;
    status.values.clear();
    status.error = "";
    const revision = ++status.revision;
    if (service === "spotify") renderedAccount = null;
    else renderedTidalState = "";
    if (!account) return;
    const playlists: { id: string; name: string; accountId?: string }[] = account.playlists.map(({ id, name }) => ({ id, name }));
    if (service === "spotify") playlists.unshift({ id: LIKED_SONGS_ID, name: "Liked Songs", accountId: account.id });
    if (!playlists.length) return;
    void playlistImportActions(service, playlists).then((actions) => {
      if (status.revision !== revision || status.account !== account || getState().playlists !== local) return;
      if (actions.length !== playlists.length || actions.some((action) => !["download", "refresh", "ambiguous"].includes(action))) {
        throw new Error("The playlist check returned an unexpected result.");
      }
      status.values = new Map(playlists.map((playlist, index) => [playlist.id, actions[index]]));
    }).catch((error: unknown) => {
      if (status.revision !== revision || status.account !== account || getState().playlists !== local) return;
      status.error = `Could not check imported playlists: ${error instanceof Error ? error.message : String(error)}. Refresh the account to try again.`;
    }).finally(() => {
      if (status.revision !== revision || status.account !== account || getState().playlists !== local) return;
      if (service === "spotify") {
        renderedAccount = null;
        paintAccount();
      } else {
        renderedTidalState = "";
        paintTidalAccount();
      }
    });
  };

  const paintTidalAccount = (): void => {
    const content = body.querySelector<HTMLElement>("#tidal-account-content");
    if (!content) return;
    checkPlaylistActions("tidal");
    const view = `${getState().tidalAuth === true}:${tidalAccountRevision}:${tidalAccountLoading}:${tidalAccountError}`;
    if (renderedTidalContent === content && renderedTidalState === view) {
      paintAccountProgress();
      return;
    }
    renderedTidalContent = content;
    renderedTidalState = view;
    if (getState().tidalAuth !== true) {
      content.innerHTML = `<p class="import-hint">Sign in above to browse your Tidal playlists, including private and saved playlists.</p>`;
    } else if (tidalAccount) {
      const account = tidalAccount;
      const count = account.playlists.length;
      content.innerHTML = `<div class="spotify-account-heading"><div class="spotify-account-identity">
          <div class="spotify-account-avatar" aria-hidden="true">${escapeHtml(Array.from(account.name.trim())[0]?.toUpperCase() ?? "?")}</div>
          <div class="spotify-account-details"><p class="spotify-account-name">${escapeHtml(account.name)}</p>
          <p class="import-hint">Account: ${escapeHtml(account.id)} · ${count} ${count === 1 ? "playlist" : "playlists"}</p></div>
        </div><div class="spotify-account-controls">${accountAction("tidal-account-refresh", "refresh", "Refresh playlists")}</div></div>
        ${tidalAccountLoading ? `<p class="import-hint" role="status">Refreshing playlists...</p>` : ""}
        ${tidalAccountError ? `<p class="import-hint" role="alert">${escapeHtml(tidalAccountError)}</p>` : ""}
        ${playlistActions.tidal.error ? `<p class="import-hint" role="alert">${escapeHtml(playlistActions.tidal.error)}</p>` : ""}
        <h3 class="import-title spotify-playlists-title">Playlists</h3>
        <p class="import-hint">Downloads use the Tidal audio quality selected under Link.</p>
        ${count ? `<div class="import-group">${account.playlists.map((playlist) => accountPlaylistRow("tidal", playlist, playlistActions.tidal.values.get(playlist.id))).join("")}</div>` : `<p class="import-hint">No playlists found on this account.</p>`}`;
      const refresh = content.querySelector<HTMLButtonElement>('[data-import="tidal-account-refresh"]');
      if (refresh) refresh.disabled = tidalAccountLoading;
    } else if (tidalAccountLoading) {
      content.innerHTML = `<p class="import-hint" role="status">Fetching your Tidal account and playlists...</p>`;
    } else {
      content.innerHTML = `<div class="spotify-account-notice"><p class="import-hint"${tidalAccountError ? ' role="alert"' : ""}>${escapeHtml(tidalAccountError || "Load your Tidal playlists.")}</p>
        <div class="spotify-account-controls">${accountAction("tidal-account-refresh", "refresh", "Load playlists")}</div></div>`;
    }
    paintAccountProgress();
  };

  const refreshTidalAccount = async (): Promise<void> => {
    if (tidalAccountLoading || authBusy || getState().tidalAuth !== true) return;
    checkPlaylistActions("tidal", true);
    const revision = ++tidalAccountRevision;
    tidalAccountLoading = true;
    tidalAccountError = "";
    paintTidalAccount();
    try {
      const account = await loadTidalAccount();
      if (revision === tidalAccountRevision) tidalAccount = account;
    } catch (error) {
      if (revision === tidalAccountRevision) {
        tidalAccountError = `Could not load Tidal account: ${error instanceof Error ? error.message : String(error)}`;
      }
    } finally {
      if (revision === tidalAccountRevision) {
        tidalAccountLoading = false;
        paintTidalAccount();
      }
    }
  };

  const paintAccount = (): void => {
    const content = body.querySelector<HTMLElement>("#spotify-account-content");
    if (!content) return;
    checkPlaylistActions("spotify");
    if (spotifyAccount) {
      const account = spotifyAccount;
      const count = account.playlists.length;
      if (renderedAccount !== account || renderedAccountContent !== content) {
        const avatar = spotifyAvatar(account.avatarUrl);
        content.innerHTML = `<div class="spotify-account-heading"><div class="spotify-account-identity">
            <div class="spotify-account-avatar" aria-hidden="true"><span>${escapeHtml(Array.from(account.name.trim())[0]?.toUpperCase() ?? "?")}</span>
            ${avatar ? `<img src="${escapeHtml(avatar)}" alt="" referrerpolicy="no-referrer" data-spotify-avatar />` : ""}</div>
            <div class="spotify-account-details">
            <p class="spotify-account-name">${escapeHtml(account.name)}</p>
            <p class="import-hint">Account: ${escapeHtml(account.id)} · ${count} ${count === 1 ? "playlist" : "playlists"}</p>
          </div></div><div class="spotify-account-controls">${accountAction("spotify-account-refresh", "refresh", "Refresh playlists")}
          ${accountAction("spotify-account-connect", "import", "Reconnect Spotify")}
          ${accountAction("spotify-account-cancel", "close", "Cancel sign-in")}
          ${accountAction("spotify-account-sign-out", "close", "Sign out of Spotify")}</div></div>
          <p class="import-hint spotify-account-status" data-spotify-account-status></p>
          <div class="spotify-account-refreshing" data-spotify-account-refreshing role="status" aria-label="Refreshing playlists" hidden><span class="spotify-account-spinner" aria-hidden="true"></span></div>
          <div class="import-group spotify-liked-songs">${accountPlaylistRow("spotify", {
            id: LIKED_SONGS_ID, name: "Liked Songs", owner: "",
            tracks: account.likedSongs?.tracks ?? null, durationMs: account.likedSongs?.durationMs,
          }, playlistActions.spotify.values.get(LIKED_SONGS_ID))}</div>
          <h3 class="import-title spotify-playlists-title">Playlists</h3>
          ${playlistActions.spotify.error ? `<p class="import-hint" role="alert">${escapeHtml(playlistActions.spotify.error)}</p>` : ""}
          ${count ? `<div class="import-group">${account.playlists.map((playlist) => accountPlaylistRow("spotify", playlist, playlistActions.spotify.values.get(playlist.id))).join("")}</div>` : `<p class="import-hint">No playlists found on this account.</p>`}`;
        content.querySelector<HTMLImageElement>("[data-spotify-avatar]")?.addEventListener("error", (event) => {
          (event.currentTarget as HTMLImageElement).remove();
        }, { once: true });
        renderedAccount = account;
        renderedAccountContent = content;
      }
      const refreshing = content.querySelector<HTMLElement>("[data-spotify-account-refreshing]");
      if (refreshing) refreshing.hidden = !accountLoading || accountConnecting || accountSigningOut;
      const status = content.querySelector<HTMLElement>("[data-spotify-account-status]");
      if (status) {
        status.textContent = accountSigningOut ? "Signing out of Spotify..."
          : accountConnecting ? "Sign in in the Spotify window, then return to Wave."
          : accountLoading ? "" : accountError;
        status.hidden = !status.textContent;
        if (accountError && !accountLoading) status.setAttribute("role", "alert");
        else status.removeAttribute("role");
      }
      const refresh = content.querySelector<HTMLButtonElement>('[data-import="spotify-account-refresh"]');
      const reconnect = content.querySelector<HTMLButtonElement>('[data-import="spotify-account-connect"]');
      const cancel = content.querySelector<HTMLButtonElement>('[data-import="spotify-account-cancel"]');
      const signOut = content.querySelector<HTMLButtonElement>('[data-import="spotify-account-sign-out"]');
      if (refresh) refresh.disabled = accountLoading;
      if (reconnect) {
        reconnect.hidden = !accountError || accountLoading;
        reconnect.disabled = accountLoading;
      }
      if (cancel) cancel.hidden = !accountConnecting;
      if (signOut) signOut.disabled = accountSigningOut;
    } else if (accountLoading) {
      renderedAccount = null;
      content.innerHTML = `<div class="spotify-account-notice"><p class="import-hint">${accountSigningOut ? "Signing out of Spotify..." : accountConnecting ? "Sign in in the Spotify window, then return to Wave." : "Fetching your Spotify account and playlists..."}</p>
        ${accountConnecting ? accountAction("spotify-account-cancel", "close", "Cancel sign-in") : ""}</div>`;
    } else if (accountError) {
      renderedAccount = null;
      content.innerHTML = `<p class="import-hint" role="alert">${escapeHtml(accountError)}</p>
        <div class="spotify-account-controls">${accountAction("spotify-account-refresh", "refresh", "Try again")}
        ${accountAction("spotify-account-connect", "import", "Reconnect Spotify")}
        ${accountAction("spotify-account-sign-out", "close", "Sign out of Spotify")}</div>`;
    } else if (!spotifyAccount) {
      renderedAccount = null;
      content.innerHTML = `<div class="spotify-account-notice"><p class="import-hint">Connect your Spotify account to import liked songs and playlists, including private playlists. If already signed in, load your playlists instead.</p>
        <div class="spotify-account-controls">${accountAction("spotify-account-refresh", "refresh", "Load playlists")}
        ${accountAction("spotify-account-connect", "import", "Connect Spotify")}</div></div>`;
    }
    paintAccountProgress();
  };

  const paintAccountProgress = (): void => {
    const state = getState();
    const progress = body.querySelector<HTMLElement>("#spotify-account-progress");
    if (progress) progress.innerHTML = state.importing ? progressHtml(state.importing) : "";
    const tidalProgress = body.querySelector<HTMLElement>("#tidal-account-progress");
    if (tidalProgress) tidalProgress.innerHTML = state.importing ? progressHtml(state.importing) : "";
    body.querySelectorAll<HTMLButtonElement>("[data-playlist-action]").forEach((button) => {
      const refreshing = refreshingPlaylist !== null && button.dataset.playlistAction === refreshingPlaylist.service
        && button.dataset.playlistId === refreshingPlaylist.id;
      button.classList.toggle("is-refreshing", refreshing);
      if (refreshing) button.setAttribute("aria-busy", "true");
      else button.removeAttribute("aria-busy");
      button.disabled = !["download", "refresh"].includes(button.dataset.playlistActionState ?? "")
        || playlistActionBusy || jobRunning(state.importing) || jobRunning(state.downloadProgress);
    });
  };

  const refreshAccount = async (connect = false): Promise<void> => {
    checkPlaylistActions("spotify", true);
    const revision = ++accountRevision;
    accountLoading = true;
    accountConnecting = connect;
    accountError = "";
    paintAccount();
    try {
      if (connect) {
        const connected = await connectSpotify();
        if (revision !== accountRevision) return;
        if (!connected) {
          return;
        }
        spotifyAccount = null;
        accountConnecting = false;
        paintAccount();
      }
      const account = await loadSpotifyAccount(false);
      if (revision === accountRevision) {
        if (account) spotifyAccount = account;
        else accountError = spotifyAccount
          ? "Spotify sign-in is no longer available. Reconnect your account."
          : "No Spotify sign-in found. Connect your account to load playlists.";
      }
    } catch (error) {
      if (revision === accountRevision) {
        accountError = `Could not load Spotify account: ${error instanceof Error ? error.message : String(error)}`;
      }
    } finally {
      if (revision === accountRevision) {
        accountLoading = false;
        accountConnecting = false;
        paintAccount();
      }
    }
  };

  const backToCategories = (): void => {
    if (device() === "desktop") return;
    closeCombo();
    bitratePicker.close();
    if (!showingDetail || linkOnly) return;
    scrollPositions.set(selectedTab, body.scrollTop);
    showingDetail = false;
    paintNavigation();
    if (nav) {
      nav.scrollTop = navigationScrollTop;
      animateNavigation(nav, -1);
      nav.querySelector<HTMLElement>(`[data-import-tab="${selectedTab}"]`)?.focus({ preventScroll: true });
    }
  };

  const renderSetup = (): void => {
    for (const service of ["spotify", "tidal"] as const) {
      const setup = body.querySelector<HTMLElement>(`#import-setup-${service}`);
      if (setup) {
        setup.innerHTML = setupService === service ? setupHtml(service) : "";
        fillIcons(setup);
      }
    }
    paintLink();
  };

  const loadSetup = async (service: "spotify" | "tidal", revision: number): Promise<void> => {
    const id = body.querySelector<HTMLInputElement>("#import-client-id");
    const secret = body.querySelector<HTMLInputElement>("#import-client-secret");
    const country = body.querySelector<HTMLInputElement>("#import-country-code");
    const message = body.querySelector<HTMLElement>("[data-setup-result]");
    const button = body.querySelector<HTMLButtonElement>('[data-import="save-setup"]');
    const check = body.querySelector<HTMLButtonElement>('[data-import="recheck-setup"]');
    if (!id || !secret || !message || !button) return;
    id.disabled = true;
    secret.disabled = true;
    if (country) country.disabled = true;
    button.disabled = true;
    if (check) check.disabled = true;
    message.textContent = "Loading saved credentials...";
    try {
      const saved = await loadImportCredentials(service);
      if (setupRevision !== revision) return;
      id.value = saved.clientId;
      secret.value = saved.clientSecret;
      if (country) country.value = saved.countryCode;
      setupSaved = saved;
      message.textContent = "";
    } catch (error) {
      if (setupRevision === revision) {
        message.textContent = `Could not load credentials: ${error instanceof Error ? error.message : String(error)}`;
      }
    } finally {
      if (setupRevision === revision) {
        id.disabled = false;
        secret.disabled = false;
        if (country) country.disabled = false;
        button.disabled = false;
        if (check) check.disabled = false;
      }
    }
  };

  const saveSetup = async (): Promise<void> => {
    const service = setupService;
    const revision = setupRevision;
    const setup = service ? body.querySelector<HTMLElement>(`#import-setup-${service}`) : null;
    const id = body.querySelector<HTMLInputElement>("#import-client-id");
    const secret = body.querySelector<HTMLInputElement>("#import-client-secret");
    const country = body.querySelector<HTMLInputElement>("#import-country-code");
    const message = body.querySelector<HTMLElement>("[data-setup-result]");
    const button = body.querySelector<HTMLButtonElement>('[data-import="save-setup"]');
    const check = body.querySelector<HTMLButtonElement>('[data-import="recheck-setup"]');
    if (!service || !setup || !id || !secret || !message || !button || button.disabled) return;
    if (!id.value.trim() || !secret.value.trim()) {
      message.textContent = "Enter both the Client ID and Client Secret.";
      return;
    }
    button.disabled = true;
    if (check) check.disabled = true;
    id.disabled = true;
    secret.disabled = true;
    if (country) country.disabled = true;
    message.textContent = "Saving...";
    try {
      await saveImportCredentials(service, id.value, secret.value, country?.value.trim() || null);
      if (setupRevision === revision) {
        setupSaved = {
          clientId: id.value.trim(),
          clientSecret: secret.value.trim(),
          countryCode: country?.value.trim() ?? "",
        };
        message.textContent = "Credentials saved.";
      }
    } catch (error) {
      if (setupRevision === revision) {
        message.textContent = `Could not save credentials: ${error instanceof Error ? error.message : String(error)}`;
      }
    } finally {
      if (setupRevision === revision) {
        button.disabled = false;
        if (check) check.disabled = false;
        id.disabled = false;
        secret.disabled = false;
        if (country) country.disabled = false;
      }
    }
  };

  const render = (): void => {
    if (overview) {
      overview.innerHTML = !linkOnly && device() !== "desktop" ? phoneOverview() : "";
    }
    body.innerHTML = linkOnly
      ? device() === "desktop" ? linkSection() : phoneLinkSection()
      : sectionsHtml(getState(), picked, !!nav);
    fillIcons(body);
    paintNavigation();
    paintLink();
    paintAccount();
    paintTidalAccount();
  };

  const linkValue = (): string =>
    body.querySelector<HTMLInputElement>("#import-link-url")?.value ?? "";

  const paintAuth = (): void => {
    const state = getState();
    const status = body.querySelector<HTMLElement>("[data-tidal-auth-status]");
    const dot = body.querySelector<HTMLElement>("[data-tidal-auth-dot]");
    const start = body.querySelector<HTMLButtonElement>('[data-import="tidal-auth-start"]');
    const signOut = body.querySelector<HTMLButtonElement>('[data-import="tidal-auth-sign-out"]');
    const check = body.querySelector<HTMLButtonElement>('[data-import="tidal-auth-check"]');
    const form = body.querySelector<HTMLElement>("[data-tidal-auth-form]");
    const url = body.querySelector<HTMLInputElement>("#tidal-auth-url");
    const finish = body.querySelector<HTMLButtonElement>('[data-import="tidal-auth-finish"]');
    const result = body.querySelector<HTMLElement>("[data-tidal-auth-result]");
    if (status) {
      status.textContent = state.tidalAuthChecking ? "Checking Tidal subscriber sign-in..."
        : state.tidalAuthError ? `Could not check Tidal subscriber sign-in: ${state.tidalAuthError}`
        : state.tidalAuth === null ? "Tidal subscriber sign-in has not been checked."
        : state.tidalAuth ? "Tidal subscriber signed in." : "Tidal subscriber not signed in.";
    }
    if (dot) {
      dot.className = `import-dot${state.tidalAuthChecking || state.tidalAuth === null ? "" : state.tidalAuth ? " is-ok" : " is-warn"}`;
    }
    if (start) {
      start.hidden = state.tidalAuth === true;
      start.disabled = authBusy;
      start.textContent = authUrl ? "Start again" : "Sign in to Tidal";
    }
    if (signOut) {
      signOut.hidden = state.tidalAuth !== true;
      signOut.disabled = authBusy;
    }
    if (check) check.disabled = authBusy || state.tidalAuthChecking;
    if (form) form.hidden = !authUrl || state.tidalAuth === true;
    if (url && url.value !== authUrl) url.value = authUrl;
    if (finish) finish.disabled = authBusy;
    if (result) result.textContent = authMessage;
  };

  const paintLink = (): void => {
    const state = getState();
    const link = linkValue();
    const service = serviceOf(link);
    const quality = body.querySelector<HTMLElement>("[data-tidal-quality]");
    if (quality) {
      quality.hidden = !link.trim() || service !== "tidal";
      const saved = state.settings.tidalQuality ?? "max";
      if (qualityPending === 0 && saved.startsWith("low")) {
        lowBitrate = saved === "low96" ? "96" : "320";
      }
      for (const option of ["low", "high", "max"]) {
        const radio = quality.querySelector<HTMLInputElement>(`input[value="${option}"]`);
        if (radio) {
          if (qualityPending === 0) radio.checked = option === (saved.startsWith("low") ? "low" : saved);
          radio.disabled = jobRunning(state.importing);
        }
      }
      const bitrate = quality.querySelector<HTMLButtonElement>("#tidal-quality-bitrate");
      if (bitrate) {
        const label = bitrate.querySelector<HTMLElement>(".selector-label");
        if (label) label.textContent = `${lowBitrate} kbps`;
        bitrate.disabled = jobRunning(state.importing);
      }
      if (quality.hidden || jobRunning(state.importing)) bitratePicker.close();
    }

    const status = body.querySelector<HTMLElement>("#import-link-state");
    if (status) {
      status.innerHTML =
        !link.trim() && !jobRunning(state.importing)
          ? `${statusHtml(state)}${tidalStatusHtml(state)}${state.importing ? progressHtml(state.importing) : ""}`
          : service === "spotify"
          ? spotifyStateHtml(state)
          : service === "tidal"
          ? tidalStateHtml(state)
          : device() === "android"
          ? state.importing ? progressHtml(state.importing) : ""
          : toolsStateHtml(state, service);
    }

    if (setupService) {
      const details = setupService === "spotify" ? state.spotify : state.tidal;
      const message = body.querySelector<HTMLElement>("[data-setup-status]");
      const path = body.querySelector<HTMLButtonElement>("[data-setup-path]");
      const redirect = body.querySelector<HTMLElement>("[data-setup-redirect]");
      const checking = setupService === "spotify" ? state.spotifyChecking : state.tidalChecking;
      if (message) message.textContent = checking ? "Checking the setup..."
        : setupService === "tidal" && details?.configured && details.accepted
          ? "Tidal developer credentials accepted. Catalogue or playlist access is not verified."
          : details?.message ?? "The setup has not been checked yet.";
      if (path) {
        const envPath = details?.envPath ?? "";
        path.textContent = envPath;
        path.dataset.revealPath = envPath;
        path.disabled = !envPath;
        path.hidden = !envPath;
        path.title = envPath;
      }
      if (redirect) redirect.textContent = state.spotify?.redirectUri || "http://127.0.0.1:45678";
    }

    const history = body.querySelector<HTMLElement>("#import-history")
      ?? overview?.querySelector<HTMLElement>("#import-history");
    if (history) {
      history.innerHTML = historyHtml(state);
    }

    const lyrics = body.querySelector<HTMLElement>("#import-lyrics-state");
    const transfer = body.querySelector<HTMLElement>("#import-transfer-state");
    const folder = body.querySelector<HTMLElement>("#import-folder-state");
    const loudness = body.querySelector<HTMLElement>("#import-loudness-state");
    if (folder) {
      folder.textContent = state.folderImport ?? state.localImportResult ?? "";
    }
    if (loudness) {
      loudness.textContent = state.analysing
        ? `Analysing song loudness: ${state.analysing.done} of ${state.analysing.total}.`
        : "";
    }
    if (transfer) {
      const download = device() === "android" ? state.downloadProgress : null;
      transfer.innerHTML = [state.transferProgress, download]
        .filter((progress): progress is ImportProgress => progress != null)
        .map(progressHtml)
        .join("");
    }
    if (lyrics) {
      lyrics.innerHTML = state.lyricsProgress ? progressHtml(state.lyricsProgress) : "";
    }

    const covers = body.querySelector<HTMLElement>("#import-covers-state");
    if (covers) {
      covers.innerHTML = state.coversProgress ? progressHtml(state.coversProgress) : "";
    }

    const genres = body.querySelector<HTMLElement>("#import-genres-state");
    if (genres) {
      genres.innerHTML = state.genresProgress ? progressHtml(state.genresProgress) : "";
    }
    paintAuth();
    paintAccountProgress();
  };

  /** Puts the log's path in the hint, once the backend has said where it is. */
  const paintLogPath = (): void => {
    const hint = body.querySelector<HTMLElement>("#import-log-hint")
      ?? overview?.querySelector<HTMLElement>("#import-log-hint");
    if (hint) {
      hint.innerHTML = logHint();
    }
  };

  void importLogPath().then((path) => {
    logPath = path;
    paintLogPath();
  });

  /** Puts the field back to the collection it is actually pointed at. */
  const revert = (input: HTMLInputElement): void => {
    const key = input.dataset.combo;
    if (key) {
      input.value = chosenCollection(getState(), key, picked)?.name ?? "";
    }
  };

  /** Takes the list down. `keepValue` leaves the field as it stands. */
  const closeCombo = (keepValue = false): void => {
    const open = combo;
    if (!open) {
      return;
    }
    open.picker.remove();
    open.input.classList.remove("is-open");
    combo = null;
    if (!keepValue) {
      revert(open.input);
    }
    releaseOverlay(closeCombo, "popup");
  };

  /** The collections that answer to what is typed, best first. */
  const proposalsFor = (query: string): Collection[] => {
    const state = getState();
    const collections = visibleCollections(state.collections, state.settings.showAutomaticCollections);
    return scoreItems(
      collections,
      query,
      state.settings.searchAlgorithm,
      collectionFields,
      collections,
    )
      .slice(0, PROPOSAL_LIMIT)
      .map((entry) => entry.item);
  };

  /** Marks the row the keyboard is on, and keeps it in view. */
  const paintActive = (): void => {
    const open = combo;
    if (!open) {
      return;
    }
    const rows = Array.from(open.picker.querySelectorAll<HTMLElement>(".slot-option"));
    rows.forEach((row, index) => {
      row.classList.toggle("is-highlighted", index === open.active);
    });
    rows[open.active]?.scrollIntoView({ block: "nearest" });
  };

  /** Repaints the list for what the field holds, then re-hangs it. */
  const paintCombo = (query: string): void => {
    const open = combo;
    if (!open) {
      return;
    }
    open.proposals = proposalsFor(query);
    open.active = open.proposals.length === 0 ? -1 : 0;
    open.picker.innerHTML = proposalsHtml(
      open.proposals,
      query,
      getState().settings.searchAlgorithm,
    );
    paintActive();
    placePicker(open.picker, open.input, windowFrame(), "above");
  };

  const openCombo = (input: HTMLInputElement, key: string, query = ""): void => {
    closeCombo();
    claimOverlay(closeCombo, "popup");
    const picker = document.createElement("div");
    picker.className = "slot-picker import-picker";
    // Kept from taking focus, so the click still lands on a proposal.
    picker.addEventListener("pointerdown", (event) => {
      if ((event.target as HTMLElement).closest(".slot-option")) {
        event.preventDefault();
      }
    });
    body.appendChild(picker);
    input.classList.add("is-open");
    combo = { key, input, picker, proposals: [], active: -1 };
    // Opened on the whole list; typing narrows it from there.
    paintCombo(query);
  };

  /** Points a fetch section at another collection, without a re-render. */
  const commit = (collection: Collection): void => {
    const open = combo;
    if (!open) {
      return;
    }
    picked.set(open.key, collection.id);
    if (open.key === "tools") {
      for (const key of ["lyrics", "covers", "genres"]) picked.set(key, collection.id);
    }
    open.input.value = collection.name;
    closeCombo(true);
  };

  /** Moves the highlight by `step`, wrapping around the list. */
  const stepCombo = (step: number): void => {
    const open = combo;
    if (!open || open.proposals.length === 0) {
      return;
    }
    open.active = (open.active + step + open.proposals.length) % open.proposals.length;
    paintActive();
  };

  const paintNavigation = (): void => {
    const localLabel = device() === "android" ? "This phone" : "Local";
    const labels: Record<ImportTab, string> = {
      local: localLabel, link: "Link", "spotify-account": "Spotify account", "tidal-account": "Tidal account",
      "spotify-setup": "Spotify setup", "tidal-setup": "Tidal setup", tools: "Tools",
    };
    const phone = device() !== "desktop";
    if (heading) heading.textContent = labels[selectedTab];
    if (title) title.textContent = phone && showingDetail && !linkOnly ? labels[selectedTab] : "Import";
    if (backButton) backButton.hidden = !phone || !showingDetail || linkOnly;
    dialog.classList.toggle("is-detail", phone && showingDetail);
    dialog.classList.toggle("is-link-only", linkOnly);
    if (nav) nav.hidden = linkOnly;
    if (nav) {
      nav.querySelectorAll<HTMLElement>("[data-import-local-label]").forEach((label) => {
        label.textContent = localLabel;
      });
      nav.querySelector<HTMLButtonElement>('[data-import-tab="local"]')?.setAttribute("aria-label", localLabel);
      nav.querySelectorAll<HTMLButtonElement>("[data-import-tab]").forEach((button) => {
        if (!phone && button.dataset.importTab === selectedTab) {
          button.setAttribute("aria-current", "page");
        } else {
          button.removeAttribute("aria-current");
        }
      });
    }
    for (const tab of IMPORT_TABS) {
      const panel = body.querySelector<HTMLElement>(`[data-import-panel="${tab}"]`);
      if (panel) panel.hidden = tab !== selectedTab;
    }
  };

  const prepareTab = (next: ImportTab): void => {
    if (next === "link" && getState().spotify === null && !getState().spotifyChecking) {
      void refreshSpotifyStatus();
    }
    if (next === "tidal-account" && getState().tidalAuth === true && !tidalAccount && !tidalAccountError) {
      void refreshTidalAccount();
    }
    if (next === "spotify-setup" || next === "tidal-setup") {
      const service = next === "spotify-setup" ? "spotify" : "tidal";
      if (setupService !== service) {
        setupRevision += 1;
        setupService = service;
        setupSaved = { clientId: "", clientSecret: "", countryCode: "" };
        renderSetup();
        void loadSetup(service, setupRevision);
        if (service === "spotify") void refreshSpotifyStatus();
        else void refreshTidalStatus();
      }
    }
  };

  const selectTab = (next: ImportTab): void => {
    if (linkOnly || (next === selectedTab && showingDetail)) return;
    closeCombo();
    bitratePicker.close();
    if (device() === "desktop" || showingDetail) {
      scrollPositions.set(selectedTab, body.scrollTop);
    } else if (nav) {
      navigationScrollTop = nav.scrollTop;
    }
    const direction = IMPORT_TABS.indexOf(next) > IMPORT_TABS.indexOf(selectedTab) ? 1 : -1;
    const entering = !showingDetail;
    selectedTab = next;
    showingDetail = true;
    paintNavigation();
    prepareTab(next);
    body.scrollTop = scrollPositions.get(next) ?? 0;
    const panel = body.querySelector<HTMLElement>(`[data-import-panel="${next}"]`);
    if (panel) animateNavigation(panel, entering ? 1 : direction, entering ? "horizontal" : "vertical");
    if (device() !== "desktop") backButton?.focus({ preventScroll: true });
  };

  const tabClick = (event: MouseEvent): void => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-import-tab]");
    const tab = button?.dataset.importTab as ImportTab | undefined;
    if (tab && IMPORT_TABS.includes(tab)) selectTab(tab);
  };
  nav?.addEventListener("click", tabClick);
  onHorizontalSwipe(dialog, (direction) => {
    if (direction === "right") backToCategories();
  }, () => device() !== "desktop" && showingDetail && dialog.open && !dialog.classList.contains("is-closed") && !linkOnly && !!nav);

  const open = (from?: HTMLElement, onlyLink = false): void => {
    // Already up: reopening would only replay the pop.
    if (dialog.open && !dialog.classList.contains("is-closed")) {
      return;
    }
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (claimOverlay(close, "modal") === "blocked") return;
    anchor = from ?? fallback;
    linkOnly = onlyLink;
    selectedTab = onlyLink ? "link" : fullTab;
    showingDetail = device() === "desktop" || onlyLink || !backButton || fullDetail;
    setupService = null;
    authUrl = "";
    authMessage = "";
    closeCombo(true);
    bitratePicker.close();
    playlistActions.spotify.account = undefined;
    playlistActions.tidal.account = undefined;
    render();
    // Start collapsed, then let the stylesheet play it in.
    dialog.classList.add("is-closed");
    if (!dialog.open) {
      dialog.showModal();
    }
    if (!onlyLink && (device() === "desktop" || !showingDetail) && nav) {
      nav.scrollTop = navigationScrollTop;
    }
    if (onlyLink || device() === "desktop" || showingDetail) {
      if (!onlyLink) prepareTab(selectedTab);
      body.scrollTop = onlyLink ? linkOnlyScrollTop : scrollPositions.get(selectedTab) ?? 0;
    }
    setOrigin();
    void dialog.offsetWidth;
    dialog.classList.remove("is-closed");
    if (onlyLink) prepareTab("link");
    void refreshTidalAuthStatus();
  };

  const close = (animate = true): boolean => {
    if (!dialog.open) {
      releaseOverlay(close, "modal");
      return true;
    }
    if (linkOnly) {
      linkOnlyScrollTop = body.scrollTop;
    } else {
      fullTab = selectedTab;
      fullDetail = showingDetail;
      if (device() === "desktop" || showingDetail) {
        scrollPositions.set(selectedTab, body.scrollTop);
      }
      if (nav && (device() === "desktop" || !showingDetail)) {
        navigationScrollTop = nav.scrollTop;
      }
    }
    closeCombo(true);
    bitratePicker.close();
    setupRevision += 1;
    authRevision += 1;
    if (accountConnecting) {
      accountRevision += 1;
      void cancelSpotifySignIn();
      accountConnecting = false;
      accountLoading = false;
    }
    authUrl = "";
    authMessage = "";
    setupService = null;
    setupSaved = { clientId: "", clientSecret: "", countryCode: "" };
    for (const service of ["spotify", "tidal"]) {
      const setup = body.querySelector<HTMLElement>(`#import-setup-${service}`);
      if (setup) setup.innerHTML = "";
    }
    if (!animate) {
      if (closeTimer !== null) {
        window.clearTimeout(closeTimer);
        closeTimer = null;
      }
      dialog.close();
      releaseOverlay(close, "modal");
      return true;
    }
    if (dialog.classList.contains("is-closed")) return true;
    setOrigin();
    dialog.classList.add("is-closed");
    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      dialog.close();
      releaseOverlay(close, "modal");
    }, DIALOG_MS);
    return true;
  };

  /** The panel when it fits, and the compact list when it does not. */
  const panel = createPanel({
    dialog,
    body,
    toggle: dropToggle,
    face: fallback,
    show: open,
    hide: close,
    fits: () => device() === "linuxPhone" || (device() === "android" && dialog.open) || dialogFits(dialog, body),
    render: () => {
      dropList.innerHTML = dropRowsHtml(getState());
      fillIcons(dropList);
    },
  });

  openPanel = (from) => {
    if (from && device() !== "desktop" && from.closest("#sheet")) {
      open(from);
    } else {
      panel.toggle(from);
    }
  };
  closeButton.addEventListener("click", () => close());
  backButton?.addEventListener("click", backToCategories);

  const askWithoutClosing = <T>(ask: () => Promise<T>): Promise<T> =>
    withOverlayOpen(dialog, close, ask, "modal");

  const recheckPlaylistActions = (): void => {
    checkPlaylistActions("spotify", true);
    checkPlaylistActions("tidal", true);
    paintAccount();
    paintTidalAccount();
  };

  const refreshPlaylist = async (service: "spotify" | "tidal", id: string): Promise<void> => {
    if (playlistActionBusy) return;
    playlistActionBusy = true;
    refreshingPlaylist = { service, id };
    paintAccountProgress();
    try {
      const plan = await planPlaylistRefresh(service, id, service === "spotify" && id === LIKED_SONGS_ID ? spotifyAccount?.id : undefined);
      if (!plan) return;
      const changed = plan.added.length > 0 || plan.removed.length > 0 || plan.reordered || plan.waiting > 0;
      if (!changed && !plan.legacyMatch) {
        setNotice(`"${plan.playlistName}" is already up to date.`);
        return;
      }
      const summary = (songs: string[], action: string): string => songs.length
        ? `${songs.length} ${songs.length === 1 ? "song" : "songs"} to ${action}: ${songs.slice(0, 3).join(", ")}${songs.length > 3 ? ", ..." : ""}.`
        : "";
      const message = [
        plan.legacyMatch ? `Use the existing Wave playlist "${plan.playlistName}" for this ${service === "spotify" ? "Spotify" : "Tidal"} playlist?` : `Update "${plan.playlistName}"?`,
        summary(plan.added, "add"),
        summary(plan.removed, "remove"),
        plan.reordered ? "The song order will be updated." : "",
        plan.waiting ? `${plan.waiting} waiting ${plan.waiting === 1 ? "song" : "songs"} will be retried.` : "",
        plan.removed.length ? "Removed songs stay in your library." : "",
        !changed ? "There are no song changes." : "",
      ].filter(Boolean).join(" ");
      const confirmed = await askWithoutClosing(() => confirmDialog({
        title: "Refresh playlist",
        message,
        confirmLabel: changed ? "Update playlist" : "Link playlist",
      }));
      if (confirmed) await applyPlaylistRefresh(plan.token);
    } finally {
      playlistActionBusy = false;
      refreshingPlaylist = null;
      recheckPlaylistActions();
      paintAccountProgress();
    }
  };

  const downloadAccountPlaylist = async (service: "spotify" | "tidal", id: string): Promise<void> => {
    if (playlistActionBusy) return;
    playlistActionBusy = true;
    paintAccountProgress();
    try {
      const url = service === "tidal" ? `tidal:account-playlist:${id}`
        : id === LIKED_SONGS_ID ? "spotify:collection:tracks" : `https://open.spotify.com/playlist/${id}`;
      await startLinkImport(url);
    } finally {
      playlistActionBusy = false;
      recheckPlaylistActions();
      paintAccountProgress();
    }
  };

  const runTidalAuth = async (action: "start" | "finish" | "sign-out"): Promise<void> => {
    if (authBusy) return;
    const redirect = body.querySelector<HTMLInputElement>("#tidal-auth-redirect");
    if (action === "finish" && !redirect?.value.trim()) {
      authMessage = "Paste the final redirect URL from your browser.";
      paintAuth();
      return;
    }
    const revision = authRevision;
    authBusy = true;
    authMessage = "";
    paintAuth();
    try {
      if (action === "start") {
        const url = await startTidalAuth();
        if (authRevision !== revision) return;
        authUrl = url;
        paintAuth();
        try {
          await openUrl(url);
        } catch {
          authMessage = "The browser could not be opened. Copy the authorisation URL below into your browser.";
        }
      } else if (action === "finish") {
        const signedIn = await finishTidalAuth(redirect!.value.trim());
        if (authRevision !== revision) return;
        if (signedIn) {
          authUrl = "";
          redirect!.value = "";
          authMessage = "Tidal subscriber sign-in complete.";
        } else {
          authUrl = "";
          redirect!.value = "";
          authMessage = "Tidal sign-in was not completed. Start sign-in again.";
        }
      } else {
        tidalAccountRevision += 1;
        tidalAccountLoading = false;
        await signOutTidal();
        if (authRevision !== revision) return;
        tidalAccount = null;
        tidalAccountError = "";
        authUrl = "";
        authMessage = "Signed out of Tidal.";
      }
    } catch (error) {
      if (authRevision === revision) {
        authMessage = error instanceof Error ? error.message : String(error);
        if (action === "finish") {
          authUrl = "";
          redirect!.value = "";
          authMessage += " Start sign-in again.";
        }
      }
    } finally {
      authBusy = false;
      paintAuth();
      paintTidalAccount();
      if (action === "finish" && getState().tidalAuth === true && !tidalAccount) void refreshTidalAccount();
    }
  };

  body.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;

    const actionButton = target.closest<HTMLButtonElement>("[data-playlist-action]");
    const service = actionButton?.dataset.playlistAction;
    const id = actionButton?.dataset.playlistId;
    const account = service === "spotify" ? spotifyAccount : service === "tidal" ? tidalAccount : null;
    if (actionButton && !actionButton.disabled && id && (service === "spotify" || service === "tidal")
      && (account?.playlists.some((playlist) => playlist.id === id) || (service === "spotify" && !!account && id === LIKED_SONGS_ID))) {
      const action = playlistActions[service].values.get(id);
      if (action === "refresh") void refreshPlaylist(service, id);
      else if (action === "download") void downloadAccountPlaylist(service, id);
      return;
    }

    const bitrate = target.closest<HTMLButtonElement>("#tidal-quality-bitrate");
    if (bitrate && !bitrate.disabled) {
      bitrateScrollTop = body.scrollTop;
      bitratePicker.open(bitrate, lowBitrate, [
        { value: "320", label: "320 kbps" },
        { value: "96", label: "96 kbps" },
      ], (value) => {
        lowBitrate = value === "96" ? "96" : "320";
        if (body.querySelector<HTMLInputElement>('input[name="tidal-quality"][value="low"]')?.checked) {
          saveTidalQuality();
        }
        paintLink();
      });
      return;
    }

    // A second click on a selector that was dismissed puts its list back up.
    const field = target.closest<HTMLInputElement>("[data-combo]");
    if (field && field.dataset.combo && combo?.input !== field) {
      field.select();
      openCombo(field, field.dataset.combo);
      return;
    }

    const option = target.closest<HTMLElement>("[data-picker-set]");
    if (option?.dataset.pickerSet) {
      const collection = collectionById(option.dataset.pickerSet);
      if (collection) {
        commit(collection);
      }
      return;
    }

    const action = target.closest<HTMLElement>("[data-import]");
    if (action?.dataset.import) {
      runImportAction(action.dataset.import);
      return;
    }

    // The rest are placeholders until their logic lands, so they only say so.
    const soon = target.closest<HTMLElement>("[data-soon]");
    if (soon) {
      setNotice(soon.dataset.soon ?? null);
    }
  });

  const runImportAction = (action: string): void => {
    switch (action) {
      case "folder":
        void importFolder(() => askWithoutClosing(() => choiceDialog({
          title: "Import this folder",
          message: "Add only the songs to your library, or also create a playlist from this folder? Songs that share a title but differ by artist or album stay separate tracks, and songs whose audio the library already has are skipped.",
          confirmLabel: "As a playlist",
          cancelLabel: "Songs only",
        })));
        return;
      case "files":
        void importPickedFiles();
        return;
      case "phone":
        void importPhoneMusic();
        return;
      case "phone-folder":
        void importPhoneFolder();
        return;
      case "fix":
        close();
        void fixTagsAndCovers();
        return;
      case "wavelist":
        void importWaveList(() => askWithoutClosing(() => choiceDialog({
          title: "Import this Wave playlist",
          message: "Add the songs to your library, or also create a playlist? Existing songs are reused, but included edited audio is kept as a separate recording when necessary.",
          confirmLabel: "As a playlist",
          cancelLabel: "Songs only",
        })));
        return;
      case "link-panel":
        open(fallback, true);
        return;
      case "all-imports":
        open(fallback);
        return;
      case "link": {
        const field = body.querySelector<HTMLInputElement>("#import-link-url");
        if (field) {
          void startLinkImport(field.value);
        }
        return;
      }
      case "spotify-account-connect":
        if (!accountLoading) void refreshAccount(true);
        return;
      case "spotify-account-refresh":
        if (!accountLoading) void refreshAccount();
        return;
      case "tidal-account-refresh":
        void refreshTidalAccount();
        return;
      case "spotify-account-cancel":
        accountRevision += 1;
        accountLoading = false;
        accountConnecting = false;
        void cancelSpotifySignIn();
        paintAccount();
        return;
      case "spotify-account-sign-out": {
        if (accountSigningOut) return;
        const revision = ++accountRevision;
        accountLoading = true;
        accountConnecting = false;
        accountSigningOut = true;
        accountError = "";
        paintAccount();
        void signOutSpotify().then(() => {
          if (revision === accountRevision) {
            spotifyAccount = null;
            accountError = "";
          }
        }).catch((error: unknown) => {
          if (revision === accountRevision) accountError = error instanceof Error ? error.message : String(error);
        }).finally(() => {
          if (revision === accountRevision) {
            accountLoading = false;
            accountSigningOut = false;
            paintAccount();
          }
        });
        return;
      }
      case "setup-spotify":
      case "setup-tidal":
        selectTab(action === "setup-spotify" ? "spotify-setup" : "tidal-setup");
        return;
      case "save-setup":
        void saveSetup();
        return;
      case "tidal-auth-start":
        void runTidalAuth("start");
        return;
      case "tidal-auth-finish":
        void runTidalAuth("finish");
        return;
      case "tidal-auth-sign-out":
        void runTidalAuth("sign-out");
        return;
      case "tidal-auth-check":
        void refreshTidalAuthStatus();
        return;
      case "toggle-secret": {
        const secret = body.querySelector<HTMLInputElement>("#import-client-secret");
        const button = body.querySelector<HTMLButtonElement>('[data-import="toggle-secret"]');
        if (secret && button) {
          const visible = secret.type === "password";
          secret.type = visible ? "text" : "password";
          button.title = visible ? "Hide client secret" : "Show client secret";
          button.setAttribute("aria-pressed", String(visible));
        }
        return;
      }
      case "dashboard":
        if (setupService) {
          void openUrl(`https://developer.${setupService}.com/dashboard`).catch(() => {
            setNotice("The developer dashboard could not be opened.");
          });
        }
        return;
      case "recheck-setup": {
        const id = body.querySelector<HTMLInputElement>("#import-client-id");
        const secret = body.querySelector<HTMLInputElement>("#import-client-secret");
        const country = body.querySelector<HTMLInputElement>("#import-country-code");
        const check = body.querySelector<HTMLButtonElement>('[data-import="recheck-setup"]');
        if (check?.disabled) return;
        if (id && secret && (
          id.value.trim() !== setupSaved.clientId.trim() ||
          secret.value.trim() !== setupSaved.clientSecret.trim() ||
          (country?.value.trim() ?? "") !== setupSaved.countryCode.trim()
        )) {
          void saveSetup();
          return;
        }
        const result = body.querySelector<HTMLElement>("[data-setup-result]");
        if (result) result.textContent = "";
        if (setupService === "spotify") void refreshSpotifyStatus();
        if (setupService === "tidal") void refreshTidalStatus();
        return;
      }
      case "config":
        void openSpotifyConfig();
        return;
      case "log":
        void openImportLog();
        return;
      case "recheck": {
        const service = serviceOf(linkValue());
        if (service === "spotify") {
          void refreshSpotifyStatus();
        } else if (service === "deezer") {
          void refreshDeezerStatus();
        } else if (service === "tidal") {
          void refreshTidalStatus();
        } else {
          void refreshYoutubeStatus();
        }
        return;
      }
      case "lyrics":
      case "covers":
      case "genres": {
        const collection = chosenCollection(getState(), action, picked);
        if (collection) {
          void runFetch(action, collection.id);
        }
        return;
      }
      default:
        return;
    }
  };

  overview?.addEventListener("click", (event) => {
    const action = (event.target as HTMLElement).closest<HTMLElement>("[data-import]")?.dataset.import;
    if (action) runImportAction(action);
  });

  /** The compact list runs the same actions as the panel, one row each. */
  dropList.addEventListener("click", (event) => {
    const action = (event.target as HTMLElement).closest<HTMLElement>("[data-import]")?.dataset
      .import;
    if (!action) {
      return;
    }
    panel.dismiss();
    if (["folder", "files", "phone", "phone-folder", "wavelist"].includes(action)) {
      open(fallback);
    }
    runImportAction(action);
  });

  /**
   * Reads the link before anything is fetched, so the songs the library already
   * has can be asked about rather than quietly downloaded a second time.
   */
  const startLinkImport = async (url: string): Promise<void> => {
    if (serviceOf(url) === "tidal") {
      while (true) {
        const saving = qualitySave;
        const saved = await saving;
        if (saving !== qualitySave) continue;
        if (!saved) {
          qualitySave = Promise.resolve(true);
          return;
        }
        break;
      }
    }
    const plan = await planLink(url);
    if (!plan) {
      return;
    }

    let downloadDuplicates = false;
    if (plan.duplicates > 0) {
      downloadDuplicates = await askWithoutClosing(() => confirmDialog({
        title: "Already in your library",
        message: duplicateMessage(plan),
        confirmLabel: "Download again",
        cancelLabel: "No",
      }));
    }

    await importLink(url, downloadDuplicates);
  };

  const saveTidalQuality = (): void => {
    const selected = body.querySelector<HTMLInputElement>('input[name="tidal-quality"]:checked')?.value;
    const value: TidalQuality = selected === "low" ? lowBitrate === "96" ? "low96" : "low320"
      : selected === "high" ? "high" : "max";
    qualityPending += 1;
    qualitySave = updateSettings({ tidalQuality: value }).finally(() => {
      qualityPending -= 1;
      paintLink();
    });
  };

  body.addEventListener("change", (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.name === "tidal-quality") saveTidalQuality();
  });

  body.addEventListener("focusin", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || !input.dataset.combo) {
      return;
    }
    input.select();
    openCombo(input, input.dataset.combo);
  });

  body.addEventListener("input", (event) => {
    const input = event.target;
    if (input instanceof HTMLInputElement && input.id === "import-link-url") {
      paintLink();
      return;
    }
    if (!(input instanceof HTMLInputElement) || !input.dataset.combo) {
      return;
    }
    if (combo?.input !== input) {
      openCombo(input, input.dataset.combo, input.value);
      return;
    }
    paintCombo(input.value);
  });

  body.addEventListener("focusout", (event) => {
    if (document.documentElement.classList.contains("is-mini-player")) return;
    const input = event.target;
    if (input instanceof HTMLInputElement && input.dataset.combo) {
      closeCombo();
    }
  });

  body.addEventListener("keydown", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement)) {
      return;
    }

    // Enter in the link field is the same as pressing its button.
    if (input.id === "import-link-url") {
      if (event.key === "Enter") {
        event.preventDefault();
        runImportAction("link");
      }
      return;
    }

    if (input.id === "tidal-auth-redirect" && event.key === "Enter") {
      event.preventDefault();
      runImportAction("tidal-auth-finish");
      return;
    }

    if (combo?.input !== input) {
      return;
    }

    switch (event.key) {
      case "Tab":
      case "ArrowDown":
      case "ArrowUp": {
        event.preventDefault();
        stepCombo(event.key === "ArrowUp" || event.shiftKey ? -1 : 1);
        return;
      }
      case "Enter": {
        event.preventDefault();
        const chosen = combo.proposals[combo.active];
        if (chosen) {
          commit(chosen);
        }
        return;
      }
      default:
        return;
    }
  });

  listenForBackdropPress(dialog, () => {
    if (device() === "desktop") {
      close();
    }
  });

  // Escape closes natively; intercept it so the same animation plays.
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (bitratePicker.owner) {
      bitratePicker.close();
      return;
    }
    if (combo !== null) {
      closeCombo();
      return;
    }
    if (device() !== "desktop" && showingDetail && !linkOnly) {
      backToCategories();
      return;
    }
    close();
  });

  body.addEventListener("scroll", () => {
    if (document.documentElement.classList.contains("is-mini-player")) return;
    closeCombo();
    if (body.scrollTop !== bitrateScrollTop) bitratePicker.close();
  });
  window.addEventListener("resize", () => {
    if (!document.documentElement.classList.contains("is-mini-player")) closeCombo();
  });

  void loadCachedSpotifyAccount().then((account) => {
    if (accountRevision === 0) {
      spotifyAccount = account;
      paintAccount();
    }
  }).catch((error: unknown) => {
    if (accountRevision === 0) {
      accountError = `Could not load saved Spotify playlists: ${error instanceof Error ? error.message : String(error)}`;
      paintAccount();
    }
  });

  // A status check, a progress update or a finished import all land here.
  subscribe(() => {
    if (getState().tidalAuth !== true && (tidalAccount || tidalAccountLoading || tidalAccountError)) {
      tidalAccountRevision += 1;
      tidalAccount = null;
      tidalAccountLoading = false;
      tidalAccountError = "";
    }
    if (dialog.open && !dialog.classList.contains("is-closed")) {
      paintLink();
      paintAccount();
      paintTidalAccount();
      if (selectedTab === "tidal-account" && getState().tidalAuth === true && !tidalAccount && !tidalAccountError) {
        void refreshTidalAccount();
      }
    }
  });
}

function sectionsHtml(state: AppState, picked: Map<string, string>, navigable: boolean): string {
  const spotifyAccount = spotifyAccountSection();
  const tidalAccount = tidalAccountSection();
  const spotifySetup = section("Spotify setup", `<div id="import-setup-spotify"></div>`);
  const tidalSetup = section("Tidal setup", `<div id="import-setup-tidal"></div>`);
  if (navigable && device() !== "desktop") {
    return [
      importPanel("local", phoneLocalSection()),
      importPanel("link", phoneLinkSection()),
      importPanel("spotify-account", spotifyAccount),
      importPanel("tidal-account", tidalAccount),
      importPanel("spotify-setup", spotifySetup),
      importPanel("tidal-setup", tidalSetup),
      importPanel("tools", phoneToolsSection(state, picked)),
    ].join("");
  }
  const local = `${localSection()}${historySection()}`;
  const link = linkSection();
  const tools = FETCH_SECTIONS.map((spec) => fetchSection(spec, state, picked)).join("");
  if (!navigable) return `${local}${link}${spotifyAccount}${tidalAccount}${spotifySetup}${tidalSetup}${tools}`;
  return [
    importPanel("local", local),
    importPanel("link", link),
    importPanel("spotify-account", spotifyAccount),
    importPanel("tidal-account", tidalAccount),
    importPanel("spotify-setup", spotifySetup),
    importPanel("tidal-setup", tidalSetup),
    importPanel("tools", tools),
  ].join("");
}

function importPanel(tab: ImportTab, content: string): string {
  return `<div class="import-panel" id="import-panel-${tab}" data-import-panel="${tab}"${tab === "local" ? "" : " hidden"}>${content}</div>`;
}

function importRow(action: string, icon: IconName, label: string, hint: string): string {
  return `<button class="import-row" type="button" data-import="${action}">
    <span class="btn-icon import-row-icon" data-icon="${icon}"></span>
    <span class="import-row-text"><span class="import-row-label">${escapeHtml(label)}</span><span class="import-row-hint">${escapeHtml(hint)}</span></span>
    <span class="settings-category-chevron" aria-hidden="true"></span>
  </button>`;
}

function phoneOverview(): string {
  const android = device() === "android";
  return section("About permissions and playlists", `
    <p class="import-hint">${android
      ? "Keep the audio accessible and grant Wave permission to read it. Wave playlists match songs in your library and search YouTube for missing audio."
      : "Keep the audio accessible. Editing tags can change the original. Wave playlists match songs in your library and search YouTube for missing audio."}</p>`)
    + historySection(true);
}

function phoneLocalSection(): string {
  const android = device() === "android";
  return section(android ? "Add music" : "Add local music", `
    <div class="import-group">
      ${importRow("files", "import", "Import files", "Pick songs from storage")}
      ${importRow(android ? "phone-folder" : "folder", "folder", "Import folder", "Add a whole folder at once")}
      ${android ? importRow("phone", "library", "Scan this phone", "Find music automatically") : ""}
      ${importRow("wavelist", "library", "Import Wave playlist", "Open a .wavelist file")}
    </div>
    <p class="import-hint">Your original audio stays where it is.</p>
    <div id="import-folder-state" class="import-hint" aria-live="polite"></div>
    <div id="import-loudness-state" class="import-hint" aria-live="polite"></div>
    <div id="import-transfer-state" aria-live="polite"></div>`);
}

function phoneLinkSection(): string {
  const android = device() === "android";
  const services = android ? "Spotify, Tidal or YouTube" : "Spotify, Deezer, Tidal or YouTube";
  return section("Import from a link", `
    <div class="import-link-form">
      <input class="import-input" id="import-link-url" type="text" placeholder="Paste a ${services} link" aria-label="${services} link" spellcheck="false" autocomplete="off" />
      ${tidalQualityHtml()}
      <button class="pill import-primary" type="button" data-import="link">Import from link</button>
    </div>
    <div id="import-link-state"></div>
    <details class="import-more"><summary>How link imports work</summary>
      <p class="import-hint">${android ? "Spotify provides" : "Spotify and Deezer provide"} track information; Wave searches YouTube for matching audio. Tidal links use subscriber audio and require developer credentials for metadata. Lossless availability depends on subscriber access. YouTube links download the specified videos directly; mixes import up to 50 videos.</p>
    </details>`);
}

function phoneToolsSection(state: AppState, picked: Map<string, string>): string {
  const chosen = chosenCollection(state, "tools", picked);
  return section("Apply to", `
    <input class="import-combo" type="text" value="${escapeHtml(chosen?.name ?? "")}" data-combo="tools" placeholder="Collection name" aria-label="Collection for missing data" autocomplete="off" spellcheck="false" />
    <h3 class="import-title">Fetch missing data</h3>
    <div class="import-group">
      ${importRow("lyrics", "lyrics", "Fetch lyrics", "Timed lyrics are saved beside songs")}
      ${importRow("covers", "covers", "Fetch covers", "Only for songs without cover art")}
      ${importRow("genres", "library", "Fetch genres", "Written into editable audio files")}
    </div>
    <div id="import-lyrics-state"></div>
    <div id="import-covers-state"></div>
    <div id="import-genres-state"></div>
    ${device() === "android" ? `<h3 class="import-title">Whole library</h3><div class="import-group">
      ${importRow("fix", "settings", "Fix tags and covers", "Repair missing or broken metadata")}
    </div>` : ""}`);
}

function localSection(): string {
  if (device() === "android") {
    return section(
      "Import from this phone",
      `<p class="import-hint">Pick audio files or a folder, or scan the phone's music. The original audio stays where it is; keep it accessible and grant Wave permission to read it. Wave playlists match songs in your library and search YouTube for missing audio.</p>
      <div class="import-actions">
        <button class="pill" type="button" data-import="files">Import files</button>
        <button class="pill" type="button" data-import="phone-folder">Import folder</button>
        <button class="pill" type="button" data-import="wavelist">Import Wave playlist</button>
        <button class="pill" type="button" data-import="phone">Scan my phone's music</button>
        <button class="pill" type="button" data-import="fix">Fix tags and covers</button>
      </div>
      <div id="import-folder-state" class="import-hint" aria-live="polite"></div>
      <div id="import-loudness-state" class="import-hint" aria-live="polite"></div>
      <div id="import-transfer-state" aria-live="polite"></div>`,
    );
  }

  const tools = device() === "linuxPhone"
    ? "Playlist downloads use the installed yt-dlp, FFmpeg and Deno."
    : "Playlist downloads use the yt-dlp, FFmpeg and Deno that ship with Wave.";
  return section(
    "Local import",
    `<p class="import-hint">Bring in music files or a folder, or import a Wave playlist to search YouTube for missing songs. Local audio stays where it is; moving or deleting it makes the song unavailable. Editing tags can change the original. ${tools}</p>
    <div class="import-actions">
      <button class="pill" type="button" data-import="folder">Import folder</button>
      <button class="pill" type="button" data-import="files">Import files</button>
      <button class="pill" type="button" data-import="wavelist">Import Wave playlist</button>
    </div>
    <div id="import-folder-state" class="import-hint" aria-live="polite"></div>
    <div id="import-loudness-state" class="import-hint" aria-live="polite"></div>
    <div id="import-transfer-state" aria-live="polite"></div>`,
  );
}

function linkSection(): string {
  const android = device() === "android";
  const hint = android
    ? "Paste a Spotify, Tidal or YouTube link."
    : "Paste a Spotify, Deezer, Tidal or YouTube link: a track, playlist, YouTube mix, or Deezer or Tidal album.";
  const placeholder = "https://open.spotify.com/... or https://www.youtube.com/...";
  const label = android ? "Spotify, Tidal or YouTube link" : "Spotify, Deezer, Tidal or YouTube link";
  return section(
    "Import from a link",
    `<p class="import-hint">${hint} ${android ? "Spotify provides" : "Spotify and Deezer provide"} track information; Wave searches YouTube for matching audio. Public Spotify links need no sign-in or developer credentials. Tidal links use Tidal subscriber audio and require developer credentials for metadata. YouTube links download the specified videos directly. YouTube mixes import up to 50 videos and may differ from YouTube.</p>
    <p class="import-hint">For Tidal imports, lossless availability depends on subscriber access. Songs reused from your library can remain lossy.</p>
    <div class="import-field">
      <input
        class="import-input"
        id="import-link-url"
        type="text"
        placeholder="${placeholder}"
        aria-label="${label}"
        spellcheck="false"
        autocomplete="off"
      />
      <button
        class="pill icon-only"
        type="button"
        data-import="link"
        aria-label="Import from the link"
      >
        <span class="btn-icon" data-icon="download"></span>
      </button>
    </div>
    ${tidalQualityHtml()}
    <div id="import-link-state"></div>`,
  );
}

function tidalQualityHtml(): string {
  return `<fieldset class="import-quality" data-tidal-quality hidden>
    <legend>Tidal audio quality</legend>
    <div class="import-quality-options">
      <div class="import-quality-row">
        <label><input type="radio" name="tidal-quality" value="low" /><span><strong>Low</strong><small>AAC, smaller files</small></span></label>
        <button class="selector-trigger import-bitrate" id="tidal-quality-bitrate" type="button" role="combobox"
          aria-label="Low quality bitrate" aria-haspopup="listbox" aria-expanded="false">
          <span class="selector-label">320 kbps</span><span class="sort-chevron" aria-hidden="true"></span>
        </button>
      </div>
      <div class="import-quality-row">
        <label><input type="radio" name="tidal-quality" value="high" /><span><strong>High</strong><small>16-bit, 44.1 kHz</small></span></label>
      </div>
      <div class="import-quality-row">
        <label><input type="radio" name="tidal-quality" value="max" checked /><span><strong>Max</strong><small>Up to 24-bit, 192 kHz</small></span></label>
      </div>
    </div>
    <p class="import-hint">Tidal may provide lower quality when unavailable. This limit also applies to retries and Wave playlists; existing library songs are reused unchanged.</p>
  </fieldset>`;
}

function tidalAuthHtml(): string {
  return `<div class="import-setup import-auth">
      <p class="import-hint">Sign in to browse and download your Tidal playlists. This sign-in also provides audio for Tidal imports and retries.</p>
      <div class="import-status" role="status">
        <span class="import-dot" data-tidal-auth-dot aria-hidden="true"></span>
        <span class="import-status-text" data-tidal-auth-status></span>
      </div>
      <div class="import-actions import-setup-actions">
        <button class="pill" type="button" data-import="tidal-auth-start">Sign in to Tidal</button>
        <button class="pill" type="button" data-import="tidal-auth-sign-out" hidden>Sign out</button>
        <button class="pill" type="button" data-import="tidal-auth-check">Check sign-in</button>
      </div>
      <div data-tidal-auth-form hidden>
        <p class="import-hint">Sign in and authorise in your browser. Copy the final redirect URL from its address bar, even if the page does not load, and paste it below.</p>
        <div class="import-credentials">
          <label>Authorisation URL (copy if the browser did not open)<input class="import-input" id="tidal-auth-url" type="text" readonly spellcheck="false" /></label>
          <label>Final redirect URL<input class="import-input" id="tidal-auth-redirect" type="text" autocomplete="off" spellcheck="false" /></label>
        </div>
        <button class="pill" type="button" data-import="tidal-auth-finish">Complete sign-in</button>
      </div>
      <p class="import-hint" data-tidal-auth-result aria-live="polite"></p>
    </div>`;
}

/** The status line, the setup steps, and whatever the import is doing. */
function spotifyStateHtml(state: AppState): string {
  const progress = state.importing;
  const running = jobRunning(progress);

  return `${running ? "" : statusHtml(state)}${progress ? progressHtml(progress) : ""}`;
}

function statusHtml(state: AppState): string {
  const status = state.spotify;
  const ready = device() === "android" || !!(status?.ytDlp && status.ffmpeg && status.deno);
  const message = state.spotifyChecking
    ? "Checking download tools..."
    : device() === "android" || ready ? "Public Spotify links do not require sign-in or developer credentials."
      : !status ? "Download tools have not been checked yet."
      : !status.ytDlp ? "yt-dlp was not found. Install it or set YTDLP_PATH."
      : !status.ffmpeg ? "FFmpeg was not found. Install it or set FFMPEG_PATH."
      : "Deno was not found. Install it or set DENO_PATH.";
  const dot = state.spotifyChecking || status === null ? "" : ready ? " is-ok" : " is-warn";
  return `
    <div class="import-status">
      <span class="import-dot${dot}" aria-hidden="true"></span>
      <span class="import-status-text">${escapeHtml(serviceMessage("Spotify", message))}</span>
    </div>`;
}

function setupHtml(service: "spotify" | "tidal"): string {
  const spotify = service === "spotify";
  const android = device() === "android";
  const name = spotify ? "Spotify" : "Tidal";
  const prefix = spotify ? "SPOTIFY" : "TIDAL";
  return `
    <div class="import-setup">
      <p class="import-hint">${spotify ? "Spotify links and account playlists do not require developer credentials. These fields are kept for older Spotify developer setups." : `${name} links require your own developer app for metadata. Tidal subscriber sign-in for audio is separate.`}</p>
      <ol class="import-steps">
        <li>Create an app at <code class="import-uri">developer.${service}.com/dashboard</code>.</li>
        ${spotify ? `<li>Add this to that app's Redirect URIs, exactly as written:
          <code class="import-uri" data-setup-redirect>http://127.0.0.1:45678</code>
        </li>` : `<li>Make sure the app has access to Tidal's catalogue and playlist API.</li>`}
        <li>Enter the app's Client ID and Client Secret below.</li>
      </ol>
      <div class="import-credentials">
        <label>Client ID<input class="import-input" id="import-client-id" type="text" autocomplete="off" spellcheck="false" /></label>
        <div class="import-credential">
          <label for="import-client-secret">Client Secret</label>
          <div class="import-secret-field">
            <input class="import-input" id="import-client-secret" type="password" autocomplete="new-password" spellcheck="false" />
            <button class="import-secret-toggle" type="button" data-import="toggle-secret" aria-label="Show client secret" aria-controls="import-client-secret" aria-pressed="false" title="Show client secret">${iconMarkup("eye")}</button>
          </div>
        </div>
        ${spotify ? "" : `<label>Country code (optional)<input class="import-input" id="import-country-code" type="text" maxlength="2" placeholder="Keep current, or US by default" autocomplete="off" spellcheck="false" /></label>`}
      </div>
      <div class="import-actions">
        <button class="pill" type="button" data-import="dashboard">Open developer dashboard</button>
        <button class="pill" type="button" data-import="save-setup">Save and check</button>
        <button class="pill" type="button" data-import="recheck-setup">Check again</button>
      </div>
      <p class="import-hint" data-setup-result aria-live="polite"></p>
      <p class="import-hint" data-setup-status aria-live="polite"></p>
      <p class="import-hint">Credentials are saved in the local config .env as plain text.</p>
      ${android ? "" : `<p class="import-hint">Alternatively, add ${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET to the config .env${spotify ? "" : "; TIDAL_COUNTRY_CODE is optional"}.</p>
      <button class="import-path path-link" type="button" data-setup-path hidden disabled></button>
      <div class="import-actions"><button class="pill" type="button" data-import="config">Open the config folder</button></div>`}
    </div>`;
}

/** The status line for a link that needs the tools and nothing else. */
function toolsStateHtml(state: AppState, service: "deezer" | "youtube"): string {
  const progress = state.importing;
  const body = jobRunning(progress) ? "" : toolsStatusHtml(state, service);

  return `${body}${progress ? progressHtml(progress) : ""}`;
}

function toolsStatusHtml(state: AppState, service: "deezer" | "youtube"): string {
  const status = service === "youtube" ? state.youtube : state.deezer;
  const ready = status?.ytDlp === true && status.ffmpeg && status.deno;
  const name = service === "youtube" ? "YouTube" : "Deezer";

  const message = status
    ? status.message
    : (service === "youtube" ? state.youtubeChecking : state.deezerChecking)
      ? `Checking the ${name} setup...`
      : `${name} has not been checked yet.`;
  const dot = status === null ? "" : ready ? " is-ok" : " is-warn";

  return `
    <div class="import-status">
      <span class="import-dot${dot}" aria-hidden="true"></span>
      <span class="import-status-text">${escapeHtml(message)}</span>
      <button class="pill" type="button" data-import="recheck">Check again</button>
    </div>
    <div class="import-actions">
      <button class="pill" type="button" data-import="config">Open the config folder</button>
    </div>
    <p class="import-hint">${downloadHint(status)}</p>`;
}

/** Says which downloader was found, so its location is never a mystery. */
function downloadHint(
  status: {
    ytDlp: boolean;
    ytDlpSource: string;
    ffmpeg: boolean;
    deno: boolean;
    denoSource: string;
  } | null,
): string {
  const ytDlp = status?.ytDlp
    ? `yt-dlp found: ${toolLocation(status.ytDlpSource, "yt_dlp")}`
    : "yt-dlp not found. Install it, or set YTDLP_PATH.";
  const ffmpeg = status?.ffmpeg
    ? "ffmpeg found."
    : "ffmpeg not found. Install it, or set FFMPEG_PATH.";
  const deno = status?.deno
    ? `Deno found: ${toolLocation(status.denoSource)}`
    : "Deno not found. YouTube needs it, so install it or set DENO_PATH.";
  return `${ytDlp} ${ffmpeg} ${escapeHtml(deno)}`;
}

function toolLocation(source: string, moduleSuffix?: string): string {
  const path = moduleSuffix && source.endsWith(` -m ${moduleSuffix}`)
    ? source.slice(0, -(moduleSuffix.length + 4))
    : source;
  if (!/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(path)) return escapeHtml(source);
  return pathLinkHtml(path, { label: source, ariaLabel: `Show ${path} in its folder` });
}

function progressHtml(progress: ImportProgress): string {
  const counted = progress.total > 0 ? `${progress.done} of ${progress.total}` : "";
  const line = [counted, progress.label].filter(Boolean).join(" - ");
  const reused =
    progress.reused > 0 ? `${progress.reused} already in your library.` : "";
  const left = jobRunning(progress) ? remainingLabel(progress) : "";
  const failed = progress.phase === "failed";

  return `
    <div class="import-progress${failed ? " is-failed" : ""}">
      ${line ? `<p class="import-progress-line">${escapeHtml(line)}</p>` : ""}
      <p class="import-hint">${escapeHtml(progress.message)}</p>
      ${left ? `<p class="import-hint">${escapeHtml(left)}</p>` : ""}
      ${reused ? `<p class="import-hint">${escapeHtml(reused)}</p>` : ""}
      ${failuresHtml(progress.failures)}
    </div>`;
}

/** The question asked when a link overlaps with what is already in the library. */
function duplicateMessage(plan: ImportPlan): string {
  const what = `${plan.duplicates} of ${plan.total} ${
    plan.total === 1 ? "song is" : "songs are"
  } already in your library`;
  const which = plan.examples.length > 0 ? ` (${plan.examples.join(", ")})` : "";
  return `${what}${which}. Reused songs keep their existing audio, which may be lossy. Songs that only share a title are imported as their own tracks. Download them again?`;
}

function failuresHtml(failures: string[]): string {
  if (failures.length === 0) {
    return "";
  }

  const shown = failures.slice(-4);
  const rest = failures.length - shown.length;

  return `<ul class="import-failures">
    ${shown.map((failure) => `<li>${escapeHtml(failure)}</li>`).join("")}
    ${rest > 0 ? `<li>and ${rest} more</li>` : ""}
  </ul>
  ${device() === "android" ? "" : `<button class="pill import-log-open" type="button" data-import="log">Open the download log</button>`}`;
}

/** What the history section says about the log a download writes. */
function logHint(): string {
  const where = logPath
    ? ` It is kept at ${pathLinkHtml(logPath, { ariaLabel: `Show ${logPath} in its folder` })}.`
    : "";
  return `The download log holds the last YouTube-based download's yt-dlp output. A song that would not download may say why there.${where}`;
}

function historySection(phone = false): string {
  return section("Recent imports", `<ul class="import-history" id="import-history"></ul>
    ${device() === "android" ? "" : `
      <p class="import-hint import-log-hint" id="import-log-hint">${logHint()}</p>
      <button class="${phone ? "import-text-action" : "pill"}" type="button" data-import="log">Open the download log</button>`}`);
}

function historyHtml(state: AppState): string {
  if (state.recentImports.length === 0) {
    return `<li class="import-history-empty">Nothing imported yet.</li>`;
  }

  return state.recentImports
    .map(
      (record) => `
      <li class="import-history-row">
        <span class="import-history-source">${escapeHtml(sourceLabel(record.source))}</span>
        <span class="import-history-name">${escapeHtml(record.name)}</span>
        <span class="import-history-detail">${escapeHtml(record.detail)}</span>
      </li>`,
    )
    .join("");
}

/** Which service an import history row came from. */
function sourceLabel(source: string): string {
  switch (source) {
    case "spotify":
      return "Spotify";
    case "deezer":
      return "Deezer";
    case "tidal":
      return "Tidal";
    case "youtube":
      return "YouTube";
    case "wavelist":
      return "Wave";
    case "files":
      return "Files";
    case "phone":
      return "Phone";
    default:
      return "Folder";
  }
}

interface FetchSection {
  key: string;
  title: string;
  hint: string;
  /** Names the picker for a screen reader. */
  target: string;
  /** The action its button runs. A section without one is still a placeholder. */
  action?: string;
  notice?: string;
}

const FETCH_SECTIONS: FetchSection[] = [
  {
    key: "lyrics",
    title: "Fetch lyrics",
    hint: "Look up lyrics for every song in a collection. Timed lyrics are saved beside the songs, plain ones go into the files themselves.",
    target: "Collection to fetch lyrics for",
    action: "lyrics",
  },
  {
    key: "covers",
    title: "Fetch covers",
    hint: "Look for the cover art of every song in a collection that has none.",
    target: "Collection to fetch covers for",
    action: "covers",
  },
  {
    key: "genres",
    title: "Fetch genres",
    hint: "Look up missing genres and write them into the audio file, including linked originals. Android content links cannot be edited.",
    target: "Collection to fetch genres for",
    action: "genres",
  },
];

/** The fetch a section's button runs, by the section's key. */
function runFetch(action: string, collectionId: string): Promise<void> {
  switch (action) {
    case "lyrics":
      return fetchLyrics(collectionId);
    case "covers":
      return fetchCovers(collectionId);
    default:
      return fetchGenres(collectionId);
  }
}

/** The compact list: the same actions as glyphs, for a window with no room. */
function dropRowsHtml(state: AppState): string {
  const empty = state.collections.length === 0;

  const local =
    device() === "android"
      ? [
          dropRow("files", "import", "Import files"),
          dropRow("phone-folder", "folder", "Import folder"),
          dropRow("wavelist", "import", "Import Wave playlist"),
          dropRow("link-panel", "import", "Import from a link"),
          dropRow("phone", "library", "Scan my phone's music"),
          dropRow("fix", "covers", "Fix tags and covers"),
        ]
      : [
          dropRow("folder", "folder", "Import folder"),
          dropRow("files", "import", "Import files"),
          dropRow("wavelist", "import", "Import Wave playlist"),
          dropRow("link-panel", "import", "Import from a link"),
        ];

  return [
    ...local,
    dropRow("all-imports", "settings", "More import options"),
    ...(device() === "desktop"
      ? []
      : [
          dropRow("lyrics", "lyrics", "Fetch lyrics", empty),
          dropRow("covers", "covers", "Fetch covers", empty),
          dropRow("genres", "library", "Fetch genres", empty),
        ]),
  ].join("");
}

/** One glyph-only action; the label is what a tooltip and a reader announce. */
function dropRow(action: string, icon: IconName, label: string, disabled = false): string {
  return `
    <button
      class="drop-item"
      type="button"
      data-import="${action}"
      aria-label="${escapeHtml(label)}"
      title="${escapeHtml(label)}"${disabled ? " disabled" : ""}
    >
      <span class="btn-icon" data-icon="${icon}"></span>
    </button>`;
}

function fetchSection(
  spec: FetchSection,
  state: AppState,
  picked: Map<string, string>,
): string {
  const chosen = chosenCollection(state, spec.key, picked);

  return section(
    spec.title,
    `<p class="import-hint">${escapeHtml(spec.hint)}</p>
    <div class="import-field">
      <input
        class="import-combo"
        type="text"
        value="${escapeHtml(chosen?.name ?? "")}"
        data-combo="${spec.key}"
        placeholder="Collection name"
        aria-label="${escapeHtml(spec.target)}"
        autocomplete="off"
        spellcheck="false"
      />
      <button class="pill" type="button" data-import="${spec.action}">Fetch</button>
    </div>
    <div id="import-${spec.key}-state"></div>`,
  );
}

/** The collection a fetch section points at, defaulting to the first one. */
function chosenCollection(
  state: AppState,
  key: string,
  picked: Map<string, string>,
): Collection | undefined {
  const id = picked.get(key);
  const collections = visibleCollections(state.collections, state.settings.showAutomaticCollections);
  return collections.find((collection) => collection.id === id) ?? collections[0];
}

/** A collection is matched on its name alone, as the library filter does. */
const collectionFields: FieldsOf<Collection> = (collection) => [collection.name];

/** The proposals, with the part of each name that earned the match marked. */
function proposalsHtml(
  proposals: Collection[],
  query: string,
  algorithm: SearchAlgorithm,
): string {
  if (proposals.length === 0) {
    return `<p class="import-picker-empty">No collection matches.</p>`;
  }

  return proposals
    .map(
      (collection) => `
      <button
        class="slot-option"
        type="button"
        data-picker-set="${escapeHtml(collection.id)}"
      >
        <span class="slot-option-name">${highlightHtml(collection.name, query, algorithm)}</span>
        <span class="slot-option-sub">${escapeHtml(collection.subtitle)}</span>
      </button>`,
    )
    .join("");
}

function section(title: string, inner: string, soon = false): string {
  return `<section class="import-section">
    <h3 class="import-title">${escapeHtml(title)}${soon ? `<span class="import-tag">Soon</span>` : ""}</h3>
    ${inner}
  </section>`;
}

function element<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}
