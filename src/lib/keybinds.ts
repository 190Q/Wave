export interface Keybind {
  keys: string;
  action: string;
}

export interface KeybindGroup {
  title: string;
  shortTitle?: string;
  note?: string;
  binds: Keybind[];
}

export const KEYBIND_GROUPS: KeybindGroup[] = [
  {
    title: "Global",
    note: "Ignored while a text field has focus. Arrow steps are capped at a backlog of three. Close open panels before entering the mini player. Hold m and tap 1-4 to put the mini player in a corner: 1 top left, 2 top right, 3 bottom left, 4 bottom right.",
    binds: [
      { keys: "Space", action: "Play or pause" },
      { keys: "ArrowRight", action: "Next track" },
      { keys: "ArrowLeft", action: "Previous track" },
      { keys: "ArrowUp", action: "Volume up" },
      { keys: "ArrowDown", action: "Volume down" },
      { keys: "o", action: "Open search" },
      { keys: "g", action: "Jump to a time in the current song" },
      { keys: "l", action: "Like or unlike the current song" },
      { keys: "s", action: "Toggle shuffle" },
      { keys: "r", action: "Toggle repeat" },
      { keys: "q", action: "Toggle queue" },
      { keys: "i", action: "Open the import dialog" },
      { keys: "p", action: "Open settings" },
      { keys: "t", action: "Toggle always on top" },
      { keys: "m", action: "Toggle the mini player, in the bottom right corner" },
      { keys: "m + 1..4", action: "Toggle the mini player there, or move it there" },
      { keys: "Ctrl+Shift+1..9", action: "Run the action assigned to that slot" },
    ],
  },
  {
    title: "Contextual",
    binds: [
      { keys: "Escape", action: "Close the theme, settings or import dialog, close a menu, clear search, clear a song selection, cancel a playlist create or rename" },
      { keys: "Enter", action: "Commit a playlist create or rename" },
      { keys: "Shift + click close", action: "Close and forget the saved window geometry" },
    ],
  },
  {
    title: "Audio & lyrics editor",
    shortTitle: "General",
    note: "While this list is open, j/k scroll; gg goes to the top and G to the bottom. Normal and Range commands are ignored while typing; Enter, Shift+Enter, quick jk, Escape, Ctrl+S and Ctrl+Z remain available. After a group shift, more comma or period presses keep the same scope; hold Shift to shift by 1 second. Timing controls remain pointer-only.",
    binds: [
      { keys: ";", action: "Play or pause; hold while playing for 2× speed" },
      { keys: "j / k", action: "Select the previous or next line" },
      { keys: "h / l", action: "Seek by 1 second; hold Shift for 0.2 seconds" },
      { keys: "n / m", action: "Seek back or forwards by 10 seconds" },
      { keys: "f / F", action: "Set the line to the playhead and advance, or stay on the line" },
      { keys: ", / .", action: "Nudge the selected line earlier or later by 0.1 seconds; hold Shift for 0.5 seconds" },
      { keys: "p / P", action: "Play from the selected line, or from 0.5 seconds before it" },
      { keys: "i / a", action: "Edit the line text with the cursor at its start or end" },
      { keys: "c", action: "Replace the selected line's text" },
      { keys: "t", action: "Edit the selected line's time" },
      { keys: "o / O", action: "Add a line at the playhead below or above the selected line, then start typing" },
      { keys: "dd / dt", action: "Delete the line, or remove its time" },
      { keys: "u / U", action: "Undo or redo" },
      { keys: "Ctrl+Z / Ctrl+Shift+Z", action: "Undo or redo" },
      { keys: "Ctrl+S", action: "Save without closing the editor" },
      { keys: "Escape", action: "Close the editor, or dismiss the current field, popup or range" },
      { keys: "gg / G", action: "Select the first or last line" },
      { keys: "gp", action: "Select the line currently playing" },
      { keys: "gh / gl", action: "Seek to the start or end of the song" },
      { keys: "g, / g.", action: "Shift the selected line and all following lines by 0.1 seconds" },
      { keys: "zi / zo / zf", action: "Zoom in, zoom out or fit the song" },
      { keys: "zz", action: "Toggle following the playhead" },
      { keys: "Shift+`", action: "Open or close the editor shortcut list" },
    ],
  },
  {
    title: "Audio & lyrics editor: range",
    shortTitle: "Range",
    note: "Press v to start a range at the playhead, or jw to enter Range mode without a range. The unfixed end follows the playhead.",
    binds: [
      { keys: "v", action: "Start a range at the playhead; press again to fix the end" },
      { keys: "h / l / n / m", action: "Move the playhead; the unfixed end follows" },
      { keys: ", / .", action: "Nudge the active edge by 0.1 seconds; hold Shift for 0.5 seconds" },
      { keys: "o", action: "Switch to the other edge and jump to it" },
      { keys: "p", action: "Play only the selected range" },
      { keys: "x / X", action: "Cut audio, or cut audio and lyrics" },
      { keys: "Escape / jk", action: "Cancel the range" },
      { keys: "jw / jq", action: "Enter Range mode manually, or exit it without clearing the range" },
    ],
  },
  {
    title: "Audio & lyrics editor: timeline",
    binds: [
      { keys: "Ctrl + scroll", action: "Zoom the timeline" },
      { keys: "Shift + scroll", action: "Scroll the timeline sideways" },
    ],
  },
  {
    title: "Audio & lyrics editor: Space leader",
    shortTitle: "Space leader",
    binds: [
      { keys: "Space , / Space .", action: "Shift all lines by 0.1 seconds" },
      { keys: "Space w / Space q", action: "Save, or close the editor" },
      { keys: "Space o / Space a", action: "Import lyrics, or replace audio" },
      { keys: "Space s / Space r", action: "Sort lines by time, or restore the last cut" },
      { keys: "Space l / Space c", action: "Show the lyrics or cuts section" },
      { keys: "Space /", action: "Show the editor shortcuts" },
    ],
  },
  {
    title: "Audio & lyrics editor: typing",
    shortTitle: "Typing",
    note: "Enter commits the field and moves to the next line; Shift+Enter moves to the previous line.",
    binds: [
      { keys: "Enter / Shift+Enter", action: "Save the field and edit the next or previous line" },
      { keys: "jk (quickly) / Escape", action: "Return to Normal mode" },
      { keys: "Ctrl+S", action: "Save without leaving the field" },
      { keys: "Ctrl+Z / Ctrl+Shift+Z", action: "Undo or redo lyric edits" },
    ],
  },
  {
    title: "Pointer",
    note: "Selecting songs works in every collection. Moving them only means something in a playlist you made.",
    binds: [
      { keys: "Click a song", action: "Select it; click it again to play it" },
      { keys: "Ctrl + click a song", action: "Add it to the selection, or take it out" },
      { keys: "Shift + click a song", action: "Select the run of songs between it and the last one picked" },
      { keys: "Right-click a song", action: "Like, add to a playlist, remove from the playlist or delete, for the whole selection" },
      { keys: "Wheel over the queue", action: "Previous or next track" },
      { keys: "Drag the dock", action: "Scrub the current track" },
      { keys: "Drag the mini player title", action: "Move the mini player" },
      { keys: "Drag the queue", action: "Browse the queue" },
      { keys: "Drag a track row", action: "Reorder a playlist, carrying the selection when one is picked" },
    ],
  },
];

