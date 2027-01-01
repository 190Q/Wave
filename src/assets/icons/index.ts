import add from "./add.svg?raw";
import appIcon from "./app-icon.svg?raw";
import bookmark from "./bookmark.svg?raw";
import close from "./close.svg?raw";
import closeWindow from "./close-window.svg?raw";
import covers from "./covers.svg?raw";
import download from "./download.svg?raw";
import editorClock from "./editor-clock.svg?raw";
import editorFit from "./editor-fit.svg?raw";
import editorFlag from "./editor-flag.svg?raw";
import editorFollow from "./editor-follow.svg?raw";
import editorMore from "./editor-more.svg?raw";
import editorRange from "./editor-range.svg?raw";
import editorRedo from "./editor-redo.svg?raw";
import editorScissors from "./editor-scissors.svg?raw";
import editorSort from "./editor-sort.svg?raw";
import editorTrash from "./editor-trash.svg?raw";
import editorUndo from "./editor-undo.svg?raw";
import editorZoomIn from "./editor-zoom-in.svg?raw";
import editorZoomOut from "./editor-zoom-out.svg?raw";
import eq from "./eq.svg?raw";
import eye from "./eye.svg?raw";
import folder from "./folder.svg?raw";
import forward from "./forward.svg?raw";
import grip from "./grip.svg?raw";
import importIcon from "./import.svg?raw";
import library from "./library.svg?raw";
import like from "./like.svg?raw";
import likeFilled from "./like-filled.svg?raw";
import lyrics from "./lyrics.svg?raw";
import maximise from "./maximise.svg?raw";
import minimise from "./minimise.svg?raw";
import next from "./next.svg?raw";
import pause from "./pause.svg?raw";
import play from "./play.svg?raw";
import plugin from "./plugin.svg?raw";
import previous from "./previous.svg?raw";
import profile from "./profile.svg?raw";
import queue from "./queue.svg?raw";
import refresh from "./refresh.svg?raw";
import repeat from "./repeat.svg?raw";
import restore from "./restore.svg?raw";
import rewind from "./rewind.svg?raw";
import search from "./search.svg?raw";
import settings from "./settings.svg?raw";
import share from "./share.svg?raw";
import shuffle from "./shuffle.svg?raw";
import swell from "./swell.svg?raw";
import theme from "./theme.svg?raw";

export const icons = {
  add,
  "app-icon": appIcon,
  bookmark,
  close,
  "close-window": closeWindow,
  covers,
  download,
  "editor-clock": editorClock,
  "editor-fit": editorFit,
  "editor-flag": editorFlag,
  "editor-follow": editorFollow,
  "editor-more": editorMore,
  "editor-range": editorRange,
  "editor-redo": editorRedo,
  "editor-scissors": editorScissors,
  "editor-sort": editorSort,
  "editor-trash": editorTrash,
  "editor-undo": editorUndo,
  "editor-zoom-in": editorZoomIn,
  "editor-zoom-out": editorZoomOut,
  eq,
  eye,
  folder,
  forward,
  grip,
  import: importIcon,
  library,
  like,
  "like-filled": likeFilled,
  lyrics,
  maximise,
  minimise,
  next,
  pause,
  play,
  plugin,
  previous,
  profile,
  queue,
  refresh,
  repeat,
  restore,
  rewind,
  search,
  settings,
  share,
  shuffle,
  swell,
  theme,
} as const;

export type IconName = keyof typeof icons;

/** Raw SVG markup for an icon. */
export function iconMarkup(name: IconName): string {
  return icons[name];
}

/** A fresh SVG element for an icon, ready to be inserted into the DOM. */
export function createIcon(name: IconName): SVGSVGElement {
  const template = document.createElement("template");
  template.innerHTML = icons[name].trim();
  const svg = template.content.firstElementChild;
  if (!(svg instanceof SVGSVGElement)) {
    throw new Error(`Icon "${name}" did not parse into an SVG element`);
  }
  return svg;
}

/** Swaps the icon shown by an element, replacing whatever was there before. */
export function setIcon(target: Element, name: IconName): void {
  target.replaceChildren(createIcon(name));
}
