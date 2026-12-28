import { reduceMotionActive } from "../lib/motion";
import { claimOverlay, releaseOverlay } from "./overlay-coordinator";
import { windowFrame, type Frame } from "./picker";

export interface SelectorChoice {
  value: string;
  label: string;
  group?: string;
}

interface SelectorOptions {
  frame?: () => Frame;
  className?: string;
  onClose?: () => void;
}

const MARGIN = 8;
const GAP = 6;
const CLOSE_MS = 200;
let nextId = 0;

export function createSelector(host: HTMLElement, options: SelectorOptions = {}) {
  const picker = document.createElement("div");
  picker.id = `selector-${++nextId}`;
  picker.className = `selector-picker${options.className ? ` ${options.className}` : ""}`;
  picker.hidden = true;
  picker.setAttribute("role", "listbox");
  host.append(picker);

  let owner: HTMLElement | null = null;
  let choices: SelectorChoice[] = [];
  let active = -1;
  let choose: ((value: string) => void) | null = null;
  let timer: number | null = null;

  const hide = (): void => {
    timer = null;
    picker.hidden = true;
    picker.classList.remove("is-closed");
    picker.replaceChildren();
    releaseOverlay(close, "popup");
  };

  const close = (animate = true): boolean => {
    if (owner) {
      owner.setAttribute("aria-expanded", "false");
      owner.removeAttribute("aria-controls");
      owner.removeAttribute("aria-activedescendant");
      owner = null;
      choose = null;
      options.onClose?.();
    } else if (timer === null) {
      releaseOverlay(close, "popup");
      return true;
    }
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    if (!animate || reduceMotionActive()) hide();
    else {
      picker.classList.add("is-closed");
      timer = window.setTimeout(hide, CLOSE_MS);
    }
    return true;
  };

  const place = (): void => {
    if (!owner) return;
    const frame = options.frame?.() ?? windowFrame();
    const rect = owner.getBoundingClientRect();
    const room = Math.max(0, frame.right - frame.left - 2 * MARGIN);
    const below = frame.bottom - rect.bottom - GAP - MARGIN;
    const above = rect.top - frame.top - GAP - MARGIN;
    picker.style.width = "max-content";
    picker.style.maxWidth = `${room}px`;
    picker.style.maxHeight = `${Math.max(0, below, above)}px`;
    const width = Math.min(Math.max(picker.offsetWidth, rect.width), room);
    const height = picker.offsetHeight;
    const flipped = below < height && above > below;
    const top = flipped ? rect.top - GAP - height : rect.bottom + GAP;
    const left = Math.min(Math.max(rect.left, frame.left + MARGIN), frame.right - width - MARGIN);
    picker.style.width = `${width}px`;
    picker.style.left = `${left}px`;
    picker.style.top = `${Math.max(frame.top + MARGIN, top)}px`;
    picker.style.transformOrigin = flipped ? "bottom left" : "top left";
    picker.style.setProperty("--selector-shift", flipped ? "0.4rem" : "-0.4rem");
  };

  const highlight = (): void => {
    const rows = Array.from(picker.querySelectorAll<HTMLElement>(".selector-option"));
    rows.forEach((row, index) => row.classList.toggle("is-highlighted", index === active));
    if (rows[active]) {
      owner?.setAttribute("aria-activedescendant", rows[active].id);
      const row = rows[active];
      if (row.offsetTop < picker.scrollTop) picker.scrollTop = row.offsetTop;
      else if (row.offsetTop + row.offsetHeight > picker.scrollTop + picker.clientHeight) {
        picker.scrollTop = row.offsetTop + row.offsetHeight - picker.clientHeight;
      }
    }
  };

  const commit = (index: number): void => {
    const value = choices[index]?.value;
    const callback = choose;
    const trigger = owner;
    if (value === undefined || !callback) return;
    close();
    trigger?.focus({ preventScroll: true });
    callback(value);
  };

  const open = (
    trigger: HTMLElement,
    selected: string,
    items: SelectorChoice[],
    onChoose: (value: string) => void,
  ): void => {
    if (owner === trigger) {
      close();
      return;
    }
    const replacing = owner !== null || timer !== null;
    const claim = claimOverlay(close, "popup", replacing);
    if (claim === "blocked") return;
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    choices = items;
    active = -1;
    choose = onChoose;
    const nodes: HTMLElement[] = [];
    let group: HTMLElement | null = null;
    let groupName = "";
    items.forEach((item, index) => {
      if (item.group !== groupName) {
        groupName = item.group ?? "";
        group = null;
      }
      if (groupName && !group) {
        group = document.createElement("div");
        group.setAttribute("role", "group");
        group.setAttribute("aria-label", groupName);
        const heading = document.createElement("div");
        heading.className = "selector-group";
        heading.setAttribute("aria-hidden", "true");
        heading.textContent = groupName;
        group.append(heading);
        nodes.push(group);
      }
      const button = document.createElement("button");
      button.type = "button";
      button.id = `${picker.id}-${index}`;
      button.className = `selector-option${item.value === selected ? " is-on" : ""}`;
      button.setAttribute("role", "option");
      button.setAttribute("aria-selected", String(item.value === selected));
      button.tabIndex = -1;
      button.textContent = item.label;
      button.addEventListener("click", () => commit(index));
      if (group) group.append(button);
      else nodes.push(button);
    });
    picker.replaceChildren(...nodes);
    picker.classList.toggle("is-closed", claim !== "replaced");
    picker.hidden = false;
    owner = trigger;
    trigger.setAttribute("aria-expanded", "true");
    trigger.setAttribute("aria-controls", picker.id);
    picker.setAttribute("aria-label", trigger.getAttribute("aria-label") ?? "Options");
    place();
    highlight();
    if (claim === "replaced") {
      picker.classList.remove("is-closed");
    } else {
      void picker.offsetWidth;
      requestAnimationFrame(() => {
        if (owner === trigger) picker.classList.remove("is-closed");
      });
    }
  };

  document.addEventListener("pointerdown", (event) => {
    if (document.documentElement.classList.contains("is-mini-player")) return;
    const target = event.target as Node;
    if (owner && !owner.contains(target) && !picker.contains(target)) close();
  }, true);
  window.addEventListener("keydown", (event) => {
    if (!owner) {
      const target = event.target;
      if (target instanceof HTMLButtonElement && host.contains(target)
          && target.matches(".selector-trigger") && !target.disabled
          && ["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        target.click();
      }
      return;
    }
    if (event.target !== owner && !picker.contains(event.target as Node)) return;
    if (event.key === "Tab") {
      close();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      const trigger = owner;
      close();
      trigger.focus({ preventScroll: true });
      return;
    }
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      if (choices.length === 0) return;
      if (event.key === "Home") active = 0;
      else if (event.key === "End") active = choices.length - 1;
      else if (active < 0) active = event.key === "ArrowDown" ? 0 : choices.length - 1;
      else active = (active + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length;
      highlight();
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      commit(active);
    }
  }, true);
  window.addEventListener("resize", () => {
    if (!document.documentElement.classList.contains("is-mini-player")) close();
  });
  window.addEventListener("wave-mini-player-restored", place);

  return { open, close, place, get owner() { return owner; }, get element() { return picker; } };
}