export interface SlotAction {
  id: string;
  label: string;
}

/** Offered for each of the nine `Ctrl+Shift+1..9` slots. */
export const SLOT_ACTIONS: SlotAction[] = [
  { id: "snap-window", label: "Snap to saved window size and position" },
  { id: "snap-window-size", label: "Snap to saved window size" },
  { id: "snap-window-position", label: "Snap to saved window position" },
  { id: "toggle-maximise", label: "Toggle maximise" },
  { id: "minimise", label: "Minimise" },
  { id: "toggle-always-on-top", label: "Toggle always on top" },
  { id: "toggle-mini-player", label: "Toggle mini-player" },
  { id: "play-pause", label: "Play or pause" },
  { id: "next", label: "Next track" },
  { id: "previous", label: "Previous track" },
  { id: "toggle-shuffle", label: "Toggle shuffle" },
  { id: "toggle-repeat", label: "Toggle repeat" },
  { id: "mute", label: "Mute" },
  { id: "toggle-queue", label: "Toggle queue" },
  { id: "focus-search", label: "Focus search" },
  { id: "open-swell", label: "Open Wave Swell" },
  { id: "open-song-editor", label: "Edit current audio and lyrics" },
  { id: "open-track-editor", label: "Edit current song details" },
  { id: "add-current-to-playlist", label: "Add current song to playlist" },
  { id: "replace-current-cover", label: "Replace current song cover" },
  { id: "like-current", label: "Like or unlike current song" },
  { id: "jump-to-time", label: "Jump to time" },
  { id: "seek-back", label: "Seek backwards 10 seconds" },
  { id: "seek-forward", label: "Seek forwards 10 seconds" },
  { id: "volume-up", label: "Increase volume" },
  { id: "volume-down", label: "Decrease volume" },
  { id: "open-bookmarks", label: "Open bookmarks" },
  { id: "open-current-bookmarks", label: "Open current audiobook bookmarks" },
  { id: "open-settings", label: "Open settings" },
  { id: "open-theme", label: "Open theme picker" },
  { id: "open-eq", label: "Open equaliser" },
  { id: "toggle-eq", label: "Toggle equaliser" },
  { id: "toggle-normalisation", label: "Toggle volume normalisation" },
  { id: "cycle-accent", label: "Cycle accent" },
];

/** How many `Ctrl+Shift+<digit>` slots the app offers. */
export const SLOT_COUNT = 9;

/** `Ctrl+Shift+1` and friends, as they are shown in the panel. */
export function slotLabel(slot: number): string {
  return `Ctrl+Shift+${slot}`;
}
