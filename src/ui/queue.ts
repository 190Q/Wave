import { device } from "../lib/device";
import { escapeHtml } from "../lib/format";
import { SKELETON_PREVIEW } from "../lib/loading-preview";
import {
  artworkReady,
  artworkUrlFor,
  audiobookModesAllowed,
  colourFor,
  currentTrack,
  ensureColour,
  getState,
  mayRevealArtwork,
  player,
  prioritizeNearbyArtwork,
  pruneArtworkQueue,
  stepTrack,
  subscribe,
  trackById,
  type ArtworkTier,
} from "../lib/state";
import { reduceMotionActive, subscribeMotion } from "../lib/motion";
import { stepLater } from "../lib/steps";
import { luminance, withAlpha } from "../lib/colour";
import { coverStyle } from "./artwork";
import { openTrackMenu } from "./library";
import type { SheetVisibility } from "./sheet-visibility";
import { coverWipe, finishCoverWipe, setCoverStyle, type CoverSwap } from "./wipe";

const VISIBLE_RANGE = 5;
const SPACING_REM = 6.5;
const ARC_DROP_REM = 0.55;
const ARC_ANGLE_DEG = 5.5;

/** Cards kept in the DOM beyond what is visible. */
const WINDOW = VISIBLE_RANGE + 3;
/** How far the strip may drift before the window of cards is rebuilt. */
const REBUILD_MARGIN = 2;

/** Wheel deltas are normalised to pixels before accumulating. */
const WHEEL_STEP = 100;
const WHEEL_MAX = 400;
const WHEEL_LINE_PX = 33;

const EDGE_RESISTANCE = 0.35;
const EDGE_LIMIT = 1.1;
const SPRING_TRANSITION =
  "transform 0.42s cubic-bezier(0.34, 1.56, 0.64, 1), opacity 0.3s ease";

const LEAVE_MS = 320;
const WASH_MS = 700;
const ARTWORK_WAIT_MS = 2000;

/** White border unless the cover is already near white. */
function cardHighlight(colour: string): string {
  return withAlpha(luminance(colour) > 0.72 ? "#000000" : "#ffffff", 0.55);
}

/**
 * Room the hero must keep: its smallest cover plus the column gap, matching the
 * height at which the hero itself folds the cover away.
 */
const HERO_MIN_REM = 8.5;

type Point = { x: number; y: number };
type Matrix2D = { a: number; b: number; c: number; d: number; e: number; f: number };
type SkeletonCardGeometry = {
  card: HTMLElement;
  width: number;
  height: number;
  zIndex: number;
  quad: Point[];
  toLocal: (point: Point) => Point;
};

function cardMatrix(transform: string): Matrix2D {
  if (!transform || transform === "none") {
    return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  }
  if (typeof DOMMatrixReadOnly !== "undefined") {
    const matrix = new DOMMatrixReadOnly(transform);
    return { a: matrix.a, b: matrix.b, c: matrix.c, d: matrix.d, e: matrix.e, f: matrix.f };
  }
  const match = transform.match(/^matrix\(([^)]+)\)$/);
  const values = match?.[1].split(",").map(Number);
  return values?.length === 6
    ? { a: values[0], b: values[1], c: values[2], d: values[3], e: values[4], f: values[5] }
    : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
}

function skeletonCardGeometry(
  card: HTMLElement,
  transform: string,
  rect: DOMRect,
): SkeletonCardGeometry {
  const width = card.offsetWidth || rect.width;
  const height = card.offsetHeight || rect.height;
  const originX = width / 2;
  const originY = height;
  const matrix = cardMatrix(transform);
  const corners = [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ];
  const transformed = corners.map((point) => ({
    x: matrix.a * (point.x - originX) + matrix.c * (point.y - originY) + matrix.e,
    y: matrix.b * (point.x - originX) + matrix.d * (point.y - originY) + matrix.f,
  }));
  const baseX = rect.left - Math.min(...transformed.map((point) => point.x));
  const baseY = rect.top - Math.min(...transformed.map((point) => point.y));
  const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
  const toLocal = (point: Point): Point => {
    const x = point.x - baseX - matrix.e;
    const y = point.y - baseY - matrix.f;
    return {
      x: originX + (matrix.d * x - matrix.c * y) / determinant,
      y: originY + (-matrix.b * x + matrix.a * y) / determinant,
    };
  };

  return {
    card,
    width,
    height,
    zIndex: Number(card.style.zIndex) || 0,
    quad: transformed.map((point) => ({ x: baseX + point.x, y: baseY + point.y })),
    toLocal,
  };
}

function polygonArea(polygon: Point[]): number {
  return polygon.reduce((area, point, index) => {
    const next = polygon[(index + 1) % polygon.length];
    return area + point.x * next.y - next.x * point.y;
  }, 0) / 2;
}

function intersectPolygons(subject: Point[], clip: Point[]): Point[] {
  let output = subject;
  const direction = Math.sign(polygonArea(clip));
  if (direction === 0) return [];

  for (let index = 0; index < clip.length && output.length > 0; index += 1) {
    const start = clip[index];
    const end = clip[(index + 1) % clip.length];
    const edgeX = end.x - start.x;
    const edgeY = end.y - start.y;
    const input = output;
    output = [];
    let previous = input[input.length - 1];
    let previousDistance = direction * (edgeX * (previous.y - start.y) - edgeY * (previous.x - start.x));

    for (const current of input) {
      const currentDistance = direction * (edgeX * (current.y - start.y) - edgeY * (current.x - start.x));
      const previousInside = previousDistance >= -0.01;
      const currentInside = currentDistance >= -0.01;
      if (previousInside !== currentInside) {
        const ratio = previousDistance / (previousDistance - currentDistance);
        output.push({
          x: previous.x + ratio * (current.x - previous.x),
          y: previous.y + ratio * (current.y - previous.y),
        });
      }
      if (currentInside) output.push(current);
      previous = current;
      previousDistance = currentDistance;
    }
  }

  return output.length >= 3 && Math.abs(polygonArea(output)) > 0.5 ? output : [];
}

