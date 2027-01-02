import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { waitForApp } from "./helpers/simulator.mjs";
import { createTestServer } from "./helpers/vite.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8")
  .replace('src="/src/main.ts"', 'src="/dev/phone/app.ts"');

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

test("a delayed play-count refresh restarts the transition and rapid sorts leave no ghost", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await openLibrary(page, "desktop");
    await page.evaluate(() => {
      const internals = window.__TAURI_INTERNALS__;
      const invoke = internals.invoke;
      internals.invoke = (command, ...args) => command === "analytics_play_counts"
        ? new Promise((resolve) => { window.finishPlayCounts = resolve; })
        : invoke(command, ...args);
    });
    assert.equal((await sortAndInspect(page, "Most played")).ghost, true);
    await page.evaluate(() => {
      window.previousSortGhost = document.querySelector(".sort-ghost");
      window.finishPlayCounts({ "t-0001": 1000 });
    });
    await page.waitForFunction(() => {
      const ghost = document.querySelector(".sort-ghost");
      return ghost && ghost !== window.previousSortGhost;
    });
    const next = await sortAndInspect(page, "Most songs");
    assert.equal(next.ghost, true);
    assert.equal(await page.locator(".sort-ghost").count(), 1);
    await page.evaluate(() => {
      for (const animation of document.querySelector("#sheet").getAnimations({ subtree: true })) animation.play();
    });
    await page.waitForFunction(() => !document.querySelector(".sort-ghost"));
    await page.waitForFunction(() =>
      [...document.querySelectorAll("#library-rows .entry")].every((row) => row.getAnimations().length === 0));
  } finally {
    await context.close();
  }
});

after(async () => {
  await browser?.close();
  await server?.close();
});

async function openLibrary(page, device) {
  await page.route("**/library-sort-test.html?*", (route) => route.fulfill({
    contentType: "text/html",
    body: html,
  }));
  await page.goto(`${baseUrl}/library-sort-test.html?device=${device}`);
  await waitForApp(page);
  await page.evaluate(async () => {
    const app = await import("/src/lib/state.ts");
    const state = app.getState();
    state.collections = [...state.collections, ...Array.from({ length: 40 }, (_, index) => ({
      id: `test-${index}`,
      kind: "playlist",
      name: `Test ${String(index).padStart(2, "0")}`,
      subtitle: "Playlist",
      entries: Array(index + 1).fill("test-track"),
      trackIds: [],
    }))];
    app.setFilter("all");
    app.toggleLibrary(true);
  });
  await page.waitForTimeout(500);
}

async function sortAndInspect(page, label) {
  return page.evaluate((label) => {
    const list = document.querySelector("#library");
    const before = [...document.querySelectorAll("#library-rows .entry")].map((row) => row.dataset.collection);
    const positions = [...document.querySelectorAll("#library-rows .entry")].map((row) => {
      const rect = row.getBoundingClientRect();
      return { top: rect.top, left: rect.left, width: rect.width };
    });
    document.querySelector("#sheet-sort").click();
    const item = [...document.querySelectorAll(".menu:not([inert]) .menu-item")]
      .find((button) => button.textContent.trim() === label);
    item.click();
    const ghost = document.querySelector(".sort-ghost");
    const outgoing = [...(ghost?.querySelectorAll(".entry:not(.is-pinned)") ?? [])]
      .flatMap((row) => row.getAnimations());
    const incoming = [...document.querySelectorAll("#library-rows .entry:not(.is-pinned)")]
      .flatMap((row) => row.getAnimations());
    for (const animation of [...outgoing, ...incoming]) animation.pause();
    return {
      before,
      after: [...document.querySelectorAll("#library-rows .entry")].map((row) => row.dataset.collection),
      ghost: !!ghost,
      hidden: ghost?.getAttribute("aria-hidden"),
      inert: ghost?.hasAttribute("inert"),
      duplicateIds: ghost?.querySelectorAll("[id], [data-collection]").length,
      pinnedAnimations: [...document.querySelectorAll("#library-rows .entry.is-pinned")]
        .reduce((count, row) => count + row.getAnimations().length, 0),
      ghostPinnedHidden: [...(ghost?.querySelectorAll(".entry.is-pinned") ?? [])]
        .every((row) => getComputedStyle(row).visibility === "hidden"),
      alignment: [...(ghost?.querySelectorAll(".entry") ?? [])].map((row, index) => {
        const rect = row.getBoundingClientRect();
        return {
          top: rect.top - positions[index].top,
          left: rect.left - positions[index].left,
          width: rect.width - positions[index].width,
        };
      }),
      outgoing: outgoing.map((animation) => ({
        keyframes: animation.effect.getKeyframes().map((frame) => frame.transform),
        timing: animation.effect.getTiming(),
      })),
      incoming: incoming.map((animation) => ({
        keyframes: animation.effect.getKeyframes().map((frame) => frame.transform),
        timing: animation.effect.getTiming(),
      })),
      scrollTop: list.scrollTop,
      ghostScrollTop: ghost?.scrollTop,
    };
  }, label);
}

