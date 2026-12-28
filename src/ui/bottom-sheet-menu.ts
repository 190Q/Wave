const MENU_SHEET_MS = 220;

export function openMenuSheet(
  menu: HTMLElement,
  host: HTMLElement,
  picker: boolean,
  dismiss: () => void,
): HTMLElement {
  menu.classList.add("is-phone-sheet", "is-closed");
  if (picker) menu.classList.add("is-picker");
  const scrim = document.createElement("div");
  scrim.className = "menu-scrim";
  scrim.classList.add("is-closed");
  scrim.addEventListener("click", (event) => {
    if (!event.defaultPrevented) dismiss();
  });
  host.appendChild(scrim);
  void menu.offsetWidth;
  menu.classList.remove("is-closed");
  scrim.classList.remove("is-closed");
  return scrim;
}

export function closeMenuSheet(menu: HTMLElement, scrim: HTMLElement, animate = true): void {
  const remove = (): void => {
    menu.remove();
    scrim.remove();
  };
  if (!animate) {
    remove();
    return;
  }
  menu.inert = true;
  menu.classList.add("is-closed");
  scrim.classList.add("is-closed");
  if (menu.getAnimations?.().length === 0) {
    remove();
  } else {
    window.setTimeout(remove, MENU_SHEET_MS);
  }
}