function applySkeletonOcclusion(cards: SkeletonCardGeometry[]): void {
  for (const card of cards) {
    const occlusions = cards
      .filter((other) => other !== card && other.zIndex > card.zIndex)
      .map((other) => intersectPolygons(card.quad, other.quad))
      .filter((polygon) => polygon.length > 0)
      .map((polygon) => polygon.map(card.toLocal));

    if (occlusions.length === 0) {
      card.card.style.setProperty("mask-image", "");
      card.card.style.setProperty("-webkit-mask-image", "");
      continue;
    }

    const paths = occlusions.map((polygon) => {
      const [first, ...rest] = polygon;
      return `<path fill="black" d="M${first.x.toFixed(2)} ${first.y.toFixed(2)}` +
        `${rest.map((point) => `L${point.x.toFixed(2)} ${point.y.toFixed(2)}`).join("")}Z"/>`;
    }).join("");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${card.width}" height="${card.height}" viewBox="0 0 ${card.width} ${card.height}">` +
      `<mask id="visible" maskUnits="userSpaceOnUse"><rect width="100%" height="100%" fill="white"/>${paths}</mask>` +
      `<rect width="100%" height="100%" fill="white" mask="url(#visible)"/></svg>`;
    const image = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
    card.card.style.setProperty("mask-image", image);
    card.card.style.setProperty("-webkit-mask-image", image);
  }
}

