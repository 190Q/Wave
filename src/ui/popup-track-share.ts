import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { isAndroidPlatform, needsAndroidShareCopy } from "../lib/device";
import * as ipc from "../lib/ipc";
import { ANDROID_SHARE_TEXT_LIMIT, trackText, trackYoutubeLink } from "../lib/share";
import { getState, setNotice } from "../lib/state";
import { openMenu, type MenuItem } from "./popup-menu";

let preparing = false;

export function openTrackShare(anchor: HTMLElement, id: string): void {
  const track = getState().tracksById.get(id);
  if (!track) return;
  openMenu(anchor, trackShareItems(id), undefined, { fitViewport: true, phoneSheet: true, title: `Share "${track.title}"` });
}

export function trackShareItems(id: string): MenuItem[] {
  const track = getState().tracksById.get(id);
  if (!track) return [];
  const link = trackYoutubeLink(track);
  const items: MenuItem[] = [];
  if (link) {
    items.push({
      label: "YouTube link",
      hint: isAndroidPlatform ? "Share the linked YouTube video." : "Copy the linked YouTube video.",
      action: () => void shareText(link, "YouTube link"),
    });
  }
  items.push(
    {
      label: "Song details",
      hint: isAndroidPlatform ? "Share the song's metadata." : "Copy the song's metadata.",
      action: () => void shareText(trackText(track), "Song details"),
    },
    {
      label: "Audio file",
      hint: track.audioCutError ?? (track.audioCuts?.length
        ? "Includes the saved audio cuts, exported as a WAV file."
        : "Includes the current audio file."),
      disabled: !!track.audioCutError,
      action: () => void shareAudio(id),
    },
  );
  if (track.lyricsPath) {
    items.push({
      label: "Lyrics",
      hint: isAndroidPlatform ? "Share the saved lyrics." : "Copy the saved lyrics.",
      action: () => void shareLyrics(id),
    });
  }
  if (needsAndroidShareCopy()) {
    items.push({
      label: "Copy song details",
      hint: "Copy the song's metadata to the clipboard.",
      action: () => void shareText(trackText(track), "Song details", false),
    });
  }
  return items;
}

async function shareText(text: string, label: string, share = isAndroidPlatform): Promise<void> {
  try {
    if (share && text.length <= ANDROID_SHARE_TEXT_LIMIT) {
      await ipc.shareText(text);
    } else {
      await writeText(text);
      setNotice(share ? `${label} were too long to share, so they were copied instead.` : `${label} copied to the clipboard.`, true);
    }
  } catch (error) {
    setNotice(`Could not share ${label.toLowerCase()}: ${message(error)}`, true);
  }
}

async function shareLyrics(id: string): Promise<void> {
  try {
    const lyrics = await ipc.loadLyrics(id);
    if (!lyrics) throw new Error("The lyrics are no longer available.");
    await shareText(lyrics, "Lyrics");
  } catch (error) {
    setNotice(`Could not share lyrics: ${message(error)}`, true);
  }
}

async function shareAudio(id: string): Promise<void> {
  if (preparing) return;
  preparing = true;
  const notice = "Preparing the audio file to share...";
  try {
    await ipc.withProfileWork(async () => {
      const track = getState().tracksById.get(id);
      if (!track) throw new Error("That song is no longer in the library.");
      if (track.audioCutError) throw new Error(track.audioCutError);
      if (isAndroidPlatform) {
        setNotice(notice, true);
        await ipc.shareSongAudio(id);
      } else {
        const rendered = (track.audioCuts?.length ?? 0) > 0;
        const extension = rendered ? "wav" : track.audioExtension;
        if (!extension) throw new Error("The audio format is unavailable.");
        const name = [track.artist, track.title].filter(Boolean).join(" - ");
        const path = await ipc.pickSongAudio(name, extension);
        if (!path) return;
        setNotice(notice, true);
        await ipc.exportSongAudio(id, path, rendered);
        setNotice("Audio file exported.", true);
      }
      if (getState().notice === notice) setNotice(null);
    });
  } catch (error) {
    setNotice(`Could not share the audio file: ${message(error)}`, true);
  } finally {
    preparing = false;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
