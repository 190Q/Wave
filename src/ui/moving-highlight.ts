export function paintMovingHighlight(host: HTMLElement, row: HTMLElement | null, animate = true): void {
  if (!row) {
    host.classList.remove("is-highlighted");
    host.style.removeProperty("--highlight-top");
    host.style.removeProperty("--highlight-height");
    return;
  }

  if (!animate) host.classList.add("is-instant");
  host.style.setProperty("--highlight-top", `${row.offsetTop}px`);
  host.style.setProperty("--highlight-height", `${row.offsetHeight}px`);
  if (!host.classList.contains("is-highlighted")) {
    void host.offsetWidth;
    host.classList.add("is-highlighted");
  }
  if (!animate) {
    void host.offsetWidth;
    host.classList.remove("is-instant");
  }
}
