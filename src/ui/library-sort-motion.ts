import { reduceMotionActive, subscribeMotion } from "../lib/motion";

interface SortSnapshot {
  rows: HTMLElement;
  scrollTop: number;
}

export function createLibrarySortMotion(list: HTMLElement, rows: HTMLElement): {
  capture: () => SortSnapshot | null;
  play: (snapshot: SortSnapshot | null) => void;
  clear: () => void;
} {
  let active: { ghost: HTMLElement; animations: Animation[] } | null = null;

  const clear = (): void => {
    if (!active) return;
    const previous = active;
    active = null;
    for (const animation of previous.animations) animation.cancel();
    previous.ghost.remove();
  };

  const visibleRows = (root: HTMLElement): HTMLElement[] => {
    const bounds = list.getBoundingClientRect();
    return Array.from(root.querySelectorAll<HTMLElement>(".entry:not(.is-pinned)")).filter((row) => {
      const rect = row.getBoundingClientRect();
      return rect.bottom > bounds.top && rect.top < bounds.bottom;
    });
  };

  const capture = (): SortSnapshot | null => {
    clear();
    if (reduceMotionActive() || visibleRows(rows).length === 0) return null;
    const copy = rows.cloneNode(true) as HTMLElement;
    for (const child of [copy, ...copy.querySelectorAll<HTMLElement>("*")]) {
      for (const attribute of [...child.attributes]) {
        if (attribute.name === "id" || attribute.name.startsWith("data-")) child.removeAttribute(attribute.name);
      }
    }
    for (const pinned of copy.querySelectorAll<HTMLElement>(".is-pinned")) pinned.style.visibility = "hidden";
    return { rows: copy, scrollTop: list.scrollTop };
  };

  const play = (snapshot: SortSnapshot | null): void => {
    if (!snapshot || reduceMotionActive() || !list.parentElement) return;
    const ghost = document.createElement("div");
    ghost.className = "sheet-list sort-ghost";
    ghost.setAttribute("aria-hidden", "true");
    ghost.setAttribute("inert", "");
    Object.assign(ghost.style, {
      top: `${list.offsetTop}px`,
      left: `${list.offsetLeft}px`,
      width: `${list.offsetWidth}px`,
      height: `${list.offsetHeight}px`,
    });
    ghost.append(snapshot.rows);
    list.parentElement.append(ghost);
    ghost.scrollTop = snapshot.scrollTop;

    const outgoing = visibleRows(ghost).map((row, index) => row.animate([
      { transform: "perspective(30rem) rotateX(0)", opacity: 1 },
      { transform: "perspective(30rem) rotateX(-90deg)", opacity: 0 },
    ], { duration: 160, delay: index * 30, easing: "ease-in", fill: "forwards" }));
    const incoming = visibleRows(rows).map((row, index) => row.animate([
      { transform: "perspective(30rem) rotateX(90deg)", opacity: 0 },
      { transform: "perspective(30rem) rotateX(0)", opacity: 1 },
    ], { duration: 220, delay: 160 + index * 30, easing: "cubic-bezier(0.22, 0.8, 0.28, 1)", fill: "backwards" }));

    const motion = { ghost, animations: [...outgoing, ...incoming] };
    active = motion;
    void Promise.all(outgoing.map((animation) => animation.finished.catch(() => undefined))).then(() => {
      if (active === motion) ghost.remove();
    });
    void Promise.all(motion.animations.map((animation) => animation.finished.catch(() => undefined))).then(() => {
      if (active === motion) clear();
    });
  };

  list.addEventListener("scroll", clear, { passive: true });
  window.addEventListener("resize", clear);
  subscribeMotion(() => {
    if (reduceMotionActive()) clear();
  });
  return { capture, play, clear };
}
