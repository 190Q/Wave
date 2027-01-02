import { iconMarkup, type IconName } from "../assets/icons/index";
import { device, insets, isTouch, ZERO_INSETS } from "../lib/device";
import { escapeHtml } from "../lib/format";
import { closeMenuSheet, openMenuSheet } from "./bottom-sheet-menu";
import { claimOverlay, listenForPress, releaseOverlay } from "./overlay-coordinator";

export interface MenuItem {
  label: string;
  action: () => void;
  icon?: IconName;
  hint?: string;
  submenu?: () => MenuItem[];
  /** Rendered in the warning colour, for destructive entries. */
  danger?: boolean;
  disabled?: boolean;
  /** Marks the currently selected entry, for menus that act as a picker. */
  active?: boolean;
}

/** Where a menu opened from a right-click should appear, in viewport pixels. */
export interface MenuPoint {
  x: number;
  y: number;
}

let open: HTMLElement | null = null;
let scrim: HTMLElement | null = null;
let dismiss: (() => void) | null = null;
let onClose: (() => void) | null = null;

export function openMenu(
  anchor: HTMLElement,
  items: MenuItem[],
  at?: MenuPoint,
  options?: { fitViewport?: boolean; onClose?: () => void; phoneSheet?: boolean; title?: string; picker?: boolean; toggleAnchor?: boolean; wrap?: boolean },
): boolean {
  if (items.length === 0) {
    closeMenu();
    return false;
  }

  if (claimOverlay(closeMenu, "popup", open !== null) === "blocked") return false;

  const menu = document.createElement("div");
  menu.className = items.some((item) => !!item.hint) ? "menu has-hints" : "menu";
  menu.setAttribute("role", "menu");
  const phoneSheet = device() !== "desktop" && (options?.phoneSheet === true || !anchor.closest("#sheet"));
  menu.innerHTML = (options?.title ? `<p class="menu-title">${escapeHtml(options.title)}</p>` : "")
    + menuItemsHtml(items, phoneSheet, options?.picker === true);

  const host = anchor.closest<HTMLDialogElement>("dialog[open]") ?? document.body;
  host.appendChild(menu);
  const wrapCount = options?.wrap && device() === "desktop" ? items.length : 0;
  if (!phoneSheet) {
    position(menu, anchor, at, options?.fitViewport === true, wrapCount);
  } else {
    scrim = openMenuSheet(menu, host, options?.picker === true, closeMenu);
  }

  let submenu: HTMLElement | null = null;
  let submenuParent: HTMLElement | null = null;
  let inSubmenu = false;
  let submenuActive = -1;
  let submenuCloseTimer: number | null = null;

  const cancelSubmenuClose = (): void => {
    if (submenuCloseTimer !== null) window.clearTimeout(submenuCloseTimer);
    submenuCloseTimer = null;
  };

  const closeSubmenu = (): void => {
    cancelSubmenuClose();
    submenuParent?.setAttribute("aria-expanded", "false");
    submenuParent?.removeAttribute("aria-controls");
    submenu?.remove();
    submenu = null;
    submenuParent = null;
    inSubmenu = false;
    submenuActive = -1;
  };

  const showSubmenu = (button: HTMLElement, item: MenuItem): void => {
    if (!item.submenu || button.hasAttribute("disabled")) return;
    cancelSubmenuClose();
    if (submenuParent === button && submenu) return;
    closeSubmenu();
    const children = item.submenu();
    if (children.length === 0) return;
    const child = document.createElement("div");
    child.className = children.some((entry) => !!entry.hint) ? "menu menu-submenu has-hints" : "menu menu-submenu";
    child.id = "wave-context-submenu";
    child.setAttribute("role", "menu");
    child.setAttribute("aria-label", item.label);
    child.innerHTML = menuItemsHtml(children, false, false);
    child.addEventListener("pointerenter", cancelSubmenuClose);
    child.addEventListener("focusin", (event) => {
      const selected = (event.target as HTMLElement).closest<HTMLButtonElement>(".menu-item:not([disabled])");
      const buttons = Array.from(child.querySelectorAll<HTMLButtonElement>(".menu-item:not([disabled])"));
      const index = selected ? buttons.indexOf(selected) : -1;
      if (index < 0) return;
      inSubmenu = true;
      submenuActive = index;
      buttons.forEach((button, position) => button.classList.toggle("is-highlighted", position === index));
    });
    child.addEventListener("click", (event) => {
      const selected = (event.target as HTMLElement).closest<HTMLElement>(".menu-item");
      if (!selected || selected.hasAttribute("disabled")) return;
      const action = children[Number(selected.dataset.index)]?.action;
      closeMenu();
      action?.();
    });
    host.appendChild(child);
    submenu = child;
    submenuParent = button;
    button.setAttribute("aria-expanded", "true");
    button.setAttribute("aria-controls", child.id);
    positionSubmenu(child, menu, button, anchor);
  };

  const focusSubmenu = (): void => {
    const first = submenu?.querySelector<HTMLButtonElement>(".menu-item:not([disabled])");
    if (!first) return;
    inSubmenu = true;
    submenuActive = 0;
    first.classList.add("is-highlighted");
    first.focus();
  };

  menu.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>(".menu-item");
    if (!button || button.hasAttribute("disabled")) return;
    const item = items[Number(button.dataset.index)];
    if (!phoneSheet && item?.submenu) {
      showSubmenu(button, item);
      if ((event as MouseEvent).detail === 0) focusSubmenu();
      return;
    }
    closeMenu();
    item?.action();
  });

  menu.addEventListener("pointerover", (event) => {
    if (phoneSheet || (event as PointerEvent).pointerType === "touch") return;
    const button = (event.target as HTMLElement).closest<HTMLElement>(".menu-item");
    if (!button) return;
    const item = items[Number(button.dataset.index)];
    if (item?.submenu && !item.disabled) showSubmenu(button, item);
    else if (submenu && submenuCloseTimer === null) {
      submenuCloseTimer = window.setTimeout(closeSubmenu, 300);
    }
  });

  const onOutsidePress = (event: Event) => {
    if (document.documentElement.classList.contains("is-mini-player")) return;
    if (options?.toggleAnchor && anchor.contains(event.target as Node)) return;
    if (!event.defaultPrevented && !menu.contains(event.target as Node) && !submenu?.contains(event.target as Node)) {
      closeMenu();
    }
  };
  const buttons = Array.from(menu.querySelectorAll<HTMLButtonElement>(".menu-item:not([disabled])"));

  /** Which entry the arrow keys are on, `-1` while nothing is picked yet. */
  let active = -1;

  const highlight = (index: number): void => {
    active = Math.max(0, Math.min(index, buttons.length - 1));
    buttons.forEach((button, position) => {
      button.classList.toggle("is-highlighted", position === active);
    });
  };

  menu.addEventListener("focusin", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>(".menu-item:not([disabled])");
    const index = button ? buttons.indexOf(button) : -1;
    if (index >= 0) highlight(index);
  });

  const onKeyDown = (event: KeyboardEvent) => {
    if (document.documentElement.classList.contains("is-mini-player")) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      if (submenu) {
        const parent = submenuParent;
        closeSubmenu();
        parent?.focus();
        return;
      }
      closeMenu();
      return;
    }

    if (event.key === "ArrowLeft" && inSubmenu) {
      event.preventDefault();
      event.stopPropagation();
      const parent = submenuParent;
      closeSubmenu();
      parent?.focus();
      return;
    }

    if ((event.key === "ArrowRight" || event.key === "Enter") && !phoneSheet && !inSubmenu && active >= 0) {
      const button = buttons[active];
      const item = items[Number(button.dataset.index)];
      if (item?.submenu) {
        event.preventDefault();
        event.stopPropagation();
        showSubmenu(button, item);
        focusSubmenu();
        return;
      }
    }

    if (event.key === "Enter" && inSubmenu && submenu && submenuActive >= 0) {
      event.preventDefault();
      event.stopPropagation();
      const children = Array.from(submenu.querySelectorAll<HTMLButtonElement>(".menu-item:not([disabled])"));
      children[submenuActive]?.click();
      return;
    }

    if (buttons.length === 0) {
      return;
    }

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const down = event.key === "ArrowDown";
      if (inSubmenu && submenu) {
        const children = Array.from(submenu.querySelectorAll<HTMLButtonElement>(".menu-item:not([disabled])"));
        if (children.length === 0) return;
        submenuActive = Math.max(0, Math.min(children.length - 1, submenuActive === -1
          ? down ? 0 : children.length - 1
          : submenuActive + (down ? 1 : -1)));
        children.forEach((button, index) => button.classList.toggle("is-highlighted", index === submenuActive));
        children[submenuActive].focus();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      // The first press picks an end, so nothing has to be highlighted first.
      const next = active === -1 ? (down ? 0 : buttons.length - 1) : active + (down ? 1 : -1);
      // Kept from the window handler, which would step the volume instead.
      event.preventDefault();
      event.stopPropagation();
      highlight(next);
      return;
    }

    if (event.key === "Enter" && active >= 0) {
      event.preventDefault();
      event.stopPropagation();
      buttons[active].click();
    }
  };
  const onMove = () => {
    if (!document.documentElement.classList.contains("is-mini-player")) closeMenu();
  };
  const onRestore = () => {
    if (!phoneSheet && menu.isConnected && anchor.isConnected) {
      position(menu, anchor, at, options?.fitViewport === true, wrapCount);
      if (submenu && submenuParent) positionSubmenu(submenu, menu, submenuParent, anchor);
    }
  };

  const onScroll = (event: Event) => {
    if (submenu?.contains(event.target as Node)) return;
    if (submenu && menu.contains(event.target as Node)) closeSubmenu();
    if (!document.documentElement.classList.contains("is-mini-player") &&
        !phoneSheet && !menu.contains(event.target as Node)) {
      closeMenu();
    }
  };

  // Deferred so the click that opened the menu does not immediately close it.
  let removeOutsidePress = (): void => {};
  const pointerTimer = phoneSheet ? null : window.setTimeout(() => {
    removeOutsidePress = listenForPress(document, onOutsidePress, true);
  }, 0);
  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("resize", onMove);
  window.addEventListener("scroll", onScroll, true);
  window.addEventListener("wave-mini-player-restored", onRestore);

  dismiss = () => {
    closeSubmenu();
    if (pointerTimer !== null) window.clearTimeout(pointerTimer);
    removeOutsidePress();
    document.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("resize", onMove);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("wave-mini-player-restored", onRestore);
  };
  open = menu;
  onClose = options?.onClose ?? null;
  return true;
}

