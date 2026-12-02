import { device } from "../lib/device";
import { reduceMotionActive } from "../lib/motion";

const SWIPE_DISTANCE = 55;
const SWIPE_TRAVEL = 1.75;
const SWIPE_MS = 260;
const SWIPE_EASE = "cubic-bezier(0.22, 0.8, 0.28, 1)";

export function onHorizontalSwipe(
  root: HTMLElement,
  handler: (direction: "left" | "right") => void,
  enabled: () => boolean = () => true,
): () => void {
  let start: { id: number; x: number; y: number } | null = null;

  const onStart = (event: TouchEvent): void => {
    start = null;
    if (device() === "desktop" || !enabled() || event.touches.length !== 1) return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest("input, textarea, select, [contenteditable], [role='slider'], [data-no-swipe]")) return;
    if (hasHorizontalScroll(target, root)) return;
    const touch = event.touches[0];
    start = { id: touch.identifier, x: touch.clientX, y: touch.clientY };
  };

  const onEnd = (event: TouchEvent): void => {
    const origin = start;
    start = null;
    if (!origin || !enabled() || event.touches.length !== 0) return;
    const touch = Array.from(event.changedTouches).find((entry) => entry.identifier === origin.id);
    if (!touch) return;
    const x = touch.clientX - origin.x;
    const y = touch.clientY - origin.y;
    if (Math.abs(x) < SWIPE_DISTANCE || Math.abs(x) <= Math.abs(y) * 1.4) return;
    event.preventDefault();
    handler(x < 0 ? "left" : "right");
  };

  const onCancel = (): void => { start = null; };
  root.addEventListener("touchstart", onStart, { passive: true });
  root.addEventListener("touchend", onEnd, { passive: false });
  root.addEventListener("touchcancel", onCancel);
  return () => {
    root.removeEventListener("touchstart", onStart);
    root.removeEventListener("touchend", onEnd);
    root.removeEventListener("touchcancel", onCancel);
  };
}

function hasHorizontalScroll(target: Element, root: HTMLElement): boolean {
  for (let element: Element | null = target; element && element !== root; element = element.parentElement) {
    if (!(element instanceof HTMLElement)) continue;
    const overflow = getComputedStyle(element).overflowX;
    if ((overflow === "auto" || overflow === "scroll") && element.scrollWidth > element.clientWidth + 1) {
      return true;
    }
  }
  return false;
}

const navigationAnimations = new WeakMap<HTMLElement, Animation>();

export function animateNavigation(
  root: HTMLElement,
  direction: 1 | -1,
  axis: "horizontal" | "vertical" = "horizontal",
): void {
  navigationAnimations.get(root)?.cancel();
  if (reduceMotionActive()) return;
  const animation = root.animate(
    [
      { transform: `translate${axis === "vertical" ? "Y" : "X"}(${direction * SWIPE_TRAVEL}rem)`, opacity: 0 },
      { transform: "none", opacity: 1 },
    ],
    { duration: SWIPE_MS, easing: SWIPE_EASE },
  );
  navigationAnimations.set(root, animation);
}
