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
    note: "Ignored while a text field has focus. Arrow steps are capped at a backlog of three. Hold m and tap 1-4 to put the mini player in a corner: 1 top left, 2 top right, 3 bottom left, 4 bottom right.",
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
    note: "Shortcuts are ignored while typing, except where noted.",
    binds: [
      { keys: "Space", action: "Play or pause; hold while playing for 2× speed" },
      { keys: "Left / Right / H / L", action: "Seek by 1 second; hold Shift for 0.2 seconds" },
      { keys: "Page Up / Page Down", action: "Seek back or forwards by 10 seconds" },
      { keys: "Home / End", action: "Seek to the start or end of the song" },
      { keys: "+ / - / 0", action: "Zoom in, zoom out or fit the song" },
      { keys: "F", action: "Toggle following the playhead" },
      { keys: "1 / 2", action: "Select the lyrics or cuts section" },
      { keys: "Ctrl+S", action: "Save changes, including while typing" },
      { keys: "U / Ctrl+Z", action: "Undo an edit; Ctrl+Z also works in lyric fields" },
      { keys: "Ctrl+R / Ctrl+Shift+Z / Ctrl+Y", action: "Redo an edit, including in lyric fields" },
      { keys: "Ctrl+O / Ctrl+Shift+O", action: "Import lyrics or replace audio, including while typing" },
      { keys: "Shift+`", action: "Open or close the editor shortcut list" },
      { keys: "Escape", action: "Leave a field, close shortcuts or timing controls, clear the range, then close the editor" },
      { keys: "Ctrl + scroll", action: "Zoom the timeline" },
      { keys: "Shift + scroll", action: "Scroll the timeline sideways" },
      { keys: "Shift + click a lyric shift button", action: "Shift lyrics by 0.5 seconds" },
    ],
  },
  {
    title: "Audio & lyrics editor: lyrics",
    shortTitle: "Lyrics",
    binds: [
      { keys: "Up / Down / K / J", action: "Select the previous or next line" },
      { keys: "Shift+Home / Shift+End / gg / Shift+G", action: "Select the first or last line" },
      { keys: "Enter / Shift+Enter", action: "Edit the selected line's text or time" },
      { keys: "Enter / Down / Shift+Enter / Up", action: "While editing, move to the next or previous line" },
      { keys: "T / Shift+T", action: "Set the line to the playhead and advance, or stay on the line" },
      { keys: "[ / ]", action: "Nudge the line by 0.1 seconds; hold Shift for 0.5 seconds" },
      { keys: "Shift+J / Shift+K", action: "Nudge the line back or forwards by 0.5 seconds" },
      { keys: "Alt+J / Alt+K", action: "Shift the selected and following lines by 0.1 seconds" },
      { keys: "Alt+Shift+J / Alt+Shift+K", action: "Shift all lines by 0.1 seconds" },
      { keys: "S", action: "Open or close the timing popup; Left / Right or H / L shifts all lines by 0.1 seconds, or 0.5 with Shift" },
      { keys: "Shift+S", action: "Sort lines by time" },
      { keys: "P / Shift+P", action: "Play from the selected line, or 0.3 seconds before it" },
      { keys: "N / Shift+U", action: "Add a line at the playhead or make the selected line untimed" },
      { keys: "Delete / Backspace", action: "Remove the selected line when there is no range" },
    ],
  },
  {
    title: "Audio & lyrics editor: ranges and cuts",
    shortTitle: "Ranges and cuts",
    binds: [
      { keys: "I / O", action: "Set the range start or end at the playhead" },
      { keys: "Alt+Left / Alt+Right / Alt+H / Alt+L", action: "Move the range start by 0.1 seconds" },
      { keys: "Alt+Shift+Left / Alt+Shift+Right / Alt+Shift+H / Alt+Shift+L", action: "Move the range end by 0.1 seconds" },
      { keys: "B / E", action: "Jump to the range start or end" },
      { keys: "R", action: "Play only the selected range" },
      { keys: "X / Delete", action: "Cut the selected audio" },
      { keys: "Shift+X", action: "Cut the selected audio and lyrics" },
      { keys: "Shift+Delete", action: "Restore the last cut" },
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
