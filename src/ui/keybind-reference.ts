import { escapeHtml } from "../lib/format";
import type { KeybindGroup } from "../lib/keybinds";

export function keybindReference(groups: KeybindGroup[], shortTitles = false): string {
  return groups.map((group) => `
    <div class="keybind-group">
      <h4 class="keybind-title">${escapeHtml(shortTitles ? group.shortTitle ?? group.title : group.title)}</h4>
      ${group.note ? `<p class="settings-hint">${escapeHtml(group.note)}</p>` : ""}
      ${group.binds.map((bind) => `
        <div class="keybind-row">
          <span class="keybind-keys"><span class="keybind-key-label">${escapeHtml(bind.keys)}</span></span>
          <span class="keybind-action">${escapeHtml(bind.action)}</span>
        </div>`).join("")}
    </div>`).join("");
}