for (const device of ["desktop", "android"]) {
  test(`${device} sorts visible collections with the split-flap transition`, async () => {
    const context = await browser.newContext({
      viewport: device === "desktop" ? { width: 1280, height: 800 } : { width: 390, height: 844 },
      hasTouch: device !== "desktop",
    });
    try {
      const page = await context.newPage();
      await openLibrary(page, device);
      const result = await sortAndInspect(page, "Most songs");
      assert.notDeepEqual(result.after, result.before);
      assert.equal(result.ghost, true);
      assert.equal(result.hidden, "true");
      assert.equal(result.inert, true);
      assert.equal(result.duplicateIds, 0);
      assert.equal(result.pinnedAnimations, 0);
      assert.equal(result.ghostPinnedHidden, true);
      assert.ok(result.alignment.every(({ top, left, width }) =>
        Math.abs(top) < 1 && Math.abs(left) < 1 && Math.abs(width) < 1));
      assert.ok(result.outgoing.length > 0);
      assert.ok(result.incoming.length > 0);
      assert.deepEqual(result.outgoing[0].keyframes, [
        "perspective(30rem) rotateX(0deg)", "perspective(30rem) rotateX(-90deg)",
      ]);
      assert.deepEqual(result.incoming[0].keyframes, [
        "perspective(30rem) rotateX(90deg)", "perspective(30rem) rotateX(0deg)",
      ]);
      assert.equal(result.outgoing[0].timing.duration, 160);
      assert.equal(result.incoming[0].timing.delay, 160);

      await page.locator("#library").evaluate((list) => { list.scrollTop = 400; });
      await page.waitForFunction(() => !document.querySelector(".sort-ghost"));
      await page.waitForTimeout(50);
      const scrolled = await sortAndInspect(page, "A to Z");
      assert.ok(scrolled.scrollTop > 0);
      assert.equal(scrolled.ghostScrollTop, scrolled.scrollTop);
      assert.ok(scrolled.alignment.every(({ top, left, width }) =>
        Math.abs(top) < 1 && Math.abs(left) < 1 && Math.abs(width) < 1));
      assert.ok(scrolled.outgoing.length > 0);
      assert.ok(scrolled.incoming.length > 0);
    } finally {
      await context.close();
    }
  });
}

test("reduced motion skips the transition and changing the preference clears it", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await openLibrary(page, "desktop");
    assert.equal((await sortAndInspect(page, "Most songs")).ghost, true);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => !document.querySelector(".sort-ghost"));
    const result = await sortAndInspect(page, "A to Z");
    assert.equal(result.ghost, false);
    assert.equal(result.outgoing.length, 0);
    assert.equal(result.incoming.length, 0);
  } finally {
    await context.close();
  }
});
