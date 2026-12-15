import { iconMarkup, type IconName } from "../assets/icons/index";
import { device, insets, isTouch, ZERO_INSETS } from "../lib/device";
import { escapeHtml } from "../lib/format";
import { claimPopup, listenForPress, releasePopup } from "./popups";

const MENU_SHEET_MS = 220;

export interface MenuItem {
  label: string;
  action: () => void;
  icon?: IconName;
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
  options?: { fitViewport?: boolean; onClose?: () => void; phoneSheet?: boolean; title?: string; picker?: boolean },
): void {
  closeMenu();

  if (items.length === 0) {
    return;
  }

  claimPopup(closeMenu);

  const menu = document.createElement("div");
  menu.className = "menu";
  menu.setAttribute("role", "menu");
  const phoneSheet = device() !== "desktop" && (options?.phoneSheet === true || !anchor.closest("#sheet"));
  menu.innerHTML = (options?.title ? `<p class="menu-title">${escapeHtml(options.title)}</p>` : "") + items
    .map((item, index) => {
      const classes = ["menu-item"];
      if (item.danger) {
        classes.push("is-danger");
      }
      if (item.active) {
        classes.push("is-active");
      }
      const picker = phoneSheet && options?.picker;
      const icon = phoneSheet && item.icon ? `<span class="menu-item-icon" aria-hidden="true">${iconMarkup(item.icon)}</span>` : "";
      return `<button type="button" role="${picker ? "menuitemradio" : "menuitem"}" class="${classes.join(" ")}" data-index="${index}"${picker ? ` aria-checked="${item.active === true}"` : ""}${item.disabled ? " disabled" : ""}>${icon}${escapeHtml(item.label)}</button>`;
    })
    .join("");

  menu.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>(".menu-item");
    if (!button || button.hasAttribute("disabled")) {
      return;
    }
    const item = items[Number(button.dataset.index)];
    closeMenu();
    item?.action();
  });

  const host = anchor.closest<HTMLDialogElement>("dialog[open]") ?? document.body;
  host.appendChild(menu);
  if (!phoneSheet) {
    position(menu, anchor, at, options?.fitViewport === true);
  } else {
    menu.classList.add("is-phone-sheet", "is-closed");
    if (options?.picker) menu.classList.add("is-picker");
    scrim = document.createElement("div");
    scrim.className = "menu-scrim";
    scrim.classList.add("is-closed");
    scrim.addEventListener("click", (event) => {
      if (!event.defaultPrevented) closeMenu();
    });
    host.appendChild(scrim);
    void menu.offsetWidth;
    menu.classList.remove("is-closed");
    scrim.classList.remove("is-closed");
  }

  const onOutsidePress = (event: Event) => {
    if (document.documentElement.classList.contains("is-mini-player")) return;
    if (!event.defaultPrevented && !menu.contains(event.target as Node)) {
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

  const onKeyDown = (event: KeyboardEvent) => {
    if (document.documentElement.classList.contains("is-mini-player")) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      closeMenu();
      return;
    }

    if (buttons.length === 0) {
      return;
    }

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const down = event.key === "ArrowDown";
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
      position(menu, anchor, at, options?.fitViewport === true);
    }
  };

  const onScroll = (event: Event) => {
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
    if (pointerTimer !== null) window.clearTimeout(pointerTimer);
    removeOutsidePress();
    document.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("resize", onMove);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("wave-mini-player-restored", onRestore);
  };
  open = menu;
  onClose = options?.onClose ?? null;
}

export function closeMenu(): void {
  dismiss?.();
  dismiss = null;
  const closingMenu = open;
  const closingScrim = scrim;
  open = null;
  scrim = null;
  if (closingMenu && closingScrim) {
    closingMenu.inert = true;
    closingMenu.classList.add("is-closed");
    closingScrim.classList.add("is-closed");
    const remove = (): void => {
      closingMenu.remove();
      closingScrim.remove();
    };
    if (closingMenu.getAnimations?.().length === 0) {
      remove();
    } else {
      window.setTimeout(remove, MENU_SHEET_MS);
    }
  } else {
    closingMenu?.remove();
    closingScrim?.remove();
  }
  releasePopup(closeMenu);
  const closed = onClose;
  onClose = null;
  closed?.();
}

function position(menu: HTMLElement, anchor: HTMLElement, at: MenuPoint | undefined, fitViewport: boolean): void {
  const touchFit = fitViewport && isTouch();
  const margin = touchFit ? 4 : 8;
  const safe = touchFit ? insets() : ZERO_INSETS;
  const frame = anchor.closest<HTMLDialogElement>("dialog[open]")?.getBoundingClientRect();

  if (touchFit || frame) {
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
