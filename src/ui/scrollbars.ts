import { reduceMotionActive } from "../lib/motion";

const IDLE_MS = 700;
const FADE_MS = 300;
const THUMB_OPACITY = 0.16;
const THUMB_COLOUR = `rgba(255, 255, 255, ${THUMB_OPACITY})`;

export function mountScrollbars(): void {
  const timers = new WeakMap<HTMLElement, number>();
  const frames = new WeakMap<HTMLElement, number>();
  let hovered: HTMLElement | null = null;

  const setHovered = (element: HTMLElement | null): void => {
    if (element === hovered) return;
    hovered?.style.removeProperty("--scrollbar-hover-thumb");
    hovered = element;
    hovered?.style.setProperty("--scrollbar-hover-thumb", THUMB_COLOUR);
  };

  const measureGutter = (): void => {
    const probe = document.createElement("div");
    probe.style.cssText = "position: fixed; visibility: hidden; width: 100px; height: 100px; overflow-y: scroll; scrollbar-gutter: stable";
    document.body.append(probe);
    const width = probe.offsetWidth - probe.clientWidth;
    probe.remove();
    document.documentElement.style.setProperty("--dialog-scrollbar-width", `${width}px`);
  };
  measureGutter();
  window.addEventListener("resize", measureGutter);

  document.addEventListener("pointermove", (event) => {
    const element = event.target;
    if (event.pointerType === "touch" || !(element instanceof HTMLElement)) {
      setHovered(null);
      return;
    }

    const vertical = element.scrollHeight > element.clientHeight;
    const horizontal = element.scrollWidth > element.clientWidth;
    if (!vertical && !horizontal) {
      setHovered(null);
      return;
    }

    const style = getComputedStyle(element);
    if (style.scrollbarWidth === "none") {
      setHovered(null);
      return;
    }

    const bounds = element.getBoundingClientRect();
    const x = (event.clientX - bounds.left) * element.offsetWidth / bounds.width;
    const y = (event.clientY - bounds.top) * element.offsetHeight / bounds.height;
    const borderLeft = parseFloat(style.borderLeftWidth);
    const borderRight = parseFloat(style.borderRightWidth);
    const borderTop = parseFloat(style.borderTopWidth);
    const borderBottom = parseFloat(style.borderBottomWidth);
    const scrollbar = getComputedStyle(element, "::-webkit-scrollbar");
    const leftGutter = element.clientLeft - borderLeft;
    const rightGutter = element.offsetWidth - element.clientWidth - element.clientLeft - borderRight;
    const bottomGutter = element.offsetHeight - element.clientHeight - borderTop - borderBottom;
    const onVertical = vertical && /^(auto|scroll|overlay)$/.test(style.overflowY) && (
      leftGutter > 0
        ? x >= borderLeft && x < borderLeft + leftGutter
        : x < element.offsetWidth - borderRight && x >= element.offsetWidth - borderRight - (rightGutter || parseFloat(scrollbar.width) || 0)
    );
    const onHorizontal = horizontal && /^(auto|scroll|overlay)$/.test(style.overflowX) &&
      y < element.offsetHeight - borderBottom && y >= element.offsetHeight - borderBottom - (bottomGutter || parseFloat(scrollbar.height) || 0);
    setHovered(onVertical || onHorizontal ? element : null);
  }, { passive: true });
  document.addEventListener("pointerleave", () => setHovered(null));
  window.addEventListener("blur", () => setHovered(null));

  document.addEventListener("scroll", (event) => {
    const element = event.target;
    if (!(element instanceof HTMLElement)) {
      return;
    }

    window.clearTimeout(timers.get(element));
    const frame = frames.get(element);
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
      frames.delete(element);
    }

    if (element.style.getPropertyValue("--scrollbar-thumb") !== THUMB_COLOUR) {
      element.style.setProperty("--scrollbar-thumb", THUMB_COLOUR);
    }
    timers.set(element, window.setTimeout(() => {
      timers.delete(element);
      if (reduceMotionActive()) {
        element.style.removeProperty("--scrollbar-thumb");
        return;
      }

      const start = performance.now();
      const fade = (now: number): void => {
        const opacity = Math.max(0, 1 - (now - start) / FADE_MS);
        if (opacity === 0) {
          element.style.removeProperty("--scrollbar-thumb");
          frames.delete(element);
          return;
        }

        element.style.setProperty("--scrollbar-thumb", `rgba(255, 255, 255, ${THUMB_OPACITY * opacity})`);
        frames.set(element, requestAnimationFrame(fade));
      };
      frames.set(element, requestAnimationFrame(fade));
    }, IDLE_MS));
  }, { capture: true, passive: true });
}
