import { reduceMotionActive } from "../lib/motion";

const NOTICE_TRANSITION_MS = 300;

export function createNoticeVisibility(element: HTMLElement): (show: boolean, animate?: boolean) => void {
  let hideTimer: number | null = null;

  return (show, animate = true): void => {
    if (show) {
      if (hideTimer !== null) {
        window.clearTimeout(hideTimer);
        hideTimer = null;
      }
      if (element.hidden) {
        element.classList.add("is-notice-offscreen");
        element.hidden = false;
        if (animate && !reduceMotionActive()) void element.offsetWidth;
      }
      element.inert = false;
      element.classList.remove("is-notice-offscreen");
      return;
    }

    if (hideTimer !== null) {
      if (animate && !reduceMotionActive()) return;
      window.clearTimeout(hideTimer);
      hideTimer = null;
    }
    element.inert = true;
    if (element.hidden) return;
    if (!animate || reduceMotionActive()) {
      element.hidden = true;
      element.classList.remove("is-notice-offscreen");
      return;
    }

    element.classList.add("is-notice-offscreen");
    hideTimer = window.setTimeout(() => {
      hideTimer = null;
      element.hidden = true;
      element.classList.remove("is-notice-offscreen");
    }, NOTICE_TRANSITION_MS);
  };
}
