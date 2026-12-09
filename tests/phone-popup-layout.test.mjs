import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";

const { parse } = createRequire(import.meta.resolve("vite"))("postcss");

test("phone panels use the full-screen layout without including confirmations", async () => {
  const css = parse(await readFile(new URL("../src/styles/android.css", import.meta.url), "utf8"));
  const prefix = ':is([data-device="android"], [data-device="linuxPhone"])';
  const rule = css.nodes.find((node) =>
    node.type === "rule" && node.selectors.includes(`${prefix} .theme-dialog`)
      && node.nodes.some((declaration) => declaration.prop === "width" && declaration.value === "100%"),
  );
  assert.ok(rule);
  for (const name of ["settings", "import"]) {
    assert.ok(rule.selectors.includes(`${prefix} .${name}-dialog`));
  }
  for (const name of ["track-editor", "update"]) {
    assert.ok(rule.selectors.includes(`[data-device="linuxPhone"] .${name}-dialog`));
  }
  assert.ok(rule.selectors.every((selector) => !selector.includes(".confirm-dialog")));
  const declarations = Object.fromEntries(rule.nodes.map((node) => [node.prop, node.value]));
  assert.equal(declarations.margin, "0");
  assert.equal(declarations.width, "100%");
  assert.equal(declarations["max-width"], "none");
  assert.equal(declarations["max-height"], "none");
  assert.equal(declarations.padding, "var(--inset-top) var(--inset-right) var(--inset-bottom) var(--inset-left)");
  assert.equal(declarations["border-radius"], "0");

  const openRule = css.nodes.find((node) =>
    node.type === "rule" && node.selectors.includes(`${prefix} .theme-dialog[open]`),
  );
  assert.ok(openRule);
  for (const selector of rule.selectors) {
    assert.ok(openRule.selectors.includes(`${selector}[open]`));
  }
  assert.equal(openRule.nodes.find((node) => node.prop === "height")?.value, "100%");

  const paddingRule = css.nodes.find((node) =>
    node.type === "rule" && node.selectors.includes(`${prefix} .theme-dialog`)
      && node.nodes.some((declaration) => declaration.value?.includes("1.25rem")),
  );
  assert.ok(paddingRule.selectors.includes('[data-device="linuxPhone"] .track-editor-dialog'));
  const padding = paddingRule.nodes.find((node) => node.prop === "padding")?.value;
  for (const edge of ["top", "right", "bottom", "left"]) {
    assert.ok(padding.includes(`var(--inset-${edge})`));
  }
});

test("phone confirmations use a bottom sheet within the safe screen area", async () => {
  const css = parse(await readFile(new URL("../src/styles/android.css", import.meta.url), "utf8"));
  const prefix = ':is([data-device="android"], [data-device="linuxPhone"])';
  const rule = css.nodes.find((node) =>
    node.type === "rule" && node.selectors.includes(`${prefix} .confirm-dialog`),
  );
  assert.ok(rule);
  const declarations = Object.fromEntries(rule.nodes.map((node) => [node.prop, node.value]));
  assert.equal(declarations.inset, "0");
  assert.equal(declarations.width, "100%");
  assert.equal(declarations.height, "100%");
  const panel = css.nodes.find((node) =>
    node.type === "rule" && node.selectors.includes(`${prefix} .confirm-panel`),
  );
  assert.ok(panel);
  const panelDeclarations = Object.fromEntries(panel.nodes.map((node) => [node.prop, node.value]));
  assert.match(panelDeclarations["max-height"], /var\(--inset-top\)/);
  assert.equal(panelDeclarations["overflow-y"], "auto");
  for (const edge of ["right", "bottom", "left"]) {
    assert.ok(panelDeclarations.padding.includes(`var(--inset-${edge})`));
  }
  assert.match(panelDeclarations.transition, /transform/);
  const closed = css.nodes.find((node) =>
    node.type === "rule" && node.selectors.includes(`${prefix} .confirm-dialog.is-closed .confirm-panel`),
  );
  assert.equal(closed?.nodes.find((node) => node.prop === "transform")?.value, "translateY(100%)");
});

