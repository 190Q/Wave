import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const mocks = {
  "../lib/motion": "export const reduceMotionActive = () => false;",
  "./picker": "export const windowFrame = () => ({ left: 0, top: 0, right: 500, bottom: 500 });",
};

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
  plugins: [{
    name: "selector-test-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (importer && /[\\/]src[\\/]ui[\\/]selector\.ts$/.test(importer) && source in mocks) {
        return `\0selector-test:${source}`;
      }
    },
    load(id) {
      if (id.startsWith("\0selector-test:")) return mocks[id.slice("\0selector-test:".length)];
    },
  }],
});
after(() => vite.close());

class Events {
  listeners = new Map();
  addEventListener(type, handler) {
    const handlers = this.listeners.get(type) ?? [];
    handlers.push(handler);
    this.listeners.set(type, handlers);
  }
  dispatch(type, event) {
    for (const handler of this.listeners.get(type) ?? []) handler(event);
  }
}

class Element extends Events {
  constructor() {
    super();
    const classes = new Set();
    this.classes = classes;
    this.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    };
    this.attributes = {};
    this.children = [];
    this.style = { setProperty() {} };
    this.hidden = false;
    this.offsetWidth = 240;
    this.offsetHeight = 120;
    this.clientHeight = 120;
    this.scrollTop = 0;
  }
  set className(value) {
    for (const name of this.classes) this.classList.remove(name);
    for (const name of value.split(/\s+/)) this.classList.add(name);
  }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  querySelectorAll(selector) {
    const result = [];
    const visit = (element) => {
      if (selector === ".selector-option" && element.classList.contains("selector-option")) result.push(element);
      for (const child of element.children) visit(child);
    };
    visit(this);
    return result;
  }
  getBoundingClientRect() { return { left: 100, top: 100, right: 200, bottom: 130, width: 100, height: 30 }; }
  contains(target) { return this === target || this.children.some((child) => child.contains(target)); }
  focus() {}
}

globalThis.document = Object.assign(new Events(), {
  documentElement: new Element(),
  createElement: () => new Element(),
});
globalThis.window = new Events();
globalThis.requestAnimationFrame = (callback) => { callback(); return 1; };
globalThis.HTMLButtonElement = Element;

const { createSelector } = await vite.ssrLoadModule("/src/ui/selector.ts");

test("selector opens without an active row and highlights on keyboard navigation", () => {
  const host = new Element();
  const trigger = new Element();
  const selector = createSelector(host, { frame: () => ({ left: 0, top: 0, right: 500, bottom: 500 }) });

  selector.open(trigger, "album", [
    { value: "album", label: "Album" },
    { value: "artist", label: "Artist" },
    { value: "genre", label: "Genre" },
  ], () => {});

  const rows = selector.element.querySelectorAll(".selector-option");
  assert.equal(rows[0].classList.contains("is-on"), true);
  assert.equal(rows.some((row) => row.classList.contains("is-highlighted")), false);

  window.dispatch("keydown", {
    target: trigger,
    key: "ArrowDown",
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(rows[0].classList.contains("is-highlighted"), true);
});
