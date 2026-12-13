import { escapeHtml } from "../lib/format";
import { KEYBIND_GROUPS, SLOT_ACTIONS, SLOT_COUNT, slotLabel, type SlotAction } from "../lib/keybinds";
import type { Settings, WindowGeometry } from "../types";
import type { SelectorChoice } from "./selector";

const SLOT_GROUPS: { label: string; ids: string[] }[] = [
  { label: "Playback", ids: ["play-pause", "next", "previous", "seek-back", "seek-forward", "jump-to-time", "toggle-shuffle", "toggle-repeat"] },
  { label: "Sound", ids: ["volume-up", "volume-down", "mute", "open-eq", "toggle-eq", "toggle-normalisation"] },
  { label: "Window", ids: ["snap-window", "snap-window-size", "snap-window-position", "toggle-maximise", "minimise", "toggle-always-on-top", "toggle-mini-player"] },
  { label: "Current song", ids: ["like-current", "add-current-to-playlist", "replace-current-cover", "open-song-editor", "open-track-editor", "open-current-bookmarks"] },
  { label: "Open", ids: ["focus-search", "toggle-queue", "open-swell", "open-bookmarks", "open-settings", "open-theme", "cycle-accent"] },
];

export function slotChoices(actions: SlotAction[] = SLOT_ACTIONS): SelectorChoice[] {
  const listed = new Set(SLOT_GROUPS.flatMap((group) => group.ids));
  const grouped = SLOT_GROUPS.flatMap(({ label, ids }) =>
    actions.filter((action) => ids.includes(action.id)).map((action) => ({ value: action.id, label: action.label, group: label })),
  );
  return [
    { value: "", label: "Unassigned" },
    ...grouped,
    ...actions.filter((action) => !listed.has(action.id))
      .map((action) => ({ value: action.id, label: action.label, group: "More" })),
  ];
}

export function actionSlotsHtml(settings: Settings, frames: (WindowGeometry | null)[], openSlot: number | null, canUndo: boolean): string {
  const assignedSlots = Array.from({ length: SLOT_COUNT }, (_, index) => settings.shortcutSlots[index] ?? "");
  const count = assignedSlots.filter(Boolean).length;
  const rows = assignedSlots.map((assigned, index) => {
    const action = SLOT_ACTIONS.find((item) => item.id === assigned);
    const name = slotLabel(index + 1);
    const duplicates = assignedSlots.flatMap((value, other) =>
      assigned && value === assigned && other !== index ? [slotLabel(other + 1)] : [],
    );
    const label = action?.label ?? (assigned ? `Unknown action (${assigned})` : "Unassigned");
    return `
      <div class="slot-row${assigned ? " is-set" : ""}">
        <div class="slot-head">
          <span class="slot-key" aria-hidden="true">${index + 1}</span>
          <button class="selector-trigger slot-trigger" type="button" role="combobox" data-slot-open="${index}" aria-expanded="${openSlot === index}" aria-label="${name} action" aria-haspopup="listbox">
            <span class="selector-label">${escapeHtml(label)}</span>
            <span class="sort-chevron" aria-hidden="true"></span>
          </button>
          <button class="slot-clear" type="button" data-slot-clear="${index}" aria-label="Clear ${name}" title="Clear"${assigned ? "" : " disabled"}>×</button>
        </div>
        ${snapNote(assigned, frames[index] ?? null, index)}
        ${duplicates.length ? `<p class="settings-hint slot-note">Also on ${duplicates.join(", ")}</p>` : ""}
      </div>`;
  }).join("");

  return `<div class="slot-intro">
      <p class="settings-hint">Hold <kbd class="shortcut-key">Ctrl</kbd> <kbd class="shortcut-key">Shift</kbd> and press a number. ${count} of ${SLOT_COUNT} assigned.</p>
      ${canUndo && count === 0 ? '<button class="pill slot-action" type="button" data-slot-undo>Undo clear</button>'
        : count ? '<button class="pill slot-action" type="button" data-slot-clear-all>Clear all</button>' : ""}
    </div>
    <div class="settings-row is-stacked slot-card">${rows}</div>`;
}

function snapNote(assigned: string, frame: WindowGeometry | null, index: number): string {
  if (!assigned.startsWith("snap-window")) return "";
  const size = frame ? `${frame.width}×${frame.height}` : "";
  const description = !frame ? "No frame saved yet"
    : assigned === "snap-window-size" ? `Resizes to ${size}`
    : assigned === "snap-window-position" ? `Moves to ${frame.x}, ${frame.y}`
    : `Snaps to ${size} at ${frame.x}, ${frame.y}`;
  return `<div class="settings-hint slot-note">${description} <button class="pill slot-action" type="button" data-slot-capture="${index}" aria-label="Use current window for ${slotLabel(index + 1)}">Use current window</button></div>`;
}

export const SHORTCUT_FILTERS = [
  { value: "all", label: "All" },
  { value: "player", label: "Player" },
  { value: "editor", label: "Editor" },
  { value: "mouse", label: "Mouse" },
] as const;

export type ShortcutFilter = (typeof SHORTCUT_FILTERS)[number]["value"];

const KEY_GLYPHS: Record<string, string> = {
  ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→",
  Up: "↑", Down: "↓", Left: "←", Right: "→", "1..9": "1–9", "1..4": "1–4",
};
const GESTURE = /\b(click|drag|wheel|scroll)\b/i;

function keysHtml(keys: string): string {
  return keys.split(/\s+\/\s+/).map((alternative) => {
    const parts = alternative === "+" ? [alternative] : alternative.split(/\s*\+\s*/);
    return `<span class="shortcut-combo">${parts.map((part) => {
      if (GESTURE.test(part)) return `<span class="shortcut-gesture">${escapeHtml(part)}</span>`;
      const shown = KEY_GLYPHS[part] ?? (/^[a-z]$/.test(part) ? part.toUpperCase() : part);
      const label = shown !== part ? ` aria-label="${escapeHtml(part)}"` : "";
      return `<kbd class="shortcut-key"${label}>${escapeHtml(shown)}</kbd>`;
    }).join('<span class="shortcut-separator" aria-hidden="true">+</span>')}</span>`;
  }).join('<span class="shortcut-separator">or</span>');
}

export function shortcutResultsHtml(query: string, filter: ShortcutFilter): string {
  const needle = query.trim().toLowerCase();
  const groups = KEYBIND_GROUPS.map((group) => {
    const editor = group.title.startsWith("Audio & lyrics editor");
    if ((filter === "player" && (editor || group.title === "Pointer")) || (filter === "editor" && !editor)) return "";
    const binds = group.binds.filter((bind) =>
      (filter !== "mouse" || GESTURE.test(bind.keys))
      && (!needle || `${group.title} ${bind.keys} ${bind.action}`.toLowerCase().includes(needle)),
    );
    if (!binds.length) return "";
    return `<div class="settings-row is-stacked shortcut-group">
      <h4 class="keybind-title">${escapeHtml(group.title)}</h4>
      ${group.note ? `<p class="settings-hint">${escapeHtml(group.note)}</p>` : ""}
      <ul class="shortcut-list">${binds.map((bind) => `
        <li class="shortcut-row"><span class="shortcut-action">${escapeHtml(bind.action)}</span><span class="shortcut-keys">${keysHtml(bind.keys)}</span></li>`).join("")}
      </ul>
    </div>`;
  }).join("");
  return groups || `<p class="settings-hint shortcut-empty">No shortcuts match${needle ? ` “${escapeHtml(query.trim())}”` : ""}.${filter !== "all" ? " Try the All filter." : " Try a different search."}</p>`;
}
