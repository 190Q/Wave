import { getCurrentWindow } from "@tauri-apps/api/window";

import { mediaTypeOf } from "../lib/audiobook-identification";
import { applyWindowSlot } from "../lib/ipc";
import { SEEK_STEP_MS } from "../lib/player";
import {
  currentTrack,
  cycleAccent,
  getState,
  player,
  replaceTrackCover,
  setEqEnabled,
  setNotice,
  toggleAlwaysOnTop,
  toggleMiniPlayer,
  toggleQueue,
  updateSettings,
} from "../lib/state";
import type { SnapPart } from "../types";
import { openAddToPlaylist } from "./popup-add-to-playlist";
import { openBookmarks } from "./modal-bookmarks";
import { stepVolumeFromKey, toggleCurrentLike } from "./dock";
import { openEq } from "./page-equaliser";
import { openSwell } from "./library";
import { openSeekTime } from "./popup-seek-time";
import { openSettings } from "./modal-settings";
import { openTheme } from "./modal-theme";
import { focusSearch } from "./popup-search";
import { openTrackEditor } from "./modal-track-editor";

type AppWindow = ReturnType<typeof getCurrentWindow>;

let normalisationWrites: Promise<void> = Promise.resolve();

async function withWindow(run: (window: AppWindow) => Promise<void>): Promise<void> {
  let window: AppWindow;
  try {
    window = getCurrentWindow();
  } catch {
    return;
  }

  try {
    await run(window);
  } catch {
    // Denied, or not running inside Tauri.
  }
}

/** Puts the window back where a slot remembers it, in whole or in part. */
async function snapWindow(slot: number, part: SnapPart): Promise<void> {
  const { settings, windowSlots } = getState();
  if (part !== "size" && windowSlots[slot]?.miniPlayer && !settings.miniPlayer) {
    if (!await updateSettings({ miniPlayer: true })) return;
  }
  try {
    await applyWindowSlot(slot, part);
  } catch {
    setNotice("No window position or size is saved for this shortcut. Set it up in Settings first.");
  }
}

function currentSong() {
  const track = currentTrack();
  if (!track) setNotice("Choose a song to use this shortcut.");
  return track;
}

/** Runs the action a `Ctrl+Shift+<slot>` is bound to. */
export async function runSlotAction(action: string, slot: number): Promise<void> {
  switch (action) {
    case "snap-window":
      await snapWindow(slot, "frame");
      return;
    case "snap-window-size":
      await snapWindow(slot, "size");
      return;
    case "snap-window-position":
      await snapWindow(slot, "position");
      return;
    case "toggle-maximise":
      await withWindow((window) => window.toggleMaximize());
      return;
    case "minimise":
      await withWindow((window) => window.minimize());
      return;
    case "toggle-always-on-top":
      await toggleAlwaysOnTop();
      return;
    case "toggle-mini-player":
      await toggleMiniPlayer();
      return;
    case "play-pause":
      player.toggle();
      return;
    case "next":
      player.next();
      return;
    case "previous":
      player.previous();
      return;
    case "toggle-shuffle":
      player.setShuffle(!player.snapshot().shuffle);
      return;
    case "toggle-repeat":
      player.cycleRepeat();
      return;
    case "mute":
      player.toggleMute();
      return;
    case "toggle-queue":
      toggleQueue();
      return;
    case "focus-search":
      focusSearch();
      return;
    case "open-swell":
      openSwell();
      return;
    case "open-song-editor": {
      const track = currentSong();
      if (!track) return;
      const { openSongEditor } = await import("./page-song-editor");
      const editor = document.getElementById("song-editor-modal");
      if (currentTrack()?.id === track.id && !document.documentElement.classList.contains("is-mini-player") &&
          !document.querySelector("dialog:modal") && (!editor || editor.hidden)) {
        openSongEditor(track.id);
      }
      return;
    }
    case "open-track-editor": {
      const track = currentSong();
      if (track) openTrackEditor(track.id);
      return;
    }
    case "add-current-to-playlist": {
      const track = currentSong();
      const anchor = document.getElementById("like");
      if (track && anchor) openAddToPlaylist(anchor, [track.id]);
      return;
    }
    case "replace-current-cover": {
      const track = currentSong();
      if (track) await replaceTrackCover(track.id);
      return;
    }
    case "like-current":
      if (currentSong()) toggleCurrentLike();
      return;
    case "jump-to-time":
      if (currentSong()) openSeekTime();
      return;
    case "seek-back":
    case "seek-forward":
      if (currentSong()) {
        player.seek(player.snapshot().positionMs + (action === "seek-back" ? -SEEK_STEP_MS : SEEK_STEP_MS));
      }
      return;
    case "volume-up":
    case "volume-down":
      stepVolumeFromKey(action === "volume-up" ? 1 : -1);
      return;
    case "open-bookmarks":
      openBookmarks();
      return;
    case "open-current-bookmarks": {
      const track = currentTrack();
      if (track && mediaTypeOf(track, getState().settings) === "audiobook") openBookmarks(track.id);
      else setNotice("Choose an audiobook to view its bookmarks.");
      return;
    }
    case "open-settings":
      openSettings();
      return;
    case "open-theme":
      openTheme();
      return;
    case "open-eq":
      openEq();
      return;
    case "toggle-eq":
      setEqEnabled(!getState().settings.eqEnabled);
      return;
    case "toggle-normalisation":
      normalisationWrites = normalisationWrites.then(async () => {
        await updateSettings({ normalizeVolume: !getState().settings.normalizeVolume });
      });
      await normalisationWrites;
      return;
    case "cycle-accent":
      cycleAccent();
      return;
    default:
      return;
  }
}
