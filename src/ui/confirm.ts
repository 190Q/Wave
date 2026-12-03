import { claimPopup, listenForBackdropPress, releasePopup } from "./popups";

const DIALOG_MS = 220;

export interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel: string;
  /** Defaults to `Cancel`, for questions whose answer is not one. */
  cancelLabel?: string;
  danger?: boolean;
  /** Keep dismissal distinct from choosing the secondary action. */
  dismissibleChoice?: boolean;
  input?: { label: string; value: string };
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

export async function promptDialog(title: string, label: string, confirmLabel: string): Promise<string | null> {
  const input = { label, value: "" };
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

  const openDialog = (): void => {
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
    claimPopup(dismissed);
    // Start collapsed, then let the stylesheet play it in.
    dialog.classList.add("is-closed");
    if (!dialog.open) {
      dialog.showModal();
    }
    dialog.scrollTop = 0;
    void dialog.offsetWidth;
    dialog.classList.remove("is-closed");
  };

  const closeDialog = (answer: boolean | null): void => {
    if (!dialog.open || dialog.classList.contains("is-closed")) {
      return;
    }
    dialog.classList.add("is-closed");
    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      dialog.close();
      const resolve = settle;
      settle = null;
      resolve?.(answer);
      releasePopup(dismissed);
    }, DIALOG_MS);
  };

  /** Another popup took the screen, so the question goes unanswered. */
  const dismissed = (): void => closeDialog(dismissibleChoice ? null : false);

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
  input?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      accept.click();
    }
  });
  dialog.addEventListener("keydown", (event) => event.stopPropagation());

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
      prompt = options.input;

      title.textContent = options.title;
      message.textContent = options.message;
      message.hidden = !options.message;
      if (input) {
        input.hidden = !prompt;
        input.value = prompt?.value ?? "";
        input.placeholder = prompt?.label ?? "";
        input.setAttribute("aria-label", prompt?.label ?? "");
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
