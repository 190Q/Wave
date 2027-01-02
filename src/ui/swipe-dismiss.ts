import { device } from "../lib/device";

const SWIPE_DISTANCE_PX = 40;
const SWIPE_SLOP_PX = 6;

export function listenForSwipeUp(element: HTMLElement, dismiss: () => void): void {
  let start: { id: number; x: number; y: number; dragging: boolean } | null = null;

  const reset = (): void => {
    start = null;
    element.classList.remove("is-notice-dragging");
    element.style.removeProperty("--notice-drag-y");
  };

  element.addEventListener("touchstart", (event) => {
    reset();
    if (
      device() === "desktop" ||
      element.hidden ||
      event.touches.length !== 1 ||
      element.scrollTop < element.scrollHeight - element.clientHeight - 1
    ) {
      return;
    }
    const touch = event.touches[0];
    start = { id: touch.identifier, x: touch.clientX, y: touch.clientY, dragging: false };
  }, { passive: true });

  element.addEventListener("touchmove", (event) => {
    if (!start) return;
    if (event.touches.length !== 1 || element.hidden || element.inert) {
      reset();
      return;
    }
    const touch = Array.from(event.touches).find((item) => item.identifier === start?.id);
    if (!touch) {
      reset();
      return;
    }
    const up = start.y - touch.clientY;
    const across = Math.abs(touch.clientX - start.x);
    if (!start.dragging) {
      if (Math.max(Math.abs(up), across) < SWIPE_SLOP_PX) return;
      if (up <= 0 || across >= up) {
        reset();
        return;
      }
      start.dragging = true;
      element.classList.add("is-notice-dragging");
    }
    event.preventDefault();
    element.style.setProperty("--notice-drag-y", `${Math.min(0, -up)}px`);
  }, { passive: false });

  element.addEventListener("touchend", (event) => {
    const pressed = start;
    if (!pressed || event.touches.length !== 0 || element.hidden || element.inert) {
      reset();
      return;
    }
    const touch = Array.from(event.changedTouches).find((item) => item.identifier === pressed.id);
    if (!touch) {
      reset();
      return;
    }
    const up = pressed.y - touch.clientY;
    const across = Math.abs(touch.clientX - pressed.x);
    element.classList.remove("is-notice-dragging");
    if (up >= SWIPE_DISTANCE_PX && up > across) {
      event.preventDefault();
      dismiss();
    }
    reset();
  }, { passive: false });

  element.addEventListener("touchcancel", reset);
}
