import { device } from "../lib/device";
import { escapeHtml } from "../lib/format";
import { scoreItems } from "../lib/search";
import type { SearchAlgorithm } from "../types";
import { highlightHtml } from "./highlight";
import { claimOverlay, listenForBackdropPress, releaseOverlay } from "./overlay-coordinator";
import { mountSheetDrag } from "./sheet-drag";
import { mountSuggestionPicker } from "./suggestion-picker";

const DIALOG_MS = 220;

interface PromptSuggestions {
  items: { name: string; subtitle?: string }[];
  algorithm: SearchAlgorithm;
}

export interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel: string;
  /** Defaults to `Cancel`, for questions whose answer is not one. */
  cancelLabel?: string;
  danger?: boolean;
  /** Keep dismissal distinct from choosing the secondary action. */
  dismissibleChoice?: boolean;
  input?: { label: string; value: string; suggestions?: PromptSuggestions };
}

/** Set while the dialog is mounted, so the question can be put to the user. */
let ask: ((options: ConfirmOptions) => Promise<boolean | null>) | null = null;

/** Asks the question and resolves with the answer. */
export async function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  return (await ask?.(options)) === true;
}

/** Two explicit choices; Escape and the backdrop cancel without choosing either. */
export function choiceDialog(options: ConfirmOptions): Promise<boolean | null> {
  return ask?.({ ...options, dismissibleChoice: true }) ?? Promise.resolve(null);
}

export async function promptDialog(
  title: string,
  label: string,
  confirmLabel: string,
  suggestions?: PromptSuggestions,
): Promise<string | null> {
  const input = { label, value: "", suggestions };
  const accepted = await ask?.({ title, message: "", confirmLabel, input });
  return accepted ? input.value : null;
}

