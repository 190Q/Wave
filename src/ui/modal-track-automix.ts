import { device, isTouch } from "../lib/device";
import { getState, updateSettings } from "../lib/state";
import type { AutomixFadeCurve, AutomixTrackOverride, AutomixTransitionType } from "../types";
import { claimOverlay, listenForBackdropPress, releaseOverlay } from "./overlay-coordinator";
import { paintSwitch } from "./switch";
import { createSelector, type SelectorChoice } from "./selector";

const DIALOG_MS = 220;

const TRANSITION_CHOICES: SelectorChoice[] = [
  { value: "", label: "Use global" },
  { value: "remove-silence-crossfade", label: "Remove silence, then crossfade" },
  { value: "remove-silence", label: "Remove silence only" },
  { value: "crossfade", label: "Crossfade" },
  { value: "fade-then-cut", label: "Fade out, then cut" },
];

const CURVE_CHOICES: SelectorChoice[] = [
  { value: "", label: "Use global" },
  { value: "equal-power", label: "Equal power" },
  { value: "smoothstep", label: "Smooth" },
  { value: "linear", label: "Linear" },
];

let openEditor: ((trackId: string) => void) | null = null;

export function openTrackAutomixEditor(trackId: string): void {
  openEditor?.(trackId);
}

export function mountTrackAutomixEditor(): void {
  const dialog = document.getElementById("track-automix-dialog") as HTMLDialogElement | null;
  const form = document.getElementById("track-automix-form") as HTMLFormElement | null;
  const cancel = document.getElementById("track-automix-cancel") as HTMLButtonElement | null;
  const save = document.getElementById("track-automix-save") as HTMLButtonElement | null;
  const error = document.getElementById("track-automix-error");
  if (!dialog || !form || !cancel || !save || !error) return;

  const inheritSwitch = form.querySelector<HTMLButtonElement>("[data-automix-inherit]");
  const enabledSwitch = form.querySelector<HTMLButtonElement>("[data-automix-enabled]");
  const fields = form.querySelector<HTMLElement>(".track-editor-automix-fields");
  if (!inheritSwitch || !enabledSwitch || !fields) return;

  const selector = createSelector(dialog, {
    frame: () => dialog.getBoundingClientRect(),
    className: "track-automix-selector",
  });
  const field = (name: "fadeInMs" | "fadeOutMs"): HTMLInputElement =>
    form.elements.namedItem(name) as HTMLInputElement;
  let currentId: string | null = null;
  let saving = false;
  let closeTimer: number | null = null;

  const syncControls = (): void => {
    const inherited = inheritSwitch.getAttribute("aria-checked") === "true";
    for (const control of fields.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button")) {
      control.disabled = inherited;
    }
    if (inherited) selector.close();
  };

  const setSelectorValue = (key: string, value: string): void => {
    const button = form.querySelector<HTMLButtonElement>(`[data-automix-selector="${key}"]`);
    if (!button) return;
    const choices = key === "transitionType" ? TRANSITION_CHOICES : CURVE_CHOICES;
    button.dataset.value = value;
    const label = button.querySelector<HTMLElement>(".selector-label");
    if (label) label.textContent = choices.find((choice) => choice.value === value)?.label ?? "Use global";
  };

  const finishClose = (): void => {
    closeTimer = null;
    dialog.close();
    currentId = null;
    releaseOverlay(close, "modal");
  };

  const close = (animate = true): boolean => {
    if (saving) return false;
    if (!dialog.open) {
      releaseOverlay(close, "modal");
      return true;
    }
    selector.close();
    if (!animate) {
      if (closeTimer !== null) {
        window.clearTimeout(closeTimer);
        closeTimer = null;
      }
      finishClose();
      return true;
    }
    if (dialog.classList.contains("is-closed")) return true;
    dialog.classList.add("is-closed");
    closeTimer = window.setTimeout(() => {
      finishClose();
    }, DIALOG_MS);
    return true;
  };

  openEditor = (trackId) => {
    const track = getState().tracksById.get(trackId);
    if (!track || saving) return;
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (claimOverlay(close, "modal") === "blocked") return;
    currentId = trackId;
    const override = getState().settings.automix.trackOverrides[trackId];
    paintSwitch(inheritSwitch, !override);
    paintSwitch(enabledSwitch, override?.enabled ?? true);
    setSelectorValue("transitionType", override?.options.transitionType ?? "");
    setSelectorValue("curve", override?.options.curve ?? "");
    field("fadeInMs").value = override?.options.fadeInMs === undefined ? "" : String(override.options.fadeInMs);
    field("fadeOutMs").value = override?.options.fadeOutMs === undefined ? "" : String(override.options.fadeOutMs);
    syncControls();
    error.hidden = true;
    error.textContent = "";
    dialog.classList.add("is-closed");
    if (!dialog.open) dialog.showModal();
    void dialog.offsetWidth;
    dialog.classList.remove("is-closed");
    if (!isTouch()) {
      form.querySelector<HTMLButtonElement>('[data-automix-selector="transitionType"]')?.focus({ preventScroll: true });
    }
  };

  cancel.addEventListener("click", () => {
    if (!saving) close();
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!saving) close();
  });
  listenForBackdropPress(dialog, () => {
    if (!saving && device() !== "linuxPhone") close();
  });

  form.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const inherit = target.closest<HTMLButtonElement>("[data-automix-inherit]");
    if (inherit) {
      paintSwitch(inherit, inherit.getAttribute("aria-checked") !== "true");
      syncControls();
      return;
    }

    const enabled = target.closest<HTMLButtonElement>("[data-automix-enabled]");
    if (enabled) {
      paintSwitch(enabled, enabled.getAttribute("aria-checked") !== "true");
      return;
    }

    const trigger = target.closest<HTMLButtonElement>("[data-automix-selector]");
    const key = trigger?.dataset.automixSelector;
    if (!trigger || !key) return;
    const choices = key === "transitionType" ? TRANSITION_CHOICES : CURVE_CHOICES;
    selector.open(trigger, trigger.dataset.value ?? "", choices, (value) => {
      const choice = choices.find((item) => item.value === value);
      if (!choice) return;
      trigger.dataset.value = value;
      const label = trigger.querySelector<HTMLElement>(".selector-label");
      if (label) label.textContent = choice.label;
    });
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!currentId || saving) return;
    const inherit = inheritSwitch.getAttribute("aria-checked") === "true";
    const options: AutomixTrackOverride["options"] = {};
    const transitionType = form.querySelector<HTMLButtonElement>('[data-automix-selector="transitionType"]')?.dataset.value ?? "";
    const curve = form.querySelector<HTMLButtonElement>('[data-automix-selector="curve"]')?.dataset.value ?? "";
    if (transitionType) options.transitionType = transitionType as AutomixTransitionType;
    if (curve) options.curve = curve as AutomixFadeCurve;
    if (field("fadeInMs").value !== "") options.fadeInMs = field("fadeInMs").valueAsNumber;
    if (field("fadeOutMs").value !== "") options.fadeOutMs = field("fadeOutMs").valueAsNumber;

    saving = true;
    for (const control of form.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button")) {
      control.disabled = true;
    }
    error.hidden = true;
    const automix = getState().settings.automix;
    const trackOverrides = { ...automix.trackOverrides };
    if (inherit) {
      delete trackOverrides[currentId];
    } else {
      trackOverrides[currentId] = {
        enabled: enabledSwitch.getAttribute("aria-checked") === "true",
        options,
      };
    }
    void updateSettings({ automix: { ...automix, trackOverrides } })
      .then((saved) => {
        if (!saved) throw new Error("The Automix override could not be saved.");
        saving = false;
        close();
      })
      .catch((reason: unknown) => {
        error.textContent = reason instanceof Error ? reason.message : String(reason);
        error.hidden = false;
      })
      .finally(() => {
        saving = false;
        for (const control of form.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button")) {
          control.disabled = false;
        }
        syncControls();
      });
  });
}