export function closeMenu(animate = true): void {
  dismiss?.();
  dismiss = null;
  const closingMenu = open;
  const closingScrim = scrim;
  open = null;
  scrim = null;
  if (closingMenu && closingScrim) {
    closeMenuSheet(closingMenu, closingScrim, animate);
  } else {
    closingMenu?.remove();
    closingScrim?.remove();
  }
  releaseOverlay(closeMenu, "popup");
  const closed = onClose;
  onClose = null;
  closed?.();
}

function menuItemsHtml(items: MenuItem[], phoneSheet: boolean, picker: boolean): string {
  return items.map((item, index) => {
    const classes = ["menu-item"];
    if (item.danger) classes.push("is-danger");
    if (item.active) classes.push("is-active");
    if (item.submenu) classes.push("has-submenu");
    const choice = phoneSheet && picker;
    const icon = phoneSheet && item.icon ? `<span class="menu-item-icon" aria-hidden="true">${iconMarkup(item.icon)}</span>` : "";
    const text = item.hint
      ? `<span class="menu-item-text"><span>${escapeHtml(item.label)}</span><span class="menu-item-hint">${escapeHtml(item.hint)}</span></span>`
      : escapeHtml(item.label);
    return `<button type="button" role="${choice ? "menuitemradio" : "menuitem"}" class="${classes.join(" ")}" data-index="${index}"${choice ? ` aria-checked="${item.active === true}"` : ""}${item.submenu ? ' aria-haspopup="menu" aria-expanded="false"' : ""}${item.disabled ? " disabled" : ""}>${icon}${text}</button>`;
  }).join("");
}

