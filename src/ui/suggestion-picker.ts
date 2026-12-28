import { placePicker, windowFrame } from "./picker";
import { claimOverlay, releaseOverlay } from "./overlay-coordinator";

interface SuggestionOptions<T> {
  query(input: HTMLInputElement): string;
  proposals(input: HTMLInputElement, query: string): T[];
  option(item: T, query: string): string;
  choose(item: T, input: HTMLInputElement): void;
  empty: string;
  onOpen?(input: HTMLInputElement): void;
  onClose?(input: HTMLInputElement): void;
  canOpen?(): boolean;
  openWithEmptyQuery?: boolean;
  highlightFirst?: boolean;
  cycleOnTab?: boolean;
  followCaret?: boolean;
  maxHeight?: number;
}

let pickerId = 0;

export function mountSuggestionPicker<T>(
  body: HTMLElement,
  selector: string,
  options: SuggestionOptions<T>,
): { open(input: HTMLInputElement): void; close(): void; reposition(): void; readonly isOpen: boolean } {
  let input: HTMLInputElement | null = null;
  let picker: HTMLElement | null = null;
  let proposals: T[] = [];
  let active = -1;
  let paintedInput = "";

  const inputKey = (field: HTMLInputElement): string =>
    JSON.stringify([field.value, field.selectionStart, field.selectionEnd]);

  const close = (): void => {
    picker?.remove();
    picker = null;
    if (input) {
      input.classList.remove("is-open");
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-controls");
      input.removeAttribute("aria-activedescendant");
      options.onClose?.(input);
    }
    input = null;
    releaseOverlay(close, "popup");
  };
  const paintActive = (): void => {
    const rows = Array.from(picker?.querySelectorAll<HTMLElement>(".slot-option") ?? []);
    rows.forEach((row, index) => {
      row.classList.toggle("is-highlighted", index === active);
      row.setAttribute("aria-selected", String(index === active));
    });
    if (input && rows[active]) {
      input.setAttribute("aria-activedescendant", rows[active].id);
      rows[active].scrollIntoView({ block: "nearest" });
    } else {
      input?.removeAttribute("aria-activedescendant");
    }
  };
  const reposition = (): void => {
    if (picker && input) placePicker(picker, input, windowFrame(), "above", options.maxHeight);
  };
  const paint = (query: string): void => {
    if (!picker || !input) return;
    paintedInput = inputKey(input);
    proposals = options.proposals(input, query);
    active = proposals.length && options.highlightFirst ? 0 : -1;
    picker.innerHTML = proposals.length
      ? proposals.map((item, index) => `
        <button type="button" class="slot-option" role="option" id="${picker!.id}-${index}" data-suggestion-option="${index}">
          ${options.option(item, query)}
        </button>`).join("")
      : `<p class="import-picker-empty">${options.empty}</p>`;
    paintActive();
    reposition();
  };
  const commit = (index: number): void => {
    const item = proposals[index];
    if (item === undefined || !input) return;
    options.choose(item, input);
    close();
  };
  const open = (field: HTMLInputElement): void => {
    if (options.canOpen && !options.canOpen()) return;
    const replacing = input !== null || picker !== null;
    if (claimOverlay(close, "popup", replacing) === "blocked") return;
    input = field;
    picker = document.createElement("div");
    picker.id = `suggestion-picker-${++pickerId}`;
    picker.className = "slot-picker import-picker";
    picker.setAttribute("role", "listbox");
    let touch: { id: number; x: number; y: number; index: number } | null = null;
    picker.addEventListener("pointerdown", (event) => {
      const option = (event.target as HTMLElement).closest<HTMLElement>("[data-suggestion-option]");
      if (!option) return;
      event.preventDefault();
      if (event.pointerType === "touch") {
        touch = { id: event.pointerId, x: event.clientX, y: event.clientY, index: Number(option.dataset.suggestionOption) };
      }
    });
    picker.addEventListener("pointerup", (event) => {
      const start = touch;
      touch = null;
      if (start && start.id === event.pointerId &&
          Math.hypot(event.clientX - start.x, event.clientY - start.y) < 10) {
        event.preventDefault();
        commit(start.index);
      }
    });
    picker.addEventListener("pointercancel", () => {
      touch = null;
    });
    picker.addEventListener("click", (event) => {
      const option = (event.target as HTMLElement).closest<HTMLElement>("[data-suggestion-option]");
      if (option) commit(Number(option.dataset.suggestionOption));
    });
    body.append(picker);
    input.classList.add("is-open");
    input.setAttribute("aria-expanded", "true");
    input.setAttribute("aria-controls", picker.id);
    options.onOpen?.(input);
    paint(options.openWithEmptyQuery ? "" : options.query(input));
  };
  body.addEventListener("focusin", (event) => {
    if (event.target instanceof HTMLInputElement && event.target.matches(selector)) open(event.target);
  });
  body.addEventListener("click", (event) => {
    if (!(event.target instanceof HTMLInputElement) || !event.target.matches(selector)) return;
    if (input !== event.target) open(event.target);
    else if (options.followCaret) paint(options.query(input));
  });
  body.addEventListener("input", (event) => {
    if (!(event.target instanceof HTMLInputElement) || !event.target.matches(selector)) return;
    if (input !== event.target) open(event.target);
    else paint(options.query(input));
  });
  body.addEventListener("select", (event) => {
    if (event.target === input && input && options.followCaret && inputKey(input) !== paintedInput) {
      paint(options.query(input));
    }
  });
  body.addEventListener("keyup", (event) => {
    if (event.target === input && input && options.followCaret &&
        ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key) && inputKey(input) !== paintedInput) {
      paint(options.query(input));
    }
  });
  body.addEventListener("focusout", (event) => {
    if (event.target === input) close();
  });
  body.addEventListener("keydown", (event) => {
    if (event.target !== input || !picker) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp" ||
        (event.key === "Tab" && options.cycleOnTab && proposals.length > 0)) {
      event.preventDefault();
      if (proposals.length) {
        const step = event.key === "ArrowUp" || event.shiftKey ? -1 : 1;
        active = active < 0 ? (step < 0 ? proposals.length - 1 : 0) : (active + step + proposals.length) % proposals.length;
        paintActive();
      }
    } else if (event.key === "Enter" && active >= 0) {
      event.preventDefault();
      commit(active);
    }
  });
  body.addEventListener("scroll", close);
  window.addEventListener("resize", close);
  return { open, close, reposition, get isOpen() { return picker !== null; } };
}
