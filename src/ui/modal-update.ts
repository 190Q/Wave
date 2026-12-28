import { openUrl } from "@tauri-apps/plugin-opener";

import { device } from "../lib/device";
import { escapeHtml } from "../lib/format";
import { reduceMotionActive } from "../lib/motion";
import { getState, installUpdate, setNotice, subscribe } from "../lib/state";
import type { UpdateInfo, UpdateProgress } from "../types";
import { claimOverlay, listenForBackdropPress, releaseOverlay } from "./overlay-coordinator";
import { listenForSwipeUp } from "./swipe-dismiss";

/** Matches the dialog's open/close transition in the stylesheet. */
const DIALOG_MS = 220;

/** Set while the popup is mounted, so the settings panel can open it. */
let openUpdatePanel: (() => void) | null = null;

/** Opens the update popup, the same as clicking the notice. */
export function openUpdate(): void {
  openUpdatePanel?.();
}

export function mountUpdate(): void {
  const dialog = element<HTMLDialogElement>("update-dialog");
  const closeButton = element("update-close");
  const body = element("update-body");
  const releaseButton = element<HTMLButtonElement>("update-release");
  const installButton = element<HTMLButtonElement>("update-install");
  const toast = element("update-toast");
  const toastText = element("update-toast-text");
  const toastOpen = element("update-toast-open");
  const toastClose = element("update-toast-close");

  if (
    !dialog ||
    !closeButton ||
    !body ||
    !releaseButton ||
    !installButton ||
    !toast ||
    !toastText ||
    !toastOpen ||
    !toastClose
  ) {
    return;
  }

  /** The version whose notice has been dismissed, so it is not put back up. */
  let dismissed = "";
  let closeTimer: number | null = null;
  let scrollTop = 0;

  /** The popup's contents for whatever is known right now. */
  const render = (): void => {
    const { update, updateChecking, updateProgress, updateError } = getState();
    const previousScrollTop = body.scrollTop;

    if (!update) {
      const line = updateError ?? (updateChecking ? "Looking for a newer version..." : "Wave is up to date.");
      body.innerHTML = `<p class="update-hint">${escapeHtml(line)}</p>`;
      body.scrollTop = previousScrollTop;
      releaseButton.hidden = true;
      installButton.hidden = true;
      return;
    }

    body.innerHTML = [
      versionsHtml(update, getState().appVersion),
      featuresHtml(update),
      update.automatic ? "" : manualHintHtml(update),
      updateProgress && updateChecking
        ? `<p class="update-hint">Looking for a newer version...</p>`
        : updateProgress ? progressHtml(updateProgress) : "",
      updateError ? `<p class="update-hint is-error">${escapeHtml(updateError)}</p>` : "",
    ].join("");
    body.scrollTop = previousScrollTop;

    // Nothing can be chosen while it is coming down.
    const installing = updateProgress !== null;
    releaseButton.hidden = installing;
    releaseButton.textContent = update.automatic ? "View the release" : "Open the release page";
    releaseButton.classList.toggle("pill-strong", !update.automatic);
    installButton.hidden = installing || !update.automatic;
    installButton.disabled = updateChecking;
  };

  const openDialog = (): void => {
    const reopening = !dialog.open || dialog.classList.contains("is-closed");
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (claimOverlay(closeDialog, "modal") === "blocked") return;
    render();
    // Start collapsed, then let the stylesheet play it in.
    dialog.classList.add("is-closed");
    if (!dialog.open) {
      dialog.showModal();
    }
    if (reopening) body.scrollTop = scrollTop;
    void dialog.offsetWidth;
    dialog.classList.remove("is-closed");
  };

  const closeDialog = (animate = true): boolean => {
    if (!dialog.open) {
      releaseOverlay(closeDialog, "modal");
      return true;
    }
    if (!animate) {
      if (closeTimer !== null) {
        window.clearTimeout(closeTimer);
        closeTimer = null;
      }
      dialog.close();
      releaseOverlay(closeDialog, "modal");
      return true;
    }
    if (dialog.classList.contains("is-closed")) return true;
    scrollTop = body.scrollTop;
    dialog.classList.add("is-closed");
    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      dialog.close();
      releaseOverlay(closeDialog, "modal");
    }, DIALOG_MS);
    return true;
  };

  /** Shows the notice while there is an update the user has not put away. */
  const paintNotice = (): void => {
    const { update } = getState();
    const show = update !== null && update.version !== dismissed;
    if (show && toast.hidden && device() === "android" && reduceMotionActive()) {
      toast.classList.add("is-static");
    } else if (!show) {
      toast.classList.remove("is-static");
    }
    toast.hidden = !show;
    if (show && update) {
      toastText.textContent = `Wave ${update.version} is available.`;
    }
  };

  subscribe(() => {
    paintNotice();
    if (dialog.open && !dialog.classList.contains("is-closed")) {
      render();
    }
  });

  closeButton.addEventListener("click", () => closeDialog());

  listenForBackdropPress(dialog, () => {
    if (device() !== "linuxPhone") {
      closeDialog();
    }
  });

  // Escape closes natively; intercept it so the same animation plays.
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeDialog();
  });

  releaseButton.addEventListener("click", () => {
    const url = getState().update?.url;
    if (url) {
      void openUrl(url).catch(() => {
        setNotice("The release page could not be opened.");
      });
    }
  });

  installButton.addEventListener("click", () => {
    void installUpdate();
  });

  toastOpen.addEventListener("click", openDialog);

  const dismissNotice = (): void => {
    dismissed = getState().update?.version ?? "";
    paintNotice();
  };
  toastClose.addEventListener("click", dismissNotice);
  listenForSwipeUp(toast, dismissNotice);

  openUpdatePanel = openDialog;
  paintNotice();
}