function position(menu: HTMLElement, anchor: HTMLElement, at: MenuPoint | undefined, fitViewport: boolean, wrapCount: number): void {
  const touchFit = fitViewport && isTouch();
  const margin = touchFit ? 4 : 8;
  const safe = touchFit ? insets() : ZERO_INSETS;
  const frame = anchor.closest<HTMLDialogElement>("dialog[open]")?.getBoundingClientRect();

  if (wrapCount) {
    const width = Math.max(0, Math.min(window.innerWidth - margin - safe.right, (frame?.right ?? window.innerWidth) - margin) -
      Math.max(margin + safe.left, (frame?.left ?? 0) + margin));
    const height = Math.max(0, Math.min(window.innerHeight - margin - safe.bottom, (frame?.bottom ?? window.innerHeight) - margin) -
      Math.max(margin + safe.top, (frame?.top ?? 0) + margin));
    wrapMenu(menu, wrapCount, width, height);
  } else if (touchFit || frame) {
    menu.style.maxWidth = `${Math.max(0, Math.min(window.innerWidth - safe.left - safe.right, frame?.width ?? window.innerWidth) - margin * 2)}px`;
    menu.style.maxHeight = `${Math.max(0, Math.min(window.innerHeight - safe.top - safe.bottom, frame?.height ?? window.innerHeight) - margin * 2)}px`;
  }

  // Measure before placing, so the flip decision uses the real size.
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const minLeft = Math.max(margin + safe.left, (frame?.left ?? 0) + margin);
  const maxLeft = Math.max(minLeft, Math.min(window.innerWidth - margin - safe.right, frame?.right ?? window.innerWidth) - width);
  const minTop = Math.max(margin + safe.top, (frame?.top ?? 0) + margin);
  const maxTop = Math.max(minTop, Math.min(window.innerHeight - margin - safe.bottom, frame?.bottom ?? window.innerHeight) - height);

  // A pointer position hangs the menu off the cursor; an anchor off its corner.
  const rect = anchor.getBoundingClientRect();
  let left = at ? at.x : rect.right - width;
  let top = at ? at.y : rect.bottom + margin;

  if (top > maxTop) {
    top = at ? at.y - height : rect.top - height - margin;
  }
  left = Math.min(Math.max(minLeft, left), maxLeft);
  top = Math.min(Math.max(minTop, top), maxTop);

  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

function wrapMenu(menu: HTMLElement, count: number, maxWidth: number, maxHeight: number): void {
  menu.style.display = "";
  menu.style.width = "";
  menu.style.gridTemplateRows = "";
  menu.style.maxWidth = `${maxWidth}px`;
  menu.style.maxHeight = "none";
  menu.style.overflow = "visible";

  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  if (height <= maxHeight) return;

  menu.style.display = "grid";
  menu.style.gridAutoFlow = "column";
  menu.style.gridAutoColumns = "minmax(0, 1fr)";
  const initialRows = Math.max(1, Math.min(count - 1, Math.floor(count * maxHeight / height)));
  for (let rows = initialRows; rows > 0; rows -= 1) {
    menu.style.gridTemplateRows = `repeat(${rows}, auto)`;
    menu.style.width = `${Math.min(maxWidth, width * Math.ceil(count / rows))}px`;
    if (menu.offsetHeight <= maxHeight) break;
  }
}

function positionSubmenu(menu: HTMLElement, parent: HTMLElement, button: HTMLElement, anchor: HTMLElement): void {
  const touchFit = isTouch();
  const margin = touchFit ? 4 : 8;
  const safe = touchFit ? insets() : ZERO_INSETS;
  const frame = anchor.closest<HTMLDialogElement>("dialog[open]")?.getBoundingClientRect();
  const leftEdge = Math.max(margin + safe.left, (frame?.left ?? 0) + margin);
  const rightEdge = Math.min(window.innerWidth - margin - safe.right, (frame?.right ?? window.innerWidth) - margin);
  const topEdge = Math.max(margin + safe.top, (frame?.top ?? 0) + margin);
  const bottomEdge = Math.min(window.innerHeight - margin - safe.bottom, (frame?.bottom ?? window.innerHeight) - margin);
  menu.style.maxWidth = `${Math.max(0, rightEdge - leftEdge)}px`;
  menu.style.maxHeight = `min(20rem, ${Math.max(0, bottomEdge - topEdge)}px)`;
  const buttonRect = button.getBoundingClientRect();
  const rect = parent.style.display === "grid" ? buttonRect : parent.getBoundingClientRect();
  let width = menu.offsetWidth;
  const available = Math.max(rightEdge - rect.right + 1, rect.left - leftEdge + 1);
  if (width > available && available >= parseFloat(getComputedStyle(menu).minWidth)) {
    menu.style.maxWidth = `${available}px`;
    width = menu.offsetWidth;
  }
  const height = menu.offsetHeight;
  const right = rect.right - 1;
  const left = rect.left - width + 1;
  const preferred = right + width <= rightEdge ? right : left >= leftEdge ? left : right;
  menu.style.left = `${Math.round(Math.max(leftEdge, Math.min(preferred, rightEdge - width)))}px`;
  menu.style.top = `${Math.round(Math.max(topEdge, Math.min(buttonRect.top - 6, bottomEdge - height)))}px`;
}
