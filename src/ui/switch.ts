export function paintSwitch(button: HTMLElement | null, on: boolean): void {
  if (!button) return;
  button.classList.toggle("is-on", on);
  button.setAttribute("aria-checked", String(on));
}
