import {
  darken,
  hexToHsv,
  hsvToHex,
  mix,
  readableInk,
  stageGradient,
  withAlpha,
  type Hsv,
} from "../lib/colour";
import { device } from "../lib/device";
import { escapeHtml } from "../lib/format";
import { reduceMotionActive, subscribeMotion } from "../lib/motion";
import {
  ADAPTIVE_THEME,
  adaptiveColour,
  getState,
  player,
  setTheme,
  subscribe,
  themeColour,
} from "../lib/state";
import { fillIcons } from "./icons";
import { claimOverlay, isOtherOverlayOfKindShowing, listenForBackdropPress, releaseOverlay } from "./overlay-coordinator";
import { themeWipe } from "./wipe";

/** Matches the dialog's open/close transition in the stylesheet. */
const DIALOG_MS = 220;

let openThemePanel: ((onClose?: () => void, anchor?: HTMLElement) => void) | null = null;
let appliedAccent = "";
let appliedStage = "";
/** Distinguishes manual picks from adaptive colour changes. */
let wipePending = false;

export function openTheme(onClose?: () => void, anchor?: HTMLElement): void {
  openThemePanel?.(onClose, anchor);
}

export function applyAccent(colour: string): void {
  const root = document.documentElement;

  if (colour === appliedAccent && colour === appliedStage) {
    wipePending = false;
    return;
  }

  const manual = wipePending;
  const wipe = manual && device() === "desktop" && !reduceMotionActive();
  wipePending = false;

  const paintAccent = (): void => {
    appliedAccent = colour;
    root.style.setProperty("--accent", colour);
    root.style.setProperty("--accent-dark", darken(colour, 0.18));
    root.style.setProperty("--accent-dim", mix(colour, "#8f8f9c", 0.4));
    root.style.setProperty("--accent-soft", withAlpha(colour, 0.28));
    root.style.setProperty("--accent-ink", readableInk(colour));
  };

  const apply = (): void => {
    paintAccent();
    root.style.setProperty("--stage-background", stageGradient(colour));
  };

  const commit = (): void => {
    appliedStage = colour;

    if (!wipe) {
      apply();
      return;
    }

    root.classList.add("is-theming");
    void themeWipe(apply).then(() => root.classList.remove("is-theming"));
  };

  commit();
}

