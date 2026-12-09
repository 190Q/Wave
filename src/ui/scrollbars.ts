import { reduceMotionActive } from "../lib/motion";

const IDLE_MS = 700;
const FADE_MS = 300;
const THUMB_OPACITY = 0.16;
const THUMB_COLOUR = `rgba(255, 255, 255, ${THUMB_OPACITY})`;

export function mountScrollbars(): void {
  const timers = new WeakMap<HTMLElement, number>();
  const frames = new WeakMap<HTMLElement, number>();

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
