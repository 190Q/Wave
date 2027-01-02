import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { isAndroidPlatform, needsAndroidShareCopy } from "../lib/device";
import * as ipc from "../lib/ipc";
import { ANDROID_SHARE_TEXT_LIMIT, collectionText } from "../lib/share";
import { collectionById, exportCollection, getState, setNotice } from "../lib/state";
import { openMenu, type MenuItem } from "./popup-menu";

let preparing = false;

export function openShare(anchor: HTMLElement, id: string): void {
  const collection = collectionById(id);
  if (!collection || collection.entries.length === 0) return;
  openMenu(anchor, collectionShareItems(id), undefined, { fitViewport: true, phoneSheet: true, title: `Share "${collection.name}"` });
}

export function collectionShareItems(id: string): MenuItem[] {
  const collection = collectionById(id);
  if (!collection || collection.entries.length === 0) return [];
  const tooMany = collection.entries.length > 10_000;
  const items: MenuItem[] = [
    {
      label: "Plain text",
      hint: isAndroidPlatform ? "Share the title and song list." : "Copy the title and song list.",
      action: () => void shareText(id, isAndroidPlatform),
    },
    {
      label: "Wave playlist",
      hint: tooMany
        ? "Wave playlists can contain up to 10,000 songs."
        : "Includes song details, lyrics and edited audio. Other audio is not included.",
      disabled: tooMany,
      action: () => void shareWaveList(id),
    },
  ];
  if (needsAndroidShareCopy()) {
    items.push({
      label: "Copy text",
      hint: "Copy the title and song list to the clipboard.",
      action: () => void shareText(id, false),
    });
  }
  return items;
}

async function shareText(id: string, share: boolean): Promise<void> {
  const collection = collectionById(id);
  if (!collection) return;
  try {
    const state = getState();
    const text = collectionText(collection, state.tracksById, state.pendingById);
    if (share && text.length <= ANDROID_SHARE_TEXT_LIMIT) {
      await ipc.shareText(text);
    } else {
      await writeText(text);
      setNotice(share
        ? "The song list was too long to share, so it was copied to the clipboard instead."
        : "Song list copied to the clipboard.", true);
    }
  } catch (error) {
    setNotice(`Could not ${share ? "share" : "copy"} the song list: ${message(error)}`, true);
  }
}

async function shareWaveList(id: string): Promise<void> {
  if (!isAndroidPlatform) {
    await exportCollection(id, true);
    return;
  }
  const collection = collectionById(id);
  if (!collection || preparing) return;
  preparing = true;
  const notice = "Preparing the Wave playlist to share...";
  setNotice(notice, true);
  try {
    const playlistId = collection.kind === "playlist" || collection.kind === "generated" ? id : null;
    await ipc.shareWaveList(collection.name, collection.entries, playlistId);
    if (getState().notice === notice) setNotice(null);
  } catch (error) {
    setNotice(`Could not share the Wave playlist: ${message(error)}`, true);
  } finally {
    preparing = false;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
