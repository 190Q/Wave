import { reduceMotionActive, subscribeMotion } from "../lib/motion";

export type SwellTransition = { kind: "slide"; direction: 1 | -1 } | { kind: "wipe" };

type SwellDrop = { animation: Animation; panel: HTMLElement };

const activeSwaps = new Map<HTMLElement, { animations: Animation[]; snapshot: HTMLElement; cleanup?: () => void }>();
const activeDrops = new Map<Animation, HTMLElement>();
const SWAP_MS = 350;
const SWAP_EASE = "cubic-bezier(0.22, 0.8, 0.28, 1)";

function hideSnapshot(snapshot: HTMLElement): void {
  snapshot.setAttribute("aria-hidden", "true");
  snapshot.setAttribute("inert", "");
  for (const child of [snapshot, ...snapshot.querySelectorAll<HTMLElement>("*")]) {
    for (const attribute of [...child.attributes]) {
      if (attribute.name === "id" || attribute.name === "aria-pressed" || attribute.name.startsWith("data-")) {
        child.removeAttribute(attribute.name);
      }
    }
  }
}

export function snapshotSwell(element: HTMLElement | null, kind: "head" | "content" | "grid"): HTMLElement | null {
  if (!element || reduceMotionActive()) return null;
  const snapshot = element.cloneNode(true) as HTMLElement;
  snapshot.classList.remove(kind === "head" ? "detail-head" : kind === "content" ? "swell-content" : "swell-picker-grid");
  snapshot.classList.add("swell-snapshot", `swell-snapshot-${kind}`);
  hideSnapshot(snapshot);
  return snapshot;
}

export function clearSwellSwap(stage: HTMLElement | null): void {
  if (!stage) return;
  const active = activeSwaps.get(stage);
  if (!active) return;
  activeSwaps.delete(stage);
  for (const animation of active.animations) animation.cancel();
  active.cleanup?.();
  active.snapshot.remove();
  stage.classList.remove("is-swapping");
}

export function animateSwellSwap(element: HTMLElement | null, snapshot: HTMLElement | null, transition: Extract<SwellTransition, { kind: "slide" }>): void {
  const stage = element?.parentElement;
  if (!element || !snapshot || !stage) return;
  clearSwellSwap(stage);
  if (reduceMotionActive()) return;

  stage.classList.add("is-swapping");
  stage.append(snapshot);
  const options = { duration: SWAP_MS, easing: SWAP_EASE };
  const oldFrames = [{ transform: "translateX(0)" }, { transform: `translateX(${-transition.direction * 100}%)` }];
  const newFrames = [{ transform: `translateX(${transition.direction * 100}%)` }, { transform: "translateX(0)" }];
  const animations = [snapshot.animate(oldFrames, options), element.animate(newFrames, options)];
  const active = { animations, snapshot };
  activeSwaps.set(stage, active);
  void Promise.all(animations.map((animation) => animation.finished.catch(() => undefined))).then(() => {
    if (activeSwaps.get(stage) === active) clearSwellSwap(stage);
  });
}

export function animateSwellWash(element: HTMLElement | null, snapshot: HTMLElement | null, drop: SwellDrop | null): void {
  const stage = element?.parentElement;
  if (!element || !snapshot || !stage || !drop || reduceMotionActive()) return;
  clearSwellSwap(stage);
  stage.classList.add("is-swapping");
  stage.append(snapshot);
  const minHeight = stage.style.minHeight;
  const clipPath = element.style.clipPath;
  stage.style.minHeight = `${snapshot.offsetHeight}px`;
  let frame = 0;
  const active = {
    animations: [],
    snapshot,
    cleanup: () => {
      cancelAnimationFrame(frame);
      stage.style.minHeight = minHeight;
      element.style.clipPath = clipPath;
    },
  };
  activeSwaps.set(stage, active);
  // Track the panel in viewport coordinates while the picker collapses.
  const update = (): void => {
    const edge = drop.panel.getBoundingClientRect().top;
    const bounds = element.getBoundingClientRect();
    const oldHeight = snapshot.offsetHeight;
    const cut = edge - bounds.top;
    snapshot.style.clipPath = `inset(${Math.max(0, Math.min(oldHeight, cut))}px 0 0 0)`;
    element.style.clipPath = `inset(0 0 ${Math.max(0, Math.min(bounds.height, bounds.height - cut))}px 0)`;
    frame = requestAnimationFrame(update);
  };
  update();
  void drop.animation.finished.catch(() => undefined).then(() => {
    if (activeSwaps.get(stage) === active) clearSwellSwap(stage);
  });
}

export function dropSwellPicker(picker: HTMLElement | null): SwellDrop | null {
  const panel = picker?.querySelector<HTMLElement>(".swell-picker-panel");
  if (!picker || !panel || reduceMotionActive()) return null;
  const bounds = panel.getBoundingClientRect();
  const falling = panel.cloneNode(true) as HTMLElement;
  falling.classList.replace("swell-picker-panel", "swell-picker-falling");
  for (const snapshot of falling.querySelectorAll(".swell-snapshot")) snapshot.remove();
  const loading = falling.querySelector(".swell-picker-loading");
  const selected = loading?.closest<HTMLElement>(".swell-picker-cell");
  if (selected) {
    for (const cell of falling.querySelectorAll<HTMLElement>(".swell-picker-cell.is-on")) {
      if (cell === selected) continue;
      cell.classList.remove("is-on");
      cell.querySelector(".swell-picker-selection")?.remove();
    }
    selected.classList.add("is-on");
    const label = selected.querySelector("small");
    if (label) {
      label.classList.add("swell-picker-selection");
      label.textContent = "Selected";
    }
  }
  loading?.remove();
  hideSnapshot(falling);
  falling.style.left = `${bounds.left}px`;
  falling.style.top = `${bounds.top}px`;
  falling.style.width = `${bounds.width}px`;
  document.body.append(falling);
  picker.classList.add("is-dropping");

  const animation = falling.animate(
    [{ transform: "translateY(0)" }, { transform: `translateY(${Math.max(0, window.innerHeight - bounds.top) + bounds.height}px)` }],
    { duration: 700, easing: "cubic-bezier(0.55, 0, 1, 1)", fill: "forwards" },
  );
  activeDrops.set(animation, falling);
  void animation.finished.catch(() => undefined).then(() => {
    activeDrops.delete(animation);
    falling.remove();
  });
  return { animation, panel: falling };
}

subscribeMotion(() => {
  if (!reduceMotionActive()) return;
  for (const stage of activeSwaps.keys()) clearSwellSwap(stage);
  for (const [animation, falling] of activeDrops) {
    animation.cancel();
    falling.remove();
  }
  activeDrops.clear();
});
