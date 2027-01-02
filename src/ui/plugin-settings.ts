import { openUrl } from "@tauri-apps/plugin-opener";

import { iconMarkup, type IconName } from "../assets/icons";
import { device } from "../lib/device";
import { escapeHtml } from "../lib/format";
import { plugins } from "../lib/plugins";
import type {
  PluginCatalogue,
  PluginCatalogueEntry,
  PluginLog,
  PluginManifest,
  PluginPreview,
  PluginRecord,
  PluginValue,
} from "../lib/plugin-contract";
import type { ConfirmOptions } from "./popup-confirm";
import { claimOverlay, listenForBackdropPress, releaseOverlay, withOverlayOpen } from "./overlay-coordinator";
import { paintChoice, placeSegmentThumb, segmentedHtml } from "./segmented";
import { paintSwitch } from "./switch";

interface PluginSettingsOptions {
  confirm(options: ConfirmOptions): Promise<boolean>;
  appVersion(): string;
  profileId(): string | null;
}

type Selection = { kind: "installed" | "catalogue"; id: string };
type Filter = "all" | "installed" | "updates";
type Review = {
  preview: PluginPreview;
  previous: PluginRecord | undefined;
  profile: string | null;
} & ({ kind: "import"; file: File } | { kind: "catalogue"; entry: PluginCatalogueEntry });

const TRUST_WARNING = "Plugins run as trusted code with access equivalent to Wave. They can change the interface, access or modify app data, or stop Wave working. Declared capabilities are not security restrictions.";
const CATALOGUE_CHECK_KEY = "wave:plugin-catalogue-checked";

function compareNumbers(left: string, right: string): number {
  return left.length === right.length ? (left === right ? 0 : left < right ? -1 : 1) : left.length < right.length ? -1 : 1;
}

