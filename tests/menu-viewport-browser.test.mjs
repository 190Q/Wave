import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createTestServer } from "./helpers/vite.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const labels = [
  "Like", "Play", "Add to playlist", "Add to queue", "Edit", "Remove from this playlist",
  "Plugin action 1", "Plugin action 2", "Plugin action 3", "Select all", "Clear selection", "Share", "Delete song",
];
let server;
let browser;
let baseUrl;

before(async () => {
  server = await createTestServer({
    configFile: false,
    root,
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
  });
  await server.listen();
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`;
  const executablePath = process.env.WAVE_TEST_BROWSER || chromium.executablePath();
  browser = await chromium.launch(existsSync(executablePath)
    ? { executablePath, headless: true }
    : { channel: "chrome", headless: true });
});

after(async () => {
  await browser?.close();
  await server?.close();
});

async function openMenu(viewport) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  await page.route("**/menu-viewport-test.html", (route) => route.fulfill({
    contentType: "text/html",
    body: `<link rel="stylesheet" href="/src/styles/tokens.css">
      <link rel="stylesheet" href="/src/styles/menu.css"><button id="anchor">Song</button>`,
  }));
  await page.goto(`${baseUrl}/menu-viewport-test.html`);
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(async (labels) => {
    const { openMenu } = await import("/src/ui/popup-menu.ts");
    window.picked = [];
    const items = labels.map((label) => ({
      label,
      danger: label === "Delete song",
      action: () => window.picked.push(label),
      ...(label === "Share" ? {
        submenu: () => [{ label: "Song details", action: () => window.picked.push("Song details") }],
      } : {}),
      ...(label === "Edit" ? {
        submenu: () => ["Edit metadata", "Automix override", "Edit audio & lyrics", "Replace cover"]
          .map((child) => ({ label: child, action: () => window.picked.push(child) })),
      } : {}),
    }));
    openMenu(document.getElementById("anchor"), items, { x: innerWidth - 10, y: innerHeight - 10 }, {
      fitViewport: true, phoneSheet: true, wrap: true,
    });
  }, labels);
  return { context, page };
}

for (const viewport of [{ width: 1200, height: 800 }, { width: 720, height: 360 }, { width: 640, height: 250 }]) {
  test(`desktop song menu fits without scrolling at ${viewport.width}x${viewport.height}`, async () => {
    const { context, page } = await openMenu(viewport);
    try {
      const layout = await page.locator(".menu").evaluate((menu) => ({
        bounds: menu.getBoundingClientRect().toJSON(),
        overflow: getComputedStyle(menu).overflowY,
        scrollHeight: menu.scrollHeight,
        clientHeight: menu.clientHeight,
        items: [...menu.querySelectorAll(".menu-item")].map((item) => ({
          label: item.textContent,
          bounds: item.getBoundingClientRect().toJSON(),
        })),
      }));
      assert.equal(layout.overflow, "visible");
      assert.ok(layout.scrollHeight <= layout.clientHeight + 1);
      assert.deepEqual(layout.items.map(({ label }) => label), labels);
      assert.ok(layout.bounds.left >= 0 && layout.bounds.right <= viewport.width);
      assert.ok(layout.bounds.top >= 0 && layout.bounds.bottom <= viewport.height);
      for (const { bounds } of layout.items) {
        assert.ok(bounds.left >= layout.bounds.left && bounds.right <= layout.bounds.right + 1);
        assert.ok(bounds.top >= layout.bounds.top && bounds.bottom <= layout.bounds.bottom + 1);
      }
      for (let index = 1; index < layout.items.length; index += 1) {
        const previous = layout.items[index - 1].bounds;
        const current = layout.items[index].bounds;
        assert.ok(current.left > previous.left || (current.left === previous.left && current.top >= previous.bottom - 1));
      }
      assert.equal(new Set(layout.items.map(({ bounds }) => bounds.left)).size > 1, viewport.height < 800);
      await page.getByRole("menuitem", { name: "Delete song" }).click();
      assert.deepEqual(await page.evaluate(() => window.picked), ["Delete song"]);
    } finally {
      await context.close();
    }
  });
}

for (const [parent, child] of [["Share", "Song details"], ["Edit", "Replace cover"]]) {
  test(`the ${parent} submenu remains reachable from a wrapped menu`, async () => {
    const { context, page } = await openMenu({ width: 720, height: 360 });
    try {
      await page.getByRole("menuitem", { name: parent, exact: true }).hover();
      const item = page.getByRole("menuitem", { name: child });
      await item.waitFor();
      const bounds = await item.boundingBox();
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, { steps: 20 });
      assert.equal(await item.isVisible(), true);
      await item.click();
      assert.deepEqual(await page.evaluate(() => window.picked), [child]);
    } finally {
      await context.close();
    }
  });
}

test("a submenu closes after hovering over another action", async () => {
  const { context, page } = await openMenu({ width: 1200, height: 800 });
  try {
    await page.getByRole("menuitem", { name: "Edit", exact: true }).hover();
    await page.getByRole("menuitem", { name: "Like", exact: true }).hover();
    await page.getByRole("menuitem", { name: "Replace cover" }).waitFor({ state: "detached" });
  } finally {
    await context.close();
  }
});

test("keyboard navigation follows the action order across columns", async () => {
  const { context, page } = await openMenu({ width: 720, height: 360 });
  try {
    for (let index = 0; index < labels.length; index += 1) {
      await page.keyboard.press("ArrowDown");
    }
    await page.keyboard.press("Enter");
    assert.deepEqual(await page.evaluate(() => window.picked), ["Delete song"]);
  } finally {
    await context.close();
  }
});
