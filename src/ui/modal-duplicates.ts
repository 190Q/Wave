import {
  duplicateDifferences,
  duplicateRemovalIds,
  findDuplicateGroups,
  type DuplicateGroup,
  type DuplicateKeepMode,
} from "../lib/duplicates";
import { escapeHtml, formatDuration, plural } from "../lib/format";
import { deleteTracks, getState, subscribe } from "../lib/state";
import type { Track } from "../types";
import { confirmDialog } from "./popup-confirm";
import { claimOverlay, listenForBackdropPress, releaseOverlay, withOverlayOpen } from "./overlay-coordinator";
import { pathLinkHtml } from "./path-links";

const DIALOG_MS = 220;

let showReview: (() => void) | null = null;

export function openDuplicateReview(): void {
  showReview?.();
}

export function mountDuplicates(): void {
  const dialog = element<HTMLDialogElement>("duplicate-dialog");
  const close = element("duplicate-close");
  const summary = element("duplicate-summary");
  const groupsHost = element("duplicate-groups-content");
  const replace = element<HTMLButtonElement>("duplicate-replace");
  if (!dialog || !close || !summary || !groupsHost || !replace) return;

  let groups: DuplicateGroup[] = [];
  let sourceTracks: Track[] | null = null;
  let mode: DuplicateKeepMode = "latest";
  let manualKeepers = new Map<string, string>();
  let closeTimer: number | null = null;

  const removalIds = (): string[] => duplicateRemovalIds(groups, mode, manualKeepers);

  const refreshSummary = (): void => {
    const count = removalIds().length;
    replace.disabled = groups.length === 0;
    for (const button of dialog.querySelectorAll<HTMLButtonElement>("[data-duplicate-mode]")) {
      button.disabled = groups.length === 0;
    }
    replace.textContent = groups.length > 0 ? `Remove ${plural(count, "copy", "copies")}` : "No copies to remove";
    summary.textContent = groups.length > 0
      ? `${plural(groups.length, "duplicate group")} across ${plural(groups.reduce((total, group) => total + group.tracks.length, 0), "song")}. Choose one copy to keep in each group.`
      : "No duplicate songs found. Tracks need both a title and an artist tag to be compared.";
  };

  const renderGroups = (): void => {
    groupsHost.innerHTML = groups.map((group, index) =>
      groupHtml(group, index, manualKeepers.get(group.key) ?? group.latestId),
    ).join("");
    dialog.classList.toggle("is-manual", mode === "manual");
    refreshSummary();
  };

  const placeModeThumb = (animate: boolean): void => {
    const picker = dialog.querySelector<HTMLElement>(".duplicate-modes");
    const thumb = picker?.querySelector<HTMLElement>(".segmented-thumb");
    const chosen = picker?.querySelector<HTMLElement>(".segment.is-on");
    if (!picker || !thumb || !chosen) return;

    thumb.classList.toggle("no-anim", !animate);
    const top = Number.parseFloat(getComputedStyle(thumb).top) || 0;
    thumb.style.width = `${chosen.offsetWidth}px`;
    thumb.style.height = `${chosen.offsetHeight}px`;
    thumb.style.bottom = "auto";
    thumb.style.transform = `translate(${chosen.offsetLeft}px, ${chosen.offsetTop - top}px)`;
    if (!animate) {
      void thumb.offsetWidth;
      thumb.classList.remove("no-anim");
    }
  };

  const paintMode = (animate: boolean): void => {
    for (const button of dialog.querySelectorAll<HTMLButtonElement>("[data-duplicate-mode]")) {
      const selected = button.dataset.duplicateMode === mode;
      button.classList.toggle("is-on", selected);
      button.setAttribute("aria-pressed", String(selected));
    }
    dialog.classList.toggle("is-manual", mode === "manual");
    placeModeThumb(animate);
  };

  const chooseMode = (next: DuplicateKeepMode): void => {
    mode = next;
    paintMode(true);
    refreshSummary();
  };

  window.addEventListener("resize", () => placeModeThumb(false));

  const updateGroups = (tracks: Track[]): void => {
    const previous = manualKeepers;
    groups = findDuplicateGroups(tracks);
    manualKeepers = new Map(groups.map((group) => [
      group.key,
      group.tracks.some((track) => track.id === previous.get(group.key))
        ? previous.get(group.key)!
        : group.latestId,
    ]));
    sourceTracks = tracks;
    renderGroups();
  };

  const closeReview = (animate = true): boolean => {
    if (!dialog.open) {
      releaseOverlay(closeReview, "modal");
      return true;
    }
    if (!animate) {
      if (closeTimer !== null) {
        window.clearTimeout(closeTimer);
        closeTimer = null;
      }
      dialog.close();
      releaseOverlay(closeReview, "modal");
      return true;
    }
    if (dialog.classList.contains("is-closed")) return true;
    dialog.classList.add("is-closed");
    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      dialog.close();
      releaseOverlay(closeReview, "modal");
    }, DIALOG_MS);
    return true;
  };

  showReview = () => {
    if (closeTimer !== null) window.clearTimeout(closeTimer);
    closeTimer = null;
    if (claimOverlay(closeReview, "modal") === "blocked") return;
    mode = "latest";
    updateGroups(getState().tracks);
    dialog.classList.add("is-closed");
    if (!dialog.open) dialog.showModal();
    void dialog.offsetWidth;
    dialog.classList.remove("is-closed");
    paintMode(false);
  };

  dialog.addEventListener("change", (event) => {
    const target = event.target as HTMLElement;
    const keeperInput = target.closest<HTMLInputElement>("[data-keeper-input]");
    if (keeperInput?.checked) {
      const groupIndex = Number(keeperInput.dataset.keeperGroup);
      const group = groups[groupIndex];
      if (group) {
        manualKeepers.set(group.key, keeperInput.value);
        for (const card of groupsHost.querySelectorAll<HTMLElement>(`[data-keeper-card="${groupIndex}"]`)) {
          card.classList.toggle("is-kept", card.dataset.keeperId === keeperInput.value);
        }
      }
      refreshSummary();
    }
  });

  dialog.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const modeButton = target.closest<HTMLButtonElement>("[data-duplicate-mode]");
    if (modeButton?.dataset.duplicateMode) {
      chooseMode(modeButton.dataset.duplicateMode as DuplicateKeepMode);
      return;
    }

    if (target.closest("[data-duplicate-close]")) {
      closeReview();
    } else if (target.closest("[data-duplicate-replace]")) {
      void replaceCopies();
    } else if (mode === "manual") {
      const card = target.closest<HTMLElement>("[data-keeper-card]");
      const keeper = card?.querySelector<HTMLInputElement>("[data-keeper-input]");
      if (keeper && !keeper.checked) {
        keeper.checked = true;
        keeper.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
  });

  const replaceCopies = async (): Promise<void> => {
    const remove = removalIds();
    if (remove.length === 0) return;

    const confirmed = await withOverlayOpen(dialog, closeReview, () => confirmDialog({
      title: `Remove ${plural(remove.length, "duplicate copy", "duplicate copies")}?`,
      message: "The chosen copies stay in the library. Removed copies are also taken out of playlists; linked original files are kept.",
      confirmLabel: "Remove copies",
      danger: true,
    }), "modal");
    if (!confirmed) return;

    closeReview();
    const stillInLibrary = new Set(getState().tracks.map((track) => track.id));
    const existing = remove.filter((id) => stillInLibrary.has(id));
    if (existing.length > 0) await deleteTracks(existing);
  };

  close.addEventListener("click", () => closeReview());
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeReview();
  });
  listenForBackdropPress(dialog, closeReview);
  subscribe(() => {
    if (dialog.open && !dialog.classList.contains("is-closed") && getState().tracks !== sourceTracks) {
      updateGroups(getState().tracks);
    }
  });
}