export function mountTheme(): void {
  const dialog = element<HTMLDialogElement>("theme-dialog");
  const area = element("picker-area");
  const knob = element("picker-knob");
  const hue = element<HTMLInputElement>("picker-hue");
  const hex = element<HTMLInputElement>("picker-hex");
  const preview = element("picker-preview");
  const apply = element("picker-apply");
  const list = element("theme-list");

  if (
    !dialog ||
    !area ||
    !knob ||
    !hue ||
    !hex ||
    !preview ||
    !apply ||
    !list
  ) {
    return;
  }

  let draft: Hsv = hexToHsv("#4f6484");
  let dragging = false;
  let anchorRect: DOMRect | null = null;
  let onClose: (() => void) | undefined;
  let replacesModal = false;

  const setOrigin = (): void => {
    if (!anchorRect) {
      dialog.style.transformOrigin = "center";
      return;
    }
    const dialogRect = dialog.getBoundingClientRect();
    const x = anchorRect.left + anchorRect.width / 2 - dialogRect.left;
    const y = anchorRect.top + anchorRect.height / 2 - dialogRect.top;
    dialog.style.transformOrigin = `${x}px ${y}px`;
  };

  let closeTimer: number | null = null;
  let scrollTop = 0;

  const openDialog = (): boolean => {
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
    const claim = claimOverlay(dismissDialog, "modal");
    if (claim === "blocked") return false;
    replacesModal = claim === "replaced";
    // Start collapsed, then let the stylesheet play it in.
    dialog.classList.add("is-closed");
    if (!dialog.open) {
      dialog.showModal();
    }
    dialog.scrollTop = scrollTop;
    setOrigin();
    void dialog.offsetWidth;
    dialog.classList.remove("is-closed");
    return true;
  };

  const closeDialog = (animate = true): boolean => {
    if (!dialog.open) {
      releaseOverlay(dismissDialog, "modal");
      return true;
    }
    if (
      animate
      && replacesModal
      && onClose
      && !isOtherOverlayOfKindShowing(dismissDialog, "modal")
      && !document.documentElement.classList.contains("is-mini-player")
    ) {
      const restore = onClose;
      onClose = undefined;
      replacesModal = false;
      restore();
      return true;
    }
    scrollTop = dialog.scrollTop;
    if (!animate) {
      if (closeTimer !== null) {
        window.clearTimeout(closeTimer);
        closeTimer = null;
      }
      dialog.close();
      releaseOverlay(dismissDialog, "modal");
      replacesModal = false;
      return true;
    }
    if (dialog.classList.contains("is-closed")) return true;
    setOrigin();
    dialog.classList.add("is-closed");
    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      dialog.close();
      releaseOverlay(dismissDialog, "modal");
      const restore = onClose;
      onClose = undefined;
      replacesModal = false;
      if (!isOtherOverlayOfKindShowing(dismissDialog, "modal") && !document.documentElement.classList.contains("is-mini-player")) {
        restore?.();
      }
    }, DIALOG_MS);
    return true;
  };

  const dismissDialog = (animate = true): boolean => {
    onClose = undefined;
    replacesModal = false;
    return closeDialog(animate);
  };

  const paint = (): void => {
    const colour = hsvToHex(draft);

    area.style.background =
      `linear-gradient(to top, #000, transparent), ` +
      `linear-gradient(to right, #fff, hsl(${draft.h} 100% 50%))`;
    knob.style.left = `${draft.s * 100}%`;
    knob.style.top = `${(1 - draft.v) * 100}%`;
    preview.style.background = colour;

    if (document.activeElement !== hex) {
      hex.value = colour;
    }
  };

  const pickFrom = (event: PointerEvent): void => {
    const rect = area.getBoundingClientRect();
    draft = {
      h: draft.h,
      s: clamp((event.clientX - rect.left) / rect.width),
      v: clamp(1 - (event.clientY - rect.top) / rect.height),
    };
    paint();
  };

  area.addEventListener("pointerdown", (event) => {
    dragging = true;
    area.setPointerCapture(event.pointerId);
    pickFrom(event);
  });
  area.addEventListener("pointermove", (event) => {
    if (dragging) {
      pickFrom(event);
    }
  });

  const stopDrag = (event: PointerEvent): void => {
    dragging = false;
    if (area.hasPointerCapture(event.pointerId)) {
      area.releasePointerCapture(event.pointerId);
    }
  };
  area.addEventListener("pointerup", stopDrag);
  area.addEventListener("pointercancel", stopDrag);

  hue.addEventListener("input", () => {
    draft = { ...draft, h: Number(hue.value) };
    paint();
  });

  hex.addEventListener("input", () => {
    const value = hex.value.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(value)) {
      draft = hexToHsv(value);
      hue.value = String(Math.round(draft.h));
      paint();
    }
  });

  const commitTheme = (value: string): void => {
    if (device() !== "desktop") {
      closeDialog();
    }
    wipePending = true;
    void setTheme(value);
  };

  apply.addEventListener("click", () => {
    commitTheme(hsvToHex(draft));
  });

  const chooseTheme = (value: string): void => {
    if (value !== ADAPTIVE_THEME) {
      draft = hexToHsv(value);
      hue.value = String(Math.round(draft.h));
      paint();
    }
    commitTheme(value);
  };

  list.addEventListener("click", (event) => {
    const value = (event.target as HTMLElement)
      .closest<HTMLElement>("[data-theme]")
      ?.dataset.theme;
    if (value) {
      chooseTheme(value);
    }
  });

  element("theme-close")?.addEventListener("click", () => closeDialog());

  listenForBackdropPress(dialog, () => {
    if (device() === "desktop") {
      closeDialog();
    }
  });

  // Escape closes natively; intercept it so the same animation plays.
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeDialog();
  });

  /** Fills the picker with the current theme and opens the modal. */
  const openPicker = (restore?: () => void, anchor?: HTMLElement): void => {
    if (dialog.open && !dialog.classList.contains("is-closed")) return;
    onClose = restore;
    anchorRect = anchor?.getBoundingClientRect() ?? null;
    const { theme } = getState().settings;
    draft = hexToHsv(theme === ADAPTIVE_THEME ? adaptiveColour() : theme);
    hue.value = String(Math.round(draft.h));
    paint();
    renderList(list);
    if (!openDialog()) {
      onClose = undefined;
      replacesModal = false;
    }
  };

  openThemePanel = openPicker;

  const render = (): void => {
    applyAccent(themeColour());
    renderList(list);
  };

  fillIcons(dialog);
  subscribe(render);
  subscribeMotion(() => {
    if (reduceMotionActive()) {
      applyAccent(themeColour());
    }
  });
  // The Adaptive swatch has to follow the track, not just the settings.
  player.onChange((_snapshot, change) => {
    if (change !== "volume") render();
  });
  render();
}

function renderList(list: HTMLElement): void {
  list.innerHTML = themeRowsHtml();
}

/** Adaptive followed by the remembered colours, as swatch rows. */
function themeRowsHtml(): string {
  const { theme, recentColours } = getState().settings;

  const entries = [
    { value: ADAPTIVE_THEME, label: "Adaptive", colour: adaptiveColour() },
    ...recentColours.map((colour) => ({ value: colour, label: colour.toUpperCase(), colour })),
  ];

  return entries
    .map(
      (entry) => `
        <button class="theme-swatch${theme === entry.value ? " is-on" : ""}" type="button" data-theme="${escapeHtml(entry.value)}">
          <span class="swatch" style="background: ${escapeHtml(entry.colour)}"></span>
          <span class="swatch-name">${escapeHtml(entry.label)}</span>
        </button>`,
    )
    .join("");
}

function clamp(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function element<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}