export function mountQueue(visibility?: SheetVisibility): void {
  const carousel = element("carousel");
  const stage = document.querySelector<HTMLElement>(".stage");
  if (!carousel || !stage) {
    return;
  }

  const cards = new Map<number, HTMLElement>();
  const leaving = new Map<number, HTMLElement>();
  const entering = new Set<HTMLElement>();
  const popping = new Set<HTMLElement>();
  const unattendedArtwork = new WeakSet<HTMLElement>();

  const live = document.createElement("div");
  live.className = "carousel-live";

  const wash = document.createElement("div");
  wash.className = "carousel-wash";

  const skeleton = document.createElement("div");
  skeleton.className = "queue-skeleton";
  skeleton.setAttribute("aria-hidden", "true");
  const skeletonCards = document.createElement("div");
  skeletonCards.className = "queue-skeleton-cards";
  for (let offset = -VISIBLE_RANGE; offset <= VISIBLE_RANGE; offset += 1) {
    const card = document.createElement("div");
    card.className = `queue-skeleton-card${offset < 0 ? " is-past" : ""}`;
    card.dataset.slot = String(offset);
    card.innerHTML = `
      <span class="queue-skeleton-cover"></span>
      <span class="queue-skeleton-title"></span>
      <span class="queue-skeleton-artist"></span>`;
    const glow = document.createElement("span");
    glow.className = "queue-skeleton-glow";
    glow.setAttribute("aria-hidden", "true");
    card.appendChild(glow);
    skeletonCards.appendChild(card);
  }
  skeleton.appendChild(skeletonCards);

  carousel.append(live, wash, skeleton);

  let washFrame: number | null = null;
  let washAnimations: Animation[] = [];
  let washStart = 0;
  let washCentre = Number.NaN;
  let pendingSweep: { signature: string; timer: number } | null = null;
  let timedOutSweep = "";
  let renderedOrder = "";
  let cachedRevision = "";
  let cachedSignature = "";
  let cachedIds = new Set<string>();
  let renderedIds = new Set<string>();
  let renderedSourceId: string | null = null;
  let renderedShuffle: boolean | null = null;
  let renderedLooping: boolean | null = null;
  let windowCenter = Number.NaN;
  let artworkCenter = Number.NaN;
  let popTimer: number | null = null;

  let centerSlot = 0;
  let lastCursor = 0;
  let lastTravel = 0;

  const queueTrack = (id: string) => trackById(id);
  const queueRevision = (snapshot: ReturnType<typeof player.snapshot>): string => String(snapshot.queueRevision);
  const queueSnapshot = () => player.snapshot();
  const choose = (index: number, play: boolean): void => {
    if (play) {
      player.playAt(index);
    } else {
      player.moveToIndex(index);
    }
  };

  const rootStyles = getComputedStyle(document.documentElement);
  const remPx = parseFloat(rootStyles.fontSize) || 16;
  const spacingRem = parseFloat(rootStyles.getPropertyValue("--card-spacing")) || SPACING_REM;
  for (const card of Array.from(skeletonCards.children) as HTMLElement[]) {
    const offset = Number(card.dataset.slot);
    const distance = Math.abs(offset);
    const rank = offset <= 0 ? -offset * 2 : (offset - 1) * 2 + 1;
    card.style.zIndex = String(100 - rank);
    const horizontal = offset < 0
      ? `calc(-50% - ${Math.abs(offset * spacingRem)}rem)`
      : `calc(-50% + ${offset * spacingRem}rem)`;
    card.style.transform = `translateX(${horizontal}) ` +
      `translateY(${(distance * distance * ARC_DROP_REM).toFixed(3)}rem) ` +
      `rotate(${offset * ARC_ANGLE_DEG}deg) ` +
      `scale(${1 - Math.min(distance, VISIBLE_RANGE) * 0.04})`;
  }
  let washSignature = "";
  const updateSkeletonWash = (): void => {
    const display = skeleton.style.display;
    const visibility = skeleton.style.visibility;
    skeleton.style.display = "block";
    skeleton.style.visibility = "hidden";
    try {
      const width = skeleton.clientWidth;
      const height = skeleton.clientHeight;
      if (width <= 0 || height <= 0) return;

      const measured = Array.from(skeletonCards.children as HTMLCollectionOf<HTMLElement>).map((card) => {
        const style = getComputedStyle(card);
        return { card, transform: style.transform, rect: card.getBoundingClientRect() };
      });
      const left = Math.min(...measured.map(({ rect }) => rect.left));
      const right = Math.max(...measured.map(({ rect }) => rect.right));
      const signature = `${width}x${height}|${measured.map(({ transform, rect }) =>
        `${rect.left},${rect.right},${rect.top},${rect.bottom}:${transform}`).join("|")}`;
      if (signature === washSignature) return;
      washSignature = signature;
      applySkeletonOcclusion(measured.map(({ card, transform, rect }) =>
        skeletonCardGeometry(card, transform, rect)));
      const bandWidth = Math.max(...measured.map(({ card }) => card.offsetWidth));
      const fromX = left - bandWidth;
      const toX = right + bandWidth;

      for (const { card, transform, rect } of measured) {
        let angle = 0;
        let scale = 1;
        if (transform && typeof DOMMatrixReadOnly !== "undefined") {
          const matrix = new DOMMatrixReadOnly(transform);
          angle = Math.atan2(matrix.b, matrix.a);
          scale = Math.hypot(matrix.a, matrix.b);
        }
        if (scale < 0.001) scale = 1;
        const cosine = Math.cos(angle);
        const sine = Math.sin(angle);
        const centerX = (rect.left + rect.right) / 2;
        const glow = card.querySelector<HTMLElement>(".queue-skeleton-glow");
        if (!glow) continue;
        glow.style.setProperty("--wash-from-x", `${(cosine * (fromX - centerX)) / scale}px`);
        glow.style.setProperty("--wash-from-y", `${(-sine * (fromX - centerX)) / scale}px`);
        glow.style.setProperty("--wash-to-x", `${(cosine * (toX - centerX)) / scale}px`);
        glow.style.setProperty("--wash-to-y", `${(-sine * (toX - centerX)) / scale}px`);
        glow.style.setProperty("--wash-angle", `${-angle}rad`);
        glow.style.setProperty("--wash-scale", String(1 / scale));
      }
    } finally {
      skeleton.style.display = display;
      skeleton.style.visibility = visibility;
    }
  };
  const android = device() === "android";
  let dragging = false;
  let dragPointerId: number | null = null;
  let dragStartX = 0;
  let dragBase = 0;
  let dragRem = 0;
  let suppressClick = false;
  let paintedCenter = Number.NaN;
  let positionTarget = Number.NaN;
  let positionFrame: number | null = null;
  let positionFrom = 0;
  const positionAnimations = new Map<HTMLElement, Animation>();

  /** The pointer position the next frame will use. */
  let dragX = 0;
  let dragFrame: number | null = null;

  const RAPID_WINDOW_MS = 300;
  let lastCursorAt = 0;
  let rapid = false;
  let bouncing = false;
  let catchingUp = false;
  let dirty = false;
  const noAnimation = (): boolean => catchingUp || reduceMotionActive();

  const indexAt = (slot: number, total: number, looping: boolean): number =>
    looping ? ((slot % total) + total) % total : slot;

  const loopDelta = (delta: number, total: number): number => {
    if (total <= 1) {
      return 0;
    }
    let step = ((delta % total) + total) % total;
    if (step > total / 2) {
      step -= total;
    }
    return step;
  };

  const slotStep = (cursorDelta: number, travelDelta: number, total: number): number =>
    total > 1 && travelDelta !== 0 ? travelDelta : loopDelta(cursorDelta, total);

  const resist = (value: number, total: number, looping: boolean): number => {
    if (looping || total <= 1) {
      return value;
    }
    const last = total - 1;
    if (value < 0) {
      return -Math.min(-value * EDGE_RESISTANCE, EDGE_LIMIT);
    }
    if (value > last) {
      return last + Math.min((value - last) * EDGE_RESISTANCE, EDGE_LIMIT);
    }
    return value;
  };

  /** Every slot the strip needs, clamped to the queue when it does not loop. */
  const requiredSlots = (centre: number, total: number, looping: boolean): number[] => {
    if (total === 0) {
      return [];
    }
    const slots: number[] = [];
    for (let slot = centre - WINDOW; slot <= centre + WINDOW; slot += 1) {
      if (!looping && (slot < 0 || slot >= total)) {
        continue;
      }
      slots.push(slot);
    }
    return slots;
  };

  const isReshuffle = (order: readonly string[]): boolean =>
    order.length > 0 && order.length === renderedIds.size && order.every((id) => renderedIds.has(id));

  const currentPosition = (): number => {
    const progress = positionAnimations.values().next().value?.effect?.getComputedTiming().progress;
    if (progress !== null && progress !== undefined) {
      return positionFrom + (positionTarget - positionFrom) * progress;
    }
    return paintedCenter;
  };

  const stopPosition = (): void => {
    paintedCenter = currentPosition();
    for (const animation of positionAnimations.values()) animation.cancel();
    positionAnimations.clear();
    if (positionFrame !== null) {
      window.cancelAnimationFrame(positionFrame);
      positionFrame = null;
    }
    carousel.classList.remove("is-positioning");
    positionTarget = Number.NaN;
  };

  const recentre = (centre: number): void => {
    const shift = centre - centerSlot;
    if (shift === 0) {
      return;
    }

    const moved: [number, HTMLElement][] = [];
    for (const [slot, card] of cards) {
      const next = slot + shift;
      card.dataset.slot = String(next);
      moved.push([next, card]);
    }

    cards.clear();
    for (const [slot, card] of moved) {
      cards.set(slot, card);
    }
    if (android && Number.isFinite(paintedCenter)) {
      stopPosition();
      paintedCenter += shift;
      if (dragging) dragBase += shift;
    }
    centerSlot = centre;
  };

  const createCard = (
    order: readonly string[],
    slot: number,
    total: number,
    looping: boolean,
    visible: boolean,
  ): HTMLElement | null => {
    const index = indexAt(slot, total, looping);
    const track = queueTrack(order[index]);
    if (!track) {
      return null;
    }

    if (visible) {
      ensureColour(track);
    }

    const tier: ArtworkTier = visible ? "queue" : "idle";
    const reveal = device() === "android" || mayRevealArtwork(track.id);
    const card = document.createElement("article");
    card.className = "card";
    card.dataset.slot = String(slot);
    card.dataset.index = String(index);
    card.dataset.trackId = track.id;
    card.dataset.artwork = reveal ? artworkUrlFor(track, tier) ?? "" : "";
    const colour = colourFor(track);
    card.dataset.colour = colour;
    card.style.setProperty("--card-highlight", cardHighlight(colour));
    card.innerHTML = `
      <div class="card-body" style="${coverStyle(track, tier, reveal)}">
        <div class="card-text">
          <p class="card-title">${escapeHtml(track.title)}</p>
          <p class="card-artist">${escapeHtml(track.artist ?? "Unknown artist")}</p>
        </div>
      </div>`;

    return card;
  };

  const clearCards = (): void => {
    for (const card of cards.values()) {
      card.remove();
    }
    cards.clear();
  };

  /** Fades a card out, then takes it away once the fade has run. */
  const dismiss = (slot: number, card: HTMLElement): void => {
    if (noAnimation()) {
      card.remove();
      return;
    }
    card.classList.add("is-leaving");
    card.style.pointerEvents = "none";
    leaving.set(slot, card);

    window.setTimeout(() => {
      card.remove();
      if (leaving.get(slot) === card) {
        leaving.delete(slot);
      }
    }, LEAVE_MS);
  };

  const endWash = (): void => {
    if (washFrame !== null) {
      window.cancelAnimationFrame(washFrame);
      washFrame = null;
    }
    for (const animation of washAnimations) animation.cancel();
    washAnimations = [];
    live.style.clipPath = "";
    wash.style.clipPath = "";
    wash.replaceChildren();
  };

  /** Settles the cards that were waiting to pop in. */
  const flushPopping = (): void => {
    if (popTimer !== null) {
      window.clearTimeout(popTimer);
      popTimer = null;
    }
    if (popping.size === 0) {
      return;
    }

    const arrived = [...popping];
    popping.clear();
    if (reduceMotionActive()) {
      for (const card of arrived) {
        card.classList.remove("is-entering");
      }
      return;
    }
    void carousel.offsetWidth;

    requestAnimationFrame(() => {
      for (const card of arrived) {
        card.classList.remove("is-entering");
      }
    });
  };

  const washAway = (drop?: Set<HTMLElement>): void => {
    flushPopping();
    endWash();

    for (const card of leaving.values()) card.remove();
    leaving.clear();
    const arriving = [...cards.values()].filter((card) => card.classList.contains("is-entering"));
    for (const card of arriving) {
      card.classList.add("is-settling");
      card.classList.remove("is-entering");
    }
    if (arriving.length > 0) {
      void carousel.offsetWidth;
      for (const card of arriving) card.classList.remove("is-settling");
    }
    for (const card of cards.values()) {
      const body = card.querySelector<HTMLElement>(".card-body");
      if (body) finishCoverWipe(body);
      wash.appendChild(card);
    }
    cards.clear();

    // Cards the new collection cannot fill fall away instead of being swept.
    if (drop && drop.size > 0) {
      void wash.offsetWidth;
      for (const card of drop) {
        card.classList.add("is-leaving");
      }
    }

    if (reduceMotionActive()) {
      wash.replaceChildren();
      return;
    }

    const rect = carousel.getBoundingClientRect();
    const left = -rect.left;
    const right = window.innerWidth - rect.left;
    const top = -rect.top;
    const bottom = window.innerHeight - rect.top;
    const trail = window.innerHeight * 0.24;
    const span = right - left + trail;

    const shapes = (progress: number): [string, string] => {
      const lead = left + progress * span;
      const oldClip =
        `polygon(${lead}px ${top}px, ${right + trail}px ${top}px, ` +
        `${right + trail}px ${bottom}px, ${lead - trail}px ${bottom}px)`;
      const newClip =
        `polygon(${left - trail}px ${top}px, ${lead}px ${top}px, ` +
        `${lead - trail}px ${bottom}px, ${left - trail}px ${bottom}px)`;
      return [newClip, oldClip];
    };

    const paint = (progress: number): void => {
      [live.style.clipPath, wash.style.clipPath] = shapes(progress);
    };

    paint(0);
    if (android) {
      const [newStart, oldStart] = shapes(0);
      const [newEnd, oldEnd] = shapes(1);
      const options: KeyframeAnimationOptions = { duration: WASH_MS, easing: "linear", fill: "forwards" };
      const incoming = live.animate({ clipPath: [newStart, newEnd] }, options);
      const outgoing = wash.animate({ clipPath: [oldStart, oldEnd] }, options);
      washAnimations = [incoming, outgoing];
      outgoing.onfinish = () => {
        if (washAnimations.includes(outgoing)) endWash();
      };
      return;
    }

    const sweep = (now: number): void => {
      const progress = Math.min((now - washStart) / WASH_MS, 1);
      paint(progress);

      if (progress < 1) {
        washFrame = requestAnimationFrame(sweep);
        return;
      }
      endWash();
    };

    washStart = performance.now();
    washFrame = requestAnimationFrame(sweep);
  };

  const swapCollection = (oldCentre: number, oldCount: number, newCount: number): number => {
    const extra = oldCount - newCount;

    if (extra > 0) {
      const byDistance = [...cards.entries()].sort(
        (a, b) => Math.abs(b[0] - oldCentre) - Math.abs(a[0] - oldCentre),
      );
      washAway(new Set(byDistance.slice(0, extra).map(([, card]) => card)));
    } else {
      washAway();
    }

    const grown = Math.max(0, newCount - oldCount);
    if (grown > 0) {
      popTimer = window.setTimeout(flushPopping, WASH_MS);
    }
    return grown;
  };

  const syncWindow = (
    order: readonly string[],
    total: number,
    looping: boolean,
    centre: number,
    enter: "all" | number | null,
    replaceImmediately = false,
  ): void => {
    const wanted = requiredSlots(centre, total, looping);
    const wantedSet = new Set(wanted);

    for (const [slot, card] of cards) {
      if (!wantedSet.has(slot)) {
        cards.delete(slot);
        if (replaceImmediately) {
          card.remove();
        } else {
          dismiss(slot, card);
        }
      }
    }

    const created: [number, HTMLElement][] = [];

    for (const slot of wanted) {
      if (cards.has(slot)) {
        continue;
      }

      // A slot can come back before its old card has finished fading out.
      const stale = leaving.get(slot);
      if (stale) {
        leaving.delete(slot);
        stale.remove();
      }

      const visible = Math.abs(slot - centre) <= VISIBLE_RANGE;
      const card = createCard(order, slot, total, looping, visible);
      if (card) {
        cards.set(slot, card);
        created.push([slot, card]);
        live.appendChild(card);
      }
    }

    if (noAnimation() || document.documentElement.classList.contains("is-starting")) {
      return;
    }
    if (enter === "all") {
      for (const [, card] of created) {
        if (device() !== "desktop" && !card.dataset.artwork) {
          continue;
        }
        card.classList.add("is-entering");
        entering.add(card);
      }
    } else if (typeof enter === "number" && enter > 0) {
      // The cards the strip grew by are the ones furthest from the centre.
      created.sort((a, b) => Math.abs(b[0] - centre) - Math.abs(a[0] - centre));
      for (const [, card] of created.slice(0, enter)) {
        if (device() !== "desktop" && !card.dataset.artwork) {
          continue;
        }
        card.classList.add("is-entering");
        popping.add(card);
      }
    }
  };

  const cardTransform = (offset: number): string => {
    const distance = Math.abs(offset);
    return `translateX(${offset * spacingRem}rem) ` +
      `translateY(${(distance * distance * ARC_DROP_REM).toFixed(3)}rem) ` +
      `rotate(${offset * ARC_ANGLE_DEG}deg) ` +
      `scale(${1 - Math.min(distance, VISIBLE_RANGE) * 0.04})`;
  };

  const cardFilter = (offset: number): string => {
    const shade = Math.min(Math.max(-offset, 0), 1);
    return `brightness(${1 - shade * 0.55}) saturate(${1 - shade * 0.3})`;
  };

  const place = (total: number, virtualCenter: number, animate: boolean): void => {
    if (total === 0) {
      return;
    }
    if (android) paintedCenter = virtualCenter;

    const leftSlot = Math.floor(virtualCenter);
    const previewSlot = dragging && device() === "desktop"
      ? renderedLooping
        ? Math.round(virtualCenter)
        : Math.max(0, Math.min(total - 1, Math.round(virtualCenter)))
      : null;
    const rightCloser = previewSlot !== null
      ? previewSlot > leftSlot
      : virtualCenter - leftSlot > 0.5;

    for (const [slot, card] of cards) {
      const offset = slot - virtualCenter;

      // A card that was re-centred has moved a whole strip, not one step.
      const jumped =
        card.dataset.offset !== undefined && Math.abs(offset - Number(card.dataset.offset)) > VISIBLE_RANGE + 1;
      card.dataset.offset = String(offset);

      const distance = Math.abs(offset);
      const hidden = distance > VISIBLE_RANGE;
      if (android) card.classList.toggle("is-out-of-range", hidden);

      if (!positionAnimations.has(card)) {
        const normal = noAnimation()
          ? "none"
          : bouncing
            ? SPRING_TRANSITION
            : rapid
              ? "transform 0.16s linear"
              : "";
        const wanted = !animate || jumped ? "none" : normal;
        if (card.style.transition !== wanted) {
          card.style.transition = wanted;
        }
        card.style.transform = cardTransform(offset);
        if (jumped && animate) {
          void card.offsetWidth;
          card.style.transition = normal;
        }
      }
      const relative = slot - leftSlot;
      const rank = relative <= 0
        ? -relative * 2 + (rightCloser ? 1 : 0)
        : (relative - 1) * 2 + (rightCloser ? 0 : 1);
      const zIndex = String(100 - rank);
      const opacity = hidden ? "0" : "1";
      const pointerEvents = hidden ? "none" : "auto";
      if (card.style.zIndex !== zIndex) card.style.zIndex = zIndex;
      if (card.style.opacity !== opacity) card.style.opacity = opacity;
      if (card.style.pointerEvents !== pointerEvents) card.style.pointerEvents = pointerEvents;

      card.classList.toggle("is-current", previewSlot !== null ? slot === previewSlot : offset === 0);
      card.classList.toggle("is-past", previewSlot !== null ? slot < previewSlot : offset < 0);
      if (android && !positionAnimations.has(card)) {
        const shade = Math.min(Math.max(-offset, 0), 1);
        card.style.filter = shade > 0 && shade < 1
          ? cardFilter(offset)
          : "";
      }
    }
  };

  const newlyVisible = (centre: number): boolean => {
    for (const slot of cards.keys()) {
      if (Math.abs(slot - artworkCenter) > VISIBLE_RANGE &&
          Math.abs(slot - centre) <= VISIBLE_RANGE) {
        return true;
      }
    }
    return false;
  };

  const position = (total: number, centre: number, animate: boolean): void => {
    if (!android) {
      place(total, centre, animate);
      return;
    }
    if (total === 0) {
      stopPosition();
      paintedCenter = Number.NaN;
      return;
    }
    if (!animate || noAnimation() || !Number.isFinite(paintedCenter) ||
        Math.abs(centre - paintedCenter) > VISIBLE_RANGE) {
      stopPosition();
      place(total, centre, false);
      return;
    }
    if (positionAnimations.size > 0 && positionTarget === centre) {
      place(total, currentPosition(), false);
      return;
    }
    stopPosition();
    if (paintedCenter === centre) {
      place(total, centre, false);
      return;
    }

    const from = paintedCenter;
    const duration = bouncing ? 420 : rapid ? 160 : 450;
    positionFrom = from;
    positionTarget = centre;
    place(total, from, false);
    carousel.classList.add("is-positioning");

    const shortSettle = !bouncing && Number.isInteger(centre) && Math.abs(centre - from) < 0.5;
    for (const [slot, card] of cards) {
      // A short snap cannot bring hidden cards into view before it finishes.
      if (shortSettle && Math.abs(slot - from) > VISIBLE_RANGE) continue;
      const filterChanges = bouncing || cardFilter(slot - from) !== cardFilter(slot - centre);
      const keyframes = Array.from({ length: 9 }, (_, index) => {
        const offset = slot - (from + (centre - from) * index / 8);
        const transform = cardTransform(offset);
        return filterChanges ? { transform, filter: cardFilter(offset) } : { transform };
      });
      const animation = card.animate(keyframes, {
        duration,
        easing: bouncing ? "cubic-bezier(0.34, 1.56, 0.64, 1)" : "cubic-bezier(0.333, 1, 0.667, 1)",
        fill: "both",
      });
      positionAnimations.set(card, animation);
    }

    const finish = (): void => {
      positionFrame = null;
      stopPosition();
      place(total, centre, false);
      if (newlyVisible(paintedCenter)) render();
    };
    const animation = positionAnimations.values().next().value;
    if (animation && shortSettle) {
      animation.onfinish = () => {
        if (positionAnimations.values().next().value === animation) finish();
      };
      return;
    }

    let stackingPosition = Math.ceil(from * 2);
    let centredOnCard = Number.isInteger(from);
    const step = (): void => {
      const animation = positionAnimations.values().next().value;
      const progress = animation?.effect?.getComputedTiming().progress ?? 0;
      const current = from + (centre - from) * progress;
      if (animation && animation.playState !== "finished") {
        const nextStackingPosition = Math.ceil(current * 2);
        const nextCentredOnCard = Number.isInteger(current);
        if (nextStackingPosition !== stackingPosition || nextCentredOnCard !== centredOnCard) {
          stackingPosition = nextStackingPosition;
          centredOnCard = nextCentredOnCard;
          place(total, current, false);
        } else {
          paintedCenter = current;
        }
        positionFrame = requestAnimationFrame(step);
        if (newlyVisible(paintedCenter)) render();
      } else {
        finish();
      }
    };
    positionFrame = requestAnimationFrame(step);
  };

  const flushEntering = (): void => {
    if (entering.size === 0) {
      return;
    }

    const arrived = [...entering];
    entering.clear();
    if (reduceMotionActive()) {
      for (const card of arrived) {
        card.classList.remove("is-entering");
      }
      return;
    }
    void carousel.offsetWidth;

    requestAnimationFrame(() => {
      for (const card of arrived) {
        card.classList.remove("is-entering");
      }
    });
  };

  const syncCards = (order: readonly string[], total: number, looping: boolean): void => {
    const swaps: CoverSwap[] = [];

    for (const [slot, card] of cards) {
      const index = indexAt(slot, total, looping);
      const track = queueTrack(order[index]);
      if (!track) {
        continue;
      }

      const changed = card.dataset.trackId !== track.id;
      if (changed) {
        unattendedArtwork.delete(card);
        card.dataset.trackId = track.id;
        if (Math.abs(Number(card.dataset.offset ?? 0)) <= VISIBLE_RANGE) {
          ensureColour(track);
        }
      }
      card.dataset.index = String(index);

      const title = card.querySelector<HTMLElement>(".card-title");
      const artist = card.querySelector<HTMLElement>(".card-artist");
      const titleText = track.title;
      if (title && title.textContent !== titleText) {
        title.textContent = titleText;
      }
      const artistName = track.artist ?? "Unknown artist";
      if (artist && artist.textContent !== artistName) {
        artist.textContent = artistName;
      }

      if (noAnimation() && (changed || !card.dataset.artwork)) {
        unattendedArtwork.add(card);
      }
      if (device() !== "android" && !mayRevealArtwork(track.id)) {
        continue;
      }

      const visible = Math.abs(Number(card.dataset.offset ?? 0)) <= VISIBLE_RANGE;
      const tier: ArtworkTier = visible ? "queue" : "idle";
      const signature = artworkUrlFor(track, tier) ?? "";
      const colour = colourFor(track);
      if (!changed && card.dataset.artwork === signature && card.dataset.colour === colour) {
        continue;
      }

      const revealing = !noAnimation() && visible && signature !== "" && !unattendedArtwork.has(card) &&
        (!card.dataset.artwork || (device() === "android" && changed && card.dataset.artwork !== signature));
      if (signature) {
        unattendedArtwork.delete(card);
      }
      card.dataset.artwork = signature;
      card.dataset.colour = colour;
      card.style.setProperty("--card-highlight", cardHighlight(colour));

      const body = card.querySelector<HTMLElement>(".card-body");
      if (!body) {
        continue;
      }

      const style = coverStyle(track, tier);
      if (revealing) {
        swaps.push({ body, style });
      } else {
        setCoverStyle(body, style);
      }
    }

    coverWipe(swaps);
  };

  const settle = (): void => {
    const snapshot = queueSnapshot();
    const total = snapshot.order.length;
    const looping = snapshot.repeat !== "off" && audiobookModesAllowed(currentTrack());

    const virtual = (android ? dragBase : centerSlot) - dragRem / spacingRem;
    bouncing = !looping && total > 1 && (virtual < 0 || virtual > total - 1);

    suppressClick = Math.abs(dragRem) > 4 / remPx;
    const target = android && suppressClick
      ? Math.round(virtual)
      : centerSlot + Math.round(-dragRem / spacingRem);
    dragRem = 0;

    if (target !== centerSlot && total > 0) {
      const targetSlot = looping
        ? target
        : Math.min(Math.max(target, 0), total - 1);
      const index = indexAt(targetSlot, total, looping);
      const trackId = snapshot.order[index];
      if (trackId && targetSlot !== centerSlot) {
        // Move the strip first, so the render `moveTo` triggers is a no-op.
        centerSlot = targetSlot;
        lastCursor = index;
        choose(index, false);
      }
    }

    render();
    bouncing = false;
  };

  const paintDrag = (): void => {
    dragFrame = null;
    if (!dragging) {
      return;
    }
    dragRem = (dragX - dragStartX) / remPx;

    const snapshot = queueSnapshot();
    const total = snapshot.order.length;
    const looping = snapshot.repeat !== "off" && audiobookModesAllowed(currentTrack());
    const rawCenter = (android ? dragBase : centerSlot) - dragRem / spacingRem;
    const virtualCenter = looping ? rawCenter : resist(rawCenter, total, false);
    if (
      (!visibility || visibility.visible("stack")) &&
      queueRevision(snapshot) === cachedRevision &&
      snapshot.cursor === lastCursor &&
      snapshot.travel === lastTravel &&
      looping === renderedLooping &&
      washFrame === null && washAnimations.length === 0 &&
      !newlyVisible(virtualCenter) &&
      Math.abs(Math.round(virtualCenter) - windowCenter) <= REBUILD_MARGIN
    ) {
      place(total, virtualCenter, false);
      return;
    }

    render();
  };

  // Coalesce pointer events into one render per frame.
  const moveDrag = (clientX: number): void => {
    dragX = clientX;
    if (dragFrame === null) {
      dragFrame = requestAnimationFrame(paintDrag);
    }
  };

  carousel.addEventListener("pointerdown", (event) => {
    if (pendingSweep || dragging || event.isPrimary === false || event.button !== 0 ||
        (event.target as HTMLElement).closest("button")) {
      return;
    }
    dragging = true;
    dragPointerId = event.pointerId;
    dragStartX = event.clientX;
    dragX = event.clientX;
    if (android) {
      stopPosition();
      place(queueSnapshot().order.length, paintedCenter, false);
    }
    dragBase = android && Number.isFinite(paintedCenter) ? paintedCenter : centerSlot;
    dragRem = 0;
    suppressClick = false;
    carousel.setPointerCapture(event.pointerId);
    carousel.classList.add("is-dragging");
  });

  carousel.addEventListener("pointermove", (event) => {
    if (!dragging || event.pointerId !== dragPointerId) {
      return;
    }
    moveDrag(event.clientX);
  });

  const endDrag = (event: PointerEvent): void => {
    if (!dragging || event.pointerId !== dragPointerId) {
      return;
    }
    dragging = false;
    dragPointerId = null;
    carousel.classList.remove("is-dragging");
    if (dragFrame !== null) {
      window.cancelAnimationFrame(dragFrame);
      dragFrame = null;
    }
    if (carousel.hasPointerCapture(event.pointerId)) {
      carousel.releasePointerCapture(event.pointerId);
    }
    dragRem = ((event.type === "pointercancel" ? dragX : event.clientX) - dragStartX) / remPx;
    settle();
  };

  carousel.addEventListener("pointerup", endDrag);
  carousel.addEventListener("pointercancel", endDrag);

  carousel.addEventListener("contextmenu", (event) => {
    if (pendingSweep) return;
    const target = event.target instanceof Element ? event.target : null;
    const card = target?.closest<HTMLElement>(".card")
      ?? document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>(".card");
    const slot = Number(card?.dataset.slot);
    if (!card || cards.get(slot) !== card) {
      return;
    }

    const snapshot = queueSnapshot();
    const trackId = snapshot.order[Number(card.dataset.index)];
    if (!trackId) {
      return;
    }
    event.preventDefault();

    if (dragging) {
      dragging = false;
      carousel.classList.remove("is-dragging");
      if (dragFrame !== null) {
        window.cancelAnimationFrame(dragFrame);
        dragFrame = null;
      }
      if (dragPointerId !== null && carousel.hasPointerCapture(dragPointerId)) {
        carousel.releasePointerCapture(dragPointerId);
      }
      dragPointerId = null;
      dragRem = 0;
      suppressClick = true;
      render();
    }

    const source = getState().collections.find((collection) => collection.id === snapshot.sourceId);
    const collectionId = source?.trackIds.includes(trackId) ? source.id : null;
    openTrackMenu(card, collectionId, [trackId], { x: event.clientX, y: event.clientY }, {
      play: () => choose(Number(card.dataset.index), true),
    }, { queueItem: true });
  });

  carousel.addEventListener("click", (event) => {
    if (pendingSweep || suppressClick) {
      return;
    }

    const target = event.target as HTMLElement;

    // Cards carried by the wash are the old strip, so they act on nothing.
    const card = target.closest<HTMLElement>(".card");
    if (!card?.dataset.slot || cards.get(Number(card.dataset.slot)) !== card) {
      return;
    }

    const index = Number(card.dataset.index);
    const snapshot = queueSnapshot();
    const trackId = snapshot.order[index];
    if (trackId) {
      // The centred cover toggles playback instead of only starting it.
      if (index === snapshot.cursor) {
        player.toggle();
        return;
      }
      centerSlot = Number(card.dataset.slot);
      lastCursor = index;
      choose(index, true);
    }
  });

  let wheelAccumulator = 0;
  let wheelDirection = 0;

  carousel.addEventListener(
    "wheel",
    (event) => {
      const perLine = event.deltaMode === 1 ? WHEEL_LINE_PX : event.deltaMode === 2 ? WHEEL_STEP : 1;
      const delta = (event.deltaY + event.deltaX) * perLine;
      if (delta === 0) {
        return;
      }

      const direction = Math.sign(delta);
      if (direction !== wheelDirection) {
        wheelAccumulator = 0;
        wheelDirection = direction;
      }

      wheelAccumulator = Math.max(-WHEEL_MAX, Math.min(WHEEL_MAX, wheelAccumulator + delta));

      while (Math.abs(wheelAccumulator) >= WHEEL_STEP) {
        wheelAccumulator -= WHEEL_STEP * direction;
        stepLater(direction, stepTrack);
      }
    },
    { passive: true },
  );

  /** True while the stage cannot spare the room the carousel needs. */
  const isCramped = (): boolean =>
    document.documentElement.classList.contains("is-cramped");

  /** The carousel shows while the user wants it and the stage has the room. */
  const queueShown = (cramped: boolean): boolean => getState().queueOpen && !cramped;

  const cancelPendingSweep = (): void => {
    if (pendingSweep) {
      window.clearTimeout(pendingSweep.timer);
      pendingSweep = null;
    }
  };

  const render = (): void => {
    const snapshot = queueSnapshot();
    const looping = snapshot.repeat !== "off" && audiobookModesAllowed(currentTrack());
    const total = snapshot.order.length;
    const state = getState();
    const loading = SKELETON_PREVIEW || (!state.ready && total === 0);
    carousel.classList.toggle("is-loading", loading);

    if (device() !== "desktop") {
      prioritizeNearbyArtwork(snapshot.order, snapshot.cursor, looping);
    } else {
      prioritizeNearbyArtwork([], 0, false);
    }
    if (visibility && !visibility.visible("stack")) {
      dirty = true;
      return;
    }
    dirty = false;

    const revision = queueRevision(snapshot);
    if (revision !== cachedRevision) {
      cachedRevision = revision;
      cachedSignature = snapshot.order.join("|");
      cachedIds = new Set(snapshot.order);
    }
    const signature = cachedSignature;

    stage.classList.toggle("queue-open", queueShown(isCramped()));
    if (loading) updateSkeletonWash();

    const now = performance.now();
    if (snapshot.cursor !== lastCursor) {
      rapid = now - lastCursorAt < RAPID_WINDOW_MS;
      lastCursorAt = now;
    }

    const fresh = renderedOrder !== signature;
    const collectionChanged = snapshot.sourceId !== renderedSourceId;
    const shuffleChanged = renderedShuffle !== null && snapshot.shuffle !== renderedShuffle && !collectionChanged;
    const reshuffle = shuffleChanged || (fresh && isReshuffle(snapshot.order));
    const queueChanged = fresh || shuffleChanged;
    const shown = android || queueShown(isCramped());
    const mayWaitForSweep = queueChanged && cards.size > 0 && shown && !noAnimation() &&
      !document.documentElement.classList.contains("is-starting") &&
      timedOutSweep !== signature;
    let desktopArtworkPending = false;
    if (mayWaitForSweep && device() === "desktop" && reshuffle) {
      for (let offset = -VISIBLE_RANGE; offset <= VISIBLE_RANGE; offset += 1) {
        const id = snapshot.order[indexAt(snapshot.cursor + offset, total, looping)];
        const track = id ? queueTrack(id) : undefined;
        if (track && !artworkReady(track)) desktopArtworkPending = true;
      }
    }
    const awaitingSweep = mayWaitForSweep && (desktopArtworkPending ||
      (android && (reshuffle || collectionChanged) && snapshot.currentId !== null &&
        !mayRevealArtwork(snapshot.currentId)));
    if (awaitingSweep) {
      if (pendingSweep?.signature !== signature) {
        cancelPendingSweep();
        const pending = { signature, timer: 0 };
        const timer = window.setTimeout(() => {
          if (pendingSweep !== pending) return;
          pendingSweep = null;
          timedOutSweep = signature;
          render();
        }, ARTWORK_WAIT_MS);
        pending.timer = timer;
        pendingSweep = pending;
      }
      if (dragging) {
        dragging = false;
        carousel.classList.remove("is-dragging");
        if (dragFrame !== null) window.cancelAnimationFrame(dragFrame);
        dragFrame = null;
        if (dragPointerId !== null && carousel.hasPointerCapture(dragPointerId)) {
          carousel.releasePointerCapture(dragPointerId);
        }
        dragPointerId = null;
        dragRem = 0;
        suppressClick = true;
      }
      stopPosition();
      dirty = true;
      return;
    }
    cancelPendingSweep();
    timedOutSweep = "";
    let washed = false;
    let grown = 0;
    renderedShuffle = snapshot.shuffle;
    renderedSourceId = snapshot.sourceId;

    if (queueChanged) {
      const oldCentre = centerSlot;
      const oldCount = cards.size;

      if (android && oldCount > 0) {
        flushPopping();
        endWash();
        for (const card of leaving.values()) {
          card.remove();
        }
        leaving.clear();
        stopPosition();
        paintedCenter = Number.NaN;
      }

      renderedIds = new Set(snapshot.order);
      windowCenter = Number.NaN;
      centerSlot = snapshot.cursor;
      lastCursor = snapshot.cursor;
      lastTravel = snapshot.travel;
      renderedOrder = signature;
      renderedLooping = looping;
      const awaitingArtwork = !android && device() !== "desktop" &&
        snapshot.currentId !== null && !mayRevealArtwork(snapshot.currentId);
      if (awaitingArtwork) {
        flushPopping();
        endWash();
        clearCards();
      } else if (reshuffle && !noAnimation()) {
        washAway();
        washed = true;
      } else if (collectionChanged && shown && !noAnimation() && oldCount > 0) {
        const newCount = requiredSlots(snapshot.cursor, total, looping).length;
        grown = swapCollection(oldCentre, oldCount, newCount);
        washed = true;
      } else {
        clearCards();
      }
    } else {
      if (looping !== renderedLooping) {
        recentre(snapshot.cursor);
        renderedLooping = looping;
        windowCenter = Number.NaN;
      }

      if (looping) {
        // Follow the cursor around the loop, so a short queue keeps scrolling.
        centerSlot += slotStep(snapshot.cursor - lastCursor, snapshot.travel - lastTravel, total);
        lastCursor = snapshot.cursor;
      } else {
        centerSlot = snapshot.cursor;
        lastCursor = snapshot.cursor;
      }
      lastTravel = snapshot.travel;
    }

    const rawCenter = (android && dragging ? dragBase : centerSlot) - dragRem / spacingRem;
    const virtualCenter = looping ? rawCenter : resist(rawCenter, total, false);
    const materialCenter = Math.round(virtualCenter);

    if (washed) {
      washCentre = virtualCenter;
    } else if ((washFrame !== null || washAnimations.length > 0) && Math.abs(virtualCenter - washCentre) > 0.01) {
      endWash();
    }

    if (!(Math.abs(materialCenter - windowCenter) <= REBUILD_MARGIN)) {
      windowCenter = materialCenter;
      const phoneDrag = dragging && device() !== "desktop";
      syncWindow(
        snapshot.order,
        total,
        looping,
        materialCenter,
        queueChanged ? (grown > 0 ? grown : null) : phoneDrag ? null : "all",
        phoneDrag,
      );
    }

    carousel.classList.toggle("is-empty", total === 0);
    position(total, virtualCenter, !dragging);
    syncCards(snapshot.order, total, looping);
    artworkCenter = android && Number.isFinite(paintedCenter) ? paintedCenter : virtualCenter;

    if (total > 0) {
      const window = new Set<string>();
      for (const slot of cards.keys()) {
        window.add(snapshot.order[indexAt(slot, total, looping)]);
      }
      pruneArtworkQueue(window, cachedIds);
    }

    flushEntering();
  };

  const titlebar = document.getElementById("titlebar");
  const dock = document.getElementById("dock");

  /**
   * The carousel is paid for out of the hero's height, so it is only offered
   * while the stage can spare its room. Once it cannot, the carousel and its
   * toggle fold away, but the toggle itself is the user's and is kept.
   */
  const fitCarousel = (): void => {
    const root = getComputedStyle(document.documentElement);
    const rootPx = parseFloat(root.fontSize) || 16;
    const declared = parseFloat(root.getPropertyValue("--carousel-space"));
    const reserved = Number.isFinite(declared) ? declared * rootPx : carousel.offsetHeight;

    const dockStyles = dock ? getComputedStyle(dock) : null;
    const dockBox = dock
      ? dock.offsetHeight +
        parseFloat(dockStyles?.marginTop ?? "0") +
        parseFloat(dockStyles?.marginBottom ?? "0")
      : 0;

    // What the stage has left once the titlebar and the dock are paid for.
    const free = stage.clientHeight - (titlebar?.offsetHeight ?? 0) - dockBox;
    const cramped = free < reserved + HERO_MIN_REM * rootPx;

    const wasCramped = document.documentElement.classList.contains("is-cramped");
    document.documentElement.classList.toggle("is-cramped", cramped);
    if (cramped !== wasCramped) {
      stage.classList.toggle("queue-open", queueShown(cramped));
    }
  };

  if (typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(() => {
      fitCarousel();
      if (carousel.classList.contains("is-loading")) updateSkeletonWash();
    });
    observer.observe(stage);
    if (dock) observer.observe(dock);
    if (titlebar) observer.observe(titlebar);
  }
  fitCarousel();

  player.onChange((_snapshot, change) => {
    if (change !== "volume") render();
  });
  subscribe(render);
  const settleAnimations = (): void => {
    if (pendingSweep) dirty = true;
    cancelPendingSweep();
    timedOutSweep = "";
    if (android && (positionFrame !== null || positionAnimations.size > 0)) {
      stopPosition();
      place(queueSnapshot().order.length, centerSlot, false);
    }
    endWash();
    flushPopping();
    flushEntering();
    for (const card of cards.values()) {
      card.classList.remove("is-entering", "is-settling");
      if (!card.dataset.artwork) unattendedArtwork.add(card);
      const body = card.querySelector<HTMLElement>(".card-body");
      if (body) finishCoverWipe(body);
    }
    for (const card of leaving.values()) card.remove();
    leaving.clear();
  };
  visibility?.subscribe((view, visible) => {
    if (view !== "stack") return;
    catchingUp = true;
    if (visible) {
      const changed = dirty;
      if (changed) render();
      void carousel.offsetWidth;
      if (changed) {
        for (const card of cards.values()) card.style.transition = reduceMotionActive() ? "none" : "";
      }
      carousel.classList.remove("is-catching-up");
    } else {
      carousel.classList.add("is-catching-up");
      settleAnimations();
    }
    catchingUp = false;
  });
  subscribeMotion(() => {
    if (!reduceMotionActive()) {
      return;
    }
    settleAnimations();
    render();
  });
  render();
}

function element(id: string): HTMLElement | null {
  return document.getElementById(id);
}