function groupHtml(group: DuplicateGroup, groupIndex: number, keeperId: string): string {
  const differences = new Set(duplicateDifferences(group).map(({ label }) => label));
  const differenceSummary = differences.size > 0
    ? `Differences: ${[...differences].join(", ")}`
    : "No differences in the compared audio details";
  const longest = Math.max(...group.tracks.map((track) => track.durationMs));
  const shortest = Math.min(...group.tracks.map((track) => track.durationMs));
  const durationRange = longest > shortest
    ? `Length difference: ${longest - shortest < 1000 ? `${longest - shortest} ms` : formatDuration(longest - shortest)}`
    : "";

  return `<section class="duplicate-group">
    <header class="duplicate-group-head">
      <div>
        <h3>${escapeHtml(group.title)}</h3>
        <p>${escapeHtml(group.artist)} · ${plural(group.tracks.length, "copy", "copies")}</p>
      </div>
      <p class="duplicate-differences">${escapeHtml([differenceSummary, durationRange].filter(Boolean).join(" · "))}</p>
    </header>
    <div class="duplicate-tracks">
      ${group.tracks.map((track) => trackHtml(group, track, groupIndex, differences, keeperId)).join("")}
    </div>
  </section>`;
}

function trackHtml(
  group: DuplicateGroup,
  track: Track,
  groupIndex: number,
  differences: Set<string>,
  keeperId: string,
): string {
  const badges = [
    track.id === group.latestId ? "Latest added" : "",
    track.id === group.oldestId ? "Oldest added" : "",
  ].filter(Boolean);
  const album = track.album?.trim() || "Unknown";
  const format = [track.codec, track.audioExtension ? `.${track.audioExtension}` : ""].filter(Boolean).join(" · ") || "Unknown";
  const bitrate = track.bitrate === null ? "Unknown" : `${Math.round(track.bitrate / 1000)} kb/s`;
  const sampleRate = track.sampleRate === null ? "Unknown" : `${(track.sampleRate / 1000).toFixed(track.sampleRate % 1000 === 0 ? 0 : 1)} kHz`;
  const path = track.relativePath || track.path || "Unknown";

  return `<article class="duplicate-track${track.id === keeperId ? " is-kept" : ""}" data-keeper-card="${groupIndex}" data-keeper-id="${escapeHtml(track.id)}">
    <label class="duplicate-keeper">
      <input type="radio" name="duplicate-keeper-${groupIndex}" data-keeper-input data-keeper-group="${groupIndex}" value="${escapeHtml(track.id)}" aria-label="Keep ${escapeHtml(track.title)}"${track.id === keeperId ? " checked" : ""}>
    </label>
    <div class="duplicate-track-content">
      <div class="duplicate-track-head">
        <strong>${escapeHtml(track.title)}</strong>
        <span class="duplicate-badges">${badges.map((badge) => `<span>${badge}</span>`).join("")}</span>
        <time>${escapeHtml(addedDate(track.addedAt))}</time>
      </div>
      <div class="duplicate-specs">
        ${specHtml("Length", formatDuration(track.durationMs), differences.has("Length"))}
        ${specHtml("Album", album, differences.has("Album"))}
        ${specHtml("Year", track.year === null ? "Unknown" : String(track.year), differences.has("Year"))}
        ${specHtml("Genre", track.genre || "Unknown", differences.has("Genre"))}
        ${specHtml("Track", track.trackNo === null ? "Unknown" : String(track.trackNo), differences.has("Track number"))}
        ${specHtml("Disc", track.discNo === null ? "Unknown" : String(track.discNo), differences.has("Disc number"))}
        ${specHtml("Format", format, differences.has("Format"))}
        ${specHtml("Bitrate", bitrate, differences.has("Bitrate"))}
        ${specHtml("Sample rate", sampleRate, differences.has("Sample rate"))}
      </div>
      <p class="duplicate-path" title="${escapeHtml(path)}">
        <span>File</span>
        ${track.path
          ? pathLinkHtml(track.path, { label: path, className: "duplicate-path-link", ariaLabel: `Show ${path} in its folder` })
          : `<span class="duplicate-path-link">${escapeHtml(path)}</span>`}
      </p>
    </div>
  </article>`;
}

function specHtml(label: string, value: string, different: boolean): string {
  return `<div class="duplicate-spec${different ? " is-different" : ""}">
    <span>${escapeHtml(label)}</span>
    <strong>${escapeHtml(value)}</strong>
  </div>`;
}

function addedDate(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "Added date unknown";
  return `Added ${new Date(value).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}`;
}

function element<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}