/** The line naming the version running and the one on offer. */
function versionsHtml(info: UpdateInfo, current: string): string {
  const parts = [`Wave ${info.version} is available.`];
  if (current && current !== info.version) {
    parts.push(`You are on ${current}.`);
  }
  const released = releaseDate(info.publishedAt);
  if (released) {
    parts.push(`Released ${released}.`);
  }
  return `<p class="update-versions">${escapeHtml(parts.join(" "))}</p>`;
}

function releaseDate(publishedAt: string): string {
  const at = new Date(publishedAt);
  return Number.isNaN(at.getTime()) ? "" : at.toLocaleDateString();
}

/** What the release lists as new, when it lists anything. */
function featuresHtml(info: UpdateInfo): string {
  if (info.features.length === 0) {
    return "";
  }
  const rows = info.features.map((feature) => `<li>${escapeHtml(feature)}</li>`).join("");
  return `<p class="update-label">What's new</p><ul class="update-features">${rows}</ul>`;
}

/** Why this copy cannot replace itself. */
function manualHintHtml(info: UpdateInfo): string {
  if (!info.assetName) {
    return `<p class="update-hint">No compatible installer is available for this release.</p>`;
  }
  return `<p class="update-hint">This copy was installed by a package manager, so Wave cannot replace it on its own. Take the newer release and install it the same way.</p>`;
}

/** How far the download has got. */
function progressHtml(progress: UpdateProgress): string {
  if (progress.installing) {
    return `<div class="update-progress"><span class="update-progress-bar" style="width: 100%"></span></div>
      <p class="update-hint">Starting the installer...</p>`;
  }
  const percent =
    progress.total > 0 ? Math.min(100, Math.round((progress.received / progress.total) * 100)) : 0;
  const size =
    progress.total > 0
      ? `${formatBytes(progress.received)} of ${formatBytes(progress.total)}`
      : formatBytes(progress.received);

  return `<div class="update-progress"><span class="update-progress-bar" style="width: ${percent}%"></span></div>
    <p class="update-hint">Downloading, ${escapeHtml(size)}.</p>`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const kilobytes = bytes / 1024;
  if (kilobytes < 1024) {
    return `${Math.round(kilobytes)} KB`;
  }
  return `${(kilobytes / 1024).toFixed(1)} MB`;
}

function element<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}
