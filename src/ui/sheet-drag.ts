import { createVelocitySampler } from "../lib/drag-motion";

const DRAG_SLOP_PX = 10;
const FLICK_DISTANCE_PX = 40;
const FLICK_SPEED = 600;

export function mountSheetDrag(
  sheet: HTMLElement,
  dismiss: () => void,
  enabled: () => boolean = () => true,
): () => void {
  let start: { id: number; x: number; y: number; distance: number; dragging: boolean } | null = null;
  let suppressClick = false;
  const velocity = createVelocitySampler(100);

  const reset = (): void => {
    start = null;
    sheet.style.removeProperty("transition");
    sheet.style.removeProperty("transform");
  };

  const begin = (id: number, x: number, y: number, target: EventTarget | null): void => {
    reset();
    suppressClick = false;
    if (!enabled() || !(target instanceof Element) ||
        target.closest("input, textarea, select, [contenteditable], [role='slider']")) return;
    for (let element: Element | null = target; element; element = element.parentElement) {
      if (element instanceof HTMLElement && element.scrollTop > 0) return;
      if (element === sheet) break;
    }
    start = { id, x, y, distance: 0, dragging: false };
    velocity.reset(0);
  };

  const move = (id: number, x: number, y: number): boolean => {
    if (!start || start.id !== id) return false;
    const down = y - start.y;
    const across = Math.abs(x - start.x);
    if (!start.dragging) {
      if (down < 0 || across > Math.max(down, DRAG_SLOP_PX)) {
        start = null;
        return false;
      }
      if (down < DRAG_SLOP_PX) return down > 0 && down > across;
      if (down < across * 1.2) return false;
      start.dragging = true;
      sheet.style.transition = "none";
    }
    start.distance = Math.min(Math.max(down, 0), sheet.offsetHeight);
    sheet.style.transform = `translateY(${start.distance}px)`;
    velocity.sample(start.distance);
    return true;
  };

  const end = (id: number, cancelled: boolean): boolean => {
    if (!start || start.id !== id) return false;
    const dragged = start.dragging;
    const distance = start.distance;
    if (!cancelled && dragged) velocity.sample(distance);
    const close = !cancelled && dragged && (distance >= Math.min(120, sheet.offsetHeight * 0.3) ||
      (distance >= FLICK_DISTANCE_PX && velocity.velocity() >= FLICK_SPEED));
    reset();
    if (dragged) suppressClick = !cancelled;
    if (close) dismiss();
    return dragged;
  };

  sheet.addEventListener("touchstart", (event) => {
    if (event.touches.length !== 1) {
      reset();
      return;
    }
    const touch = event.touches[0];
    begin(touch.identifier, touch.clientX, touch.clientY, event.target);
  }, { passive: true });
  sheet.addEventListener("touchmove", (event) => {
    if (event.touches.length !== 1) {
      reset();
      return;
    }
    const touch = event.touches[0];
    if (move(touch.identifier, touch.clientX, touch.clientY)) event.preventDefault();
  }, { passive: false });
  sheet.addEventListener("touchend", (event) => {
    const touch = Array.from(event.changedTouches).find((entry) => entry.identifier === start?.id);
    if (touch && end(touch.identifier, false)) event.preventDefault();
  }, { passive: false });
  sheet.addEventListener("touchcancel", () => reset());

  sheet.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "touch" || event.button !== 0) return;
    begin(event.pointerId, event.clientX, event.clientY, event.target);
    if (start && event.target instanceof Element) event.target.setPointerCapture(event.pointerId);
  });
  sheet.addEventListener("pointermove", (event) => {
    if (event.pointerType === "touch" || !start || start.id !== event.pointerId) return;
    move(event.pointerId, event.clientX, event.clientY);
    if (!start && event.target instanceof Element && event.target.hasPointerCapture(event.pointerId)) {
      event.target.releasePointerCapture(event.pointerId);
    } else if (start?.dragging && !sheet.hasPointerCapture(event.pointerId)) {
      sheet.setPointerCapture(event.pointerId);
    }
  });
  sheet.addEventListener("pointerup", (event) => {
    if (event.pointerType !== "touch") end(event.pointerId, false);
  });
  sheet.addEventListener("pointercancel", (event) => {
    if (event.pointerType !== "touch") end(event.pointerId, true);
  });
  sheet.addEventListener("click", (event) => {
    if (!suppressClick || event.detail === 0) return;
    suppressClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);

  return reset;
}
