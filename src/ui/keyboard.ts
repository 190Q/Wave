import { device } from "../lib/device";

export function mountAndroidKeyboard(): void {
  let height = window.innerHeight;
  let frame = 0;

  window.addEventListener("resize", () => {
    const shrinking = window.innerHeight < height;
    height = window.innerHeight;
    cancelAnimationFrame(frame);
    if (!shrinking || device() !== "android") return;

    frame = requestAnimationFrame(() => {
      const field = document.activeElement;
      if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
        field.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    });
  });
}