export function mountConfirm(): void {
  const dialog = element<HTMLDialogElement>("confirm-dialog");
  const title = element("confirm-title");
  const message = element("confirm-message");
  const cancel = element<HTMLButtonElement>("confirm-cancel");
  const accept = element<HTMLButtonElement>("confirm-accept");
  const input = element<HTMLInputElement>("confirm-input");

  if (!dialog || !title || !message || !cancel || !accept) {
    return;
  }

  /** Resolves the question on screen, `null` while there is none. */
  let settle: ((answer: boolean | null) => void) | null = null;
  let dismissibleChoice = false;
  let closeTimer: number | null = null;
  let prompt: ConfirmOptions["input"];
  let openingId = 0;
  let opening = false;
  const picker = mountSuggestionPicker(dialog, "#confirm-input[data-suggestions]", {
    query: (input) => input.value,
    proposals: (_input, query) => {
      const suggestions = prompt?.suggestions;
      if (!suggestions) return [];
      return scoreItems(
        suggestions.items, query, suggestions.algorithm,
        (item) => [item.name], suggestions.items,
      ).slice(0, 5).map((entry) => entry.item);
    },
    option: (item, query) => `
      <span class="slot-option-name">${highlightHtml(item.name, query, prompt!.suggestions!.algorithm)}</span>
      ${item.subtitle ? `<span class="slot-option-sub">${escapeHtml(item.subtitle)}</span>` : ""}`,
    choose: (item, input) => { input.value = item.name; },
    empty: "No suggestions. You can still enter a name.",
    canOpen: () => !opening,
    highlightFirst: true,
    cycleOnTab: true,
  });

  const openDialog = (): void => {
    resetDrag();
    const currentOpening = ++openingId;
    opening = !!prompt?.suggestions;
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (claimOverlay(dismissed, "modal") === "blocked") {
      const resolve = settle;
      settle = null;
      resolve?.(null);
      return;
    }
    // Start collapsed, then let the stylesheet play it in.
    dialog.classList.add("is-closed");
    if (!dialog.open) {
      dialog.showModal();
    }
    dialog.scrollTop = 0;
    void dialog.offsetWidth;
    dialog.classList.remove("is-closed");
    if (prompt?.suggestions) {
      const panel = dialog.querySelector<HTMLElement>(".confirm-panel");
      const transitions = [dialog, panel].flatMap((element) => element?.getAnimations().filter((animation) =>
        "transitionProperty" in animation && animation.transitionProperty === "transform",
      ) ?? []);
      const finishOpening = (): void => {
        if (currentOpening !== openingId) return;
        opening = false;
        if (input && document.activeElement === input && !picker.isOpen) picker.open(input);
      };
      if (transitions.length) {
        void Promise.allSettled(transitions.map((transition) => transition.finished)).then(finishOpening);
      } else {
        finishOpening();
      }
    }
  };

  const closeDialog = (answer: boolean | null, animate = true): boolean => {
    resetDrag();
    openingId += 1;
    opening = false;
    picker.close();
    if (!dialog.open) {
      releaseOverlay(dismissed, "modal");
      const resolve = settle;
      settle = null;
      resolve?.(answer);
      return true;
    }
    if (!animate) {
      if (closeTimer !== null) {
        window.clearTimeout(closeTimer);
        closeTimer = null;
      }
      dialog.close();
      const resolve = settle;
      settle = null;
      resolve?.(answer);
      releaseOverlay(dismissed, "modal");
      return true;
    }
    if (dialog.classList.contains("is-closed")) return true;
    dialog.classList.add("is-closed");
    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      dialog.close();
      const resolve = settle;
      settle = null;
      resolve?.(answer);
      releaseOverlay(dismissed, "modal");
    }, DIALOG_MS);
    return true;
  };

  /** Another modal took the screen, so the question goes unanswered. */
  const dismissed = (animate = true): boolean => closeDialog(dismissibleChoice ? null : false, animate);
  const panel = dialog.querySelector<HTMLElement>(".confirm-panel");
  const resetDrag = panel ? mountSheetDrag(panel, dismissed, () =>
    device() !== "desktop" && dialog.open && !dialog.classList.contains("is-closed")) : () => {};

  cancel.addEventListener("click", () => closeDialog(false));
  accept.addEventListener("click", () => {
    if (prompt && input) {
      const value = input.value.trim();
      if (!value) {
        input.focus();
        return;
      }
      prompt.value = value;
    }
    closeDialog(true);
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.target === input && event.key === "Enter" && !event.defaultPrevented) {
      event.preventDefault();
      accept.click();
    }
    event.stopPropagation();
  });
  dialog.addEventListener("transitionend", (event) => {
    const target = event.target as HTMLElement | null;
    if (event.propertyName === "transform" && (target === dialog || target?.classList.contains("confirm-panel"))) {
      picker.reposition();
    }
  });

  // Escape and a click on the backdrop both mean no.
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeDialog(dismissibleChoice ? null : false);
  });
  listenForBackdropPress(dialog, () => closeDialog(dismissibleChoice ? null : false));

  ask = (options) =>
    new Promise((resolve) => {
      // A question already on screen is turned down rather than left hanging.
      settle?.(null);
      dismissibleChoice = options.dismissibleChoice === true;
      picker.close();
      prompt = options.input;
      dialog.classList.toggle("has-suggestions", !!prompt?.suggestions);

      title.textContent = options.title;
      message.textContent = options.message;
      message.hidden = !options.message;
      if (input) {
        input.hidden = !prompt;
        input.value = prompt?.value ?? "";
        input.placeholder = prompt?.label ?? "";
        input.setAttribute("aria-label", prompt?.label ?? "");
        if (prompt?.suggestions) {
          input.dataset.suggestions = "";
          input.setAttribute("role", "combobox");
          input.setAttribute("aria-autocomplete", "list");
          input.setAttribute("aria-expanded", "false");
        } else {
          delete input.dataset.suggestions;
          input.removeAttribute("role");
          input.removeAttribute("aria-autocomplete");
          input.removeAttribute("aria-expanded");
        }
      }
      accept.textContent = options.confirmLabel;
      cancel.textContent = options.cancelLabel ?? "Cancel";
      accept.classList.toggle("pill-danger", options.danger === true);
      settle = resolve;

      openDialog();
      if (prompt) input?.focus({ preventScroll: true });
    });
}

function element<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}
