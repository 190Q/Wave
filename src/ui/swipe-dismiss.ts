import { device } from "../lib/device";

const SWIPE_DISTANCE_PX = 40;

export function listenForSwipeUp(element: HTMLElement, dismiss: () => void): void {
  let start: { id: number; x: number; y: number } | null = null;

  element.addEventListener("touchstart", (event) => {
    start = null;
    if (
      device() === "desktop" ||
      element.hidden ||
      event.touches.length !== 1 ||
      element.scrollTop < element.scrollHeight - element.clientHeight - 1
    ) {
      return;
    }
    const touch = event.touches[0];
    start = { id: touch.identifier, x: touch.clientX, y: touch.clientY };
  }, { passive: true });

  element.addEventListener("touchend", (event) => {
    const pressed = start;
    start = null;
    if (!pressed || event.touches.length !== 0 || element.hidden) {
      return;
    }
    const touch = Array.from(event.changedTouches).find((item) => item.identifier === pressed.id);
    if (!touch) {
      return;
    }
    const up = pressed.y - touch.clientY;
    const across = Math.abs(touch.clientX - pressed.x);
    if (up >= SWIPE_DISTANCE_PX && up > across) {
      event.preventDefault();
      dismiss();
    }
  }, { passive: false });

  element.addEventListener("touchcancel", () => {
    start = null;
  });
}
