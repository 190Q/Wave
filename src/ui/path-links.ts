import { device } from "../lib/device";
import { escapeHtml } from "../lib/format";
import { openAppPath } from "../lib/ipc";
import { setNotice } from "../lib/state";

interface PathLinkOptions {
  kind?: "file" | "directory";
  className?: string;
  label?: string;
  ariaLabel?: string;
}

let mounted = false;

export function pathLinkHtml(path: string, options: PathLinkOptions = {}): string {
  const kind = options.kind ?? "file";
  const label = options.label ?? path;
  const className = [options.className, "path-link"].filter(Boolean).join(" ");
  const title = escapeHtml(path);

  if (device() === "android") {
    const staticClass = className.split(/\s+/).filter((name) => name !== "path-link").join(" ");
    return `<span class="${escapeHtml(`${staticClass} path-static`.trim())}" title="${title}">${escapeHtml(label)}</span>`;
  }

  const action = kind === "directory" ? "Open folder" : "Show in folder";
  return `<button class="${escapeHtml(className)}" type="button" data-reveal-path="${title}" data-reveal-kind="${kind}" aria-label="${escapeHtml(options.ariaLabel ?? `${action}: ${label}`)}" title="${title}">${escapeHtml(label)}</button>`;
}

export function mountPathLinks(): void {
  if (mounted) return;
  mounted = true;

  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest<HTMLButtonElement>("[data-reveal-path]");
    const path = button?.dataset.revealPath;
    if (!button || !path) return;

    event.preventDefault();
    event.stopPropagation();
    const directory = button.dataset.revealKind === "directory";
    void openAppPath(path, !directory).catch((error: unknown) => {
      const action = directory ? "open this folder" : "show this file in its folder";
      const detail = error instanceof Error ? error.message : String(error);
      setNotice(`Could not ${action}: ${detail}`);
    });
  }, true);
}
