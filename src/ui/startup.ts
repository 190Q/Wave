import { reduceMotionActive, subscribeMotion } from "../lib/motion";

declare global {
  interface Window {
    __WAVE_STARTUP__?: {
      start(reduced: boolean): void;
      setReducedMotion(reduced: boolean): void;
      stop(): void;
    };
  }
}

export const PROFILE_TRANSITION_KEY = "wave:profile-transition";

export function showProfileTransition(): () => void {
  const startup = document.querySelector<HTMLElement>(".startup");
  if (!startup) return () => {};
  const parent = startup.parentNode;
  const next = startup.nextSibling;
  const dialog = document.createElement("dialog");
  dialog.className = "profile-startup-dialog";
  dialog.setAttribute("aria-label", "Switching profile");
  dialog.addEventListener("cancel", (event) => event.preventDefault());
  document.body.appendChild(dialog);
  dialog.appendChild(startup);
  document.documentElement.classList.add("is-starting");
  const hide = (): void => {
    window.__WAVE_STARTUP__?.stop();
    document.documentElement.classList.remove("is-starting");
    if (dialog.open) dialog.close();
    parent?.insertBefore(startup, next);
    dialog.remove();
  };
  try {
    dialog.showModal();
    window.__WAVE_STARTUP__?.start(reduceMotionActive());
  } catch (error) {
    hide();
    throw error;
  }
  return hide;
}

export function showProfileTransitionError(message: string): HTMLElement | null {
  const startup = document.querySelector<HTMLElement>(".startup");
  if (!startup) return null;
  startup.querySelector(".profile-startup-error")?.remove();
  const content = document.createElement("div");
  content.className = "profile-startup-error";
  const text = document.createElement("p");
  text.setAttribute("role", "alert");
  text.textContent = message;
  content.appendChild(text);
  startup.appendChild(content);
  return content;
}

export function showProfileTransitionRetry(error: unknown, action: () => void = () => window.location.reload()): void {
  const content = showProfileTransitionError("The profile could not be loaded. Try again.");
  if (!content) return;
  const retry = document.createElement("button");
  retry.type = "button";
  retry.textContent = "Retry loading profile";
  retry.title = String(error);
  retry.addEventListener("click", action);
  content.appendChild(retry);
  retry.focus();
}

export function mountStartup(): () => void {
  const startup = window.__WAVE_STARTUP__;
  if (!startup) return () => {};

  const syncMotion = (): void => startup.setReducedMotion(reduceMotionActive());
  const unsubscribe = subscribeMotion(syncMotion);
  syncMotion();
  return () => {
    unsubscribe();
    startup.stop();
  };
}
