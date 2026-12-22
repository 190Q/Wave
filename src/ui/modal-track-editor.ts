import { device, isTouch } from "../lib/device";
import { editTrack, getState, updateSettings } from "../lib/state";
import type { AutomixFadeCurve, AutomixTrackOverride, AutomixTransitionType, TrackMetadata } from "../types";
import { claimOverlay, listenForBackdropPress, releaseOverlay } from "./overlay-coordinator";

const DIALOG_MS = 220;

let openEditor: ((trackId: string) => void) | null = null;

export function openTrackEditor(trackId: string): void {
  openEditor?.(trackId);
}

export function mountTrackEditor(): void {
  const dialog = document.getElementById("track-editor-dialog") as HTMLDialogElement | null;
  const form = document.getElementById("track-editor-form") as HTMLFormElement | null;
  const cancel = document.getElementById("track-editor-cancel") as HTMLButtonElement | null;
  const save = document.getElementById("track-editor-save") as HTMLButtonElement | null;
  const error = document.getElementById("track-editor-error");
  if (!dialog || !form || !cancel || !save || !error) {
    return;
  }

  const field = (name: keyof TrackMetadata): HTMLInputElement =>
    form.elements.namedItem(name) as HTMLInputElement;
  const automixField = <T extends HTMLInputElement | HTMLSelectElement>(name: string): T =>
    form.elements.namedItem(name) as T;
  const automixControls = form.querySelector<HTMLElement>(".track-editor-automix-fields");
  const syncAutomixControls = (): void => {
    const inherited = automixField<HTMLInputElement>("automixInherit").checked;
    for (const control of automixControls?.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select") ?? []) {
      control.disabled = inherited;
    }
  };
  let currentId: string | null = null;
  let saving = false;
  let closeTimer: number | null = null;
  let scrollTop = 0;

  const close = (): void => {
    if (!dialog.open || dialog.classList.contains("is-closed")) {
      return;
    }
    scrollTop = dialog.scrollTop;
    dialog.classList.add("is-closed");
    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      dialog.close();
      currentId = null;
      releaseOverlay(close);
    }, DIALOG_MS);
  };

  openEditor = (trackId) => {
    const track = getState().tracksById.get(trackId);
    if (!track || saving) {
      return;
    }
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
    currentId = trackId;
    for (const name of ["title", "artist", "album", "albumArtist", "genre", "year", "trackNo", "discNo"] as const) {
      field(name).value = String(track[name] ?? "");
    }
    const override = getState().settings.automix.trackOverrides[trackId];
    automixField<HTMLInputElement>("automixInherit").checked = !override;
    automixField<HTMLInputElement>("automixEnabled").checked = override?.enabled ?? true;
    automixField<HTMLSelectElement>("automixTransitionType").value = override?.options.transitionType ?? "";
    automixField<HTMLInputElement>("automixFadeInMs").value = override?.options.fadeInMs === undefined
      ? "" : String(override.options.fadeInMs);
    automixField<HTMLInputElement>("automixFadeOutMs").value = override?.options.fadeOutMs === undefined
      ? "" : String(override.options.fadeOutMs);
    automixField<HTMLSelectElement>("automixCurve").value = override?.options.curve ?? "";
    syncAutomixControls();
    field("title").setCustomValidity("");
    error.hidden = true;
    error.textContent = "";
    claimOverlay(close);
    dialog.classList.add("is-closed");
    if (!dialog.open) {
      dialog.showModal();
    }
    void dialog.offsetWidth;
    dialog.classList.remove("is-closed");
    if (!isTouch()) {
      field("title").focus({ preventScroll: true });
    }
    dialog.scrollTop = scrollTop;
  };

  cancel.addEventListener("click", () => {
    if (!saving) {
      close();
    }
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!saving) {
      close();
    }
  });
  listenForBackdropPress(dialog, () => {
    if (!saving && device() !== "linuxPhone") {
      close();
    }
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!currentId || saving) {
      return;
    }
    const title = field("title").value.trim();
    if (!title) {
      field("title").setCustomValidity("Enter a title.");
      field("title").reportValidity();
      return;
    }
    const text = (name: keyof TrackMetadata): string | null => field(name).value.trim() || null;
    const number = (name: keyof TrackMetadata): number | null =>
      field(name).value === "" ? null : field(name).valueAsNumber;
    const metadata: TrackMetadata = {
      title,
      artist: text("artist"),
      album: text("album"),
      albumArtist: text("albumArtist"),
      genre: text("genre"),
      year: number("year"),
      trackNo: number("trackNo"),
      discNo: number("discNo"),
    };
    const inheritAutomix = automixField<HTMLInputElement>("automixInherit").checked;
    const options: AutomixTrackOverride["options"] = {};
    const transitionType = automixField<HTMLSelectElement>("automixTransitionType").value;
    const curve = automixField<HTMLSelectElement>("automixCurve").value;
    const fadeInMs = automixField<HTMLInputElement>("automixFadeInMs").value;
    const fadeOutMs = automixField<HTMLInputElement>("automixFadeOutMs").value;
    if (transitionType) options.transitionType = transitionType as AutomixTransitionType;
    if (curve) options.curve = curve as AutomixFadeCurve;
    if (fadeInMs !== "") options.fadeInMs = Number(fadeInMs);
    if (fadeOutMs !== "") options.fadeOutMs = Number(fadeOutMs);
    saving = true;
    save.disabled = true;
    cancel.disabled = true;
    error.hidden = true;
    void editTrack(currentId, metadata)
      .then(async () => {
        const automix = getState().settings.automix;
        const trackOverrides = { ...automix.trackOverrides };
        if (inheritAutomix) {
          delete trackOverrides[currentId!];
        } else {
          trackOverrides[currentId!] = {
            enabled: automixField<HTMLInputElement>("automixEnabled").checked,
            options,
          };
        }
        if (!(await updateSettings({ automix: { ...automix, trackOverrides } }))) {
          throw new Error("Song details were saved, but the Automix override could not be saved.");
        }
        close();
      })
      .catch((reason: unknown) => {
        error.textContent = reason instanceof Error ? reason.message : String(reason);
        error.hidden = false;
      })
      .finally(() => {
        saving = false;
        save.disabled = false;
        cancel.disabled = false;
      });
  });

  field("title").addEventListener("input", () => field("title").setCustomValidity(""));
  automixField<HTMLInputElement>("automixInherit").addEventListener("change", syncAutomixControls);
}
