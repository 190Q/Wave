import { escapeHtml } from "../lib/format";

export function segmentedHtml(label: string, attribute: string, selected: string, options: { value: string; label: string }[], className = ""): string {
  const segments = options.map((option) => `
    <button class="segment${selected === option.value ? " is-on" : ""}" type="button" data-${attribute}="${option.value}" aria-pressed="${selected === option.value}">${escapeHtml(option.label)}</button>`).join("");
  return `<div class="segmented${className ? ` ${className}` : ""}" role="group" aria-label="${escapeHtml(label)}">
    <span class="segmented-thumb" aria-hidden="true"></span>
    ${segments}
  </div>`;
}

export function placeSegmentThumb(group: HTMLElement | null, animate: boolean): void {
  const thumb = group?.querySelector<HTMLElement>(".segmented-thumb");
  const chosen = group?.querySelector<HTMLElement>(".segment.is-on");
  if (!thumb || !chosen) return;
  thumb.classList.toggle("no-anim", !animate);
  thumb.style.width = `${chosen.offsetWidth}px`;
  thumb.style.transform = `translateX(${chosen.offsetLeft}px)`;
  if (!animate) {
    void thumb.offsetWidth;
    thumb.classList.remove("no-anim");
  }
}

export function paintChoice(button: HTMLElement, container: string, selector: string): void {
  const group = button.closest(container);
  if (!group) return;
  for (const sibling of group.querySelectorAll<HTMLElement>(selector)) {
    sibling.classList.toggle("is-on", sibling === button);
    sibling.setAttribute("aria-pressed", String(sibling === button));
  }
}