test("phone search and equaliser overlays respect the safe area", async () => {
  const css = parse(await readFile(new URL("../src/styles/android.css", import.meta.url), "utf8"));
  const prefix = ':is([data-device="android"], [data-device="linuxPhone"])';
  for (const name of ["search-modal", "eq-panel"]) {
    const rule = css.nodes.find((node) => node.type === "rule" && node.selectors.includes(`${prefix} .${name}`));
    assert.ok(rule);
    assert.ok(rule.nodes.some((node) => node.prop.startsWith("padding") && node.value.includes("var(--")));
  }
});

test("phone equalisers show the scrollable side panel instead of the graph and bands", async () => {
  const css = parse(await readFile(new URL("../src/styles/android.css", import.meta.url), "utf8"));
  const prefix = ':is([data-device="android"], [data-device="linuxPhone"])';
  const hidden = css.nodes.find((node) =>
    node.type === "rule" && node.selectors.includes(`${prefix} .eq-graph`),
  );
  assert.ok(hidden?.selectors.includes(`${prefix} .eq-bands-wrap`));
  assert.equal(hidden.nodes.find((node) => node.prop === "display")?.value, "none");

  const phoneBody = css.nodes.find((node) =>
    node.type === "rule" && node.selectors.includes(`${prefix} .eq-body`),
  );
  assert.ok(phoneBody);
  assert.equal(phoneBody.nodes.find((node) => node.prop === "grid-template-columns")?.value, "minmax(0, 1fr)");
  assert.equal(phoneBody.nodes.find((node) => node.prop === "grid-template-rows")?.value, "minmax(0, 1fr)");
  assert.equal(phoneBody.nodes.find((node) => node.prop === "grid-template-areas")?.value, '"side"');
  assert.equal(phoneBody.nodes.find((node) => node.prop === "margin-right")?.value, "calc(-1 * var(--inset-right))");
  assert.equal(phoneBody.nodes.find((node) => node.prop === "padding")?.value, "1rem 0 1.25rem");
  assert.equal(phoneBody.nodes.find((node) => node.prop === "overflow")?.value, "hidden");
  const phoneSide = css.nodes.find((node) =>
    node.type === "rule" && node.selectors.includes(`${prefix} .eq-side`),
  );
  assert.equal(phoneSide?.nodes.find((node) => node.prop === "padding")?.value,
    "0 calc(max(0px, 1.25rem - var(--dialog-scrollbar-width, 0px)) + var(--inset-right)) 0 1.25rem");
  assert.equal(phoneSide?.nodes.find((node) => node.prop === "border")?.value, "0");
  assert.equal(phoneSide?.nodes.find((node) => node.prop === "overflow-y")?.value, "auto");

  const eqCss = parse(await readFile(new URL("../src/styles/eq.css", import.meta.url), "utf8"));
  const body = eqCss.nodes.find((node) => node.type === "rule" && node.selectors.includes(".eq-body"));
  assert.equal(body?.nodes.find((node) => node.prop === "padding")?.value, "1rem 1.5rem 1.25rem");
  assert.match(body?.nodes.find((node) => node.prop === "grid-template-areas")?.value, /"graph side"\s+"bands side"/);
  const narrow = eqCss.nodes.find((node) => node.type === "atrule" && node.params === "(max-width: 56rem)");
  const narrowBody = narrow?.nodes.find((node) => node.type === "rule" && node.selectors.includes(".eq-body"));
  assert.equal(narrowBody?.nodes.find((node) => node.prop === "overflow-y")?.value, "auto");
});

test("phone notices stay below the topbar and use the normal stacking layer", async () => {
  const css = parse(await readFile(new URL("../src/styles/android.css", import.meta.url), "utf8"));
  const prefix = ':is([data-device="android"], [data-device="linuxPhone"])';
  const status = css.nodes.find((node) =>
    node.type === "rule" && node.selectors.includes(`${prefix} .status`),
  );
  assert.equal(status?.nodes.find((node) => node.prop === "top")?.value, "calc(var(--phone-topbar, 4.5rem) + 0.5rem)");
  assert.equal(status?.nodes.find((node) => node.prop === "bottom")?.value, "auto");
  assert.equal(status?.nodes.find((node) => node.prop === "z-index"), undefined);
  const update = css.nodes.find((node) =>
    node.type === "rule" && node.selectors.includes(`${prefix} .update-toast`),
  );
  assert.equal(update?.nodes.find((node) => node.prop === "top")?.value, "calc(var(--phone-topbar, 4.5rem) + 0.5rem)");
});
