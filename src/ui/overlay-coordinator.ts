export type OverlayKind = "modal" | "popup" | "ui";
export type OverlayClaim = "claimed" | "replaced" | "blocked";

type Dismiss = (animate?: boolean) => boolean | void;

const showing = new Map<OverlayKind, Dismiss>();
let suspended = new Map<OverlayKind, Dismiss[]>();
let deferred = new Map<OverlayKind, Dismiss[]>();
let switchFrame: number | null = null;
let switchTimer: number | null = null;

function suppressSwitchAnimations(): void {
  const root = typeof document === "undefined" ? null : document.documentElement;
  if (!root) return;
  root.classList.add("is-overlay-switching");
  if (typeof window.requestAnimationFrame === "function") {
    if (switchFrame !== null) window.cancelAnimationFrame?.(switchFrame);
    switchFrame = window.requestAnimationFrame(() => {
      switchFrame = window.requestAnimationFrame(() => {
        switchFrame = null;
        root.classList.remove("is-overlay-switching");
      });
    });
    return;
  }
  if (switchTimer !== null) window.clearTimeout(switchTimer);
  switchTimer = window.setTimeout(() => {
    switchTimer = null;
    root.classList.remove("is-overlay-switching");
  }, 0);
}

function removeFromStack(
  stack: Map<OverlayKind, Dismiss[]>,
  kind: OverlayKind,
  dismiss: Dismiss,
): void {
  const items = stack.get(kind);
  if (!items) return;
  const remaining = items.filter((item) => item !== dismiss);
  if (remaining.length) stack.set(kind, remaining);
  else stack.delete(kind);
}

export function suspendOverlay(): void {
  const kinds = new Set([...suspended.keys(), ...deferred.keys(), ...showing.keys()]);
  const next = new Map<OverlayKind, Dismiss[]>();
  for (const kind of kinds) {
    const items = [
      ...(suspended.get(kind) ?? []),
      ...(deferred.get(kind) ?? []),
      ...(showing.has(kind) ? [showing.get(kind)!] : []),
    ];
    if (items.length) next.set(kind, items);
  }
  suspended = next;
  showing.clear();
  deferred.clear();
}

export function resumeOverlay(): void {
  for (const [kind, items] of suspended) {
    const pending = [...items];
    if (!showing.has(kind)) {
      const latest = pending.pop();
      if (latest) showing.set(kind, latest);
    }
    if (pending.length) {
      deferred.set(kind, [...(deferred.get(kind) ?? []), ...pending]);
    }
  }
  suspended.clear();
}

/** Dismisses the previous overlay of the same kind when another takes its place. */
export function claimOverlay(
  dismiss: Dismiss,
  kind: OverlayKind,
  replaceCurrent = false,
): OverlayClaim {
  const previous = showing.get(kind);
  let replacing = false;
  if (previous !== undefined && (previous !== dismiss || replaceCurrent)) {
    suppressSwitchAnimations();
    const visited = new Set<Dismiss>();
    let current: Dismiss | undefined = previous;
    while (current && (current !== dismiss || (replaceCurrent && !visited.has(current)))) {
      if (visited.has(current)) break;
      visited.add(current);
      if (current(false) === false) return "blocked";
      replacing = true;
      const next = showing.get(kind);
      if (next === current) break;
      current = next;
    }
  }
  showing.set(kind, dismiss);
  removeFromStack(suspended, kind, dismiss);
  removeFromStack(deferred, kind, dismiss);
  return replacing ? "replaced" : "claimed";
}

export function claimOverlayIfFree(dismiss: Dismiss, kind: OverlayKind): boolean {
  if (!showing.has(kind)) {
    showing.set(kind, dismiss);
    removeFromStack(suspended, kind, dismiss);
    removeFromStack(deferred, kind, dismiss);
    return true;
  }
  return showing.get(kind) === dismiss;
}

export function isOtherOverlayShowing(dismiss: Dismiss): boolean {
  return [...showing.values()].some((item) => item !== dismiss);
}

export function isOverlayShowing(): boolean {
  return showing.size > 0;
}

export function isOtherOverlayOfKindShowing(dismiss: Dismiss, kind: OverlayKind): boolean {
  const current = showing.get(kind);
  return current !== undefined && current !== dismiss;
}

export function releaseOverlay(dismiss: Dismiss, kind: OverlayKind): void {
  if (showing.get(kind) === dismiss) {
    const items = deferred.get(kind);
    const previous = items?.pop();
    if (items?.length) deferred.set(kind, items);
    else deferred.delete(kind);
    if (previous) showing.set(kind, previous);
    else showing.delete(kind);
  }
  removeFromStack(suspended, kind, dismiss);
  removeFromStack(deferred, kind, dismiss);
}

export function dismissOverlay(kind?: OverlayKind): void {
  const owners = [...showing.values()];
  const dismiss = kind ? showing.get(kind) : owners[owners.length - 1];
  dismiss?.();
}

export async function withOverlayOpen<T>(
  dialog: HTMLDialogElement,
  dismiss: Dismiss,
  ask: () => Promise<T>,
  kind: OverlayKind,
): Promise<T> {
  const wasOpen = dialog.open && !dialog.classList.contains("is-closed");
  if (wasOpen) {
    releaseOverlay(dismiss, kind);
  }
  try {
    return await ask();
  } finally {
    if (wasOpen && dialog.open && !dialog.classList.contains("is-closed")) {
      if (isOtherOverlayOfKindShowing(dismiss, kind)) {
        dismiss();
      } else {
        claimOverlay(dismiss, kind);
      }
    }
  }
}

export function listenForPress(
  target: EventTarget,
  listener: (event: Event) => void,
  capture = false,
): () => void {
  target.addEventListener("pointerdown", listener, capture);
  target.addEventListener("touchstart", listener, { capture, passive: true });
  target.addEventListener("click", listener, capture);
  return () => {
    target.removeEventListener("pointerdown", listener, capture);
    target.removeEventListener("touchstart", listener, capture);
    target.removeEventListener("click", listener, capture);
  };
}

export function listenForBackdropPress(backdrop: HTMLElement, dismiss: Dismiss): void {
  const onPress = (event: Event): void => {
    if (event.target !== backdrop) return;
    // A click after dragging can be retargeted to the backdrop.
    if (event.type === "click" && (event as MouseEvent).detail !== 0) return;
    if (
      (event.type === "pointerdown" || event.type === "mousedown")
      && (event as MouseEvent).button !== 0
    ) return;
    dismiss();
  };
  listenForPress(backdrop, onPress);
  backdrop.addEventListener("mousedown", onPress);
}