function versionParts(value: string): { core: string[]; pre: string[] } | null {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (!match) return null;
  const pre = match[4]?.split(".") ?? [];
  if (pre.some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0"))) return null;
  return { core: match.slice(1, 4), pre };
}

function compareVersions(left: string, right: string): number | null {
  const a = versionParts(left);
  const b = versionParts(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    const difference = compareNumbers(a.core[index], b.core[index]);
    if (difference) return difference;
  }
  if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1;
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index += 1) {
    const x = a.pre[index];
    const y = b.pre[index];
    if (x === undefined || y === undefined) return x === y ? 0 : x === undefined ? -1 : 1;
    if (x === y) continue;
    const xNumber = /^\d+$/.test(x);
    const yNumber = /^\d+$/.test(y);
    if (xNumber && yNumber) return compareNumbers(x, y);
    if (xNumber !== yNumber) return xNumber ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function compatibility(manifest: PluginManifest, appVersion: string): { text: string; incompatible: boolean } {
  if (manifest.apiVersion !== 1) return { text: "This plugin uses an unsupported Wave plugin API.", incompatible: true };
  if (!manifest.minimumWaveVersion) return { text: "Uses plugin API 1.", incompatible: false };
  const comparison = compareVersions(appVersion, manifest.minimumWaveVersion);
  if (comparison === null) {
    return { text: `Requires Wave ${manifest.minimumWaveVersion} or later. The current version could not be checked.`, incompatible: false };
  }
  return {
    text: `Requires Wave ${manifest.minimumWaveVersion} or later. ${comparison < 0 ? "This version of Wave is too old." : "Compatible with this version of Wave."}`,
    incompatible: comparison < 0,
  };
}

function trustText(verification: PluginPreview["verification"]): string {
  if (verification === "official") return "Official - signature verified";
  if (verification === "invalid") return "Invalid signature - origin could not be verified";
  return "Unverified - origin could not be verified";
}

function capabilitiesHtml(manifest: PluginManifest): string {
  const capabilities = manifest.capabilities ?? [];
  return capabilities.length
    ? `<ul class="plugin-capabilities">${capabilities.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`
    : '<p class="settings-hint">No capabilities declared.</p>';
}

function changesHtml(previous: PluginManifest, next: PluginManifest): string {
  const oldCapabilities = new Set(previous.capabilities ?? []);
  const newCapabilities = new Set(next.capabilities ?? []);
  const added = [...newCapabilities].filter((item) => !oldCapabilities.has(item));
  const removed = [...oldCapabilities].filter((item) => !newCapabilities.has(item));
  if (!added.length && !removed.length) return '<p class="settings-hint">Declared capabilities have not changed.</p>';
  return `<ul class="plugin-capabilities">${added.map((item) => `<li>Added: ${escapeHtml(item)}</li>`).join("")}${removed.map((item) => `<li>Removed: ${escapeHtml(item)}</li>`).join("")}</ul>`;
}

function section(title: string, content: string, action = ""): string {
  return `<section class="settings-section"><div class="settings-section-head"><h3 class="settings-title" data-plugin-heading tabindex="-1">${escapeHtml(title)}</h3>${action}</div>${content}</section>`;
}

function action(label: string, name: string, id = "", disabled = false): string {
  return `<button class="settings-action-button" type="button" data-plugin-action="${name}"${id ? ` data-plugin-id="${escapeHtml(id)}"` : ""}${disabled ? " disabled" : ""}>${escapeHtml(label)}</button>`;
}

function iconAction(icon: IconName, label: string, name: string, id = "", disabled = false, extra = ""): string {
  return `<button class="settings-action-button is-icon-only plugin-icon-action ${extra}" type="button" data-plugin-action="${name}"${id ? ` data-plugin-id="${escapeHtml(id)}"` : ""} aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}"${disabled ? " disabled" : ""}><span class="btn-icon">${iconMarkup(icon)}</span></button>`;
}

function monogram(manifest: PluginManifest): string {
  const letters = manifest.name.trim().split(/\s+/u).slice(0, 2).map((word) => Array.from(word)[0] ?? "").join("").toLocaleUpperCase();
  return `<span class="plugin-mark" aria-hidden="true">${escapeHtml(letters)}</span>`;
}

function pluginSwitch(record: PluginRecord, disabled: boolean): string {
  return `<button class="switch plugin-toggle${record.enabled ? " is-on" : ""}" type="button" role="switch" aria-checked="${record.enabled}" aria-label="Enable ${escapeHtml(record.manifest.name)}" data-plugin-action="toggle" data-plugin-id="${escapeHtml(record.manifest.id)}"${disabled ? " disabled" : ""}><span class="switch-knob"></span></button>`;
}

function matches(manifest: PluginManifest, query: string): boolean {
  return [manifest.name, manifest.description, manifest.author, manifest.id].some((value) => value.toLocaleLowerCase().includes(query));
}

function statusText(record: PluginRecord): string {
  if (record.status === "running") return "Running";
  if (record.status === "error") return "Error";
  if (record.status === "safe-mode") return "Paused in safe mode";
  return record.enabled ? "Enabled" : "Disabled";
}

function installedSummary(record: PluginRecord): string {
  const { manifest, verification } = record;
  const trust = verification === "official" ? "Official" : verification === "invalid" ? "Invalid signature" : "Unverified";
  return `${manifest.author} · ${manifest.version} · ${statusText(record)} · ${trust}`;
}

export function mountPluginSettings(body: HTMLElement, dialog: HTMLDialogElement, options: PluginSettingsOptions): {
  render(): void;
  start(profileSwitch?: boolean): void;
  open(): void;
  dismiss(animate?: boolean): boolean;
  profileChanged(id: string | null): void;
} {
  let installed: PluginRecord[] = [];
  let catalogue: PluginCatalogue | null = null;
  let selection: Selection | null = null;
  let review: Review | null = null;
  let query = "";
  let filter: Filter = "all";
  let trustOpen = false;
  let busy = false;
  let refreshingList = false;
  let started = false;
  let message = "";
  let error = "";
  let settings: Record<string, PluginValue> = {};
  let safeMode = false;
  let safeModeSavingProfile: string | null | undefined;
  let logs: PluginLog[] = [];
  let detailReady = false;
  let currentProfile = options.profileId();
  let renderedProfile = currentProfile;
  let profileRefreshPending = false;
  let detailSequence = 0;
  let listSequence = 0;
  let closeTimer: number | null = null;
  let returnFocus: { action: string; id: string } | null = null;

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = ".waveplugin,application/zip";
  fileInput.hidden = true;
  dialog.appendChild(fileInput);

  const pluginDialog = document.createElement("dialog");
  pluginDialog.className = "update-dialog plugin-dialog";
  pluginDialog.id = "plugin-dialog";
  pluginDialog.setAttribute("aria-labelledby", "plugin-dialog-title");
  pluginDialog.innerHTML = `<div class="update-head">
    <h2 id="plugin-dialog-title">Plugin details</h2>
    <button class="pill icon-only" type="button" data-plugin-close aria-label="Close">
      <span class="btn-icon" data-icon="close">${iconMarkup("close")}</span>
    </button>
  </div><div class="update-body" data-plugin-detail></div>`;
  dialog.after(pluginDialog);
  const detailBody = pluginDialog.querySelector<HTMLElement>("[data-plugin-detail]")!;
  const dialogTitle = pluginDialog.querySelector<HTMLElement>("#plugin-dialog-title")!;

  const findInstalled = (id: string): PluginRecord | undefined => installed.find((record) => record.manifest.id === id);
  const findEntry = (id: string): PluginCatalogueEntry | undefined => catalogue?.plugins.find((entry) => entry.manifest.id === id);
  const panel = (): HTMLElement | null => body.querySelector<HTMLElement>("[data-plugin-settings]");

  const trustNotice = (view: "list" | "detail"): string => `<div class="plugin-trust${trustOpen ? " is-open" : ""}" data-plugin-trust>
    <button class="plugin-trust-toggle" type="button" data-plugin-trust-toggle aria-expanded="${trustOpen}" aria-controls="plugin-trust-${view}">
      <span>Plugins run as trusted code</span><span class="settings-category-chevron" aria-hidden="true"></span>
    </button>
    <div class="plugin-trust-content" id="plugin-trust-${view}" aria-hidden="${!trustOpen}"><div class="plugin-trust-inner">
      <p>${escapeHtml(TRUST_WARNING)}</p>
    </div></div>
  </div>`;

  const resultsHtml = (): string => {
    const search = query.trim().toLocaleLowerCase();
    const hasUpdate = (record: PluginRecord): boolean => {
      const entry = findEntry(record.manifest.id);
      return !!entry && compareVersions(entry.manifest.version, record.manifest.version) === 1;
    };
    const row = (manifest: PluginManifest, kind: "installed" | "catalogue", record?: PluginRecord): string => {
      const newer = !!record && hasUpdate(record);
      const summary = kind === "installed" && record ? installedSummary(record)
        : `${manifest.author} · ${manifest.version} · ${record ? newer ? "Update available" : "Installed" : "Available"}`;
      const quick = kind === "installed" && record ? pluginSwitch(record, busy)
        : newer || !record ? iconAction("download", `${newer ? "Review update for" : "Review installation of"} ${manifest.name}`, "prepare", manifest.id, busy)
        : '<span class="settings-hint plugin-installed">Installed</span>';
      return `<div class="plugin-card">
        <button class="plugin-card-open" type="button" data-plugin-action="${kind}" data-plugin-id="${escapeHtml(manifest.id)}"${busy ? " disabled" : ""}>
          ${monogram(manifest)}<span class="plugin-card-text">
            <span class="settings-label">${escapeHtml(manifest.name)}${newer ? ' <span class="plugin-update">Update</span>' : ""}</span>
            <span class="settings-hint plugin-description">${escapeHtml(manifest.description)}</span>
            <span class="settings-hint${kind === "installed" ? " plugin-summary" : ""}"${kind === "installed" ? ` data-plugin-summary title="${escapeHtml(summary)}"` : ""}>${escapeHtml(summary)}</span>
          </span>
        </button>${quick}
      </div>`;
    };
    const mine = installed.filter((record) => matches(record.manifest, search));
    const available = (catalogue?.plugins ?? []).filter((entry) => matches(entry.manifest, search));
    const catalogueHint = !catalogue ? "The catalogue has not been loaded."
      : catalogue.unpublished ? "No plugin releases have been published yet."
      : `${catalogue.error ? `${catalogue.cached ? "Showing the saved catalogue. " : ""}${catalogue.error} `
        : catalogue.cached ? "Showing the saved catalogue. Check for updates to refresh it. " : ""}Catalogue packages have not yet been verified.`;
    const group = (title: string, rows: string[], empty: string, hint = ""): string =>
      section(title, `${hint}${rows.join("") || `<p class="settings-hint plugin-empty">${empty}</p>`}`, `<span class="plugin-count">${rows.length}</span>`);
    const installedRows = mine.map((record) => row(record.manifest, "installed", record));
    const updates = mine.filter(hasUpdate).map((record) => row(record.manifest, "installed", record));
    const availableRows = available.map((entry) => row(entry.manifest, "catalogue", findInstalled(entry.manifest.id)));
    return filter === "updates"
      ? `<p class="settings-hint plugin-catalogue-hint">${escapeHtml(catalogueHint)}</p>${group("Updates", updates, search ? "No updates match your search." : "No updates found.")}`
      : group("Installed", installedRows, search ? "No installed plugins match your search." : "No plugins installed. Import a package or browse the catalogue.")
        + (filter === "all" ? group("Available", availableRows, search ? "No available plugins match your search." : "No catalogue plugins are available. You can still import a .waveplugin file.", `<p class="settings-hint plugin-catalogue-hint">${escapeHtml(catalogueHint)}</p>`) : "");
  };

  const listHtml = (): string => {
    const filters: { value: Filter; label: string }[] = [
      { value: "all", label: "All" }, { value: "installed", label: "Installed" }, { value: "updates", label: "Updates" },
    ];
    return `<div class="plugin-tools">
      <div class="plugin-search-wrap"><span class="btn-icon" aria-hidden="true">${iconMarkup("search")}</span>
        <input class="plugin-search" type="search" data-plugin-search aria-label="Search installed and available plugins" placeholder="Search plugins" autocomplete="off" value="${escapeHtml(query)}">
        ${query ? iconAction("close", "Clear search", "clear") : ""}
      </div>
      ${iconAction("import", "Import plugin", "import", "", busy || !started)}${iconAction("refresh", "Check for updates", "refresh", "", busy || !started)}
    </div>
    ${segmentedHtml("Show plugins", "plugin-filter", filter, filters, "plugin-filters")}
    ${trustNotice("list")}
    ${section("Startup", `<div class="settings-row"><div class="settings-text">
      <span class="settings-label">Safe mode</span>
      <span class="settings-hint">Pause plugins in this profile on startup. Changes take effect after restarting Wave.</span>
    </div><button class="switch${safeMode ? " is-on" : ""}" type="button" role="switch" aria-checked="${safeMode}" aria-label="Safe mode" data-plugin-action="safe-mode"${safeModeSavingProfile !== undefined ? ' aria-busy="true" aria-disabled="true"' : ""}${busy || !started ? " disabled" : ""}><span class="switch-knob"></span></button></div>`)}
    ${refreshingList ? '<div class="refresh-indicator" role="status" aria-label="Refreshing plugins"><span class="refresh-spinner" aria-hidden="true"></span></div>' : ""}
    <div data-plugin-results aria-live="polite">${resultsHtml()}</div>`;
  };

  const open = (): void => placeSegmentThumb(panel()?.querySelector<HTMLElement>(".plugin-filters") ?? null, false);

  const settingsHtml = (record: PluginRecord): string => {
    const declared = record.manifest.settings ?? [];
    if (!declared.length) return '<p class="settings-hint">This plugin has no settings.</p>';
    if (!detailReady) return `<p class="settings-hint">${busy ? "Loading plugin settings..." : "Plugin settings could not be loaded. Refresh the details to try again."}</p>`;
    return declared.map((setting, index) => {
      const stored = settings[setting.key];
      const value = typeof stored === (setting.type === "text" ? "string" : setting.type) ? stored : setting.default;
      const id = `plugin-setting-${index}`;
      const input = setting.type === "boolean"
        ? `<button class="switch${value === true ? " is-on" : ""}" id="${id}" type="button" role="switch" aria-checked="${value === true}" aria-label="${escapeHtml(setting.label)}" data-plugin-action="setting-toggle" data-plugin-id="${escapeHtml(setting.key)}"${busy ? " disabled" : ""}><span class="switch-knob"></span></button>`
        : `<input class="plugin-setting-input" id="${id}" type="${setting.type === "number" ? "number" : "text"}"${setting.type === "number" ? ' step="any"' : ""} data-plugin-setting="${escapeHtml(setting.key)}" value="${escapeHtml(String(value))}"${busy ? " disabled" : ""}>`;
      return `<div class="settings-row plugin-setting-row"><div class="settings-text">${setting.type === "boolean" ? `<span class="settings-label">${escapeHtml(setting.label)}</span>` : `<label class="settings-label" for="${id}">${escapeHtml(setting.label)}</label>`}${setting.description ? `<span class="settings-hint">${escapeHtml(setting.description)}</span>` : ""}</div>${input}</div>`;
    }).join("");
  };

  const logsHtml = (): string => {
    if (!detailReady) return `<p class="settings-hint">${busy ? "Loading plugin logs..." : "Plugin logs could not be loaded."}</p>`;
    if (!logs.length) return '<p class="settings-hint">No log messages for this plugin.</p>';
    return `<ol class="plugin-logs">${logs.slice().reverse().map((entry) => {
      const date = new Date(entry.time);
      const time = Number.isNaN(date.getTime()) ? "Unknown time" : date.toLocaleString("en-GB");
      return `<li><span>${escapeHtml(time)} · ${escapeHtml(entry.level)}</span><pre>${escapeHtml(entry.message)}</pre></li>`;
    }).join("")}</ol>`;
  };

  const detailHtml = (): string => {
    if (!selection) return listHtml();
    const record = selection.kind === "installed" ? findInstalled(selection.id) : undefined;
    const entry = findEntry(selection.id);
    const manifest = record?.manifest ?? entry?.manifest;
    if (!manifest) return '<p class="settings-hint">This plugin is no longer available.</p>';
    const installedRecord = findInstalled(manifest.id);
    const comparison = installedRecord && entry ? compareVersions(entry.manifest.version, installedRecord.manifest.version) : null;
    const candidate = !installedRecord || comparison === 1;
    const links = [manifest.documentation && ["Documentation", manifest.documentation], manifest.homepage && ["Homepage", manifest.homepage]]
      .filter((item): item is string[] => !!item && /^https?:\/\//i.test(item[1]));
    const linkActions = links.map(([label, url]) => `<button class="settings-action-button" type="button" data-plugin-action="link" data-plugin-url="${escapeHtml(url)}">${escapeHtml(label)}</button>`).join("");
    const controls = record
      ? `${pluginSwitch(record, busy)}<span class="settings-label plugin-state" data-plugin-status>${escapeHtml(statusText(record))}</span>${comparison === 1 ? action("Review update", "prepare", manifest.id, busy) : ""}${iconAction("refresh", "Reload plugin", "reload", manifest.id, busy || !record.enabled)}${iconAction("editor-trash", "Remove plugin", "remove", manifest.id, busy, "is-danger")}`
      : candidate ? action(installedRecord ? "Review update" : "Review installation", "prepare", manifest.id, busy) : '<span class="settings-hint">Already installed</span>';
    const origin = record ? `${record.source === "catalogue" ? "Official catalogue" : "Imported file"} · ${trustText(record.verification)}`
      : "Official catalogue · Package not yet verified";
    return `<div class="plugin-hero">${monogram(manifest)}<div class="plugin-card-text"><h3 data-plugin-heading tabindex="-1">${escapeHtml(manifest.name)}</h3><p class="settings-hint">${escapeHtml(manifest.description)}</p></div></div>
      <div class="plugin-actions plugin-control-bar">${controls}</div>
      ${trustNotice("detail")}
      ${record && record.verification !== "official" ? `<p class="plugin-warning" role="note">${escapeHtml(trustText(record.verification))}. Only enable this plugin if you trust its source.</p>` : ""}
      ${record ? section("Settings", settingsHtml(record)) : ""}
      ${section("Declared capabilities", `${capabilitiesHtml(manifest)}<p class="settings-hint">These describe intent; trusted code is not restricted to this list.</p>`)}
      ${section("Details", `<dl class="plugin-facts">
        <div><dt>Author</dt><dd>${escapeHtml(manifest.author)}</dd></div><div><dt>Plugin ID</dt><dd>${escapeHtml(manifest.id)}</dd></div>
        <div><dt>Version</dt><dd>${escapeHtml(manifest.version)}</dd></div><div><dt>Source and verification</dt><dd>${escapeHtml(origin)}</dd></div>
        ${record ? `<div><dt>Status</dt><dd data-plugin-status>${escapeHtml(statusText(record))}</dd></div>` : ""}
        ${installedRecord && entry ? `<div><dt>Installed / catalogue</dt><dd>${escapeHtml(installedRecord.manifest.version)} / ${escapeHtml(entry.manifest.version)}${comparison === 1 ? " (update available)" : ""}</dd></div>` : ""}
        <div><dt>Compatibility</dt><dd>${escapeHtml(compatibility(manifest, options.appVersion()).text)}</dd></div></dl>
        ${record ? `<div data-plugin-record-error>${record.error ? `<p class="plugin-error" role="alert">${escapeHtml(record.error)}</p>` : ""}</div>` : ""}
        ${linkActions ? `<div class="plugin-actions">${linkActions}</div>` : ""}`)}
      ${record ? section("Logs", `<div data-plugin-logs>${logsHtml()}</div>`, iconAction("refresh", "Refresh logs", "logs", manifest.id, busy)) : ""}`;
  };

  const reviewHtml = (pending: Review): string => {
    const { manifest, verification } = pending.preview;
    const old = pending.previous;
    const match = compatibility(manifest, options.appVersion());
    const replacementBlocked = old?.verification === "official" && verification !== "official";
    const newer = old ? compareVersions(manifest.version, old.manifest.version) : 1;
    const blocked = replacementBlocked || newer !== 1 || match.incompatible;
    return `<div class="plugin-hero">${monogram(manifest)}<div class="plugin-card-text"><h3 data-plugin-heading tabindex="-1">${old ? "Review update" : "Review installation"}: ${escapeHtml(manifest.name)}</h3>
      <p class="settings-hint">Review the inspected package before continuing. Installing does not enable a new plugin.</p></div></div>
      <p class="plugin-notice">${escapeHtml(TRUST_WARNING)}</p>
      <p class="${verification === "official" ? "plugin-verified" : "plugin-warning"}" role="note">${escapeHtml(trustText(verification))}. ${verification === "official" ? "A verified signature confirms origin and integrity, not safety." : "The publisher and contents could not be verified. Only install this plugin if you trust its source."}</p>
      ${section("Declared capabilities", capabilitiesHtml(manifest))}
      ${old ? section("Changed capabilities", `${changesHtml(old.manifest, manifest)}<p class="settings-hint">Plugin settings and data are preserved. If the update fails, the previous version remains available.</p>`) : ""}
      ${section("Package", `<dl class="plugin-facts"><div><dt>Name</dt><dd>${escapeHtml(manifest.name)}</dd></div>
        <div><dt>Plugin ID</dt><dd>${escapeHtml(manifest.id)}</dd></div><div><dt>Author</dt><dd>${escapeHtml(manifest.author)}</dd></div>
        <div><dt>Source</dt><dd>${pending.kind === "import" ? "Imported file" : "Official catalogue"}</dd></div>
        <div><dt>Version</dt><dd>${old ? `${escapeHtml(old.manifest.version)} → ` : ""}${escapeHtml(manifest.version)}</dd></div>
        <div><dt>Compatibility</dt><dd>${escapeHtml(match.text)}</dd></div></dl><p class="settings-hint">${escapeHtml(manifest.description)}</p>`)}
      ${replacementBlocked ? '<p class="plugin-error" role="alert">An official plugin cannot be replaced by an unverified or invalid package.</p>' : ""}
      ${old && newer !== 1 ? '<p class="plugin-error" role="alert">The inspected version is not newer than the installed version.</p>' : ""}
      ${match.incompatible ? '<p class="plugin-error" role="alert">This plugin is not compatible with this version of Wave.</p>' : ""}
      <div class="plugin-actions plugin-review-actions"><button class="pill is-on" type="button" data-plugin-action="confirm-review"${busy || blocked ? " disabled" : ""}>${old ? "Confirm update" : "Install disabled"}</button></div>`;
  };

  const hideDialog = (animate = true): void => {
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
    const finish = (): void => {
      closeTimer = null;
      if (pluginDialog.open) pluginDialog.close();
      pluginDialog.style.height = "";
      releaseOverlay(dismiss, "popup");
      if (dialog.open && !dialog.classList.contains("is-closed") && returnFocus) {
        const target = returnFocus;
        const buttons = panel()?.querySelectorAll<HTMLButtonElement>("[data-plugin-action]") ?? [];
        const focus = Array.from(buttons).find((button) => button.dataset.pluginAction === target.action
          && (button.dataset.pluginId ?? "") === target.id)
          ?? Array.from(buttons).find((button) => button.dataset.pluginAction === "installed" && button.dataset.pluginId === target.id);
        (focus ?? panel()?.querySelector<HTMLElement>("[data-plugin-search]"))?.focus({ preventScroll: true });
      }
      returnFocus = null;
    };
    if (!pluginDialog.open || !animate) {
      finish();
      return;
    }
    pluginDialog.classList.add("is-closed");
    closeTimer = window.setTimeout(finish, 220);
  };

  const dismiss = (animate = true): boolean => {
    if (busy && pluginDialog.open && !pluginDialog.classList.contains("is-closed")) return false;
    if (!pluginDialog.open && !selection && !review) return true;
    selection = null;
    review = null;
    detailSequence += 1;
    error = "";
    hideDialog(animate);
    render();
    return true;
  };

  const renderRoot = (root: HTMLElement, html: string): void => {
    const active = document.activeElement instanceof HTMLElement && root.contains(document.activeElement) ? document.activeElement : null;
    const input = active instanceof HTMLInputElement ? active : null;
    const activeSearch = input?.dataset.pluginSearch !== undefined;
    const activeSetting = currentProfile === renderedProfile ? input?.dataset.pluginSetting : undefined;
    const activeButton = active instanceof HTMLButtonElement ? active : null;
    const oldValue = input?.value;
    const selectionStart = input && input.type !== "number" && input.type !== "checkbox" ? input.selectionStart : null;
    const selectionEnd = input && input.type !== "number" && input.type !== "checkbox" ? input.selectionEnd : null;
    root.innerHTML = html;
    const replacement = activeSearch ? root.querySelector<HTMLInputElement>("[data-plugin-search]")
      : activeSetting !== undefined ? Array.from(root.querySelectorAll<HTMLInputElement>("[data-plugin-setting]")).find((item) => item.dataset.pluginSetting === activeSetting) : null;
    if (replacement && !replacement.disabled) {
      if (oldValue !== undefined && replacement.type !== "checkbox") replacement.value = oldValue;
      replacement.focus({ preventScroll: true });
      if (selectionStart !== null && selectionEnd !== null) replacement.setSelectionRange(selectionStart, selectionEnd);
    } else if (active) {
      const button = activeButton && Array.from(root.querySelectorAll<HTMLButtonElement>("[data-plugin-action]"))
        .find((item) => !item.disabled && item.dataset.pluginAction === activeButton.dataset.pluginAction && item.dataset.pluginId === activeButton.dataset.pluginId);
      (button || root.querySelector<HTMLElement>("[data-plugin-heading]"))?.focus({ preventScroll: true });
    }
  };

  const render = (): void => {
    const root = panel();
    if (!root) return;
    const showingDetail = !!selection || !!review;
    const status = `${error ? `<p class="plugin-error" role="alert">${escapeHtml(error)}</p>` : ""}${message ? `<p class="settings-hint plugin-message" role="status">${escapeHtml(message)}</p>` : ""}${!started ? '<p class="settings-hint" role="status">Preparing plugins...</p>' : busy && !refreshingList ? '<p class="settings-hint" role="status">Working...</p>' : ""}`;
    renderRoot(root, `${showingDetail ? "" : status}${listHtml()}`);
    placeSegmentThumb(root.querySelector<HTMLElement>(".plugin-filters"), false);
    if (showingDetail) {
      pluginDialog.style.height = "";
      dialogTitle.textContent = review ? "Review plugin" : "Plugin details";
      renderRoot(detailBody, `${status}${review ? reviewHtml(review) : detailHtml()}`);
      if (closeTimer !== null) {
        window.clearTimeout(closeTimer);
        closeTimer = null;
      }
      if (!pluginDialog.open || pluginDialog.classList.contains("is-closed")) {
        if (claimOverlay(dismiss, "popup") === "blocked") {
          selection = null;
          review = null;
          return;
        }
        pluginDialog.classList.add("is-closed");
        if (!pluginDialog.open) pluginDialog.showModal();
        detailBody.scrollTop = 0;
        void pluginDialog.offsetWidth;
        pluginDialog.classList.remove("is-closed");
      }
    } else if (pluginDialog.open && !pluginDialog.classList.contains("is-closed")) {
      hideDialog();
    }
    renderedProfile = currentProfile;
  };

  const loadInstalled = async (): Promise<void> => {
    const sequence = ++listSequence;
    const [records, savedSafeMode] = await Promise.all([plugins.listInstalled(), plugins.getSafeMode()]);
    if (sequence === listSequence) {
      installed = records;
      if (safeModeSavingProfile !== currentProfile) safeMode = savedSafeMode;
    }
  };

  const loadCatalogue = async (refresh = false, cacheOnly = false): Promise<void> => {
    try {
      catalogue = await plugins.catalogue(refresh, cacheOnly);
      if (catalogue.unpublished) {
        try { window.sessionStorage.removeItem(CATALOGUE_CHECK_KEY); } catch {}
      }
    } catch (reason) {
      catalogue = {
        plugins: catalogue?.plugins ?? [],
        cached: catalogue !== null,
        error: reason instanceof Error ? reason.message : String(reason),
      };
    }
  };

  const loadDetail = async (): Promise<void> => {
    const id = selection?.kind === "installed" ? selection.id : "";
    const sequence = ++detailSequence;
    if (!id) {
      settings = {};
      logs = [];
      detailReady = false;
      return;
    }
    try {
      const [nextSettings, nextLogs] = await Promise.all([plugins.getSettings(id), plugins.logs(id)]);
      if (sequence === detailSequence && selection?.kind === "installed" && selection.id === id) {
        settings = nextSettings;
        logs = nextLogs;
        detailReady = true;
      }
    } catch (reason) {
      if (sequence === detailSequence) detailReady = false;
      throw reason;
    }
  };

  const syncInstalled = (id: string): void => {
    const record = findInstalled(id);
    if (!record) return;
    for (const root of [panel(), detailBody]) {
      if (!root) continue;
      const button = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-plugin-action="toggle"]'))
        .find((item) => item.dataset.pluginId === id);
      if (!button) continue;
      paintSwitch(button, record.enabled);
      const summary = button.closest(".plugin-card")?.querySelector<HTMLElement>("[data-plugin-summary]");
      if (summary) {
        summary.textContent = installedSummary(record);
        summary.title = summary.textContent;
      }
    }
    if (selection?.kind !== "installed" || selection.id !== id) return;
    for (const status of detailBody.querySelectorAll<HTMLElement>("[data-plugin-status]")) status.textContent = statusText(record);
    const reload = detailBody.querySelector<HTMLButtonElement>('[data-plugin-action="reload"]');
    if (reload) reload.disabled = !record.enabled;
    const logList = detailBody.querySelector<HTMLElement>("[data-plugin-logs]");
    const recordError = detailBody.querySelector<HTMLElement>("[data-plugin-record-error]");
    const nextLogs = logsHtml();
    const nextError = record.error ? `<p class="plugin-error" role="alert">${escapeHtml(record.error)}</p>` : "";
    if ((logList && logList.innerHTML !== nextLogs) || (recordError && recordError.innerHTML !== nextError)) {
      if (device() === "desktop" && !pluginDialog.style.height) {
        pluginDialog.style.height = `${pluginDialog.getBoundingClientRect().height}px`;
      }
      if (logList) logList.innerHTML = nextLogs;
      if (recordError) recordError.innerHTML = nextError;
    }
  };

  const performSwitch = async (button: HTMLButtonElement, work: () => Promise<void>): Promise<void> => {
    if (busy) return;
    const previousError = error;
    const inputs = Array.from(detailBody.querySelectorAll<HTMLInputElement>("[data-plugin-setting]:not(:disabled)"));
    let failed = false;
    busy = true;
    for (const input of inputs) input.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.setAttribute("aria-disabled", "true");
    try {
      await work();
      if (previousError && error === previousError) error = "";
    } catch (reason) {
      error = reason instanceof Error ? reason.message : String(reason);
      message = "";
      failed = true;
    } finally {
      busy = false;
      for (const input of inputs) input.disabled = false;
      button.removeAttribute("aria-busy");
      button.removeAttribute("aria-disabled");
      if (profileRefreshPending) {
        profileRefreshPending = false;
        selection = null;
        review = null;
        void perform(loadInstalled);
      } else if (failed || previousError || !button.isConnected) {
        render();
      }
    }
  };

  const perform = async (work: () => Promise<void>, listRefresh = false): Promise<void> => {
    if (busy) return;
    const focusRoot = detailBody.contains(document.activeElement) ? detailBody : panel();
    const focused = document.activeElement instanceof HTMLButtonElement && focusRoot?.contains(document.activeElement)
      ? { action: document.activeElement.dataset.pluginAction, id: document.activeElement.dataset.pluginId } : null;
    busy = true;
    refreshingList = listRefresh;
    error = "";
    message = "";
    render();
    try {
      await work();
    } catch (reason) {
      error = reason instanceof Error ? reason.message : String(reason);
    } finally {
      busy = false;
      refreshingList = false;
      if (profileRefreshPending) {
        profileRefreshPending = false;
        selection = null;
        review = null;
        void perform(loadInstalled);
      } else {
        render();
        const root = pluginDialog.open && selection ? detailBody : panel();
        if (focused?.action && root?.contains(document.activeElement) && document.activeElement?.hasAttribute("data-plugin-heading")) {
          Array.from(root.querySelectorAll<HTMLButtonElement>("[data-plugin-action]"))
            .find((button) => !button.disabled && button.dataset.pluginAction === focused.action && button.dataset.pluginId === focused.id)
            ?.focus({ preventScroll: true });
        }
      }
    }
  };

  const inspect = async (pending: { kind: "import"; file: File } | { kind: "catalogue"; entry: PluginCatalogueEntry }): Promise<void> => {
    const profile = currentProfile;
    const preview = pending.kind === "import" ? await plugins.inspectPackage(pending.file) : await plugins.inspectCatalogue(pending.entry);
    if (pending.kind === "catalogue" && (preview.manifest.id !== pending.entry.manifest.id || preview.manifest.version !== pending.entry.manifest.version)) {
      throw new Error("The downloaded package does not match the catalogue entry. Refresh the catalogue and try again.");
    }
    await loadInstalled();
    if (profile !== currentProfile) throw new Error("The profile changed while inspecting the plugin. Review the package again.");
    const previous = findInstalled(preview.manifest.id);
    review = {
      ...pending,
      profile,
      preview: JSON.parse(JSON.stringify(preview)) as PluginPreview,
      previous: previous ? JSON.parse(JSON.stringify(previous)) as PluginRecord : undefined,
    };
    detailBody.scrollTop = 0;
  };

  const back = (): boolean => {
    if (busy) return true;
    if (review && selection) {
      review = null;
      error = "";
      render();
      detailBody.querySelector<HTMLElement>('[data-plugin-action="prepare"]')?.focus({ preventScroll: true });
      return true;
    }
    return dismiss();
  };

  const ask = <T>(question: () => Promise<T>): Promise<T> =>
    pluginDialog.open && !pluginDialog.classList.contains("is-closed")
      ? withOverlayOpen(pluginDialog, dismiss, question, "popup")
      : question();

  const start = (profileSwitch = false): void => {
    if (started) return;
    started = true;
    let checked = false;
    try {
      checked = profileSwitch && window.sessionStorage.getItem(CATALOGUE_CHECK_KEY) === "1";
      window.sessionStorage.setItem(CATALOGUE_CHECK_KEY, "1");
    } catch {}
    void perform(async () => {
      const [result] = await Promise.allSettled([loadInstalled(), loadCatalogue(!checked, checked)]);
      if (result.status === "rejected") throw result.reason;
    });
  };

  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (file) void perform(() => inspect({ kind: "import", file }));
  });

  pluginDialog.querySelector("[data-plugin-close]")?.addEventListener("click", () => back());
  pluginDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    back();
  });
  listenForBackdropPress(pluginDialog, () => {
    if (device() === "desktop") back();
  });

  body.addEventListener("input", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.dataset.pluginSearch === undefined) return;
    query = input.value;
    render();
  });

  detailBody.addEventListener("change", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.dataset.pluginSetting === undefined ||
        currentProfile !== renderedProfile || selection?.kind !== "installed") return;
    const id = selection.id;
    const key = input.dataset.pluginSetting;
    const declaration = findInstalled(id)?.manifest.settings?.find((setting) => setting.key === key);
    if (!declaration) return;
    const value = declaration.type === "boolean" ? input.checked : declaration.type === "number" ? Number(input.value) : input.value;
    if (declaration.type === "number" && (input.value.trim() === "" || !Number.isFinite(value))) {
      error = "Enter a valid number.";
      input.setAttribute("aria-invalid", "true");
      render();
      return;
    }
    void perform(async () => {
      await plugins.setSetting(id, key, value);
      settings = await plugins.getSettings(id);
      message = "Plugin setting saved.";
    });
  });

  const onClick = (event: Event): void => {
    const trustButton = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-plugin-trust-toggle]");
    if (trustButton && (panel()?.contains(trustButton) || detailBody.contains(trustButton))) {
      const trust = trustButton.closest<HTMLElement>("[data-plugin-trust]");
      trustOpen = !trustOpen;
      trustButton.setAttribute("aria-expanded", String(trustOpen));
      trust?.classList.toggle("is-open", trustOpen);
      trust?.querySelector<HTMLElement>(".plugin-trust-content")?.setAttribute("aria-hidden", String(!trustOpen));
      return;
    }
    const filterButton = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-plugin-filter]");
    if (filterButton && panel()?.contains(filterButton) && !busy) {
      const value = filterButton.dataset.pluginFilter;
      if (value === "all" || value === "installed" || value === "updates") {
        filter = value;
        paintChoice(filterButton, ".segmented", "[data-plugin-filter]");
        placeSegmentThumb(filterButton.closest<HTMLElement>(".segmented"), true);
        const results = panel()?.querySelector<HTMLElement>("[data-plugin-results]");
        if (results) results.innerHTML = resultsHtml();
      }
      return;
    }
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-plugin-action]");
    if (!button || button.disabled || busy || !started || (!panel()?.contains(button) && !detailBody.contains(button))) return;
    const name = button.dataset.pluginAction;
    const id = button.dataset.pluginId ?? "";
    if (!pluginDialog.open && (name === "installed" || name === "catalogue" || name === "prepare" || name === "import")) {
      returnFocus = { action: name, id };
    }
    if (name === "clear") {
      query = "";
      render();
      panel()?.querySelector<HTMLInputElement>("[data-plugin-search]")?.focus({ preventScroll: true });
    } else if (name === "safe-mode" && currentProfile === renderedProfile && safeModeSavingProfile === undefined) {
      const profile = currentProfile;
      const previous = safeMode;
      const previousError = error;
      safeMode = !safeMode;
      const next = safeMode;
      safeModeSavingProfile = profile;
      paintSwitch(button, next);
      button.setAttribute("aria-busy", "true");
      button.setAttribute("aria-disabled", "true");
      void plugins.setSafeMode(next).then(() => {
        if (currentProfile === profile) safeMode = next;
        if (previousError && error === previousError) {
          error = "";
          render();
        }
      }).catch((reason: unknown) => {
        if (currentProfile === profile) safeMode = previous;
        error = reason instanceof Error ? reason.message : String(reason);
        message = "";
        render();
      }).finally(() => {
        safeModeSavingProfile = undefined;
        const current = panel()?.querySelector<HTMLButtonElement>('[data-plugin-action="safe-mode"]');
        paintSwitch(current ?? null, safeMode);
        current?.removeAttribute("aria-busy");
        current?.removeAttribute("aria-disabled");
      });
    } else if (name === "setting-toggle" && currentProfile === renderedProfile && selection?.kind === "installed") {
      const pluginId = selection.id;
      const declaration = findInstalled(pluginId)?.manifest.settings?.find((setting) => setting.key === id && setting.type === "boolean");
      if (!declaration) return;
      const stored = settings[id];
      const value = typeof stored === "boolean" ? stored : declaration.default === true;
      void performSwitch(button, async () => {
        await plugins.setSetting(pluginId, id, !value);
        settings = await plugins.getSettings(pluginId);
        if (selection?.kind === "installed" && selection.id === pluginId) {
          paintSwitch(button, settings[id] === true);
        }
      });
    } else if (name === "import") {
      fileInput.click();
    } else if (name === "installed" || name === "catalogue") {
      selection = { kind: name, id };
      settings = {};
      logs = [];
      detailReady = false;
      detailBody.scrollTop = 0;
      void perform(loadDetail);
    } else if (name === "refresh") {
      void perform(async () => {
        await loadCatalogue(true);
        await loadInstalled();
      }, true);
    } else if (name === "prepare") {
      const entry = findEntry(id);
      if (entry) void perform(() => inspect({ kind: "catalogue", entry }));
    } else if (name === "confirm-review" && review) {
      const pending = review;
      void perform(async () => {
        await loadInstalled();
        if (pending.profile !== currentProfile) throw new Error("The profile changed while reviewing the plugin. Review the package again.");
        const current = findInstalled(pending.preview.manifest.id);
        if (JSON.stringify(current ?? null) !== JSON.stringify(pending.previous ?? null)) {
          review = null;
          throw new Error("The installed plugin changed while you were reviewing it. Review the package again.");
        }
        if (current?.verification === "official" && pending.preview.verification !== "official") {
          throw new Error("An official plugin cannot be replaced by an unverified or invalid package.");
        }
        if (pending.kind === "import") await plugins.importPackage(pending.file, !!current);
        else await plugins.installCatalogue(pending.entry, !!current);
        await loadInstalled();
        selection = { kind: "installed", id: pending.preview.manifest.id };
        review = null;
        await loadDetail();
        message = current ? "Plugin updated; its settings and data were kept." : "Plugin installed disabled. Review its details before enabling it.";
        detailBody.scrollTop = 0;
      });
    } else if (name === "toggle") {
      const record = findInstalled(id);
      if (!record) return;
      const wasEnabled = record.enabled;
      const reviewedRecord = JSON.stringify(record);
      void performSwitch(button, async () => {
        if (!wasEnabled && !(await ask(() => options.confirm({
          title: `Enable ${record.manifest.name}?`,
          message: `${TRUST_WARNING} Source: ${record.source === "catalogue" ? "Official catalogue" : "Imported file"}. ${trustText(record.verification)}. ${record.verification === "official" ? "A verified signature does not guarantee safety." : "Only enable it if you trust its source."} Declared capabilities: ${(record.manifest.capabilities ?? []).join(", ") || "none"}.`,
          confirmLabel: "Enable plugin",
        })))) return;
        if (!wasEnabled) {
          await loadInstalled();
          if (JSON.stringify(findInstalled(id)) !== reviewedRecord) {
            throw new Error("The installed plugin changed while you were reviewing it. Review it again before enabling.");
          }
        }
        await plugins.setEnabled(id, !wasEnabled, wasEnabled ? undefined : record.approvalToken);
        await loadInstalled();
        await loadDetail();
        syncInstalled(id);
      });
    } else if (name === "remove") {
      const record = findInstalled(id);
      if (!record) return;
      void perform(async () => {
        if (!(await ask(() => options.confirm({
          title: `Delete ${record.manifest.name}?`,
          message: "The plugin will be removed from all profiles. Its saved data and settings will be kept.",
          confirmLabel: "Delete",
          danger: true,
        })))) return;
        await plugins.remove(id, false);
        await loadInstalled();
        selection = null;
        message = "Plugin removed.";
      });
    } else if (name === "reload") {
      void perform(async () => {
        await plugins.reload(id);
        await loadInstalled();
        await loadDetail();
        message = "Plugin reloaded.";
      });
    } else if (name === "logs") {
      void perform(async () => {
        if (detailReady) logs = await plugins.logs(id);
        else await loadDetail();
      });
    } else if (name === "link") {
      const url = button.dataset.pluginUrl;
      if (url && /^https?:\/\//i.test(url)) void perform(() => openUrl(url));
    }
  };
  body.addEventListener("click", onClick);
  detailBody.addEventListener("click", onClick);
  const onTrustKeyDown = (event: KeyboardEvent): void => {
    if (event.key === " " && event.target instanceof HTMLButtonElement && event.target.hasAttribute("data-plugin-trust-toggle")) {
      event.stopPropagation();
    }
  };
  body.addEventListener("keydown", onTrustKeyDown);
  detailBody.addEventListener("keydown", onTrustKeyDown);

  plugins.subscribe(() => {
    if (!started || busy) return;
    void loadInstalled().then(loadDetail).then(render).catch((reason: unknown) => {
      error = reason instanceof Error ? reason.message : String(reason);
      render();
    });
  });

  const profileChanged = (id: string | null): void => {
    if (id === currentProfile) return;
    currentProfile = id;
    selection = null;
    review = null;
    settings = {};
    logs = [];
    detailReady = false;
    detailSequence += 1;
    error = "";
    message = "Profile changed. Review plugin settings and approvals for the current profile.";
    if (busy) {
      profileRefreshPending = true;
    } else if (started) {
      void perform(loadInstalled);
    } else {
      render();
    }
  };

  return { render, start, open, dismiss, profileChanged };
}
