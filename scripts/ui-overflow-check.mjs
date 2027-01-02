import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
const logPaths = [
  `C:\\Users\\${"long-user-name".repeat(12)}\\AppData\\Local\\Wave\\download.log`,
  `/home/${"longusername".repeat(15)}/.local/share/wave/download.log`,
];
const viewports = [
  { name: "desktop", device: "desktop", width: 1200, height: 800 },
  { name: "desktop compact", device: "desktop", width: 720, height: 360 },
  { name: "Android", device: "android", width: 360, height: 720 },
  { name: "Android small", device: "android", width: 320, height: 640 },
  { name: "Linux phone", device: "linuxPhone", width: 360, height: 720 },
  { name: "Linux phone small", device: "linuxPhone", width: 320, height: 640 },
];
const legacyAndroid = {
  ...viewports[3],
  name: "Android 9",
  userAgent: "Mozilla/5.0 (Linux; Android 9; Pixel 2; wv) AppleWebKit/537.36 Chrome/132.0.0.0 Mobile Safari/537.36",
  legacyCopy: true,
};

test("Wave Swell listening and artist charts have matching widths", async (t) => {
  for (const viewport of [viewports[0], viewports[3], viewports[5]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        await page.clock.setFixedTime(new Date(2026, 5, 15));
        await invoke(page, "library", "openSwell");
        await page.locator('[data-swell-period="month"]').click();
        await page.locator(".swell-sprint-bars").first().waitFor({ state: "attached" });
        const charts = await page.evaluate(() => {
          const time = document.querySelector(".swell-time-bars").getBoundingClientRect();
          return [...document.querySelectorAll(".swell-sprint-bars")].map((bars) => {
            const artist = bars.getBoundingClientRect();
            return { left: artist.left - time.left, right: artist.right - time.right, width: time.width };
          });
        });
        assert.ok(charts.length > 0);
        for (const chart of charts) {
          assert.ok(chart.width > 0 && Math.abs(chart.left) < 1 && Math.abs(chart.right) < 1, JSON.stringify(chart));
        }
      } finally {
        await context.close();
      }
    });
  }
});

test("Wave Swell animates navigation and reveals a changed date after loading", async (t) => {
  for (const viewport of [viewports[0], viewports[3]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: viewport.device !== "desktop", reducedMotion: "no-preference" });
      try {
        const previous = await page.evaluate(() => {
          const now = new Date();
          const year = now.getFullYear() - 1;
          const january = new Date(year, 0, 1).getTime();
          const month = String(now.getMonth() + 1).padStart(2, "0");
          const internals = window.__TAURI_INTERNALS__;
          const invoke = internals.invoke;
          internals.invoke = (command, args, ...rest) => {
            const result = invoke(command, args, ...rest);
            if (command !== "analytics_swell") return result;
            if (args.from === 0 && args.timeBucket === "month") {
              return result.then((summary) => ({
                ...summary,
                listeningTime: [
                  { key: `${year}-01`, ms: 3_600_000 },
                  { key: `${now.getFullYear()}-${month}`, ms: 3_600_000 },
                ],
              }));
            }
            if ((args.from === 0 && args.timeBucket === "year") || (args.from === january && args.bucket === "day")) {
              return new Promise((resolve) => {
                window.__releaseSwellMotion = () => result.then((summary) => resolve({
                  ...summary, msListened: 23 * 60_000, listens: 30, plays: 30, uniqueArtists: 1,
                }));
              });
            }
            return result;
          };
          return year;
        });
        await invoke(page, "library", "openSwell");
        await page.waitForFunction(() => {
          const share = document.querySelector("[data-swell-share]");
          return share && !share.disabled;
        });
        await page.evaluate(() => document.querySelector('[data-swell-period="month"]').click());
        await page.evaluate(() => {
          window.__swellMotion = [];
          const animate = Element.prototype.animate;
          Element.prototype.animate = function (frames, options) {
            if (this.matches(".swell .detail-head, .swell-content, .swell-picker-grid, .swell-snapshot, .swell-picker-falling")) {
              window.__swellMotion.push({ classes: this.className, frames, options, bounds: this.getBoundingClientRect().toJSON() });
            }
            const animation = animate.call(this, frames, options);
            if (this.matches(".swell-picker-falling")) {
              animation.pause();
              window.__swellDrop = animation;
            }
            return animation;
          };
        });

        await page.evaluate(() => {
          document.querySelector('[data-swell-period="year"]').click();
          document.querySelector('[data-swell-period="month"]').click();
        });
        let animations = await page.evaluate(() => window.__swellMotion.filter(({ classes }) => classes === "swell-content"));
        assert.deepEqual(animations.map(({ frames }) => frames[0].transform), ["translateX(100%)", "translateX(-100%)"]);

        await page.evaluate(() => document.querySelector('[data-swell-period="all"]').click());
        await page.waitForFunction(() => typeof window.__releaseSwellMotion === "function");
        assert.equal(await page.evaluate(() => window.__swellMotion.filter(({ classes }) => classes === "swell-content").length), 2);
        await page.evaluate(() => { const release = window.__releaseSwellMotion; delete window.__releaseSwellMotion; release(); });
        await page.waitForFunction(() => document.querySelector(".swell .detail-head .detail-name")?.textContent === "All time");
        animations = await page.evaluate(() => window.__swellMotion.filter(({ classes }) => classes === "swell-content"));
        assert.equal(animations.at(-1).frames[0].transform, "translateX(100%)");
        assert.equal(await page.evaluate(() => window.__swellMotion.filter(({ classes }) =>
          classes === "detail-head" || classes.includes("swell-snapshot-head")).length), 0);

        await page.evaluate(() => document.querySelector('[data-swell-period="month"]').click());
        await page.evaluate(() => document.querySelector("[data-swell-picker]").click());
        await page.waitForFunction(() => document.querySelector(".swell-picker-cell[aria-pressed=true]"));
        await page.evaluate(() => document.querySelector(".swell-picker-cell[aria-pressed=true]").click());
        assert.equal(await page.locator(".swell-picker-falling").count(), 0);

        await page.evaluate(() => document.querySelector("[data-swell-picker]").click());
        await page.evaluate(() => {
          document.querySelector('[data-swell-step="-1"]').click();
          document.querySelector('[data-swell-step="1"]').click();
          document.querySelector('[data-swell-step="-1"]').click();
        });
        animations = await page.evaluate(() => window.__swellMotion.filter(({ classes }) => classes === "swell-picker-grid"));
        assert.deepEqual(animations.map(({ frames }) => frames[0].transform), [
          "translateX(-100%)", "translateX(100%)", "translateX(-100%)",
        ]);
        const pickerHeight = await page.locator(".swell-picker-panel").evaluate((panel) => panel.getBoundingClientRect().height);
        await page.evaluate((year) => document.querySelector(`[data-swell-year="${year}"][data-swell-month="0"]`).click(), previous);
        await page.waitForFunction(() => typeof window.__releaseSwellMotion === "function");
        assert.equal(await page.locator(".swell-picker-falling").count(), 0);
        assert.equal(await page.locator(".swell-picker").getAttribute("aria-busy"), "true");
        assert.equal(await page.locator(".swell-picker [role=status]").innerText(), "Reading...");
        assert.equal(await page.locator(".swell-picker-panel").evaluate((panel) => panel.getBoundingClientRect().height), pickerHeight);

        await page.evaluate(() => { const release = window.__releaseSwellMotion; delete window.__releaseSwellMotion; release(); });
        await page.waitForFunction((year) => document.querySelector(".swell .detail-head .detail-name")?.textContent.includes(`January ${year}`), previous);
        const falling = await page.evaluate(() => {
          const element = document.querySelector(".swell-picker-falling");
          const animation = window.__swellMotion.findLast(({ classes }) => classes === "swell-picker-falling");
          return {
            fixed: getComputedStyle(element).position,
            inert: element.hasAttribute("inert") && element.getAttribute("aria-hidden") === "true",
            distance: Number.parseFloat(animation.frames[1].transform.match(/[-\d.]+/)[0]),
            top: animation.bounds.top,
            viewport: window.innerHeight,
            selected: element.querySelector(".swell-picker-cell.is-on b")?.textContent,
          };
        });
        assert.equal(falling.fixed, "fixed");
        assert.equal(falling.inert, true);
        assert.ok(falling.distance > falling.viewport - falling.top);
        assert.equal(falling.selected, new Date(previous, 0, 1).toLocaleDateString(undefined, { month: "short" }));
        assert.equal(await page.locator(".swell-picker-falling .swell-snapshot").count(), 0);
        const wash = await page.evaluate(async () => {
          document.querySelector(".swell-picker").getAnimations().forEach((animation) => animation.finish());
          window.__swellDrop.currentTime = 350;
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const panel = document.querySelector(".swell-picker-falling");
          const content = document.querySelector(".swell-content");
          const snapshot = document.querySelector(".swell-snapshot-content");
          const bounds = content.getBoundingClientRect();
          const cut = panel.getBoundingClientRect().top - bounds.top;
          return {
            cut,
            oldCut: Number.parseFloat(snapshot.style.clipPath.match(/inset\(([\d.]+)px/)[1]),
            newCut: Number.parseFloat(content.style.clipPath.match(/inset\(0(?:px)? 0(?:px)? ([\d.]+)px/)[1]),
            oldHeight: snapshot.offsetHeight,
            newHeight: bounds.height,
          };
        });
        assert.ok(wash.cut > 0 && wash.cut < wash.newHeight, JSON.stringify(wash));
        assert.ok(Math.abs(wash.oldCut - Math.min(wash.oldHeight, wash.cut)) < 1, JSON.stringify(wash));
        assert.ok(Math.abs(wash.newCut - (wash.newHeight - wash.cut)) < 1, JSON.stringify(wash));
        assert.equal(await page.locator(".swell-snapshot-content[aria-hidden=true][inert]").count(), 1);
        await page.evaluate(() => {
          window.__firstSwellDrop = window.__swellDrop;
          window.__swellDrop.finish();
        });
        await page.waitForFunction(() => !document.querySelector(".swell-picker-falling, .swell-snapshot-content"));
        assert.equal(await page.locator(".swell-content").evaluate((content) => content.style.clipPath), "");
        await page.evaluate(() => {
          document.querySelector("[data-swell-picker]").click();
          document.querySelector("[data-swell-now]").click();
        });
        await page.waitForFunction(() => window.__swellDrop !== window.__firstSwellDrop && document.querySelector(".swell-snapshot-content"));
        await page.evaluate(() => {
          window.__secondSwellDrop = window.__swellDrop;
          document.querySelector('[data-swell-period="all"]').click();
        });
        assert.equal(await page.locator(".swell-content").evaluate((content) => content.style.clipPath), "");
        await page.evaluate((year) => {
          document.querySelector('[data-swell-period="month"]').click();
          document.querySelector("[data-swell-picker]").click();
          document.querySelector('[data-swell-step="-1"]').click();
          document.querySelector(`[data-swell-year="${year}"][data-swell-month="0"]`).click();
        }, previous);
        await page.waitForFunction(() => typeof window.__releaseSwellMotion === "function");
        await page.evaluate(() => { const release = window.__releaseSwellMotion; delete window.__releaseSwellMotion; release(); });
        await page.waitForFunction(() => window.__swellDrop !== window.__secondSwellDrop && document.querySelector(".swell-snapshot-content"));
        await page.evaluate(async () => (await import("/src/lib/state.ts")).updateSettings({ reduceMotion: "on" }));
        await page.waitForFunction(() => document.documentElement.classList.contains("is-reduced-motion"));
        assert.equal(await page.locator(".swell-picker-falling, .swell-snapshot").count(), 0);
        assert.equal(await page.locator(".swell-content").evaluate((content) => content.style.clipPath), "");
        assert.equal(await page.locator(".swell-content-stage").evaluate((stage) => stage.style.minHeight), "");
        const count = await page.evaluate(() => window.__swellMotion.length);
        await page.evaluate(() => document.querySelector('[data-swell-period="year"]').click());
        await page.waitForFunction(() => document.querySelector('[data-swell-period="year"]').getAttribute("aria-pressed") === "true");
        await page.waitForFunction(() => !document.querySelector("[data-swell-picker]")?.disabled);
        await page.evaluate(() => document.querySelector("[data-swell-picker]").click());
        await page.evaluate((year) => document.querySelector(`[data-swell-year="${year}"]`).click(), previous + 1);
        await page.waitForFunction((year) => document.querySelector(".swell .detail-name")?.textContent === String(year), previous + 1);
        assert.equal(await page.locator(".swell-picker-falling, .swell-snapshot").count(), 0);
        assert.equal(await page.evaluate(() => window.__swellMotion.length), count);
      } finally {
        await context.close();
      }
    });
  }
});

test("Wave Swell keeps its rendered statistics while another period loads", async (t) => {
  for (const viewport of [viewports[0], viewports[3]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: viewport.device !== "desktop" });
      try {
        const year = await page.evaluate(() => {
          const previous = new Date().getFullYear() - 1;
          const january = new Date(previous, 0, 1).getTime();
          const internals = window.__TAURI_INTERNALS__;
          const invoke = internals.invoke;
          internals.invoke = (command, args, ...rest) => {
            const result = invoke(command, args, ...rest);
            if (command !== "analytics_swell") return result;
            if (args.from === 0 && args.timeBucket === "month") {
              return result.then((summary) => ({
                ...summary,
                listeningTime: [{ key: `${previous}-01`, ms: 3_600_000 }],
              }));
            }
            if ((args.from === 0 && args.timeBucket === "year") || (args.from === january && args.bucket === "day")) {
              return new Promise((resolve) => {
                window.__releaseSwell = () => result.then((summary) => resolve({
                  ...summary, msListened: 23 * 60_000, listens: 30, plays: 30, uniqueArtists: 1,
                }));
              });
            }
            return result;
          };
          return previous;
        });
        await invoke(page, "library", "openSwell");
        await page.waitForFunction(() => {
          const share = document.querySelector("[data-swell-share]");
          return share && !share.disabled;
        });
        await page.locator('[data-swell-period="month"]').click();

        const remember = () => page.evaluate(() => {
          const head = document.querySelector(".swell .detail-head");
          const content = document.querySelector(".swell-content");
          window.__swellBefore = {
            head, content, first: content.firstElementChild,
            heading: head.querySelector(".detail-name").textContent,
            headline: head.querySelector(".detail-sub").textContent,
            html: content.innerHTML,
            button: document.querySelector('[data-swell-period="month"]'),
          };
        });
        const assertUnchanged = async () => assert.deepEqual(await page.evaluate(() => {
          const before = window.__swellBefore;
          const head = document.querySelector(".swell .detail-head");
          const content = document.querySelector(".swell-content");
          return {
            head: head === before.head,
            content: content === before.content && content.firstElementChild === before.first,
            text: head.querySelector(".detail-name").textContent === before.heading &&
              head.querySelector(".detail-sub").textContent === before.headline && content.innerHTML === before.html,
            button: document.querySelector('[data-swell-period="month"]') === before.button,
          };
        }), { head: true, content: true, text: true, button: true });

        await remember();
        await page.locator('[data-swell-period="all"]').click();
        await page.waitForFunction(() => typeof window.__releaseSwell === "function");
        await assertUnchanged();
        assert.equal(await page.locator('[data-swell-period="all"]').getAttribute("aria-busy"), "true");
        assert.equal(await page.locator("[data-swell-share]").isDisabled(), true);
        assert.equal(await page.locator("[data-swell-picker]").isDisabled(), true);
        await page.evaluate(() => { const release = window.__releaseSwell; delete window.__releaseSwell; release(); });
        await page.waitForFunction(() => document.querySelector(".swell .detail-name")?.textContent === "All time");
        assert.match(await page.locator(".swell .detail-sub").innerText(), /23 min, 30 streams, 1 artist/);

        await page.locator('[data-swell-period="month"]').click();
        await page.locator("[data-swell-picker]").click();
        await page.locator('[data-swell-step="-1"]').click();
        const january = page.locator(`[data-swell-year="${year}"][data-swell-month="0"]`);
        await january.waitFor({ state: "visible" });
        await remember();
        await january.click();
        await page.waitForFunction(() => typeof window.__releaseSwell === "function");
        await assertUnchanged();
        assert.equal(await page.locator("[data-swell-picker]").isDisabled(), false);
        await page.evaluate(() => { const release = window.__releaseSwell; delete window.__releaseSwell; release(); });
        await page.waitForFunction((year) => document.querySelector(".swell .detail-name")?.textContent.includes(`January ${year}`), year);
        assert.match(await page.locator(".swell .detail-sub").innerText(), /23 min, 30 streams, 1 artist/);
      } finally {
        await context.close();
      }
    });
  }
});

test("Wave Swell picker separates hover from the selected period", async (t) => {
  for (const viewport of [viewports[0], viewports[3], viewports[5]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: viewport.device !== "desktop" });
      try {
        const year = await page.evaluate(() => {
          const previous = new Date().getFullYear() - 1;
          const internals = window.__TAURI_INTERNALS__;
          const invoke = internals.invoke;
          internals.invoke = (command, args, ...rest) => {
            const result = invoke(command, args, ...rest);
            if (command !== "analytics_swell" || args.from !== 0 || args.timeBucket !== "month") return result;
            return result.then((summary) => ({
              ...summary,
              listeningTime: [
                { key: `${previous}-01`, ms: 3_600_000 },
                { key: `${previous}-02`, ms: 7_200_000 },
              ],
            }));
          };
          return previous;
        });

        await invoke(page, "library", "openSwell");
        await page.locator('[data-swell-period="month"]').click();
        if (viewport.device === "desktop") {
          await page.locator("[data-swell-period]").evaluateAll((buttons) => {
            for (const button of buttons) button.style.transition = "none";
          });
          await page.mouse.move(0, 0);
          const month = page.locator('[data-swell-period="month"]');
          const selectedColour = await month.evaluate((button) => getComputedStyle(button).backgroundColor);
          await month.hover();
          assert.equal(await month.evaluate((button) => getComputedStyle(button).backgroundColor), selectedColour);

          const grey = await page.evaluate(() => {
            const sample = document.createElement("span");
            sample.style.background = "var(--raise-strong)";
            document.querySelector(".swell-periods").append(sample);
            const colour = getComputedStyle(sample).backgroundColor;
            sample.remove();
            return colour;
          });
          for (const period of ["year", "all"]) {
            const button = page.locator(`[data-swell-period="${period}"]`);
            await page.mouse.move(0, 0);
            const colour = await button.evaluate((element) => getComputedStyle(element).backgroundColor);
            await button.hover();
            const hovered = await button.evaluate((element) => getComputedStyle(element).backgroundColor);
            assert.notEqual(hovered, colour);
            assert.notEqual(hovered, grey);
          }
        }
        await page.locator("[data-swell-picker]").click();
        const selected = page.locator('.swell-picker-cell[aria-pressed="true"]');
        await selected.waitFor();
        assert.equal(await selected.isDisabled(), true);
        assert.equal(await selected.evaluate((cell) => getComputedStyle(cell).opacity), "1");
        assert.equal(await selected.locator(".swell-picker-selection").textContent(), "Selected");

        const previous = page.locator('[data-swell-step="-1"]');
        if (viewport.device === "desktop") {
          const colour = await previous.evaluate((button) => getComputedStyle(button).backgroundColor);
          await previous.hover();
          assert.notEqual(await previous.evaluate((button) => getComputedStyle(button).backgroundColor), colour);
          assert.equal(await previous.evaluate((button) => getComputedStyle(button).outlineStyle), "none");
        }
        await previous.click();
        const january = page.locator(`[data-swell-year="${year}"][data-swell-month="0"]`);
        assert.equal(await january.locator("small").textContent(), "1 h");
        await january.click();
        await page.locator("[data-swell-picker]").click();
        await selected.waitFor();
        assert.equal(await selected.getAttribute("data-swell-month"), "0");
        assert.deepEqual(await selected.locator("small").allTextContents(), ["Selected"]);
        assert.equal(await selected.locator(".swell-picker-selection").evaluate((label) => label.scrollWidth <= label.clientWidth), true);
        const back = page.locator("[data-swell-now]");
        assert.equal(await back.evaluate((button) => {
          const buttonBounds = button.getBoundingClientRect();
          const panelBounds = button.parentElement.getBoundingClientRect();
          return Math.abs(buttonBounds.left + buttonBounds.width / 2 - panelBounds.left - panelBounds.width / 2) < 1;
        }), true);
        await check(page, ".swell-picker-panel");

        if (viewport.device === "desktop") {
          await back.hover();
          assert.equal(await back.evaluate((button) => getComputedStyle(button).textDecorationLine), "underline");
          assert.equal(await back.evaluate((button) => getComputedStyle(button).backgroundColor), "rgba(0, 0, 0, 0)");

          const february = page.locator(`[data-swell-year="${year}"][data-swell-month="1"]`);
          await page.mouse.move(0, 0);
          const background = await february.evaluate((cell) => getComputedStyle(cell).backgroundColor);
          await february.hover();
          assert.match(await february.evaluate((cell) => getComputedStyle(cell).backgroundImage), /linear-gradient/);
          assert.notEqual(await selected.evaluate((cell) => getComputedStyle(cell).backgroundColor), background);
          assert.equal(await selected.evaluate((cell) => getComputedStyle(cell).backgroundImage), "none");
          await selected.hover();
          assert.match(await selected.evaluate((cell) => getComputedStyle(cell).backgroundImage), /linear-gradient/);
          assert.equal(await selected.locator(".swell-picker-selection").textContent(), "Selected");

          await selected.focus();
          await page.keyboard.press("Tab");
          assert.equal(await february.evaluate((button) =>
            button.matches(":focus-visible") && getComputedStyle(button).outlineStyle === "solid"), true);
        }

        await page.locator('[data-swell-period="year"]').click();
        await page.locator("[data-swell-picker]").click();
        assert.equal(await selected.getAttribute("data-swell-year"), String(year));
        assert.deepEqual(await selected.locator("small").allTextContents(), ["Selected"]);
      } finally {
        await context.close();
      }
    });
  }
});

async function selectShareText(page, menu, viewport) {
  const nativeShare = viewport.device === "android" && !viewport.legacyCopy;
  if (nativeShare) {
    await page.evaluate(() => {
      const internals = window.__TAURI_INTERNALS__;
      const invoke = internals.invoke;
      internals.invoke = (command, args, ...rest) => {
        if (command === "share_text") {
          window.__sharedText = args.text;
          return Promise.resolve();
        }
        return invoke(command, args, ...rest);
      };
    });
  }
  await menu.getByRole("menuitem", { name: viewport.legacyCopy ? /^Copy text/ : /^Plain text/ }).click();
  if (nativeShare) {
    await page.waitForFunction(() => window.__sharedText?.length > 0);
  } else {
    await page.locator("#status").waitFor({ state: "visible" });
    assert.match(await page.locator("#status").innerText(), /copied to the clipboard/);
  }
}

test("Wave Swell sharing fits on desktop and phones", async (t) => {
  for (const viewport of [viewports[0], viewports[2], viewports[3], legacyAndroid, viewports[4], viewports[5]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: viewport.device !== "desktop", timeout: 20000 });
      try {
        await page.locator("#library-open").click();
        await page.locator('#library-rows [data-collection="swell"]').click();
        await page.locator('[data-swell-period="month"]').click();
        const share = page.locator("[data-swell-share]");
        await share.waitFor({ state: "visible" });
        await page.waitForFunction(() => !document.querySelector("[data-swell-share]")?.disabled);
        assert.equal((await share.innerText()).trim(), "");
        assert.equal(await share.locator("svg").count(), 1);
        assert.equal(await share.locator("svg").getAttribute("viewBox"), "0 0 1024 1024");
        assert.equal(await share.locator("svg").getAttribute("fill"), "currentColor");
        assert.equal(await share.evaluate((button) => button.previousElementSibling?.dataset.swellPeriod), "all");
        if (viewport.device !== "desktop") {
          const sizes = await page.locator(".swell-periods").evaluate((row) => {
            const share = row.querySelector("[data-swell-share]");
            const periods = [...row.querySelectorAll("[data-swell-period]")];
            const bounds = (element) => {
              const rect = element.getBoundingClientRect();
              return { width: rect.width, height: rect.height, centre: rect.top + rect.height / 2 };
            };
            const shareBounds = bounds(share);
            const icon = bounds(share.querySelector("svg"));
            const before = periods.map(bounds);
            share.hidden = true;
            const withoutShare = periods.map(bounds);
            share.hidden = false;
            return { share: shareBounds, icon, before, withoutShare };
          });
          assert.equal(sizes.share.width, sizes.share.height);
          assert.equal(sizes.icon.width, 16);
          assert.equal(sizes.icon.height, 16);
          assert.equal(sizes.before.length, 3);
          for (const [index, period] of sizes.before.entries()) {
            assert.ok(Math.abs(period.height - sizes.share.height) < 0.1, JSON.stringify(sizes));
            assert.equal(period.height, sizes.withoutShare[index].height);
            assert.ok(Math.abs(period.centre - sizes.share.centre) < 1, JSON.stringify(sizes));
          }
        }
        await share.click();
        const menu = page.locator(".menu:visible");
        assert.equal(await menu.getByRole("menuitem").count(), viewport.legacyCopy ? 4 : 3);
        assert.match(await menu.innerText(), /Listening history for the selected period, without audio/);
        const bounds = await menu.boundingBox();
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width + 1);
        assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= viewport.height + 1);
        await selectShareText(page, menu, viewport);

        if (viewport.device === "android") {
          await page.evaluate(() => {
            const internals = window.__TAURI_INTERNALS__;
            const invoke = internals.invoke;
            internals.invoke = (command, args, ...rest) => {
              if (command === "copy_swell_image") {
                window.__swellImage = args.data;
                return Promise.resolve();
              }
              return invoke(command, args, ...rest);
            };
          });
          await share.click();
          await page.locator(".menu:visible").getByRole("menuitem", { name: /^Image/ }).click();
          await page.waitForFunction(() => window.__swellImage?.startsWith("data:image/png;base64,"));
          const dimensions = await page.evaluate(async () => {
            const image = new Image();
            image.src = window.__swellImage;
            await image.decode();
            return [image.naturalWidth, image.naturalHeight];
          });
          assert.deepEqual(dimensions, [1080, 1920]);
        }
      } finally {
        await context.close();
      }
    });
  }
});

test("context sharing opens beside its menu on hover and click", async (t) => {
  await t.test("desktop", async () => {
    const { context, page } = await openApp(viewports[0]);
    try {
      const openSong = async (x) => page.evaluate(async (x) => {
        const { getState } = await import("/src/lib/state.ts");
        const { openTrackMenu } = await import("/src/ui/library.ts");
        openTrackMenu(document.querySelector("#like"), null, [getState().tracks[0].id], { x, y: 150 });
      }, x);
      await openSong(150);
      let main = page.locator(".menu:not(.menu-submenu):visible");
      let share = main.getByRole("menuitem", { name: "Share" });
      await share.hover();
      let submenu = page.locator(".menu-submenu:visible");
      await submenu.waitFor();
      assert.equal(await share.getAttribute("aria-expanded"), "true");
      assert.ok((await submenu.boundingBox()).x >= (await main.boundingBox()).x + (await main.boundingBox()).width - 2);
      assert.equal(await submenu.getByRole("menuitem", { name: /^Song details/ }).count(), 1);
      await page.evaluate(() => { window.__shareSubmenu = document.querySelector(".menu-submenu"); });
      await share.click();
      assert.equal(await page.evaluate(() => window.__shareSubmenu === document.querySelector(".menu-submenu")), true);
      await submenu.getByRole("menuitem", { name: /^Song details/ }).click();
      assert.equal(await page.locator(".menu:visible").count(), 0);

      await page.mouse.move(0, 0);
      await openSong(1100);
      main = page.locator(".menu:not(.menu-submenu):visible");
      share = main.getByRole("menuitem", { name: "Share" });
      await share.evaluate((button) => button.click());
      submenu = page.locator(".menu-submenu:visible");
      await submenu.waitFor();
      const parentBounds = await main.boundingBox();
      const childBounds = await submenu.boundingBox();
      assert.ok(childBounds.x >= 0 && childBounds.x + childBounds.width <= viewports[0].width);
      assert.ok(childBounds.x + childBounds.width <= parentBounds.x + 2);
      await page.keyboard.press("Escape");
      assert.equal(await submenu.count(), 0);
      assert.equal(await main.count(), 1);
      await page.keyboard.press("Escape");
      assert.equal(await main.count(), 0);

      await openSong(150);
      main = page.locator(".menu:not(.menu-submenu):visible");
      const labels = await main.getByRole("menuitem").allTextContents();
      const index = labels.findIndex((label) => label.trim() === "Share");
      for (let step = 0; step <= index; step += 1) await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowRight");
      assert.equal(await page.locator(".menu-submenu .menu-item:focus").count(), 1);
      await page.keyboard.press("Enter");
      assert.equal(await page.locator(".menu:visible").count(), 0);

      await page.setViewportSize({ width: 720, height: 360 });
      await page.mouse.move(0, 0);
      await openSong(260);
      main = page.locator(".menu:not(.menu-submenu):visible");
      await main.getByRole("menuitem", { name: "Share" }).hover();
      submenu = page.locator(".menu-submenu:visible");
      const compactParent = await main.boundingBox();
      const compactChild = await submenu.boundingBox();
      assert.ok(compactChild.x >= 0 && compactChild.x + compactChild.width <= 720);
      assert.ok(compactChild.y >= 0 && compactChild.y + compactChild.height <= 360);
      assert.ok(compactChild.x + compactChild.width <= compactParent.x + 2 ||
        compactChild.x >= compactParent.x + compactParent.width - 2);
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: viewports[0].width, height: viewports[0].height });

      await page.locator("#library-open").click();
      await page.locator('#library-rows [data-collection="all"]').click({ button: "right" });
      main = page.locator(".menu:not(.menu-submenu):visible");
      await main.getByRole("menuitem", { name: "Share" }).hover();
      submenu = page.locator(".menu-submenu:visible");
      assert.equal(await submenu.getByRole("menuitem", { name: /^Plain text/ }).count(), 1);
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await page.locator('#library-rows [data-collection="swell"]').click({ button: "right" });
      main = page.locator(".menu:not(.menu-submenu):visible");
      await main.getByRole("menuitem", { name: "Share" }).hover();
      submenu = page.locator(".menu-submenu:visible");
      assert.deepEqual(await submenu.getByRole("menuitem").allTextContents(), ["This month", "This year", "All time"]);
    } finally {
      await context.close();
    }
  });

  await t.test("phone", async () => {
    const { context, page } = await openApp({ ...viewports[3], hasTouch: true });
    try {
      await page.evaluate(async () => {
        const { getState } = await import("/src/lib/state.ts");
        const { openTrackMenu } = await import("/src/ui/library.ts");
        openTrackMenu(document.querySelector("#like"), null, [getState().tracks[0].id], { x: 20, y: 20 });
      });
      await page.locator(".menu.is-phone-sheet:visible").getByRole("menuitem", { name: "Share" }).click();
      const menu = page.locator(".menu.is-phone-sheet:visible");
      assert.equal(await menu.getByRole("menuitem", { name: /^Song details/ }).count(), 1);
      assert.equal(await page.locator(".menu-submenu").count(), 0);
    } finally {
      await context.close();
    }
  });
});

test("collection sharing fits and confirms copying on desktop and phones", async (t) => {
  for (const viewport of [viewports[0], viewports[3], legacyAndroid, viewports[5]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: viewport.device !== "desktop", timeout: 20000 });
      try {
        await page.locator("#library-open").click();
        await page.locator('#library-rows [data-collection="all"]').click();
        const share = page.locator('[data-share="all"]');
        assert.equal((await share.innerText()).trim(), "");
        assert.match(await share.getAttribute("aria-label"), /^Share /);
        assert.equal(await share.locator("svg").count(), 1);
        assert.equal(await share.locator("svg").getAttribute("viewBox"), "0 0 1024 1024");
        assert.equal(await share.locator("svg").getAttribute("fill"), "currentColor");
        await share.click();
        const menu = page.locator(".menu:visible");
        assert.equal(await menu.getByRole("menuitem").count(), viewport.legacyCopy ? 3 : 2);
        assert.match(await menu.innerText(), /edited audio/);
        const bounds = await menu.boundingBox();
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width + 1);
        assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= viewport.height + 1);
        await selectShareText(page, menu, viewport);
        if (viewport.device !== "android" || viewport.legacyCopy) {
          assert.equal(await page.locator("#status").evaluate((element) => {
            const rect = element.getBoundingClientRect();
            return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
          }), true);
        }
        await invoke(page, "library", "openLibraryCollection", "pl-focus");
        const playlistIcon = page.locator('[data-share="pl-focus"] svg');
        assert.equal(await playlistIcon.getAttribute("viewBox"), "0 0 1024 1024");
        assert.equal(await playlistIcon.getAttribute("fill"), "currentColor");
      } finally {
        await context.close();
      }
    });
  }
});

test("audiobook bookmarks can be saved, opened and edited without losing the browser state", async (t) => {
  for (const viewport of [viewports[0], { ...viewports[3], hasTouch: true }]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        const trackId = await page.evaluate(async () => {
          const { currentTrack, getState, player } = await import("/src/lib/state.ts");
          getState().settings.audiobookMatchMode = "any";
          getState().settings.audiobookIdentifyByGenre = true;
          const track = currentTrack();
          track.genre = "Audiobook";
          const snapshot = player.snapshot();
          player.setQueue(snapshot.sourceId, snapshot.sourceName, [...snapshot.order], track.id, false);
          player.seek(30000);
          return track.id;
        });
        assert.equal(await page.locator("#like").getAttribute("aria-label"), "Add bookmark");
        await page.locator("#like").click();
        assert.equal(await page.locator("#bookmark-name").inputValue(), "Bookmark 1");
        assert.equal(await page.locator("#bookmark-time").inputValue(), "0:30");
        await page.locator("#bookmark-time").fill("1:60");
        await page.locator("#bookmark-save").click();
        assert.match(await page.locator("#bookmark-error").textContent(), /Enter a time/);
        await page.locator("#bookmark-time").fill("1:05");
        assert.equal(await page.locator("#bookmark-editor").evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth + 1), true);
        await page.locator("#bookmark-save").click();
        await page.locator("#bookmark-editor").waitFor({ state: "hidden" });

        await page.evaluate(async (id) => {
          const { getState, saveBookmark } = await import("/src/lib/state.ts");
          const tracks = getState().tracks.slice(0, 25);
          for (const track of tracks) {
            await saveBookmark(track.id, { id: `other-${track.id}`, name: "Saved", positionMs: 1000 });
          }
          for (let index = 2; index <= 20; index += 1) {
            await saveBookmark(id, { id: `saved-${index}`, name: `Bookmark ${index}`, positionMs: index * 1000 });
          }
        }, trackId);
        await page.locator("#like").click();
        assert.equal(await page.locator("#bookmark-name").inputValue(), "Bookmark 21");
        await page.locator("#bookmark-manage").click();
        await page.locator("#bookmark-editor").waitFor({ state: "hidden" });
        assert.equal(await page.locator(`#bookmark-categories [data-book="${trackId}"]`).getAttribute("aria-current"), "page");
        assert.equal(await page.locator("#bookmark-body").isVisible(), true);
        assert.equal(await page.locator("#bookmark-body").evaluate((body) => body.scrollWidth <= body.clientWidth + 1), true);
        const actionGap = await page.locator("#bookmark-body").evaluate((body) => {
          const actions = body.querySelector(".settings-actions");
          return actions.getBoundingClientRect().top - actions.previousElementSibling.getBoundingClientRect().bottom;
        });
        assert.ok(actionGap >= 8, `Bookmark action gap is ${actionGap}px`);

        const edit = page.locator("#bookmark-body [data-bookmark-edit]").nth(8);
        await edit.scrollIntoViewIfNeeded();
        const before = await page.locator("#bookmark-body").evaluate((body) => body.scrollTop);
        const listBefore = await page.locator("#bookmark-categories").evaluate((list) => list.scrollTop);
        await edit.click();
        assert.equal(await page.locator("#bookmark-editor-title").textContent(), "Edit bookmark");
        await page.locator("#bookmark-name").fill("Edited place");
        await page.locator("#bookmark-time").fill("1:10");
        await page.locator("#bookmark-save").click();
        await page.locator("#bookmark-editor").waitFor({ state: "hidden" });
        assert.equal(await page.locator("#bookmark-body").evaluate((body) => body.scrollTop), before);
        assert.equal(await page.locator("#bookmark-categories").evaluate((list) => list.scrollTop), listBefore);
        assert.equal(await page.locator(`#bookmark-categories [data-book="${trackId}"]`).getAttribute("aria-current"), "page");
        assert.equal(await page.locator("#bookmark-body").getByText("Edited place").count(), 1);

        if (viewport.device !== "desktop") {
          await page.locator("#bookmark-back").click();
          assert.equal(await page.locator("#bookmark-categories").isVisible(), true);
        }
        await page.locator("#bookmark-close").click();
        await page.locator("#bookmark-dialog").waitFor({ state: "hidden" });
      } finally {
        await context.close();
      }
    });
  }
});

test("audiobook bookmark settings and song menu open the selected book", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    const { trackId, emptyId } = await page.evaluate(async () => {
      const { getState, saveBookmark, player } = await import("/src/lib/state.ts");
      getState().settings.audiobookMatchMode = "any";
      getState().settings.audiobookIdentifyByGenre = true;
      const tracks = getState().tracks.filter((track) => track.id !== player.currentId).slice(0, 31);
      for (const track of tracks) {
        track.genre = "Audiobook";
      }
      for (const track of tracks.slice(0, 30)) {
        await saveBookmark(track.id, { id: `bookmark-${track.id}`, name: "Saved place", positionMs: 15000 });
      }
      getState().settings.audiobookChaptersEnabled = false;
      return { trackId: tracks[15].id, emptyId: tracks[30].id };
    });

    await page.locator("#settings-open").click();
    await page.locator('[data-category="audiobooks"]').click();
    const sections = await page.locator("#settings-body .settings-section > h3").allTextContents();
    const identify = sections.indexOf("Identify audiobooks");
    assert.ok(identify >= 0);
    assert.deepEqual(sections.slice(identify, identify + 3), ["Identify audiobooks", "Bookmarks", "Audiobooks"]);
    await page.locator('[data-command="open-bookmarks"]').click();
    await page.locator("#bookmark-dialog").waitFor({ state: "visible" });
    assert.equal(await page.locator("#bookmark-categories [data-book]").count(), 30);
    await page.locator("#bookmark-close").click();
    await page.locator("#bookmark-dialog").waitFor({ state: "hidden" });

    await page.evaluate(async (id) => {
      const { openTrackMenu } = await import("/src/ui/library.ts");
      openTrackMenu(document.querySelector("#like"), null, [id], { x: 120, y: 120 });
    }, trackId);
    await page.getByRole("menuitem", { name: "Manage bookmarks" }).click();
    const selected = page.locator(`#bookmark-categories [data-book="${trackId}"]`);
    assert.equal(await selected.getAttribute("aria-current"), "page");
    const centred = await selected.evaluate((row) => {
      const list = row.parentElement.getBoundingClientRect();
      const item = row.getBoundingClientRect();
      return Math.abs((list.top + list.bottom - item.top - item.bottom) / 2);
    });
    assert.ok(centred < 2, `Selected audiobook is ${centred}px from the list centre`);
    await selected.locator(".mosaic.composed").waitFor();

    await page.locator("#bookmark-body [data-bookmark-delete]").click();
    await page.locator("#confirm-accept").click();
    await page.locator("#confirm-dialog").waitFor({ state: "hidden" });
    await page.waitForFunction(async (id) => !(await import("/src/lib/state.ts")).getState().bookmarks[id], trackId);
    assert.equal(await page.locator("#bookmark-body").getByText("No bookmarks for this audiobook yet.").count(), 1);
    await page.locator("#bookmark-body [data-bookmark-add]").click();
    await page.locator("#bookmark-time").fill("0:30");
    await page.locator("#bookmark-save").click();
    await page.locator("#bookmark-editor").waitFor({ state: "hidden" });
    await page.locator("#bookmark-body [data-bookmark-play]").click();
    await page.waitForFunction(async (id) => {
      const { player } = await import("/src/lib/state.ts");
      return player.currentId === id && player.positionMs >= 30000;
    }, trackId);
    await page.locator("#bookmark-dialog").waitFor({ state: "hidden" });
    await page.evaluate(async (id) => {
      const { openTrackMenu } = await import("/src/ui/library.ts");
      openTrackMenu(document.querySelector("#like"), null, [id], { x: 120, y: 120 });
    }, emptyId);
    await page.getByRole("menuitem", { name: "Manage bookmarks" }).click();
    assert.equal(await page.locator(`#bookmark-categories [data-book="${emptyId}"]`).getAttribute("aria-current"), "page");
    assert.equal(await page.locator("#bookmark-body").getByText("No bookmarks for this audiobook yet.").count(), 1);
  } finally {
    await context.close();
  }
});

let server;
let browser;
let baseUrl;

before(async () => {
  server = await createServer({
    configFile: false,
    root,
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
  });
  await server.listen();
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({
    executablePath: process.env.WAVE_TEST_BROWSER || undefined,
    headless: true,
  });
});

after(async () => {
  await browser?.close();
  await server?.close();
});

async function openApp(viewport, appBrowser = browser) {
  const context = await appBrowser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: viewport.deviceScaleFactor ?? 1,
    hasTouch: viewport.hasTouch ?? false,
    reducedMotion: viewport.reducedMotion ?? "reduce",
    userAgent: viewport.userAgent ?? (viewport.device === "android"
      ? "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Mobile Safari/537.36"
      : undefined),
  });
  const page = await context.newPage();
  page.setDefaultTimeout(viewport.timeout ?? 5000);
  await page.addInitScript((logPath) => {
    let internals;
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      get: () => internals,
      set(value) {
        const invoke = value.invoke;
        value.invoke = (command, ...args) =>
          command === "import_log_path" ? Promise.resolve(logPath) : invoke(command, ...args);
        internals = value;
      },
    });
  }, logPaths[0]);
  await page.goto(`${baseUrl}/dev/phone/app.html?device=${viewport.device}`);
  await page.waitForFunction(async () => {
    const { getState } = await import("/src/lib/state.ts");
    return getState().ready && !document.documentElement.classList.contains("is-starting");
  });
  await page.locator(".startup").waitFor({ state: "hidden" });
  return { context, page };
}

test("compact desktop buttons match in size without changing the phone layout", async (t) => {
  for (const viewport of [viewports[0], { ...viewports[0], name: "desktop touch", hasTouch: true }, viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const phone = viewport.device !== "desktop";
      const { context, page } = await openApp({ ...viewport, hasTouch: viewport.hasTouch ?? phone });
      try {
        const profile = page.locator("#profile-open");
        const background = () => profile.evaluate((button) => {
          button.getAnimations().forEach((animation) => animation.finish());
          return getComputedStyle(button).backgroundColor;
        });
        if (phone) {
          assert.equal(await background(), "rgba(0, 0, 0, 0)");
          assert.equal(await profile.locator(".profile-avatar").evaluate((avatar) =>
            getComputedStyle(avatar).width), "44px");
        } else {
          assert.notEqual(await background(), "rgba(0, 0, 0, 0)");
          assert.ok(Math.abs(await profile.locator(".profile-avatar").evaluate((avatar) =>
            avatar.getBoundingClientRect().width) - 21.6) < 0.1);
          for (const width of [720, 320]) {
            await page.setViewportSize({ width, height: 800 });
            assert.equal(await background(), "rgba(0, 0, 0, 0)");
            const sizes = await page.locator(".topbar .pill").evaluateAll((buttons) => buttons.map((button) => {
              const bounds = button.getBoundingClientRect();
              const icon = button.querySelector(".profile-avatar, .btn-icon").getBoundingClientRect();
              const centreX = bounds.x + bounds.width / 2;
              const centreY = bounds.y + bounds.height / 2;
              return {
                id: button.id,
                width: bounds.width,
                height: bounds.height,
                iconX: icon.x + icon.width / 2,
                iconY: icon.y + icon.height / 2,
                centreX,
                centreY,
                clickable: button.contains(document.elementFromPoint(centreX, centreY)),
              };
            }));
            assert.equal(sizes.length, 5);
            for (const size of sizes) {
              assert.equal(size.width, 32, `${size.id} width`);
              assert.equal(size.height, 32, `${size.id} height`);
              assert.ok(Math.abs(size.iconX - size.centreX) < 0.1, `${size.id} icon is centred horizontally`);
              assert.ok(Math.abs(size.iconY - size.centreY) < 0.1, `${size.id} icon is centred vertically`);
              assert.equal(size.clickable, true, `${size.id} is clickable`);
            }
            const avatar = await profile.locator(".profile-avatar").evaluate((element) => ({
              width: element.getBoundingClientRect().width,
              height: element.getBoundingClientRect().height,
              fontSize: getComputedStyle(element).fontSize,
            }));
            assert.equal(avatar.width, 32);
            assert.equal(avatar.height, 32);
            assert.equal(avatar.fontSize, "13px");
          }
          await profile.hover();
          assert.equal(await background(), "rgba(0, 0, 0, 0)");
          await page.mouse.move(0, 0);
          await page.setViewportSize({ width: 1200, height: 800 });
          assert.notEqual(await background(), "rgba(0, 0, 0, 0)");
        }
      } finally {
        await context.close();
      }
    });
  }
});

test("shortcut settings retain assignments and work on desktop and narrow touch layouts", async (t) => {
  for (const viewport of [viewports[0], { ...viewports[5], hasTouch: true }]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        await page.evaluate(async () => {
          const { updateSettings, captureWindowSlot } = await import("/src/lib/state.ts");
          await updateSettings({ shortcutSlots: ["play-pause", "play-pause", "snap-window"] });
          await captureWindowSlot(2);
          const internals = window.__TAURI_INTERNALS__;
          const invoke = internals.invoke;
          window.__slotCaptures = 0;
          internals.invoke = (command, ...args) => {
            if (command === "save_window_slot") window.__slotCaptures += 1;
            return invoke(command, ...args);
          };
        });
        await page.locator("#settings-open").click();
        await page.locator('[data-category="action-slots"]').click();
        const slots = page.locator('[data-settings-page="action-slots"]');
        assert.equal(await slots.locator(".slot-row").count(), 9);
        assert.match(await slots.locator(".slot-intro").innerText(), /3 of 9 assigned/);
        assert.match(await slots.locator(".slot-row").nth(0).innerText(), /Also on Ctrl\+Shift\+2/);
        assert.match(await slots.locator(".slot-row").nth(2).innerText(), /Snaps to .+ at/);
        assert.equal(await page.locator("#settings-body").evaluate((body) => body.scrollWidth <= body.clientWidth + 1), true);
        assert.equal(await page.evaluate(() => {
          document.documentElement.style.setProperty("--accent", "rgb(21, 120, 80)");
          return getComputedStyle(document.querySelector(".slot-row.is-set .slot-key")).backgroundColor;
        }), "rgb(21, 120, 80)");

        const trigger = slots.locator('[data-slot-open="0"]');
        await trigger.focus();
        await page.keyboard.press("Tab");
        await page.evaluate(async () => (await import("/src/lib/state.ts")).setNotice("Refresh while navigating"));
        await page.waitForFunction(() => document.activeElement?.matches('[data-slot-clear="0"]'));
        await page.keyboard.press("Shift+Tab");
        await page.waitForFunction(() => {
          const button = document.querySelector('[data-slot-open="0"]');
          return button === document.activeElement && getComputedStyle(button).outlineStyle !== "none";
        });
        await page.keyboard.press("Enter");
        assert.equal(await trigger.getAttribute("aria-expanded"), "true");
        assert.ok(await page.locator(".slot-selector .selector-group").count() > 0);
        assert.equal(await page.locator('.slot-selector [role="group"][aria-label="Playback"]').count(), 1);
        await check(page, "#settings-dialog .slot-selector");
        assert.equal(await page.locator(".slot-selector").evaluate((picker) => getComputedStyle(picker).transitionProperty), "none");
        await page.keyboard.press("ArrowDown");
        assert.ok(await trigger.getAttribute("aria-activedescendant"));
        await page.keyboard.press("End");
        assert.equal(await page.locator(".slot-selector").evaluate((picker) => {
          const option = picker.querySelector(".is-highlighted").getBoundingClientRect();
          const bounds = picker.getBoundingClientRect();
          return option.top >= bounds.top && option.bottom <= bounds.bottom;
        }), true);
        await page.keyboard.press("Escape");
        assert.equal(await trigger.getAttribute("aria-expanded"), "false");
        assert.equal(await trigger.evaluate((button) => button === document.activeElement), true);

        await slots.locator('[data-slot-capture="2"]').click();
        await page.waitForFunction(() => window.__slotCaptures === 1);
        const frame = await page.evaluate(async () => (await import("/src/lib/state.ts")).getState().windowSlots[2]);
        await slots.locator("[data-slot-clear-all]").click();
        assert.match(await slots.locator(".slot-intro").innerText(), /0 of 9 assigned/);
        await page.waitForFunction(async () => (await import("/src/lib/mock/commands.ts")).snapshot().settings.shortcutSlots.every((slot) => !slot));
        await slots.locator("[data-slot-undo]").click();
        await page.waitForFunction(async () => (await import("/src/lib/mock/commands.ts")).snapshot().settings.shortcutSlots[2] === "snap-window");
        assert.match(await slots.locator(".slot-intro").innerText(), /3 of 9 assigned/);
        assert.deepEqual(await page.evaluate(async () => (await import("/src/lib/state.ts")).getState().windowSlots[2]), frame);
        await slots.locator('[data-slot-clear="0"]').click();
        assert.match(await slots.locator(".slot-intro").innerText(), /2 of 9 assigned/);
        assert.equal(await slots.locator('[data-slot-open="0"]').evaluate((button) => button === document.activeElement), true);

        if (viewport.device !== "desktop") await page.locator("#settings-back").click();
        await page.locator('[data-category="shortcuts"]').click();
        const shortcuts = page.locator('[data-settings-page="shortcuts"]');
        const search = shortcuts.locator("[data-shortcut-search]");
        assert.equal(await page.locator("#settings-body").evaluate((body) => body.scrollWidth <= body.clientWidth + 1), true);
        await search.fill("scroll");
        await shortcuts.locator('[data-shortcut-filter="mouse"]').click();
        assert.match(await shortcuts.locator(".shortcut-results").innerText(), /Zoom the timeline/);
        await search.fill("nothing matches this");
        assert.match(await shortcuts.locator(".shortcut-results").innerText(), /No shortcuts match/);
        await page.evaluate(async () => (await import("/src/lib/state.ts")).setNotice("Refresh while searching"));
        assert.equal(await search.inputValue(), "nothing matches this");
        assert.equal(await search.evaluate((input) => input === document.activeElement), true);
        await page.keyboard.press("Escape");
        assert.equal(await search.inputValue(), "");
        assert.equal(await page.locator("#settings-dialog").isVisible(), true);
        await page.keyboard.press("Escape");
        if (viewport.device !== "desktop") {
          assert.equal(await page.locator("#settings-categories").isVisible(), true);
          await page.keyboard.press("Escape");
        }
        await page.locator("#settings-dialog").waitFor({ state: "hidden" });
      } finally {
        await context.close();
      }
    });
  }
});

test("dock progress moves smoothly and stays aligned in normal and mini player views", async (t) => {
  for (const mini of [false, true]) {
    await t.test(mini ? "mini player" : "normal player", async () => {
      const { context, page } = await openApp({ ...viewports[0], deviceScaleFactor: 1.25 });
      try {
        if (mini) {
          await page.setViewportSize({ width: 340, height: 92 });
          await page.evaluate(async () => (await import("/src/lib/state.ts")).toggleMiniPlayer());
          await page.locator("html.is-mini-player #dock").waitFor();
        }
        const dock = await page.locator("#dock").boundingBox();
        assert.ok(dock);
        const y = dock.y + 8;
        await page.mouse.move(dock.x + dock.width / 2, y);
        await page.mouse.down();
        assert.equal(await page.locator("#dock").evaluate((element) => element.classList.contains("is-scrubbing")), true);
        let previousPosition;
        for (const fraction of [0, 0.137, 0.371, 0.372, 0.812, 1, 0.25]) {
          await page.mouse.move(dock.x + dock.width * fraction, y);
          const geometry = await page.locator("#dock").evaluate((element) => {
            const fill = element.querySelector(".dock-fill");
            const edge = element.querySelector(".dock-edge");
            const transform = new DOMMatrixReadOnly(getComputedStyle(fill).transform);
            return {
              fill: fill.getBoundingClientRect().right,
              width: fill.getBoundingClientRect().width,
              start: element.getBoundingClientRect().left + element.clientLeft,
              containerWidth: element.clientWidth,
              edge: edge.getBoundingClientRect().right,
              markerInFill: edge.parentElement === fill,
              scaleX: transform.a,
              scaleY: transform.d,
              willChange: getComputedStyle(fill).willChange,
            };
          });
          assert.ok(Math.abs(geometry.fill - geometry.edge) < 0.1, JSON.stringify(geometry));
          assert.ok(Math.abs(geometry.fill - geometry.start - geometry.containerWidth * fraction) < 1, JSON.stringify(geometry));
          assert.ok(Math.abs(geometry.width - geometry.containerWidth) < 1, JSON.stringify(geometry));
          assert.equal(geometry.markerInFill, true);
          assert.equal(geometry.scaleX, 1);
          assert.equal(geometry.scaleY, 1);
          assert.equal(geometry.willChange, "transform");
          if (fraction === 0.372) {
            assert.ok(geometry.fill - previousPosition > 0.1 && geometry.fill - previousPosition < 1, JSON.stringify(geometry));
          }
          previousPosition = geometry.fill;
        }
        await page.mouse.up();
        await page.locator("#play").click();
        await page.waitForFunction(async () => {
          const { player } = await import("/src/lib/state.ts");
          return player.snapshot().playing && player.snapshot().durationMs > 0 &&
            !document.documentElement.classList.contains("is-theming");
        });
        const positions = await page.evaluate(async () => {
          const { player } = await import("/src/lib/state.ts");
          return new Promise((resolve, reject) => {
            const values = [];
            const timer = window.setTimeout(() => {
              stop();
              reject(new Error("Playback progress did not advance"));
            }, 3000);
            const stop = player.onProgress(() => {
              const fill = document.querySelector(".dock-fill");
              values.push(new DOMMatrixReadOnly(getComputedStyle(fill).transform).m41);
              if (values.length === 24) {
                window.clearTimeout(timer);
                stop();
                resolve(values);
              }
            });
          });
        });
        const movement = positions.slice(1).map((position, index) => position - positions[index]);
        assert.ok(movement.filter((distance) => distance > 0 && distance < 1).length > 10, JSON.stringify(positions));
      } finally {
        await context.close();
      }
    });
  }
});

test("mini player liked corner follows the saved state and track colour", async () => {
  const { context, page } = await openApp({ ...viewports[0], reducedMotion: "no-preference" });
  try {
    await page.evaluate(async () => {
      const { updateSettings } = await import("/src/lib/state.ts");
      await updateSettings({ reduceMotion: "off" });
    });
    await page.setViewportSize({ width: 340, height: 92 });
    await page.evaluate(async () => (await import("/src/lib/state.ts")).toggleMiniPlayer());
    await page.locator("html.is-mini-player #dock").waitFor();
    await page.locator("#dock:not(.is-syncing-mini-like)").waitFor();

    const current = await page.evaluate(async () => {
      const { colourFor, currentTrack, getState } = await import("/src/lib/state.ts");
      const track = currentTrack();
      return track
        ? { id: track.id, liked: getState().likes.has(track.id), colour: colourFor(track) }
        : null;
    });
    assert.ok(current);
    assert.equal(await page.locator("#dock").evaluate((dock) => dock.classList.contains("is-mini-liked")), current.liked);
    assert.equal(await page.locator("#dock").evaluate((dock) => dock.style.getPropertyValue("--mini-liked-colour")), current.colour);

    await page.evaluate(() => {
      window.__miniLikeTransitionRuns = 0;
      document.querySelector(".mini-liked-corner").addEventListener("transitionrun", (event) => {
        if (event.propertyName === "transform") window.__miniLikeTransitionRuns += 1;
      });
    });

    const toggleLike = async (liked) => {
      await page.evaluate(async ({ id }) => {
        const { toggleLikeTrack } = await import("/src/lib/state.ts");
        await toggleLikeTrack(id);
      }, current);
      await page.waitForFunction(async ({ id, liked }) => {
        const { getState } = await import("/src/lib/state.ts");
        return getState().likes.has(id) === liked &&
          document.querySelector("#dock").classList.contains("is-mini-liked") === liked;
      }, { id: current.id, liked });
    };

    await toggleLike(!current.liked);
    await page.waitForFunction(() => window.__miniLikeTransitionRuns >= 1);
    await toggleLike(current.liked);
    await page.waitForFunction(() => window.__miniLikeTransitionRuns >= 2);
  } finally {
    await context.close();
  }
});

test("phone theme choices update while saving without interrupting the dialog animation", async (t) => {
  for (const viewport of [viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: true, reducedMotion: "no-preference" });
      try {
        await page.evaluate(() => {
          const internals = window.__TAURI_INTERNALS__;
          const invoke = internals.invoke;
          internals.invoke = (command, ...args) => {
            if (command === "patch_settings" && args[0].patch.theme) {
              return new Promise((resolve) => {
                window.releaseThemeWrite = () => {
                  const saving = invoke(command, ...args);
                  resolve(saving);
                  return saving;
                };
              });
            }
            return invoke(command, ...args);
          };
          const start = document.startViewTransition?.bind(document);
          window.themeSweeps = 0;
          if (start) {
            document.startViewTransition = (...args) => {
              window.themeSweeps += 1;
              return start(...args);
            };
          }
        });

        await invoke(page, "modal-theme", "openTheme");
        await page.locator("#picker-hex").fill("#543210");
        await page.locator("#picker-apply").click();
        await page.waitForFunction(() => typeof window.releaseThemeWrite === "function");
        assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--accent")), "#543210");
        assert.equal(await page.evaluate(() => window.themeSweeps), 0);
        assert.equal(await page.locator("#theme-dialog").evaluate((dialog) =>
          getComputedStyle(dialog).transitionDuration), "0.22s, 0.2s");
        await page.locator("#theme-dialog").waitFor({ state: "hidden" });
        await page.evaluate(() => window.releaseThemeWrite());
        const saved = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("get_state"));
        assert.equal(saved.settings.theme, "#543210");
      } finally {
        await context.close();
      }
    });
  }
});

test("phone notices dismiss on an upward swipe while long messages can scroll", async (t) => {
  for (const viewport of [viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: true });
      const session = await context.newCDPSession(page);
      const swipe = async (selector) => {
        const box = await page.locator(selector).boundingBox();
        assert.ok(box);
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
        await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - 70 }] });
        await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      };

      try {
        await page.evaluate(async () => (await import("/src/lib/state.ts")).setNotice("A short notice"));
        await page.locator("#status").waitFor();
        await swipe("#status");
        assert.equal(await page.locator("#status").isHidden(), true);
        assert.equal(await page.evaluate(async () => (await import("/src/lib/state.ts")).getState().notice), null);

        await page.evaluate(async () => (await import("/src/lib/state.ts")).setNotice("A long notice. ".repeat(100)));
        await page.locator("#status").waitFor();
        await swipe("#status");
        assert.equal(await page.locator("#status").isVisible(), true);
        assert.ok(await page.locator("#status").evaluate((element) => element.scrollTop) > 0);
        await page.locator("#status").evaluate((element) => { element.scrollTop = element.scrollHeight; });
        await swipe("#status");
        assert.equal(await page.locator("#status").isHidden(), true);

        await page.evaluate(async () => {
          const { getState, setNotice } = await import("/src/lib/state.ts");
          getState().update = { version: "99.0.0", features: [], automatic: false, assetName: "", url: "" };
          setNotice(null);
        });
        await page.locator("#update-toast").waitFor();
        await swipe("#update-toast-open");
        assert.equal(await page.locator("#update-toast").isHidden(), true);
        assert.equal(await page.locator("#update-dialog").evaluate((dialog) => dialog.open), false);
      } finally {
        await context.close();
      }
    });
  }
});

test("notices animate from the top and phone drags follow the finger", async (t) => {
  for (const viewport of [viewports[0], viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const phone = viewport.device !== "desktop";
      const { context, page } = await openApp({ ...viewport, hasTouch: phone, reducedMotion: "no-preference" });
      try {
        const status = page.locator("#status");
        await status.waitFor({ state: "hidden" });
        await page.evaluate(async () => (await import("/src/lib/state.ts")).setNotice("Animated notice"));
        await page.waitForFunction(() => document.querySelector("#status").getAnimations().length > 0);
        const entrance = await status.evaluate((element) => {
          const animations = element.getAnimations();
          animations.forEach((animation) => { animation.pause(); animation.currentTime = 0; });
          const style = getComputedStyle(element);
          const result = {
            bottom: element.getBoundingClientRect().bottom,
            top: style.top,
            transform: style.transform,
            noticeTop: style.getPropertyValue("--notice-top"),
            frames: animations.map((animation) => animation.effect.getKeyframes()),
          };
          animations.forEach((animation) => animation.finish());
          return result;
        });
        assert.ok(entrance.bottom <= 1, `Notice should enter from above the window: ${JSON.stringify(entrance)}`);

        const session = phone ? await context.newCDPSession(page) : null;
        if (session) {
          const box = await status.boundingBox();
          const x = box.x + box.width / 2;
          const y = box.y + box.height / 2;
          await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
          await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - 25 }] });
          const dragged = await status.evaluate((element) => ({
            top: element.getBoundingClientRect().top,
            dragging: element.classList.contains("is-notice-dragging"),
          }));
          assert.equal(dragged.dragging, true);
          assert.ok(Math.abs(dragged.top - (box.y - 25)) < 1);
          await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          await page.waitForFunction(() => document.querySelector("#status").getAnimations().length > 0);
          await status.evaluate((element) => element.getAnimations().forEach((animation) => animation.finish()));
          assert.equal(await status.isVisible(), true);
          assert.ok(Math.abs((await status.boundingBox()).y - box.y) < 1);

          await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
          await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - 50 }] });
          await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        } else {
          await page.evaluate(async () => (await import("/src/lib/state.ts")).setNotice(null));
        }

        assert.equal(await status.evaluate((element) => element.classList.contains("is-notice-offscreen") && element.inert), true);
        await status.waitFor({ state: "hidden" });

        await page.evaluate(async () => {
          const { getState, setNotice } = await import("/src/lib/state.ts");
          getState().update = { version: "99.0.0", features: [], automatic: false, assetName: "", url: "" };
          setNotice(null);
        });
        const toast = page.locator("#update-toast");
        await page.waitForFunction(() => document.querySelector("#update-toast").getAnimations().length > 0);
        const toastEntrance = await toast.evaluate((element) => {
          const animations = element.getAnimations();
          animations.forEach((animation) => { animation.pause(); animation.currentTime = 0; });
          const bottom = element.getBoundingClientRect().bottom;
          animations.forEach((animation) => animation.finish());
          return bottom;
        });
        assert.ok(toastEntrance <= 1, `Update notice should enter from above the window: ${toastEntrance}`);
        if (session) {
          const box = await page.locator("#update-toast-open").boundingBox();
          const x = box.x + box.width / 2;
          const y = box.y + box.height / 2;
          await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
          await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - 50 }] });
          await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          assert.equal(await page.locator("#update-dialog").evaluate((dialog) => dialog.open), false);
        } else {
          await page.locator("#update-toast-close").evaluate((button) => button.click());
        }
        assert.equal(await toast.evaluate((element) => element.classList.contains("is-notice-offscreen") && element.inert), true);
        await toast.waitFor({ state: "hidden" });

        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.evaluate(async () => (await import("/src/lib/state.ts")).setNotice("Reduced motion"));
        assert.equal(await status.evaluate((element) => getComputedStyle(element).transitionDuration), "0s");
        await page.evaluate(async () => (await import("/src/lib/state.ts")).setNotice(null));
        assert.equal(await status.isHidden(), true);
      } finally {
        await context.close();
      }
    });
  }
});

test("history only plays from its cover button", async (t) => {
  for (const viewport of [viewports[0], { ...viewports[0], name: "touch desktop", hasTouch: true }]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        if (viewport.hasTouch) {
          await page.evaluate(() => { document.documentElement.dataset.touch = "true"; });
        }
        await page.evaluate(async () => {
          const { getState, openCollection, player } = await import("/src/lib/state.ts");
          openCollection("pl-late-night");
          getState().recents = ["pl-late-night"];
          const all = getState().collections.find((collection) => collection.id === "all");
          player.setQueue(all.id, all.name, all.trackIds, undefined, false);
        });
        const card = page.locator('#recents .crate[data-collection="pl-late-night"]');
        const cover = card.locator(".crate-cover");
        const button = cover.locator(".cover-play");
        assert.equal(await button.locator("svg").count(), 1);
        if (viewport.hasTouch) {
          assert.equal(await button.evaluate((element) => getComputedStyle(element).opacity), "1");
          await cover.tap({ position: { x: 1, y: 1 } });
        } else {
          await card.locator(".crate-text").click();
          await cover.click({ position: { x: 1, y: 1 } });
        }
        assert.equal(await page.evaluate(async () =>
          (await import("/src/lib/state.ts")).player.snapshot().sourceId), "all");

        if (viewport.hasTouch) await button.tap();
        else await button.click();
        assert.equal(await page.evaluate(async () =>
          (await import("/src/lib/state.ts")).player.snapshot().sourceId), "pl-late-night");
      } finally {
        await context.close();
      }
    });
  }
});

test("phones keep an empty lyrics drawer open until it is collapsed", async (t) => {
  for (const viewport of [viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        await page.evaluate(() => window.__WAVE_SIM__.setLyricsAvailable(true));
        await page.reload();
        await page.waitForFunction(async () => (await import("/src/lib/state.ts")).getState().lyrics.length > 0);
        await page.locator("#dock-grab").click();
        await page.waitForFunction(() => document.querySelector("#dock-grab").getAttribute("aria-expanded") === "true");
        await page.evaluate(async () => (await import("/src/lib/state.ts")).player.seek(2000));
        await page.locator("#lyrics .lyric.is-active").waitFor();
        const appearance = (element) => {
          const style = getComputedStyle(element);
          return [style.fontFamily, style.fontSize, style.fontWeight, style.color, style.lineHeight];
        };
        const lyricAppearance = await page.locator("#lyrics .lyric.is-active").evaluate(appearance);

        await page.evaluate(async () => {
          window.__WAVE_SIM__.setLyricsAvailable(false);
          (await import("/src/lib/state.ts")).player.next();
        });
        await page.waitForFunction(() => document.querySelector("#lyrics").textContent === "No lyrics available");
        assert.equal(await page.locator("#lyrics-grab").isVisible(), true);
        assert.equal(await page.locator("#lyrics-panel").evaluate((panel) => panel.inert), false);
        assert.deepEqual(await page.locator("#lyrics .lyric.is-active").evaluate(appearance), lyricAppearance);
        const centreGap = await page.locator("#lyrics").evaluate((lyrics) => {
          const text = lyrics.getBoundingClientRect();
          const panel = document.querySelector("#lyrics-panel").getBoundingClientRect();
          return Math.abs((text.top + text.bottom - panel.top - panel.bottom) / 2);
        });
        assert.ok(centreGap < 1, `Empty message is ${centreGap}px from the centre`);

        const cursor = await page.evaluate(async () => (await import("/src/lib/state.ts")).player.snapshot().cursor);
        const panel = await page.locator("#lyrics-panel").boundingBox();
        for (const [from, to, expected] of [[0.75, 0.25, cursor + 1], [0.25, 0.75, cursor]]) {
          await page.mouse.move(panel.width * from, panel.y + panel.height / 2);
          await page.mouse.down();
          await page.mouse.move(panel.width * to, panel.y + panel.height / 2, { steps: 4 });
          await page.mouse.up();
          await page.waitForFunction(async (index) =>
            (await import("/src/lib/state.ts")).player.snapshot().cursor === index, expected);
          await page.waitForFunction(() => document.querySelector("#lyrics").textContent === "No lyrics available");
        }

        await page.locator("#lyrics-grab").click();
        await page.waitForFunction(() => document.querySelector("#lyrics-panel").inert);
        assert.equal(await page.locator("#dock-grab").isHidden(), true);
      } finally {
        await context.close();
      }
    });
  }
});

test("empty lyrics start centred after a scrolled song", async (t) => {
  for (const viewport of [viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        await page.evaluate(() => window.__WAVE_SIM__.setLyricsAvailable(true));
        await page.reload();
        await page.waitForFunction(async () => (await import("/src/lib/state.ts")).getState().lyrics.length > 0);
        await page.locator("#dock-grab").click();
        await page.waitForFunction(() => document.querySelector("#dock-grab").getAttribute("aria-expanded") === "true");
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await page.waitForFunction(() => !document.documentElement.classList.contains("is-reduced-motion"));
        await page.evaluate(async () => (await import("/src/lib/state.ts")).player.seek(38000));
        await page.locator("#lyrics").evaluate((track) =>
          Promise.all(track.getAnimations().map((animation) => animation.finished)));
        assert.ok(await page.locator("#lyrics").evaluate((track) =>
          new DOMMatrixReadOnly(getComputedStyle(track).transform).m42) < -100);

        await page.evaluate(async () => {
          window.__WAVE_SIM__.setLyricsAvailable(false);
          (await import("/src/lib/state.ts")).player.next();
        });
        await page.waitForFunction(() => document.querySelector("#lyrics").textContent === "No lyrics available");
        const centreGap = await page.locator("#lyrics .lyric").evaluate((line) => {
          const text = line.getBoundingClientRect();
          const panel = document.querySelector("#lyrics-panel").getBoundingClientRect();
          return Math.abs((text.top + text.bottom - panel.top - panel.bottom) / 2);
        });
        assert.ok(centreGap < 1, `Empty message inherited a ${centreGap}px scroll offset`);
      } finally {
        await context.close();
      }
    });
  }
});

test("phones keep history out of the top bar without losing it", async (t) => {
  for (const viewport of [viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: true });
      try {
        await page.evaluate(async () => {
          const { openCollection } = await import("/src/lib/state.ts");
          openCollection("pl-focus");
        });
        assert.equal(await page.locator("#recents .crate").count(), 0);
        assert.equal(await page.locator("#recents").getAttribute("aria-hidden"), "true");
        assert.equal(await page.evaluate(async () =>
          (await import("/src/lib/state.ts")).getState().recents[0]), "pl-focus");

        await page.setViewportSize({ width: viewport.height, height: viewport.width });
        assert.equal(await page.locator("#recents .crate").count(), 0);
        assert.equal(await page.locator("#library-open").isVisible(), true);
        await page.locator("#search-open").click();
        assert.equal(await page.locator("#search").isVisible(), true);
      } finally {
        await context.close();
      }
    });
  }
});

test("automatic collections can be hidden without losing playlists or playback", async (t) => {
  for (const viewport of [viewports[0], viewports[2]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        const initial = await page.evaluate(async () => {
          const { getState, openCollection, setFilter, toggleLibrary } = await import("/src/lib/state.ts");
          openCollection("artist:vela nova");
          setFilter("artists");
          toggleLibrary(true);
          return { enabled: getState().settings.showAutomaticCollections, source: "artist:vela nova" };
        });
        assert.equal(initial.enabled, true);
        await page.locator('#library-rows [data-collection="artist:vela nova"]').click();
        assert.equal(await page.locator("#sheet-back").isVisible(), true);

        await page.locator("#settings-open").evaluate((button) => button.click());
        await page.locator('[data-category="library"]').click();
        const toggle = page.locator('[data-toggle="showAutomaticCollections"]');
        assert.equal(await toggle.getAttribute("aria-checked"), "true");
        await toggle.click();
        await page.waitForFunction(async () =>
          !(await import("/src/lib/state.ts")).getState().settings.showAutomaticCollections);
        const saved = await page.evaluate(async () => {
          const { getState, player } = await import("/src/lib/state.ts");
          const { snapshot } = await import("/src/lib/mock/commands.ts");
          return {
            filter: getState().filter,
            source: player.snapshot().sourceId,
            saved: snapshot().settings.showAutomaticCollections,
            kept: getState().collections.some((collection) => collection.id === "artist:vela nova"),
          };
        });
        assert.deepEqual(saved, { filter: "all", source: initial.source, saved: false, kept: true });
        assert.equal(await page.locator('#chips [data-filter="artists"]').isVisible(), false);
        assert.equal(await page.locator("#sheet-back").isVisible(), false);
        assert.equal(await page.locator('#recents [data-collection="artist:vela nova"]').count(), 0);

        const exportInput = page.locator("[data-export-collection]");
        await exportInput.fill("Vela Nova");
        assert.equal(await page.locator(".slot-option").count(), 0);
        await page.locator("#settings-close").click();
        await page.locator("#settings-dialog").waitFor({ state: "hidden" });
        await page.evaluate(async () => (await import("/src/lib/state.ts")).setFilter("playlists"));
        assert.equal(await page.locator('#library-rows [data-collection="pl-for-you"]').count(), 1);

        await page.locator("#import-open").evaluate((button) => button.click());
        await selectImportSection(page, "tools");
        const importInput = page.locator("[data-combo]").first();
        await importInput.fill("Vela Nova");
        assert.match(await page.locator("#import-body .import-picker").textContent(), /No collection matches/);
        await importInput.fill("For You");
        assert.match(await page.locator("#import-body .import-picker").textContent(), /For You/);
        await page.locator("#import-close").click();
        await page.locator("#import-dialog").waitFor({ state: "hidden" });

        await page.locator("#search-open").evaluate((button) => button.click());
        await page.locator("#search").fill("Vela Nova");
        assert.equal(await page.locator('#results-list [data-collection="artist:vela nova"]').count(), 0);
        assert.ok(await page.locator("#results-list [data-track]").count() > 0);
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => document.querySelector("#search-modal").hidden);

        await page.locator("#settings-open").evaluate((button) => button.click());
        if (await page.locator('[data-category="library"]').isVisible()) {
          await page.locator('[data-category="library"]').click();
        }
        assert.equal(await toggle.getAttribute("aria-checked"), "false");
        await toggle.click();
        await page.waitForFunction(async () =>
          (await import("/src/lib/state.ts")).getState().settings.showAutomaticCollections);
        await page.locator("#settings-close").click();
        await page.locator("#settings-dialog").waitFor({ state: "hidden" });
        assert.equal(await page.locator('#chips [data-filter="artists"]').isVisible(), true);
        await page.locator('[data-filter="artists"]').click();
        assert.equal(await page.locator('#library-rows [data-collection="artist:vela nova"]').count(), 1);
      } finally {
        await context.close();
      }
    });
  }
});

test("desktop shuffle sweeps delayed covers together", async () => {
  const { context, page } = await openApp({ ...viewports[0], reducedMotion: "no-preference" });
  try {
    await page.locator("#queue-toggle").click();
    const tracks = await page.evaluate(async () => {
      const { artworkUrlFor, getState, player } = await import("/src/lib/state.ts");
      const chosen = getState().tracks.filter((track) =>
        track.artworkPath && !artworkUrlFor(track, "idle")).slice(-24);
      player.setQueue("shuffle-test", "Shuffle test", chosen.map((track) => track.id), undefined, false);
      return chosen.map(({ id, artworkPath }) => ({ id, artworkPath }));
    });
    assert.equal(tracks.length, 24);
    await page.waitForFunction(() => {
      const live = document.querySelector(".carousel-live");
      const visible = [...live.querySelectorAll(".card")].filter((card) => Math.abs(Number(card.dataset.offset)) <= 5);
      return visible.length === 6 && visible.every((card) => card.dataset.artwork) &&
        !live.querySelector(".card-wipe") && !document.querySelector(".carousel-wash .card");
    });
    const old = await page.locator(".carousel-live .card").evaluateAll((cards) => cards.map((card) => card.dataset.trackId));
    await page.evaluate((chosen) => {
      const paths = new Set(chosen.slice(6).map((track) => track.artworkPath));
      const internals = window.__TAURI_INTERNALS__;
      const invoke = internals.invoke;
      const waiting = [];
      let holding = true;
      internals.invoke = (command, ...args) => {
        if (holding && command === "artwork_bytes" && paths.has(args[0]?.path)) {
          return new Promise((resolve) => waiting.push(() => resolve(invoke(command, ...args))));
        }
        return invoke(command, ...args);
      };
      window.waitingTestArtwork = waiting;
      window.releaseTestArtwork = () => {
        holding = false;
        waiting.splice(0).forEach((release) => release());
      };
      Math.random = () => 0.5;
    }, tracks);
    await page.locator("#shuffle").click();
    await page.waitForFunction(() => window.waitingTestArtwork.length > 0);
    assert.deepEqual(await page.locator(".carousel-live .card").evaluateAll((cards) => cards.map((card) => card.dataset.trackId)), old);
    assert.equal(await page.locator(".carousel-wash .card").count(), 0);

    await page.evaluate(() => window.releaseTestArtwork());
    await page.waitForFunction(() => document.querySelector(".carousel-wash .card") &&
      document.querySelector(".carousel-live").style.clipPath);
    const transition = await page.evaluate(async () => {
      const { player } = await import("/src/lib/state.ts");
      const live = document.querySelector(".carousel-live");
      const cards = [...live.querySelectorAll(".card")].filter((card) => Math.abs(Number(card.dataset.offset)) <= 5);
      return {
        order: player.snapshot().order.slice(0, 6),
        tracks: cards.map((card) => card.dataset.trackId),
        loaded: cards.every((card) => card.dataset.artwork && card.querySelector(".card-body").style.backgroundImage.includes("url(")),
        wipes: document.querySelectorAll(".carousel .card-wipe").length,
      };
    });
    assert.deepEqual(transition.tracks, transition.order);
    assert.equal(transition.loaded, true);
    assert.equal(transition.wipes, 0);
  } finally {
    await context.close();
  }
});

test("Android collection sweep keeps old covers until new artwork is ready", async () => {
  const { context, page } = await openApp({ ...viewports[2], reducedMotion: "no-preference" });
  try {
    await page.locator("html:not(.is-starting)").waitFor({ state: "attached" });
    const result = await page.evaluate(async () => {
      const { artworkUrlFor, getState, player } = await import("/src/lib/state.ts");
      const tracks = getState().tracks.filter((track) =>
        track.artworkPath && !artworkUrlFor(track, "idle")).slice(-3);
      const paths = new Set(tracks.map((track) => track.artworkPath));
      const internals = window.__TAURI_INTERNALS__;
      const invoke = internals.invoke;
      const waiting = [];
      let holding = true;
      internals.invoke = (command, ...args) => {
        if (holding && command === "artwork_bytes" && paths.has(args[0]?.path)) {
          return new Promise((resolve) => waiting.push(() => resolve(invoke(command, ...args))));
        }
        return invoke(command, ...args);
      };
      window.releaseTestArtwork = () => {
        holding = false;
        waiting.splice(0).forEach((release) => release());
      };
      const old = document.querySelector(".carousel-live .card.is-current")?.dataset.trackId;
      player.setQueue("sweep-test", "Sweep test", tracks.map((track) => track.id), undefined, false);
      return { old, next: tracks[0]?.id, count: tracks.length };
    });
    assert.equal(result.count, 3);
    assert.ok(result.old);
    assert.notEqual(result.old, result.next);
    assert.equal(await page.locator(".carousel-live .card.is-current").getAttribute("data-track-id"), result.old);
    assert.equal(await page.locator(".carousel-wash .card").count(), 0);

    await page.evaluate(() => window.releaseTestArtwork());
    await page.waitForFunction(() => document.querySelector(".carousel-wash").getAnimations().length > 0);
    const transition = await page.evaluate(() => {
      const live = document.querySelector(".carousel-live");
      const wash = document.querySelector(".carousel-wash");
      const incoming = live.getAnimations()[0];
      const outgoing = wash.getAnimations()[0];
      incoming.pause();
      outgoing.pause();
      const frames = [0, 350, 700].map((time) => {
        incoming.currentTime = time;
        outgoing.currentTime = time;
        return [getComputedStyle(live).clipPath, getComputedStyle(wash).clipPath];
      });
      const current = live.querySelector(".card.is-current");
      return {
        frames,
        duration: incoming.effect.getTiming().duration,
        outgoingDuration: outgoing.effect.getTiming().duration,
        id: current?.dataset.trackId,
        background: current?.querySelector(".card-body")?.style.backgroundImage,
        wipes: live.querySelectorAll(".card-wipe").length,
      };
    });
    assert.equal(transition.id, result.next);
    assert.match(transition.background, /url\(/);
    assert.equal(transition.wipes, 0);
    assert.equal(transition.duration, 700);
    assert.equal(transition.outgoingDuration, 700);
    assert.notEqual(transition.frames[0][0], transition.frames[1][0]);
    assert.notEqual(transition.frames[1][0], transition.frames[2][0]);
    assert.notEqual(transition.frames[0][1], transition.frames[1][1]);
    assert.notEqual(transition.frames[1][1], transition.frames[2][1]);
  } finally {
    await context.close();
  }
});

test("Linux desktop modal backdrops fade without full-window opacity or blur", async (t) => {
  const linuxWebKit = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";
  for (const variant of [
    { name: "Linux desktop", device: "desktop", userAgent: linuxWebKit, workaround: true },
    { name: "Linux phone", device: "linuxPhone", userAgent: linuxWebKit, workaround: false },
    { name: "Android", device: "android", workaround: false },
    { name: "Windows desktop", device: "desktop", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36", workaround: false },
  ]) {
    await t.test(variant.name, async () => {
      const { context, page } = await openApp({ ...viewports[0], ...variant, reducedMotion: "no-preference" });
      try {
        await page.locator("#settings-open").click();
        await page.locator("#settings-dialog[open]").waitFor();
        await page.waitForTimeout(300);
        const backdrop = () => page.locator("#settings-dialog").evaluate((dialog) => {
          const style = getComputedStyle(dialog, "::backdrop");
          return { opacity: style.opacity, colour: style.backgroundColor, filter: style.backdropFilter, transition: style.transitionProperty };
        });
        const opened = await backdrop();
        assert.equal(opened.transition, variant.workaround ? "background-color" : "opacity");
        assert.equal(opened.filter, variant.workaround ? "none" : "blur(4px)");
        assert.equal(opened.opacity, "1");
        assert.equal(opened.colour, "rgba(0, 0, 0, 0.6)");

        await page.locator("#settings-dialog").evaluate((dialog) => dialog.classList.add("is-closed"));
        await page.waitForTimeout(300);
        const closed = await backdrop();
        assert.equal(closed.opacity, variant.workaround ? "1" : "0");
        assert.equal(closed.colour, variant.workaround ? "rgba(0, 0, 0, 0)" : opened.colour);
        await page.locator("#settings-dialog").evaluate((dialog) => dialog.classList.remove("is-closed"));
        await page.locator("#settings-close").evaluate((button) => button.click());
        await page.waitForFunction(() => !document.querySelector("#settings-dialog").open);

        await page.locator("#search-open").click();
        await page.locator("#search").waitFor({ state: "visible" });
        await page.waitForTimeout(300);
        const search = await page.locator("#search-modal").evaluate((modal) => {
          const style = getComputedStyle(modal);
          return { opacity: style.opacity, colour: style.backgroundColor, filter: style.backdropFilter, transition: style.transitionProperty };
        });
        assert.equal(search.opacity, "1");
        assert.equal(search.filter, variant.workaround ? "none" : "blur(4px)");
        assert.equal(search.transition, variant.workaround ? "background-color" : "opacity");
        await page.locator("#search-modal").evaluate((modal) => modal.classList.add("is-closed"));
        await page.waitForTimeout(300);
        const closedSearch = await page.locator("#search-modal").evaluate((modal) => {
          const style = getComputedStyle(modal);
          return { opacity: style.opacity, colour: style.backgroundColor };
        });
        assert.equal(closedSearch.opacity, variant.workaround ? "1" : "0");
        assert.equal(closedSearch.colour, variant.workaround ? "rgba(0, 0, 0, 0)" : search.colour);
        await page.locator("#search-modal").evaluate((modal) => modal.classList.remove("is-closed"));
        await page.keyboard.press("Escape");
        if (variant.workaround) {
          assert.equal(await page.locator("#search-modal").evaluate((modal) => getComputedStyle(modal).opacity), "1");
        }
        await page.waitForFunction(() => document.querySelector("#search-modal").hidden);
      } finally {
        await context.close();
      }
    });
  }

  await t.test("Linux desktop honours reduced motion", async () => {
    const { context, page } = await openApp({ ...viewports[0], userAgent: linuxWebKit });
    try {
      await page.locator("#search-open").click();
      assert.equal(await page.locator("#search-modal").evaluate((modal) => getComputedStyle(modal).transitionProperty), "none");
    } finally {
      await context.close();
    }
  });
});

async function overflow(page, selector) {
  return page.locator(selector).evaluate((root) => {
    const allowed = ".crates, .song-editor-viewport, .song-editor-transport, .song-editor-lyric-actions, #chips";
    return [root, ...root.querySelectorAll("*")]
      .filter((element) => {
        if (!(element instanceof HTMLElement) || element.matches(allowed)) return false;
        if (!element.getClientRects().length || getComputedStyle(element).visibility !== "visible") return false;
        if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return false;
        return ["auto", "scroll"].includes(getComputedStyle(element).overflowX)
          && element.scrollWidth > element.clientWidth + 1;
      })
      .map((element) => ({
        element: element.id ? `#${element.id}` : `${element.tagName.toLowerCase()}.${[...element.classList].join(".")}`,
        width: element.clientWidth,
        scrollWidth: element.scrollWidth,
      }));
  });
}

test("phone bottom sheets slide in and out and respect reduced motion", async (t) => {
  for (const viewport of [viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, reducedMotion: "no-preference" });
      try {
        await page.waitForFunction(() => !document.documentElement.classList.contains("is-starting"));
        const transitions = await page.evaluate(async () => {
          const { openMenu, closeMenu } = await import("/src/ui/popup-menu.ts");
          const { confirmDialog, promptDialog } = await import("/src/ui/popup-confirm.ts");
          const measure = (element) => {
            const animation = element.getAnimations().find((item) => item.transitionProperty === "transform");
            if (!animation) return null;
            animation.pause();
            animation.currentTime = 0;
            const from = element.getBoundingClientRect().top;
            animation.currentTime = animation.effect.getTiming().duration;
            const to = element.getBoundingClientRect().top;
            animation.finish();
            return { from, to };
          };
          openMenu(document.querySelector("#search-open"), [{ label: "Test", action() {} }]);
          const menu = document.querySelector(".menu.is-phone-sheet");
          const menuIn = measure(menu);
          closeMenu();
          const menuOut = measure(menu);
          const inert = menu.inert;

          void confirmDialog({ title: "Test", message: "Test", confirmLabel: "Confirm" });
          const panel = document.querySelector(".confirm-panel");
          const confirmIn = measure(panel);
          document.querySelector("#confirm-cancel").click();
          const confirmOut = measure(panel);
          await new Promise((resolve) => setTimeout(resolve, 250));
          void promptDialog("Test", "Name", "Confirm");
          const promptIn = measure(panel);
          const promptFocused = document.activeElement.id === "confirm-input";
          document.querySelector("#confirm-cancel").click();
          const promptOut = measure(panel);
          return { menuIn, menuOut, confirmIn, confirmOut, promptIn, promptOut, promptFocused, inert, height: innerHeight };
        });
        for (const name of ["menuIn", "confirmIn", "promptIn"]) {
          assert.ok(transitions[name], `${name} is missing: ${JSON.stringify(transitions)}`);
          assert.ok(Math.abs(transitions[name].from - transitions.height) < 1, `${name}: ${JSON.stringify(transitions[name])}`);
          assert.ok(transitions[name].to < transitions.height);
        }
        for (const name of ["menuOut", "confirmOut", "promptOut"]) {
          assert.ok(transitions[name], `${name} is missing`);
          assert.ok(transitions[name].from < transitions.height);
          assert.ok(Math.abs(transitions[name].to - transitions.height) < 1, `${name}: ${JSON.stringify(transitions[name])}`);
        }
        assert.equal(transitions.inert, true);
        assert.equal(transitions.promptFocused, true);
        await page.locator("#confirm-dialog").waitFor({ state: "hidden" });

        await page.evaluate(async () => (await import("/src/lib/state.ts")).updateSettings({ reduceMotion: "on" }));
        await page.waitForFunction(() => document.documentElement.classList.contains("is-reduced-motion"));
        const reduced = await page.evaluate(async () => {
          const { openMenu, closeMenu } = await import("/src/ui/popup-menu.ts");
          openMenu(document.querySelector("#search-open"), [{ label: "Test", action() {} }]);
          const menu = document.querySelector(".menu.is-phone-sheet");
          const menuTransition = getComputedStyle(menu).transitionProperty;
          const panelTransition = getComputedStyle(document.querySelector(".confirm-panel")).transitionProperty;
          closeMenu();
          return { menuTransition, panelTransition, removed: !menu.isConnected };
        });
        assert.deepEqual(reduced, { menuTransition: "none", panelTransition: "none", removed: true });
      } finally {
        await context.close();
      }
    });
  }
});

test("phone bottom sheets drag down without interfering with taps or scrolling", async (t) => {
  for (const variant of [
    { ...viewports[2], hasTouch: true, input: "touch", reducedMotion: "reduce" },
    { ...viewports[4], hasTouch: true, input: "touch", reducedMotion: "no-preference" },
    { ...viewports[4], input: "mouse", reducedMotion: "reduce" },
  ]) {
    await t.test(`${variant.name}, ${variant.input}`, async () => {
      const { context, page } = await openApp(variant);
      const session = variant.input === "touch" ? await context.newCDPSession(page) : null;
      const start = async (point) => {
        if (session) await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
        else {
          await page.mouse.move(point.x, point.y);
          await page.mouse.down();
        }
      };
      const move = async (point) => {
        if (session) await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point] });
        else await page.mouse.move(point.x, point.y);
      };
      const end = async (cancel = false) => {
        if (session) await session.send("Input.dispatchTouchEvent", {
          type: cancel ? "touchCancel" : "touchEnd", touchPoints: [],
        });
        else await page.mouse.up();
      };
      const pointOn = async (selector) => {
        const box = await page.locator(selector).first().boundingBox();
        return { x: box.x + box.width / 2, y: box.y + Math.min(box.height / 2, 24) };
      };
      const finishMotion = async (selector) => page.locator(selector).evaluate((element) => {
        element.getAnimations().forEach((animation) => animation.finish());
      });
      const openMenu = async (count = 3) => {
        await page.evaluate(async (count) => {
          const { openMenu } = await import("/src/ui/popup-menu.ts");
          window.__sheetActions ??= 0;
          window.__sheetCloses ??= 0;
          openMenu(document.querySelector("#search-open"), Array.from({ length: count }, (_, index) => ({
            label: `Item ${index + 1}`, action: () => { window.__sheetActions += 1; },
          })), undefined, { title: "Test", onClose: () => { window.__sheetCloses += 1; } });
        }, count);
        await finishMotion(".menu.is-phone-sheet");
      };
      try {
        await openMenu();
        let origin = await pointOn(".menu-item");
        if (!session) {
          await start(origin);
          await move({ x: 0, y: origin.y });
          await end();
          assert.equal(await page.evaluate(() => window.__sheetActions), 0);
          assert.equal(await page.locator(".menu.is-phone-sheet:not(.is-closed)").count(), 1);
        }
        await start(origin);
        await move({ x: origin.x, y: origin.y + 25 });
        assert.equal(await page.locator(".menu.is-phone-sheet").evaluate((menu) => menu.style.transform), "translateY(25px)");
        await page.waitForTimeout(150);
        await end();
        await finishMotion(".menu.is-phone-sheet");
        assert.equal(await page.locator(".menu.is-phone-sheet:not(.is-closed)").count(), 1);
        assert.equal(await page.evaluate(() => window.__sheetActions), 0);
        if (session) await page.locator(".menu-item").first().tap();
        else await page.locator(".menu-item").first().click();
        assert.equal(await page.evaluate(() => window.__sheetActions), 1);
        await page.locator(".menu.is-phone-sheet").waitFor({ state: "detached" });

        await openMenu();
        const top = (await page.locator(".menu.is-phone-sheet").boundingBox()).y;
        origin = await pointOn(".menu-item");
        await start(origin);
        await move({ x: origin.x, y: origin.y + 140 });
        await end();
        if (variant.reducedMotion === "no-preference") {
          const transition = await page.locator(".menu.is-phone-sheet").evaluate((menu) => {
            const animation = menu.getAnimations().find((item) => item.transitionProperty === "transform");
            if (!animation) return null;
            animation.pause();
            animation.currentTime = 0;
            const from = menu.getBoundingClientRect().top;
            animation.currentTime = animation.effect.getTiming().duration;
            const to = menu.getBoundingClientRect().top;
            animation.finish();
            return { from, to };
          });
          assert.ok(transition);
          assert.ok(Math.abs(transition.from - top - 140) < 1, JSON.stringify(transition));
          assert.ok(Math.abs(transition.to - variant.height) < 1, JSON.stringify(transition));
        }
        await page.waitForFunction(() => !document.querySelector(".menu.is-phone-sheet:not(.is-closed)"));
        assert.deepEqual(await page.evaluate(() => [window.__sheetActions, window.__sheetCloses]), [1, 2]);
        await page.locator(".menu.is-phone-sheet").waitFor({ state: "detached" });

        if (session) {
          await openMenu(25);
          const menu = page.locator(".menu.is-phone-sheet");
          origin = await pointOn(".menu.is-phone-sheet");
          origin.y += 300;
          await start(origin);
          await move({ x: origin.x, y: origin.y - 100 });
          await end();
          await page.waitForTimeout(100);
          assert.ok(await menu.evaluate((element) => element.scrollTop) > 0);
          await menu.evaluate((element) => { element.scrollTop = 300; });
          origin = await pointOn(".menu.is-phone-sheet");
          origin.y += 150;
          await start(origin);
          await move({ x: origin.x, y: origin.y + 50 });
          await move({ x: origin.x, y: origin.y + 100 });
          await end();
          await page.waitForTimeout(100);
          assert.ok(await menu.evaluate((element) => element.scrollTop) < 300);
          assert.equal(await menu.evaluate((element) => element.style.transform), "");
          await menu.evaluate((element) => { element.scrollTop = 0; });
          origin = await pointOn(".menu-item");
          await start(origin);
          await move({ x: origin.x, y: origin.y + 90 });
          await end(true);
          await finishMotion(".menu.is-phone-sheet");
          assert.equal(await menu.evaluate((element) => element.style.transform), "");
          assert.equal(await menu.count(), 1);
          await page.keyboard.press("Escape");
        }

        await page.evaluate(async () => {
          const { choiceDialog } = await import("/src/ui/popup-confirm.ts");
          window.__sheetAnswer = "pending";
          void choiceDialog({ title: "Test", message: "Choose", confirmLabel: "Confirm" })
            .then((answer) => { window.__sheetAnswer = answer; });
        });
        await finishMotion(".confirm-panel");
        origin = await pointOn("#confirm-accept");
        await start(origin);
        await move({ x: origin.x, y: origin.y + 140 });
        await end();
        await page.waitForFunction(() => window.__sheetAnswer !== "pending");
        assert.equal(await page.evaluate(() => window.__sheetAnswer), null);
        assert.equal(await page.locator("#confirm-dialog").evaluate((dialog) => dialog.open), false);
      } finally {
        await session?.detach();
        await context.close();
      }
    });
  }
});

test("phone sheet backdrops consume presses over library controls", async (t) => {
  for (const variant of [
    { ...viewports[2], hasTouch: true, reducedMotion: "reduce", input: "touch" },
    { ...viewports[4], hasTouch: true, reducedMotion: "no-preference", input: "touch" },
    { ...viewports[4], reducedMotion: "reduce", input: "mouse" },
  ]) {
    await t.test(`${variant.name}, ${variant.input}, ${variant.reducedMotion}`, async () => {
      const { context, page } = await openApp(variant);
      const session = variant.input === "touch" ? await context.newCDPSession(page) : null;
      try {
        await page.locator("#library-open").click();
        await page.locator("#sheet").evaluate(
          (sheet) => Promise.all(sheet.getAnimations().map((animation) => animation.finished)),
        );
        await page.evaluate(() => {
          window.__backdropUnderlayEvents = [];
          for (const selector of ["#sheet-close", '[data-filter="playlists"]']) {
            const element = document.querySelector(selector);
            for (const type of ["pointerdown", "pointerup", "touchstart", "touchend", "mousedown", "mouseup", "click"]) {
              element.addEventListener(type, () => window.__backdropUnderlayEvents.push(`${selector}:${type}`));
            }
          }
        });

        for (const selector of ["#sheet-close", '[data-filter="playlists"]']) {
          await page.locator("#sheet-sort").click();
          const menu = page.locator(".menu.is-phone-sheet:not(.is-closed)");
          await menu.waitFor({ state: "visible" });
          const box = await page.locator(selector).boundingBox();
          const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
          assert.equal(await page.evaluate(({ x, y }) =>
            document.elementFromPoint(x, y)?.classList.contains("menu-scrim"), point), true);

          if (session) {
            await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
          } else {
            await page.mouse.move(point.x, point.y);
            await page.mouse.down();
          }
          await page.waitForTimeout(300);
          assert.equal(await menu.count(), 1);
          if (session) await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          else await page.mouse.up();
          await page.waitForFunction(() => !document.querySelector(".menu.is-phone-sheet:not(.is-closed)"));
          await page.waitForTimeout(250);
          assert.equal(await page.locator("#sheet").evaluate((sheet) => sheet.classList.contains("is-open")), true);
          assert.equal(await page.evaluate(async () => (await import("/src/lib/state.ts")).getState().filter), "all");
        }

        assert.deepEqual(await page.evaluate(() => window.__backdropUnderlayEvents), []);
        if (session) await page.locator('[data-filter="playlists"]').tap();
        else await page.locator('[data-filter="playlists"]').click();
        assert.equal(await page.evaluate(async () => (await import("/src/lib/state.ts")).getState().filter), "playlists");
      } finally {
        await session?.detach();
        await context.close();
      }
    });
  }
});

test("library sort menu closes when its trigger is activated again", async (t) => {
  for (const viewport of [
    viewports[0],
    { ...viewports[0], name: "desktop touch", hasTouch: true },
    { ...viewports[2], hasTouch: true },
    { ...viewports[4], hasTouch: true },
  ]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        await page.locator("#library-open").click();
        const sort = page.locator("#sheet-sort");
        const activate = async () => {
          if (viewport.hasTouch) {
            const box = await sort.boundingBox();
            await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
          } else {
            await sort.click();
          }
        };

        await activate();
        assert.equal(await sort.getAttribute("aria-expanded"), "true");
        assert.equal(await page.locator(".menu:not(.is-closed)").count(), 1);
        await activate();
        assert.equal(await sort.getAttribute("aria-expanded"), "false");
        assert.equal(await page.locator(".menu:not(.is-closed)").count(), 0);

        if (viewport.device === "desktop") {
          await sort.focus();
          await page.keyboard.press("Enter");
          assert.equal(await sort.getAttribute("aria-expanded"), "true");
          await page.keyboard.press("Enter");
          assert.equal(await sort.getAttribute("aria-expanded"), "false");
        }
      } finally {
        await context.close();
      }
    });
  }
});

test("library sort arrow follows the menu and reduced motion", async (t) => {
  for (const viewport of [viewports[0], viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, reducedMotion: "no-preference" });
      try {
        await page.locator("#library-open").click();
        const sort = page.locator("#sheet-sort");
        const arrow = sort.locator(".sort-chevron");
        const turn = () => page.evaluate(() => {
          const button = document.querySelector("#sheet-sort");
          const chevron = button.querySelector(".sort-chevron");
          const before = new DOMMatrixReadOnly(getComputedStyle(chevron).transform).a;
          if (button.getAttribute("aria-expanded") === "false") button.click();
          else document.querySelector(".menu-item").click();
          const animation = chevron.getAnimations().find((item) => item.transitionProperty === "transform");
          animation?.finish();
          return {
            before,
            after: new DOMMatrixReadOnly(getComputedStyle(chevron).transform).a,
            expanded: button.getAttribute("aria-expanded"),
            animated: !!animation,
          };
        });

        assert.equal(await sort.getAttribute("aria-expanded"), "false");
        const opened = await turn();
        assert.equal(opened.expanded, "true");
        assert.equal(opened.animated, true);
        assert.ok(opened.before > 0 && opened.after < 0);
        const closed = await turn();
        assert.equal(closed.expanded, "false");
        assert.equal(closed.animated, true);
        assert.ok(closed.before < 0 && closed.after > 0);

        await page.waitForTimeout(250);
        await sort.click();
        assert.equal(await sort.getAttribute("aria-expanded"), "true");
        await page.keyboard.press("Escape");
        assert.equal(await sort.getAttribute("aria-expanded"), "false");

        await page.evaluate(async () => (await import("/src/lib/state.ts")).updateSettings({ reduceMotion: "on" }));
        await page.waitForFunction(() => document.documentElement.classList.contains("is-reduced-motion"));
        assert.equal(await arrow.evaluate((element) => getComputedStyle(element).transitionProperty), "none");
        await page.waitForTimeout(250);
        await sort.click();
        assert.equal(await sort.getAttribute("aria-expanded"), "true");
        assert.ok(await arrow.evaluate((element) => new DOMMatrixReadOnly(getComputedStyle(element).transform).a) < 0);
        await page.keyboard.press("Escape");
        assert.equal(await sort.getAttribute("aria-expanded"), "false");
      } finally {
        await context.close();
      }
    });
  }
});

test("menu options only show hover on non-touch devices", async (t) => {
  for (const viewport of [viewports[0], viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const touch = viewport.device !== "desktop";
      const { context, page } = await openApp({ ...viewport, hasTouch: touch });
      try {
        if (touch) {
          await page.locator("#library-open").tap();
        } else {
          await page.locator("#library-open").click();
        }
        const sort = page.locator("#sheet-sort");
        const sortStyle = await sort.evaluate((button) => {
          const sample = document.createElement("span");
          sample.style.color = "color-mix(in srgb, var(--accent), white 45%)";
          button.append(sample);
          const expectedColour = getComputedStyle(sample).color;
          sample.remove();
          const style = getComputedStyle(button);
          return { background: style.backgroundColor, color: style.color, expectedColour, padding: style.padding };
        });
        assert.equal(sortStyle.background, "rgba(0, 0, 0, 0)");
        assert.equal(sortStyle.color, sortStyle.expectedColour);
        assert.equal(sortStyle.padding, "8px 0px");
        if (touch) {
          await sort.tap();
        } else {
          await sort.hover();
          await page.waitForTimeout(250);
          assert.equal(await sort.evaluate((button) => getComputedStyle(button).backgroundColor), "rgba(0, 0, 0, 0)");
          await page.locator("#sheet-sort").click();
        }
        const first = page.locator(".menu-item").first();
        const second = page.locator(".menu-item").nth(1);
        const background = (element) => getComputedStyle(element).backgroundColor;
        assert.equal(await first.evaluate(background), "rgba(0, 0, 0, 0)");
        if (touch) {
          assert.equal(await first.getAttribute("aria-checked"), "true");
        }

        await first.hover();
        assert.equal(await first.evaluate(background), touch ? "rgba(0, 0, 0, 0)" : "rgba(255, 255, 255, 0.08)");
        await second.hover();
        assert.equal(await second.evaluate(background), touch ? "rgba(0, 0, 0, 0)" : "rgba(255, 255, 255, 0.08)");

        if (touch) {
          await second.tap();
          assert.equal(await page.locator("#sheet-sort-label").innerText(), "Most songs");
          await page.locator("#sheet-sort").tap();
          assert.equal(await second.getAttribute("aria-checked"), "true");
          assert.equal(await first.evaluate(background), "rgba(0, 0, 0, 0)");
          assert.equal(await second.evaluate(background), "rgba(0, 0, 0, 0)");
        }

        await page.mouse.move(0, 0);
        await page.keyboard.press("ArrowDown");
        assert.equal(await first.evaluate(background), "rgba(255, 255, 255, 0.16)");
        if (!touch) await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Enter");
        assert.equal(await page.locator("#sheet-sort-label").innerText(), touch ? "A to Z" : "Most songs");
      } finally {
        await context.close();
      }
    });
  }
});

test("library opens from the left as a desktop sidebar or full-screen phone panel", async (t) => {
  for (const viewport of [viewports[0], { ...viewports[0], name: "desktop narrow", width: 480 }, viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: viewport.device !== "desktop" });
      const bounds = () => page.locator("#sheet").evaluate((sheet) => {
        const { left, right, top, bottom, width, height } = sheet.getBoundingClientRect();
        const stage = document.querySelector("#stage").getBoundingClientRect();
        const scroller = document.querySelector("#stage");
        const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
        return { left, right, top, bottom, width, height, stageLeft: stage.left, stageTop: stage.top,
          stageBottom: stage.bottom, stageWidth: stage.width, scrollLeft: scroller.scrollLeft,
          scrollTop: scroller.scrollTop, rem };
      });
      const finishTransition = () => page.locator("#sheet").evaluate(
        (sheet) => Promise.all(sheet.getAnimations().map((animation) => animation.finished)),
      );
      try {
        const closed = await bounds();
        assert.ok(Math.abs(closed.right + closed.scrollLeft - closed.stageLeft) < 1);
        if (viewport.device === "desktop") await page.locator("#library-open").click();
        else await page.locator("#library-open").tap();
        await page.locator("#sheet.is-open").waitFor({ state: "visible" });
        await finishTransition();
        const opened = await bounds();
        assert.ok(Math.abs(opened.left + opened.scrollLeft - opened.stageLeft) < 1);
        assert.ok(Math.abs(opened.top + opened.scrollTop - opened.stageTop) < 1);
        assert.ok(Math.abs(opened.bottom + opened.scrollTop - opened.stageBottom) < 1);
        assert.equal(opened.width, viewport.device === "desktop" ? Math.min(26 * opened.rem, opened.stageWidth) : opened.stageWidth);
        assert.equal(await page.locator("#new-playlist").getAttribute("aria-label"), "New playlist");
        assert.equal(await page.locator("#sheet-back").getAttribute("aria-label"), "Back to library");
        assert.equal(await page.locator("#chips").evaluate((chips) => getComputedStyle(chips).flexWrap),
          viewport.device === "desktop" ? "wrap" : "nowrap");
        assert.equal(await page.locator("#new-playlist .sheet-add-icon").isVisible(), viewport.device !== "desktop");
        assert.equal(await page.locator("#sheet-add-folder, [data-check-duplicates]").count(), 0);
        const trackCount = await page.evaluate(async () => (await import("/src/lib/state.ts")).getState().tracks.length);
        assert.equal(await page.locator(".folders-head span").last().innerText(), `${trackCount} ${trackCount === 1 ? "track" : "tracks"}`);

        await page.locator("#new-playlist").scrollIntoViewIfNeeded();
        await page.waitForTimeout(150);
        await page.locator("#new-playlist").evaluate((button) => button.click());
        if (viewport.device !== "desktop") {
          assert.equal(await page.locator(".menu.is-phone-sheet").count(), 1);
          await page.getByRole("menuitem", { name: "Generate playlist" }).click();
        }
        assert.equal(await page.getByRole("menuitem", { name: /Generate from my taste/ }).count(), 1);
        assert.equal(await page.getByRole("menuitem", { name: "Empty playlist" }).count(), viewport.device === "desktop" ? 1 : 0);
        assert.equal(await page.locator(".menu.is-phone-sheet").count(), viewport.device === "desktop" ? 0 : 1);
        await page.keyboard.press("Escape");
        assert.equal(await page.locator(".menu").count(), 0);

        await page.locator('#library-rows [data-collection="all"]').click();
        assert.equal(await page.locator("#sheet-back .settings-back-arrow").isVisible(), true);
        assert.equal(await page.locator("#sheet-back").innerText(), "");
        assert.ok((await page.locator("#sheet-back").boundingBox()).x < (await page.locator("#sheet-title").boundingBox()).x);
        const arrowStyles = await page.evaluate(() => {
          const sample = document.createElement("div");
          sample.style.cssText = "position: fixed; visibility: hidden; display: flex";
          for (const selector of ["#settings-back", "#import-back"]) {
            const button = document.querySelector(selector).cloneNode(true);
            button.removeAttribute("hidden");
            button.removeAttribute("id");
            sample.append(button);
          }
          document.body.append(sample);
          const arrows = [document.querySelector("#sheet-back .settings-back-arrow"), ...sample.querySelectorAll(".settings-back-arrow")];
          const styles = arrows.map((arrow) => {
            const style = getComputedStyle(arrow);
            return [style.width, style.height, style.borderRightWidth, style.borderBottomWidth, style.transform];
          });
          sample.remove();
          return styles;
        });
        assert.deepEqual(arrowStyles[0], arrowStyles[1]);
        assert.deepEqual(arrowStyles[0], arrowStyles[2]);
        await page.mouse.move(0, 0);
        assert.equal(await page.locator("#sheet-back").evaluate((button) => getComputedStyle(button).backgroundColor), "rgba(0, 0, 0, 0)");
        const backBox = await page.locator("#sheet-back").boundingBox();
        assert.equal(backBox.width, backBox.height);
        assert.equal(await page.locator("#sheet-back").evaluate((button) => getComputedStyle(button).borderRadius), "50%");
        if (viewport.device === "desktop") {
          await page.locator("#sheet-back").hover();
          assert.equal(await page.locator("#sheet-back").evaluate((button) => getComputedStyle(button).backgroundColor), "rgba(255, 255, 255, 0.16)");
        }
        await page.locator("#sheet-back").click();
        assert.equal(await page.locator("#library-rows").isVisible(), true);
        assert.equal(await page.locator("#sheet-back").isVisible(), false);

        await invoke(page, "library", "openSwell");
        await finishTransition();
        const recap = await bounds();
        assert.equal(recap.width, viewport.device === "desktop" ? Math.min(34 * recap.rem, recap.stageWidth) : recap.stageWidth);
        assert.equal(recap.height, opened.height);
        await page.locator("#sheet-back").click();
        await finishTransition();
        assert.equal((await bounds()).width, opened.width);
        await page.evaluate(() => document.querySelector("#sheet-close").click());
        await finishTransition();
        const closedAgain = await bounds();
        assert.ok(Math.abs(closedAgain.right + closedAgain.scrollLeft - closedAgain.stageLeft) < 1);
      } finally {
        await context.close();
      }
    });
  }
});

test("desktop song context menus remain anchored", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await page.locator("#library-open").click();
    await page.locator('[data-collection="all"]').click();
    const row = page.locator("#library-pane [data-track]").first();
    await row.click({ button: "right" });
    assert.equal(await page.locator(".menu").count(), 1);
    assert.equal(await page.locator(".menu.is-phone-sheet, .menu-scrim").count(), 0);
    await page.keyboard.press("Escape");
  } finally {
    await context.close();
  }
});

test("playlist detail actions use a bottom sheet on phones", async (t) => {
  for (const viewport of [viewports[0], viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const touch = viewport.device !== "desktop";
      const { context, page } = await openApp({ ...viewport, hasTouch: touch });
      try {
        await page.locator("#library-open").click();
        await page.locator('[data-filter="playlists"]').click();
        await page.locator('#library-rows [data-collection="pl-late-night"]').click();
        const button = page.locator('#library-pane [data-menu="pl-late-night"]');
        if (touch) await button.tap();
        else await button.click();

        const menu = page.locator(".menu");
        assert.equal(await menu.count(), 1);
        assert.deepEqual(await menu.locator(".menu-item").allTextContents(), [
          "Play", "Shuffle", "Rename", "Delete playlist",
        ]);
        assert.equal(await page.locator(".menu.is-phone-sheet").count(), touch ? 1 : 0);
        assert.equal(await page.locator(".menu-scrim").count(), touch ? 1 : 0);
        if (touch) {
          const bounds = await menu.boundingBox();
          assert.ok(bounds);
          assert.equal(bounds.x, 0);
          assert.equal(bounds.width, viewport.width);
          assert.ok(Math.abs(bounds.y + bounds.height - viewport.height) < 1);
        }

        await page.getByRole("menuitem", { name: "Rename" }).click();
        const input = page.locator('#library-pane [aria-label="Rename playlist"]');
        await input.fill("Renamed playlist");
        await input.press("Enter");
        await page.locator("#library-pane .detail-name").getByText("Renamed playlist").waitFor();
      } finally {
        await context.close();
      }
    });
  }
});

test("library collection context menus open on right-click and long-press", async (t) => {
  for (const viewport of [viewports[0], viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const touch = viewport.device !== "desktop";
      const { context, page } = await openApp({ ...viewport, hasTouch: touch });
      const cdp = touch ? await context.newCDPSession(page) : null;
      const openContextMenu = async (row) => {
        if (!cdp) {
          await row.locator(".entry-text").click({ button: "right" });
          return;
        }
        const box = await row.locator(".entry-text").boundingBox();
        const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
        await page.waitForTimeout(650);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      };
      try {
        await page.locator("#library-open").click();
        await openContextMenu(page.locator('#library-rows [data-collection="all"]'));
        assert.equal(await page.getByRole("menuitem", { name: "Play", exact: true }).count(), 1);
        assert.equal(await page.getByRole("menuitem", { name: "Shuffle", exact: true }).count(), 1);
        assert.equal(await page.getByRole("menuitem", { name: "Rename" }).count(), 0);
        assert.equal(await page.locator(".menu.is-phone-sheet").count(), touch ? 1 : 0);
        assert.equal(await page.locator("#sheet-back").isVisible(), false);
        await page.keyboard.press("Escape");
        if (touch) {
          await page.locator('#library-rows [data-collection="all"] .entry-text').tap();
          assert.equal(await page.locator("#sheet-back").isVisible(), true);
          await page.locator("#sheet-back").click();
        }

        await page.locator('[data-filter="playlists"]').click();
        await openContextMenu(page.locator('#library-rows [data-collection="pl-for-you"]'));
        assert.equal(await page.getByRole("menuitem", { name: "Rename" }).count(), 1);
        assert.equal(await page.getByRole("menuitem", { name: "Delete playlist" }).count(), 1);
        assert.equal(await page.locator("#sheet-back").isVisible(), false);
        await page.getByRole("menuitem", { name: "Rename" }).click();
        assert.equal(await page.locator('#library-rows [aria-label="Rename playlist"]').isVisible(), true);
      } finally {
        await context.close();
      }
    });
  }
});

test("phone library uses redesigned actions and creates playlists in a sheet", async (t) => {
  for (const viewport of [viewports[2], viewports[3], viewports[4], viewports[5]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: true });
      try {
        await page.locator("#library-open").click();
        assert.equal(await page.locator("#sheet-sort").evaluate((button) => getComputedStyle(button).backgroundColor), "rgba(0, 0, 0, 0)");
        assert.equal(await page.locator('[data-filter="all"]').evaluate((button) => getComputedStyle(button).borderRadius), "0px");
        assert.equal(await page.locator("#folders").isVisible(), true);
        assert.match(await page.locator("#folders").innerText(), /tracks? in the library/);
        await page.locator("#sheet-sort").click();
        assert.equal(await page.locator(".menu.is-phone-sheet .menu-title").innerText(), "Sort by");
        await page.mouse.click(5, 5);
        assert.equal(await page.locator(".menu").count(), 0);
        assert.equal(await page.locator("#sheet").evaluate((sheet) => sheet.classList.contains("is-open")), true);
        await page.locator("#sheet-sort").click();
        assert.equal(await page.getByRole("menuitemradio", { name: "A to Z" }).getAttribute("aria-checked"), "true");
        await page.getByRole("menuitemradio", { name: "Most songs" }).click();
        assert.equal(await page.locator("#sheet-sort-label").innerText(), "Most songs");
        await page.locator("#new-playlist").click();
        await page.getByRole("menuitem", { name: "New playlist" }).click();
        await page.locator("#confirm-accept").click();
        assert.equal(await page.locator("#confirm-dialog").isVisible(), true);
        await page.locator("#confirm-input").fill("Phone playlist");
        await page.locator("#confirm-accept").click();
        await page.waitForFunction(async () =>
          (await import("/src/lib/state.ts")).getState().collections.some((item) => item.name === "Phone playlist"));
        await page.locator('[data-collection="all"]').click();
        assert.equal(await page.locator("#sheet-title").innerText(), "All songs");
        assert.equal(await page.locator("#sheet-back .settings-back-arrow").isVisible(), true);
        assert.equal(await page.locator("#folders").isVisible(), false);
        await page.locator("#sheet-back").click();
        assert.equal(await page.locator("#sheet-title").innerText(), "Library");
        assert.equal(await page.locator("#folders").isVisible(), true);
        await page.locator("#new-playlist").click();
        await page.getByRole("menuitem", { name: "Import music" }).click();
        assert.equal(await page.locator("#import-nav").isVisible(), true);
      } finally {
        await context.close();
      }
    });
  }
});

test("phone library actions stay within safe areas in portrait and landscape", async (t) => {
  for (const viewport of [viewports[3], { ...viewports[3], name: "Android landscape", width: 640, height: 320 }]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        const safe = { top: 24, right: 18, bottom: 16, left: 12 };
        await page.evaluate(async (insets) => (await import("/src/lib/device.ts")).applyInsets(insets), safe);
        const withinSafeArea = async (selector) => {
          const rect = await page.locator(selector).boundingBox();
          assert.ok(rect);
          const bounds = `${selector}: ${JSON.stringify(rect)}`;
          assert.ok(rect.x >= safe.left && rect.y >= safe.top, bounds);
          assert.ok(rect.x + rect.width <= viewport.width - safe.right, bounds);
          assert.ok(rect.y + rect.height <= viewport.height - safe.bottom, bounds);
        };
        await page.locator("#library-open").click();
        await page.locator("#sheet").evaluate(
          (sheet) => Promise.all(sheet.getAnimations().map((animation) => animation.finished)),
        );
        await withinSafeArea("#new-playlist");
        await page.locator("#sheet-sort").click();
        await withinSafeArea(".menu-item:first-of-type");
        await page.keyboard.press("Escape");
        await page.locator("#new-playlist").click();
        await page.getByRole("menuitem", { name: "New playlist" }).click();
        await withinSafeArea("#confirm-input");
        await withinSafeArea("#confirm-accept");
        await page.locator("#confirm-cancel").click();
        await page.locator("#confirm-dialog").waitFor({ state: "hidden" });
        await page.locator("#new-playlist").click();
        await page.getByRole("menuitem", { name: "Import music" }).click();
        await page.locator("#import-nav").waitFor({ state: "visible" });
        await page.locator("#import-dialog").evaluate(
          (dialog) => Promise.all(dialog.getAnimations().map((animation) => animation.finished)),
        );
        await withinSafeArea("#import-close");
        await selectImportSection(page, "link");
        await withinSafeArea("#import-link-url");
      } finally {
        await context.close();
      }
    });
  }
});

test("phone import overview stays visible without tabs or expandable history", async (t) => {
  for (const viewport of [viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: true });
      try {
        await page.evaluate(() => {
          const internals = window.__TAURI_INTERNALS__;
          const invoke = internals.invoke;
          window.__logOpened = false;
          internals.invoke = (command, ...args) => {
            if (command === "open_import_log") {
              window.__logOpened = true;
              return Promise.resolve();
            }
            return invoke(command, ...args);
          };
        });
        await page.locator("#import-open").click();
        const overview = page.locator("#import-phone-overview");
        assert.equal(await overview.isVisible(), true);
        assert.equal(await overview.locator("details").count(), 0);
        assert.match(await overview.innerText(), /About permissions and playlists/i);
        assert.match(await overview.innerText(), /Wave playlists match songs in your library/);
        assert.match(await overview.innerText(), /Recent imports/i);
        assert.match(await page.locator("#import-history").innerText(), /Late Night Drive/);
        assert.equal(await page.locator("#import-history").count(), 1);
        assert.equal(await page.locator("#import-dialog [role=tablist]").count(), 0);

        await page.evaluate(async () => {
          const state = await import("/src/lib/state.ts");
          state.getState().recentImports = [];
          state.setNotice("History cleared");
        });
        assert.match(await page.locator("#import-history").innerText(), /Nothing imported yet/);
        if (viewport.device === "linuxPhone") {
          await page.locator('#import-phone-overview [data-import="log"]').click();
          assert.equal(await page.evaluate(() => window.__logOpened), true);
        }

        for (const section of ["local", "link", "tools"]) {
          await selectImportSection(page, section);
          assert.equal(await page.locator(`#import-panel-${section}`).isVisible(), true);
          assert.equal(await page.locator("#import-nav").isVisible(), false);
          assert.equal(await page.locator("#import-dialog [role=tablist]").count(), 0);
          if (section === "link") {
            await page.evaluate(async () => {
              const state = await import("/src/lib/state.ts");
              state.getState().recentImports = [{ source: "files", name: "New <song>", detail: "1 song" }];
              state.setNotice("History updated");
            });
          }
          await page.locator("#import-back").click();
          assert.equal(await overview.isVisible(), true);
        }
        assert.match(await page.locator("#import-history").innerText(), /New <song>/);
        assert.equal(await page.locator("#import-history b").count(), 0);
      } finally {
        await context.close();
      }
    });
  }
});

test("phone import tools apply all actions to the selected collection", async (t) => {
  for (const viewport of [viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: true });
      try {
        const collection = await page.evaluate(async () => {
          const { getState } = await import("/src/lib/state.ts");
          return getState().collections.find((item) => item.id !== "all" && item.trackIds.length > 0);
        });
        assert.ok(collection);
        await page.evaluate(() => {
          const internals = window.__TAURI_INTERNALS__;
          const invoke = internals.invoke;
          window.__fetchCalls = [];
          internals.invoke = (command, ...args) => {
            if (["fetch_lyrics", "fetch_covers", "fetch_genres"].includes(command)) {
              window.__fetchCalls.push({ command, trackIds: args[0].trackIds });
              return new Promise(() => {});
            }
            return invoke(command, ...args);
          };
        });
        await page.locator("#import-open").click();
        assert.equal(await page.locator("#import-nav").isVisible(), true);
        await selectImportSection(page, "tools");
        const combo = page.locator('[data-combo="tools"]');
        await combo.fill(collection.name);
        await page.locator(`[data-picker-set="${collection.id}"]`).click();
        for (const action of ["lyrics", "covers", "genres"]) {
          await page.locator(`[data-import="${action}"]`).click();
        }
        await page.waitForFunction(() => window.__fetchCalls.length === 3);
        const calls = await page.evaluate(() => window.__fetchCalls);
        assert.deepEqual(calls.map((call) => call.command), ["fetch_lyrics", "fetch_covers", "fetch_genres"]);
        for (const call of calls) assert.deepEqual(call.trackIds, collection.trackIds);
        await page.locator("#import-back").click();
        assert.equal(await page.locator("#import-nav").isVisible(), true);
        await selectImportSection(page, "tools");
        assert.equal(await combo.inputValue(), collection.name);
      } finally {
        await context.close();
      }
    });
  }
});

test("song context menus use a phone sheet before deletion", async (t) => {
  for (const viewport of [
    viewports[2],
    viewports[4],
    { ...viewports[3], name: "Android landscape", width: 640, height: 320 },
  ]) {
    await t.test(viewport.name, async () => {
      const initialViewport = viewport.height < 400 ? { ...viewport, width: 360, height: 720 } : viewport;
      const { context, page } = await openApp({ ...initialViewport, hasTouch: true });
      const session = await context.newCDPSession(page);
      try {
        await page.evaluate(async () => {
          (await import("/src/lib/device.ts")).applyInsets({ top: 24, right: 10, bottom: 16, left: 10 });
        });
        await page.locator("#library-open").click();
        await page.locator('[data-collection="all"]').click();
        const row = page.locator("#library-pane [data-track]").first();
        await row.waitFor({ state: "visible" });
        const id = await row.getAttribute("data-track");
        const rect = await row.boundingBox();
        assert.ok(rect);
        await session.send("Input.dispatchTouchEvent", {
          type: "touchStart", touchPoints: [{ x: rect.x + 20, y: rect.y + rect.height / 2 }],
        });
        await page.waitForTimeout(650);
        await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        const menu = page.locator(".menu.is-phone-sheet");
        await menu.waitFor({ state: "visible" });
        const bounds = await menu.boundingBox();
        assert.ok(bounds);
        assert.equal(bounds.x, 0);
        assert.equal(bounds.width, initialViewport.width);
        assert.ok(bounds.y >= 24);
        assert.ok(Math.abs(bounds.y + bounds.height - initialViewport.height) < 1);
        assert.equal(await page.locator(".menu-scrim").count(), 1);
        await page.mouse.click(5, 5);
        assert.equal(await menu.count(), 0);
        assert.equal(await page.locator("#sheet").evaluate((sheet) => sheet.classList.contains("is-open")), true);

        if (initialViewport !== viewport) {
          await page.setViewportSize({ width: viewport.width, height: viewport.height });
        }
        await row.evaluate((element) => element.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 150, clientY: 300 }),
        ));
        assert.equal(await menu.count(), 1);
        const rotatedBounds = await menu.boundingBox();
        assert.ok(rotatedBounds);
        assert.equal(rotatedBounds.width, viewport.width);
        assert.ok(rotatedBounds.y >= 24);
        assert.ok(Math.abs(rotatedBounds.y + rotatedBounds.height - viewport.height) < 1);
        await page.getByRole("menuitem", { name: "Delete song" }).click();
        await page.locator("#confirm-dialog").waitFor({ state: "visible" });
        assert.equal(await page.locator("#confirm-title").textContent(), "Delete song");
        const bottom = await page.locator(".confirm-panel").evaluate((panel) => panel.getBoundingClientRect().bottom);
        assert.ok(Math.abs(bottom - viewport.height) < 1);
        await page.locator("#confirm-cancel").click();
        await page.locator("#confirm-dialog").waitFor({ state: "hidden" });
        assert.equal(await page.locator("#sheet").evaluate((sheet) => sheet.classList.contains("is-open")), true);
        assert.equal(await page.evaluate(async (trackId) =>
          (await import("/src/lib/state.ts")).getState().tracksById.has(trackId), id), true);
        await page.evaluate(() => document.querySelector("#sheet-close").click());
        await page.evaluate(async () => {
          const { openMenu } = await import("/src/ui/popup-menu.ts");
          openMenu(document.querySelector("#search-open"), [{ label: "Test", action() {} }]);
        });
        assert.equal(await page.locator(".menu.is-phone-sheet").isVisible(), true);
        await page.keyboard.press("Escape");
      } finally {
        await session.detach();
        await context.close();
      }
    });
  }
});

test("modal content keeps its width when scrolling starts and stops", async (t) => {
  for (const viewport of [viewports[0], viewports[1], viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport === viewports[1] ? viewports[0] : viewport);
      try {
        await invoke(page, "modal-import", "openImport");
        await selectImportSection(page, "local");
        if (viewport === viewports[1]) {
          await page.setViewportSize({ width: viewport.width, height: viewport.height });
        }
        const result = await page.locator("#import-body").evaluate((body) => {
          const dialog = body.closest("dialog");
          const marker = document.createElement("div");
          const button = document.createElement("button");
          const extra = document.createElement("div");
          marker.style.height = "20px";
          extra.hidden = true;
          extra.style.height = "2000px";
          button.textContent = "Toggle content";
          button.addEventListener("click", () => { extra.hidden = !extra.hidden; });
          body.replaceChildren(button, marker, extra);
          const measure = () => {
            const rect = marker.getBoundingClientRect();
            return {
              left: rect.left,
              width: rect.width,
              dialogWidth: dialog.getBoundingClientRect().width,
              scrollable: body.scrollHeight > body.clientHeight,
            };
          };
          body.style.scrollbarGutter = "auto";
          body.style.setProperty("--dialog-scrollbar-width", "0px");
          const original = measure();
          body.style.removeProperty("scrollbar-gutter");
          body.style.removeProperty("--dialog-scrollbar-width");
          const before = measure();
          button.click();
          const during = measure();
          body.scrollTop = 50;
          const scrollTop = body.scrollTop;
          button.click();
          const after = measure();
          return { original, before, during, after, scrollTop, gutter: getComputedStyle(body).scrollbarGutter };
        });
        assert.equal(result.gutter, "stable");
        assert.equal(result.original.scrollable, false);
        assert.equal(result.before.scrollable, false);
        assert.equal(result.during.scrollable, true);
        assert.equal(result.after.scrollable, false);
        assert.ok(result.scrollTop > 0);
        for (const state of [result.before, result.during, result.after]) {
          assert.ok(Math.abs(state.width - result.original.width) < 1, JSON.stringify(result));
          assert.ok(Math.abs(state.left - result.original.left) < 1, JSON.stringify(result));
          assert.ok(Math.abs(state.dialogWidth - result.original.dialogWidth) < 1, JSON.stringify(result));
        }
      } finally {
        await context.close();
      }
    });
  }
});

test("phone scrollbars reach the screen edge without moving content", async (t) => {
  for (const viewport of [
    viewports[2],
    viewports[4],
    { ...viewports[2], name: "Android landscape", width: 720, height: 360 },
    { ...viewports[4], name: "Linux phone landscape", width: 720, height: 360 },
    { ...viewports[2], name: "Android tablet", width: 1024, height: 800 },
  ]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        await page.evaluate(async () => {
          window.__WAVE_INSETS__ = { top: 0, right: 24, bottom: 0, left: 0 };
          (await import("/src/lib/device.ts")).applyInsets();
        });
        const checkEdge = async (scroller, content, baseline) => {
          await page.locator(content).first().waitFor({ state: "attached" });
          await page.locator(scroller).evaluate(async (element) => {
            for (let parent = element; parent; parent = parent.parentElement) {
              await Promise.all(parent.getAnimations().map((animation) => animation.finished));
            }
          });
          const result = await page.evaluate(({ scroller, content, baseline }) => {
            const style = document.createElement("style");
            style.textContent = baseline;
            document.head.append(style);
            const measure = () => {
              const scroll = document.querySelector(scroller).getBoundingClientRect();
              const child = document.querySelector(content).getBoundingClientRect();
              return { right: scroll.right, left: child.left, width: child.width };
            };
            const before = measure();
            style.remove();
            return { before, after: measure(), screen: innerWidth };
          }, { scroller, content, baseline });
          assert.ok(Math.abs(result.after.right - result.screen) < 1, `${scroller}: ${JSON.stringify(result)}`);
          assert.ok(Math.abs(result.after.left - result.before.left) < 1, `${content}: ${JSON.stringify(result)}`);
          assert.ok(Math.abs(result.after.width - result.before.width) < 1, `${content}: ${JSON.stringify(result)}`);
        };

        await invoke(page, "library", "openSwell");
        await page.locator("#sheet").evaluate(
          (sheet) => Promise.all(sheet.getAnimations().map((animation) => animation.finished)),
        );
        await checkEdge("#library", "#library-pane .detail-head",
          ".sheet-list { margin-right: 0 !important; padding-right: 0.25rem !important; }");
        await page.evaluate(() => document.querySelector("#sheet-close").click());

        await page.locator("#settings-open").click();
        if (!await page.locator("#settings-dialog").evaluate((dialog) => dialog.open)) {
          await page.locator('#settings-drop-list [data-command="open-settings"]').click();
        }
        await checkEdge("#settings-categories", "#settings-categories .settings-category-button",
          ".tabbed-layout { margin-right: 0 !important; } .tabbed-nav { padding-right: max(0px, 1.25rem - var(--dialog-scrollbar-width, 0px)) !important; }");
        await page.locator('[data-category="playback"]').click();
        await checkEdge("#settings-body", "#settings-body .settings-section",
          ".tabbed-layout { margin-right: 0 !important; } .tabbed-body { padding-right: max(0px, 1.25rem - var(--dialog-scrollbar-width, 0px)) !important; }");
        await page.locator("#settings-close").click();

        await page.evaluate(async () => {
          (await import("/src/ui/modal-import.ts")).openImport(document.querySelector("#sheet-close"));
        });
        await checkEdge("#import-nav", "#import-nav .import-nav-item",
          ".tabbed-layout { margin-right: 0 !important; } .tabbed-nav { padding-right: max(0px, 1.25rem - var(--dialog-scrollbar-width, 0px)) !important; }");
        await page.locator("#import-close").click();

        await invoke(page, "page-equaliser", "openEq");
        await checkEdge("#eq-side", "#eq-side .eq-group",
          ".eq-body { margin-right: 0 !important; } .eq-side { padding-right: max(0px, 1.25rem - var(--dialog-scrollbar-width, 0px)) !important; }");
        await page.locator("#eq-close").click();

        await invoke(page, "page-song-editor", "openSongEditor", await firstTrack(page));
        const editorGutter = viewport.width <= 960 || viewport.height <= 608 ? "stable" : "auto";
        const editorBaseline = `.song-editor-body { margin-right: 0 !important; padding-right: 0 !important; scrollbar-gutter: ${editorGutter} !important; }` +
          ".song-editor-lower { margin-right: 0 !important; }" +
          ".song-editor-cuts-panel, .song-editor-lyrics-panel { padding-right: 0.75rem !important; }" +
          ".song-editor-lines { margin-right: 0 !important; padding-right: max(0px, 0.3rem - var(--dialog-scrollbar-width, 0px)) !important; }";
        await checkEdge("#song-editor-lyrics-panel", ".song-editor-lyrics-head", editorBaseline);
        await checkEdge("#song-editor-lines", "#song-editor-lines-content", editorBaseline);
        await page.locator("#song-editor-tab-cuts").click();
        await checkEdge("#song-editor-cuts-panel", ".song-editor-cuts-heading", editorBaseline);
      } finally {
        await context.close();
      }
    });
  }
});

test("continuous Wave Swell scrolling does not repeatedly restyle its scrollbar", async () => {
  const { context, page } = await openApp({ ...viewports[2], hasTouch: true });
  try {
    await invoke(page, "library", "openSwell");
    const changes = await page.locator("#library").evaluate(async (list) => {
      const extra = document.createElement("div");
      extra.style.height = "3000px";
      list.querySelector(".swell").append(extra);
      list.scrollTop = 0;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      list.style.removeProperty("--scrollbar-thumb");
      let writes = 0;
      const observer = new MutationObserver(() => { writes += 1; });
      observer.observe(list, { attributes: true, attributeFilter: ["style"] });
      for (let index = 0; index < 12; index += 1) {
        list.scrollTop += 20;
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      observer.disconnect();
      return { writes, scrollTop: list.scrollTop };
    });
    assert.ok(changes.scrollTop > 0);
    assert.equal(changes.writes, 1);
  } finally {
    await context.close();
  }
});

test("scrollbars appear while scrolling and fade independently", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.evaluate(() => {
      const parent = document.createElement("div");
      parent.id = "scrollbar-test-parent";
      parent.style.cssText = "position: fixed; top: 50px; left: 50px; z-index: 1000; width: 150px; height: 150px; overflow: auto";
      parent.innerHTML = '<div style="height: 300px"><div id="scrollbar-test-child" style="height: 100px; overflow: auto"><div style="width: 300px; height: 300px"></div></div></div>';
      document.body.append(parent);
    });

    const child = page.locator("#scrollbar-test-child");
    const parent = page.locator("#scrollbar-test-parent");
    const thumb = (element) => getComputedStyle(element).getPropertyValue("--scrollbar-thumb").trim();
    assert.equal(await child.evaluate(thumb), "transparent");
    assert.equal(await parent.evaluate(thumb), "transparent");

    await child.hover();
    await page.mouse.wheel(0, 40);
    await page.waitForFunction(() => document.querySelector("#scrollbar-test-child").style.getPropertyValue("--scrollbar-thumb") !== "");
    assert.ok(await child.evaluate((element) => element.scrollTop) > 0);
    assert.equal(await child.evaluate(thumb), "rgba(255, 255, 255, 0.16)");
    assert.equal(await parent.evaluate(thumb), "transparent");
    assert.match(await child.evaluate((element) => getComputedStyle(element).scrollbarColor), /rgba\(255, 255, 255, 0\.16\)/);
    assert.equal(await child.evaluate((element) => getComputedStyle(element, "::-webkit-scrollbar-thumb").backgroundColor), "rgba(255, 255, 255, 0.16)");
    assert.equal(await child.evaluate((element) => getComputedStyle(element, "::-webkit-scrollbar-corner").backgroundColor), "rgba(0, 0, 0, 0)");
    assert.equal(await page.locator("#results-list").evaluate((element) => getComputedStyle(element).scrollbarWidth), "none");

    await page.waitForFunction(() => {
      const value = document.querySelector("#scrollbar-test-child").style.getPropertyValue("--scrollbar-thumb");
      const opacity = Number(value.match(/,\s*([\d.]+)\)$/)?.[1]);
      return opacity > 0 && opacity < 0.16;
    });
    await child.evaluate((element) => { element.scrollLeft += 40; });
    await page.waitForFunction(() => document.querySelector("#scrollbar-test-child").style.getPropertyValue("--scrollbar-thumb") === "rgba(255, 255, 255, 0.16)");
    await page.waitForFunction(() => document.querySelector("#scrollbar-test-child").style.getPropertyValue("--scrollbar-thumb") === "");
    assert.equal(await child.evaluate(thumb), "transparent");

    await page.emulateMedia({ reducedMotion: "reduce" });
    await child.evaluate((element) => {
      window.scrollbarChanges = [];
      new MutationObserver(() => window.scrollbarChanges.push(element.style.getPropertyValue("--scrollbar-thumb")))
        .observe(element, { attributes: true, attributeFilter: ["style"] });
      element.scrollTop += 40;
    });
    await page.waitForFunction(() => window.scrollbarChanges.includes(""));
    assert.deepEqual(await page.evaluate(() => window.scrollbarChanges), ["rgba(255, 255, 255, 0.16)", ""]);
  } finally {
    await context.close();
  }
});

test("scrollbars appear when their tracks are hovered", async () => {
  const hoverBrowser = await chromium.launch({
    executablePath: process.env.WAVE_TEST_BROWSER || undefined,
    headless: true,
    ignoreDefaultArgs: ["--hide-scrollbars"],
  });
  try {
    const { context, page } = await openApp(viewports[0], hoverBrowser);
    try {
      await page.evaluate(() => {
        const parent = document.createElement("div");
        parent.id = "scrollbar-hover-parent";
        parent.style.cssText = "position: fixed; top: 50px; left: 50px; z-index: 1000; width: 220px; height: 220px; overflow: auto; background: black";
        parent.innerHTML = '<div style="width: 440px; height: 440px"><div id="scrollbar-hover-child" style="width: 100px; height: 100px; overflow: auto"><div style="width: 400px; height: 400px"></div></div></div>';
        document.body.append(parent);
      });

      const child = page.locator("#scrollbar-hover-child");
      const parent = page.locator("#scrollbar-hover-parent");
      const bounds = await child.boundingBox();
      const colour = (element) => getComputedStyle(element).scrollbarColor;
      assert.equal(await child.evaluate((element) => element.offsetWidth > element.clientWidth), true);
      await page.mouse.move(bounds.x + 30, bounds.y + 30);
      const hidden = await child.evaluate(colour);
      const before = await child.screenshot();

      await page.mouse.move(bounds.x + bounds.width - 5, bounds.y + 70);
      assert.match(await child.evaluate(colour), /rgba\(255, 255, 255, 0\.16\)/);
      assert.equal(await parent.evaluate(colour), hidden);
      assert.equal(before.equals(await child.screenshot()), false);

      await child.evaluate((element) => { element.scrollTop = 40; });
      await page.waitForFunction(() => document.querySelector("#scrollbar-hover-child").style.getPropertyValue("--scrollbar-thumb") !== "");
      await page.waitForFunction(() => document.querySelector("#scrollbar-hover-child").style.getPropertyValue("--scrollbar-thumb") === "");
      assert.match(await child.evaluate(colour), /rgba\(255, 255, 255, 0\.16\)/);

      await page.mouse.move(bounds.x + bounds.width - 5, bounds.y + 20);
      await page.mouse.down();
      await page.mouse.move(bounds.x + bounds.width - 5, bounds.y + 55, { steps: 4 });
      await page.mouse.up();
      assert.ok(await child.evaluate((element) => element.scrollTop) > 40);
      await page.waitForFunction(() => document.querySelector("#scrollbar-hover-child").style.getPropertyValue("--scrollbar-thumb") === "");

      await page.mouse.move(bounds.x + 70, bounds.y + bounds.height - 5);
      assert.match(await child.evaluate(colour), /rgba\(255, 255, 255, 0\.16\)/);
      await page.mouse.move(bounds.x + 30, bounds.y + 30);
      assert.equal(await child.evaluate(colour), hidden);
      await child.dispatchEvent("pointermove", {
        pointerType: "touch",
        clientX: bounds.x + bounds.width - 5,
        clientY: bounds.y + 70,
      });
      assert.equal(await child.evaluate(colour), hidden);
    } finally {
      await context.close();
    }
  } finally {
    await hoverBrowser.close();
  }
});

test("library transitions do not introduce horizontal scrolling", async (t) => {
  for (const viewport of [viewports[0], viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await page.locator("#library-open").click();
        await page.locator("#sheet").evaluate(
          (element) => Promise.all(element.getAnimations().map((animation) => animation.finished)),
        );

        for (const [trigger, panel] of [
          ['[data-collection="all"]', "#library-pane"],
          ["#sheet-back", "#library-rows"],
          ['[data-filter="playlists"]', "#library-rows"],
        ]) {
          const frames = await page.evaluate(({ trigger, panel }) => {
            document.querySelector(trigger).click();
            const animation = document.querySelector(panel).getAnimations()[0];
            if (!animation) return null;
            animation.pause();
            const duration = animation.effect.getTiming().duration;
            const list = document.querySelector("#library");
            const samples = [0, duration / 2, duration - 1].map((time) => {
              animation.currentTime = time;
              const style = getComputedStyle(list);
              return {
                horizontalScroll: ["auto", "scroll"].includes(style.overflowX)
                  && list.scrollWidth > list.clientWidth,
                verticalOverflow: style.overflowY,
              };
            });
            animation.finish();
            return samples;
          }, { trigger, panel });
          assert.ok(frames, `No animation for ${trigger}`);
          for (const frame of frames) {
            assert.equal(frame.horizontalScroll, false, `Horizontal scrolling during ${trigger}`);
            assert.equal(frame.verticalOverflow, "auto");
          }
        }

        await page.locator('[data-filter="all"]').click();
        await page.locator('[data-collection="all"]').click();
        const scrollTop = await page.locator("#library").evaluate((list) => {
          list.scrollTop = 200;
          return list.scrollTop;
        });
        assert.ok(scrollTop > 0, "The collection can still scroll vertically");
      } finally {
        await context.close();
      }
    });
  }
});

test("library transitions remain horizontal and dialog tabs move vertically", async (t) => {
  for (const viewport of [viewports[0], viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      const transition = (trigger, panel) => page.evaluate(({ trigger, panel }) => {
        document.querySelector(trigger).click();
        const animations = document.querySelector(panel).getAnimations();
        const animation = animations.at(-1);
        const start = animation?.effect.getKeyframes()[0].transform ?? null;
        animation?.finish();
        return { start, count: animations.length };
      }, { trigger, panel });
      try {
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await page.locator("#library-open").click();
        assert.equal((await transition('[data-filter="playlists"]', "#library-rows")).start, "translateX(1.75rem)");
        assert.equal((await transition('[data-filter="all"]', "#library-rows")).start, "translateX(-1.75rem)");
        assert.equal((await transition('[data-collection="all"]', "#library-pane")).start, "translateX(1.75rem)");
        assert.equal((await transition("#sheet-back", "#library-rows")).start, "translateX(-1.75rem)");
        await page.locator("#sheet-close").click();

        await page.locator("#settings-open").click();
        if (viewport.device === "desktop") {
          assert.equal((await transition('[data-category="appearance"]', "#settings-body")).start, "translateY(1.75rem)");
          assert.equal((await transition('[data-category="playback"]', "#settings-body")).start, "translateY(-1.75rem)");
        } else {
          assert.equal((await transition('[data-category="playback"]', "#settings-body")).start, "translateX(1.75rem)");
          assert.equal((await transition("#settings-back", "#settings-categories")).start, "translateX(-1.75rem)");
        }
        await page.locator("#settings-close").click();
        await page.locator("#settings-dialog").waitFor({ state: "hidden" });

        await page.locator("#import-open").click();
        const tab = (name) => `.import-nav [data-import-tab="${name}"]`;
        if (viewport.device !== "desktop") {
          assert.equal((await transition('.import-nav [data-import-tab="local"]', '[data-import-panel="local"]')).start, "translateX(1.75rem)");
          assert.equal((await transition("#import-back", "#import-nav")).start, "translateX(-1.75rem)");
          assert.equal((await transition(tab("link"), '[data-import-panel="link"]')).start, "translateX(1.75rem)");
          assert.equal((await transition("#import-back", "#import-nav")).start, "translateX(-1.75rem)");
        } else {
          assert.equal((await transition(tab("link"), '[data-import-panel="link"]')).start, "translateY(1.75rem)");
          assert.equal((await transition(tab("local"), '[data-import-panel="local"]')).start, "translateY(-1.75rem)");
        }
        await page.evaluate(async () => (await import("/src/lib/state.ts")).updateSettings({ reduceMotion: "on" }));
        await page.waitForFunction(() => document.documentElement.classList.contains("is-reduced-motion"));
        assert.equal((await transition(tab("link"), '[data-import-panel="link"]')).count, 0);
      } finally {
        await context.close();
      }
    });
  }
});

test("import and settings sidebar tabs share dimensions at desktop widths", async (t) => {
  for (const width of [1200, 640, 480]) {
    await t.test(`${width}px`, async () => {
      const { context, page } = await openApp({ ...viewports[0], width });
      const dimensions = (nav, button) => page.evaluate(({ nav, button }) => {
        const sidebar = document.querySelector(nav);
        const item = document.querySelector(button);
        const icon = item.querySelector(".tabbed-nav-icon");
        return {
          sidebar: sidebar.offsetWidth,
          width: item.offsetWidth,
          height: item.offsetHeight,
          iconWidth: icon.offsetWidth,
          iconHeight: icon.offsetHeight,
        };
      }, { nav, button });
      try {
        await invoke(page, "modal-settings", "openSettings");
        const settings = await dimensions("#settings-categories", ".settings-category-button");
        await page.locator("#settings-close").click();
        await page.locator("#settings-dialog").waitFor({ state: "hidden" });
        await invoke(page, "modal-import", "openImport");
        const importing = await dimensions("#import-nav", ".import-nav-item");
        assert.deepEqual(importing, settings);
      } finally {
        await context.close();
      }
    });
  }
});

test("popup backdrops ignore releases from inside", async (t) => {
  const { context, page } = await openApp(viewports[0]);
  const popups = [
    { name: "search", popup: "#search-modal", inside: "#search", open: () => page.locator("#search-open").click() },
    { name: "theme", popup: "#theme-dialog", inside: "#picker-hex", open: () => invoke(page, "modal-theme", "openTheme") },
    { name: "settings", popup: "#settings-dialog", inside: ".settings-head h2", open: () => page.locator("#settings-open").click() },
    { name: "import", popup: "#import-dialog", inside: "#import-title", open: () => page.locator("#import-open").click() },
    { name: "update", popup: "#update-dialog", inside: "#update-title", open: () => invoke(page, "modal-update", "openUpdate") },
    {
      name: "confirmation", popup: "#confirm-dialog", inside: "#confirm-title",
      open: () => invoke(page, "popup-confirm", "confirmDialog", { title: "Test", message: "Test", confirmLabel: "Confirm" }),
    },
    {
      name: "duplicate review", popup: "#duplicate-dialog", inside: "#duplicate-title",
      open: () => invoke(page, "modal-duplicates", "openDuplicateReview"),
    },
    { name: "seek", popup: "#seek-dialog", inside: "#seek-title", open: () => invoke(page, "popup-seek-time", "openSeekTime") },
    {
      name: "track editor", popup: "#track-editor-dialog", inside: "#track-editor-title",
      open: async () => invoke(page, "modal-track-editor", "openTrackEditor", await firstTrack(page)),
    },
  ];
  try {
    for (const entry of popups) {
      await t.test(entry.name, async () => {
        await page.reload();
        await page.waitForFunction(async () => {
          const { getState } = await import("/src/lib/state.ts");
          return getState().ready && !document.documentElement.classList.contains("is-starting");
        });
        await entry.open();
        const popup = page.locator(entry.popup);
        await popup.waitFor({ state: "visible" });
        await page.locator(entry.inside).hover();
        await page.mouse.down();
        await page.mouse.move(5, 5);
        await page.mouse.up();
        assert.equal(await popup.evaluate((element) => element.classList.contains("is-closed")), false);

        await page.mouse.down();
        assert.equal(await popup.evaluate((element) => element.classList.contains("is-closed")), true);
        await page.mouse.up();
      });
    }
  } finally {
    await context.close();
  }
});

test("Android paths respond to taps in the song editor and library settings", async () => {
  const { context, page } = await openApp({ ...viewports[2], hasTouch: true });
  try {
    const file = "content://com.android.externalstorage.documents/document/primary%3AMusic%2FSong%20%26%20More.mp3";
    const { trackId, root } = await page.evaluate(async (path) => {
      const { getState } = await import("/src/lib/state.ts");
      const state = getState();
      const track = state.tracks[0];
      track.path = path;
      const internals = window.__TAURI_INTERNALS__;
      const invoke = internals.invoke;
      window.__openedPaths = [];
      internals.invoke = async (command, ...args) => {
        if (command === "open_app_path") {
          window.__openedPaths.push(args[0]);
          return;
        }
        return invoke(command, ...args);
      };
      return { trackId: track.id, root: state.root };
    }, file);

    await invoke(page, "modal-track-editor", "openTrackEditor", trackId);
    const songPath = page.locator("#track-editor-path button.path-link");
    assert.equal(await songPath.getAttribute("data-reveal-path"), file);
    assert.equal(await songPath.evaluate((button) => getComputedStyle(button).textDecorationLine), "underline");
    await songPath.tap();
    await page.locator("#track-editor-cancel").tap();
    await page.locator("#track-editor-dialog").waitFor({ state: "hidden" });
    await page.locator("#settings-open").tap();
    await page.locator('[data-category="library"]').tap();
    await page.locator('#settings-body button[data-reveal-kind="directory"]').tap();
    assert.deepEqual(await page.evaluate(() => window.__openedPaths), [
      { path: file, reveal: true },
      { path: root, reveal: false },
    ]);
  } finally {
    await context.close();
  }
});

test("duplicate review opens from Library settings and lets a whole card select or open a copy", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    const latestTrackId = await page.evaluate(async () => {
      const { getState } = await import("/src/lib/state.ts");
      const state = getState();
      const base = state.tracks[0];
      const old = {
        ...base,
        id: "duplicate-ui-old",
        title: "Duplicate UI test",
        artist: "Duplicate UI artist",
        path: "C:/Music/duplicate-old.mp3",
        relativePath: "Songs/duplicate-old.mp3",
        addedAt: 1,
      };
      const latest = {
        ...old,
        id: "duplicate-ui-latest",
        path: "C:/Music/duplicate-latest.mp3",
        relativePath: "Songs/duplicate-latest.mp3",
        addedAt: 2,
      };
      state.tracks = [...state.tracks, old, latest];
      return latest.id;
    });

    await page.locator("#settings-open").click();
    await page.locator('[data-category="library"]').click();
    const settingsSize = await page.locator("#settings-dialog").evaluate((dialog) => {
      return { width: dialog.offsetWidth, height: dialog.offsetHeight };
    });
    await page.locator('[data-command="check-duplicates"]').click();
    await page.locator("#duplicate-dialog[open]").waitFor();
    const duplicateSize = await page.locator("#duplicate-dialog").evaluate((dialog) => {
      return { width: dialog.offsetWidth, height: dialog.offsetHeight };
    });
    assert.deepEqual(duplicateSize, settingsSize);
    assert.ok(await page.locator(".duplicate-mode-row").evaluate((row) => row.offsetHeight <= 54));
    assert.equal(await page.locator('[data-duplicate-mode="latest"]').getAttribute("aria-pressed"), "true");
    const footerAligned = await page.locator(".duplicate-foot").evaluate((footer) => {
      const hint = footer.querySelector("p").getBoundingClientRect();
      const actions = footer.querySelector(".confirm-actions").getBoundingClientRect();
      return Math.abs((hint.top + hint.bottom - actions.top - actions.bottom) / 2);
    });
    assert.ok(footerAligned < 1, `Footer hint is ${footerAligned}px out of line with its buttons`);

    const group = page.locator(".duplicate-group").filter({ has: page.getByRole("heading", { name: "Duplicate UI test" }) });
    await page.locator('[data-duplicate-mode="manual"]').click();
    const oldCard = group.locator(".duplicate-track").nth(0);
    const latestCard = group.locator(".duplicate-track").nth(1);
    assert.equal(await latestCard.locator("[data-keeper-input]").isChecked(), true);
    const selectionControl = await oldCard.locator(".duplicate-keeper").evaluate((label) => {
      const bounds = label.getBoundingClientRect();
      const style = getComputedStyle(label);
      return { width: bounds.width, height: bounds.height, overflow: style.overflow, clipPath: style.clipPath };
    });
    assert.ok(selectionControl.width <= 1 && selectionControl.height <= 1);
    assert.equal(selectionControl.overflow, "hidden");
    assert.equal(selectionControl.clipPath, "inset(50%)");
    await oldCard.locator(".duplicate-track-content > .duplicate-track-head > strong").click();
    assert.equal(await oldCard.locator("[data-keeper-input]").isChecked(), true);
    assert.equal(await oldCard.evaluate((card) => card.classList.contains("is-kept")), true);
    await oldCard.locator("[data-keeper-input]").focus();
    assert.equal(await oldCard.evaluate((card) => getComputedStyle(card).outlineStyle), "solid");
    await latestCard.locator(".duplicate-track-content > .duplicate-track-head > strong").click();
    assert.equal(await latestCard.evaluate((card) => card.classList.contains("is-kept")), true);

    await page.evaluate(() => {
      const internals = window.__TAURI_INTERNALS__;
      const invoke = internals.invoke;
      window.__openedPaths = [];
      internals.invoke = async (command, ...args) => {
        if (command === "open_app_path") {
          window.__openedPaths.push(args[0]);
          return;
        }
        return invoke(command, ...args);
      };
    });
    await latestCard.locator(".duplicate-path-link").click();
    const pathFocus = await latestCard.evaluate((card) => ({
      outline: getComputedStyle(card).outlineStyle,
      pathFocused: card.querySelector(".duplicate-path-link") === document.activeElement,
    }));
    assert.equal(pathFocus.pathFocused, true);
    assert.equal(pathFocus.outline, "none");
    assert.deepEqual(await page.evaluate(() => window.__openedPaths), [{
      path: "C:/Music/duplicate-latest.mp3",
      reveal: true,
    }]);
  } finally {
    await context.close();
  }
});

test("duplicate mode control stays inside the dialog at phone widths", async (t) => {
  for (const viewport of [
    { ...viewports[0], name: "narrow desktop", width: 333, height: 720 },
    { ...viewports[0], name: "small desktop", width: 360, height: 720 },
    { ...viewports[0], name: "compact desktop", width: 720, height: 720 },
    viewports[3],
  ]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        await invoke(page, "modal-duplicates", "openDuplicateReview");
        await page.locator("#duplicate-dialog[open]").waitFor();
        const labels = await page.locator(".duplicate-modes .segment").evaluateAll((options) =>
          options.map((option) => option.textContent.trim()),
        );
        assert.deepEqual(labels, ["Latest added", "Oldest added", "Choose each group"]);
        const bounds = await page.locator(".duplicate-mode-row").evaluate((row) => {
          const control = row.querySelector(".duplicate-modes");
          const dialog = row.closest("#duplicate-dialog");
          const dialogBounds = dialog.getBoundingClientRect();
          const rowBounds = row.getBoundingClientRect();
          const controlBounds = control.getBoundingClientRect();
          const options = [...control.querySelectorAll(".segment")].map((option) => {
            const optionBounds = option.getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(option);
            const textBounds = range.getBoundingClientRect();
            const style = getComputedStyle(option);
            return {
              fits: option.scrollWidth <= option.clientWidth + 1
                && textBounds.left >= optionBounds.left - 1
                && textBounds.right <= optionBounds.right + 1
                && textBounds.top >= optionBounds.top - 1
                && textBounds.bottom <= optionBounds.bottom + 1,
              unclipped: style.overflowX === "visible" && style.textOverflow !== "ellipsis",
            };
          });
          return {
            outerLeft: rowBounds.left - dialogBounds.left,
            outerRight: dialogBounds.right - rowBounds.right,
            left: controlBounds.left - rowBounds.left,
            right: rowBounds.right - controlBounds.right,
            controlFits: control.scrollWidth <= control.clientWidth + 1,
            options,
          };
        });
        assert.ok(bounds.outerLeft >= -1 && bounds.outerRight >= -1, `Row is outside its dialog: ${JSON.stringify(bounds)}`);
        assert.ok(bounds.left >= -1 && bounds.right >= -1, `Control is outside its row: ${JSON.stringify(bounds)}`);
        assert.equal(bounds.controlFits, true);
        assert.ok(bounds.options.every((option) => option.fits && option.unclipped), `A full label is clipped: ${JSON.stringify(bounds)}`);

        if (viewport.device !== "desktop") {
          const scrollLayout = await page.locator(".duplicate-groups").evaluate((scroll) => {
            const content = scroll.firstElementChild;
            const dialog = scroll.closest("dialog");
            return {
              scrollPadding: getComputedStyle(scroll).paddingRight,
              contentPadding: parseFloat(getComputedStyle(content).paddingRight),
              scrollRight: scroll.getBoundingClientRect().right,
              dialogContentRight: dialog.getBoundingClientRect().right - parseFloat(getComputedStyle(dialog).paddingRight),
            };
          });
          assert.equal(scrollLayout.scrollPadding, "0px");
          assert.ok(scrollLayout.contentPadding >= 16);
          assert.ok(Math.abs(scrollLayout.scrollRight - scrollLayout.dialogContentRight) < 1);
        }

        await page.locator('[data-duplicate-mode="manual"]').click();
        await page.waitForTimeout(300);
        const thumbMatchesOption = await page.locator(".duplicate-modes").evaluate((control) => {
          const thumb = control.querySelector(".segmented-thumb").getBoundingClientRect();
          const selected = control.querySelector(".segment.is-on").getBoundingClientRect();
          return ["left", "top", "width", "height"].every((key) =>
            Math.abs(thumb[key] - selected[key]) < 1,
          );
        });
        assert.equal(thumbMatchesOption, true, "Selection thumb follows the active option, including wrapped rows");
      } finally {
        await context.close();
      }
    });
  }
});

test("static UI text cannot be selected while editable and setup fields remain selectable", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await invoke(page, "modal-duplicates", "openDuplicateReview");
    const titleBounds = await page.locator("#duplicate-title").evaluate((title) => {
      const range = document.createRange();
      range.selectNodeContents(title);
      const rect = range.getBoundingClientRect();
      return { left: rect.left, right: rect.right, y: rect.top + rect.height / 2 };
    });
    await page.mouse.move(titleBounds.left + 1, titleBounds.y);
    await page.mouse.down();
    await page.mouse.move(titleBounds.right - 1, titleBounds.y, { steps: 8 });
    await page.mouse.up();
    assert.equal(await page.evaluate(() => window.getSelection()?.toString() ?? ""), "");
    assert.equal(await page.locator("#duplicate-title").evaluate((title) => getComputedStyle(title).userSelect), "none");

    await page.locator("#duplicate-close").click();
    await page.locator("#duplicate-dialog").waitFor({ state: "hidden" });
    await page.locator("#search-open").click();
    const search = page.locator("#search");
    await search.fill("Editable text stays selectable");
    await search.focus();
    await page.keyboard.press("End");
    await page.keyboard.press("Shift+Home");
    assert.deepEqual(await search.evaluate((input) => [input.selectionStart, input.selectionEnd]), [0, 30]);
    assert.equal(await search.evaluate((input) => getComputedStyle(input).userSelect), "text");
    await page.keyboard.press("Escape");
    await page.locator("#search-modal").waitFor({ state: "hidden" });

    await page.locator("#import-open").click();
    await selectImportSection(page, "spotify-setup");
    const importSelection = await page.evaluate(() => [
      getComputedStyle(document.querySelector("#import-body .import-uri")).userSelect,
      getComputedStyle(document.querySelector("#import-body .import-path")).userSelect,
    ]);
    assert.deepEqual(importSelection, ["none", "none"]);
  } finally {
    await context.close();
  }
});

test("library rows remain clickable after saving a song", async (t) => {
  for (const editor of ["metadata", "audio and lyrics"]) {
    await t.test(editor, async () => {
      const { context, page } = await openApp(viewports[0]);
      try {
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await page.evaluate(() => {
          const internals = window.__TAURI_INTERNALS__;
          const invoke = internals.invoke;
          internals.invoke = async (command, ...args) => {
            if (command === "editor_waveform") return Array(100).fill(0.5);
            if (command === "load_editor_cuts") return { record: null, lyricsMatch: true };
            if (command === "save_song_edit") {
              window.__savedSong = args[0];
              const { getState } = await import("/src/lib/state.ts");
              return structuredClone(getState().tracksById.get(args[0].trackId));
            }
            return invoke(command, ...args);
          };
        });
        const finishAnimation = (selector) => page.locator(selector).evaluate(
          (element) => Promise.all(element.getAnimations().map((animation) => animation.finished)),
        );
        await page.locator("#library-open").click();
        await finishAnimation("#sheet");
        await page.locator('#library-rows [data-collection="all"]').click();
        await finishAnimation("#library-pane");
        await page.locator("#library").evaluate((list) => { list.scrollTop = list.scrollHeight; });
        await page.waitForFunction(() => Number(
          document.querySelector("#library [data-track-index]")?.getAttribute("data-track-index"),
        ) > 100);
        const selected = await page.locator("#library").evaluate((list) => {
          const listRect = list.getBoundingClientRect();
          const row = [...list.querySelectorAll("[data-track-index]")].find((item) => {
            const rect = item.getBoundingClientRect();
            return rect.top >= listRect.top + 50 && rect.bottom < listRect.bottom - 50;
          });
          return { index: row?.getAttribute("data-track-index"), id: row?.getAttribute("data-track"), top: list.scrollTop };
        });
        assert.ok(selected.index);
        await page.locator(`[data-track-index="${selected.index}"] .track-title`).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
        await page.getByRole("menuitem", {
          name: editor === "metadata" ? "Edit metadata" : "Edit audio & lyrics",
        }).click();
        if (editor === "metadata") {
          await page.locator('#track-editor-form [name="title"]').fill("Edited song");
          await page.locator("#track-editor-save").click();
          await page.locator("#track-editor-dialog").waitFor({ state: "hidden" });
          assert.equal(await page.evaluate(async (id) =>
            (await import("/src/lib/state.ts")).getState().tracksById.get(id).title, selected.id), "Edited song");
        } else {
          await page.locator("#song-editor-add-line").click();
          await page.locator("#song-editor-lines [data-lyric-text]").last().fill("Edited lyrics");
          await page.locator("#song-editor-save").click();
          await page.locator("#song-editor-modal").waitFor({ state: "hidden" });
          assert.match(await page.evaluate(() => window.__savedSong.lyrics), /Edited lyrics/);
        }

        assert.equal(await page.locator("#library").evaluate((list) => list.scrollTop), selected.top);
        const song = page.locator(`[data-track-index="${Number(selected.index) + 1}"]`);
        await song.locator(".track-title").click();
        assert.equal(await song.evaluate((row) => row.classList.contains("is-selected")), true);
        await page.locator("#sheet-back").click();
        await finishAnimation("#library-rows");
        await page.locator('#library-rows [data-collection="all"]').click();
        await finishAnimation("#library-pane");
        const reopenedSong = page.locator('#library-pane [data-track-index="0"]');
        await reopenedSong.locator(".track-title").click();
        assert.equal(await reopenedSong.evaluate((row) => row.classList.contains("is-selected")), true);
      } finally {
        await context.close();
      }
    });
  }
});

test("volume changes leave the theme and equaliser alone", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await invoke(page, "page-equaliser", "openEq");
    const counts = await page.evaluate(async () => {
      const { player } = await import("/src/lib/state.ts");
      const html = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
      const stroke = CanvasRenderingContext2D.prototype.stroke;
      let themes = 0;
      let strokes = 0;
      Object.defineProperty(Element.prototype, "innerHTML", {
        ...html,
        set(value) {
          if (this.id === "theme-list") themes += 1;
          html.set.call(this, value);
        },
      });
      CanvasRenderingContext2D.prototype.stroke = function (...args) {
        if (this.canvas.id === "eq-canvas") strokes += 1;
        return stroke.apply(this, args);
      };
      player.setVolume(40);
      player.setVolume(50);
      const volume = { themes, strokes };
      player.setRepeat(player.snapshot().repeat === "off" ? "all" : "off");
      return { volume, state: { themes, strokes } };
    });
    assert.deepEqual(counts.volume, { themes: 0, strokes: 0 });
    assert.ok(counts.state.themes > 0);
    assert.ok(counts.state.strokes > 0);
  } finally {
    await context.close();
  }
});

test("equaliser pickers survive unrelated updates and close when rebuilt", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await invoke(page, "page-equaliser", "openEq");
    const drop = page.locator(".eq-band-shape").first();
    await drop.click();
    const picker = page.locator(".eq-picker");
    await picker.waitFor({ state: "visible" });

    await page.evaluate(async () => {
      const state = await import("/src/lib/state.ts");
      state.setEqPreampDb(state.getState().settings.eqPreampDb);
    });
    assert.equal(await picker.isVisible(), true);
    await picker.getByRole("option", { name: "Low shelf", exact: true }).click();
    assert.equal(await drop.locator(".eq-drop-label").textContent(), "Low shelf");
    assert.equal(await drop.locator("..").evaluate((element) => element.classList.contains("is-on")), true);
    assert.equal(await picker.isHidden(), true);

    await drop.click();
    await picker.waitFor({ state: "visible" });
    await page.evaluate(async () => (await import("/src/lib/state.ts")).addEqBand());
    assert.equal(await picker.isHidden(), true);
    assert.equal(await drop.getAttribute("aria-expanded"), "false");

    const sideDrop = page.locator("#eq-side .eq-drop").first();
    await sideDrop.scrollIntoViewIfNeeded();
    await sideDrop.click();
    await picker.waitFor({ state: "visible" });
    await page.evaluate(async () => {
      const state = await import("/src/lib/state.ts");
      state.setEqPreampDb(state.getState().settings.eqPreampDb);
    });
    assert.equal(await picker.isVisible(), true);
    await page.evaluate(async () => {
      const state = await import("/src/lib/state.ts");
      state.setEqAutoPreamp(!state.getState().settings.eqAutoPreamp);
    });
    assert.equal(await picker.isVisible(), true);

    await page.evaluate(async () => (await import("/src/lib/state.ts")).saveEqPreset("Example"));
    assert.equal(await picker.isHidden(), true);
    assert.equal(await sideDrop.getAttribute("aria-expanded"), "false");

    const name = page.locator("#eq-preset-name");
    await name.fill("Ex");
    const names = page.locator("#eq-modal .slot-picker.import-picker");
    await names.waitFor({ state: "visible" });
    await page.evaluate(async () => {
      const state = await import("/src/lib/state.ts");
      state.setEqPreampDb(state.getState().settings.eqPreampDb);
    });
    assert.equal(await names.isVisible(), true);
    await names.getByRole("button", { name: "Example", exact: true }).click();
    assert.equal(await name.inputValue(), "Example");
    assert.equal(await names.isHidden(), true);
  } finally {
    await context.close();
  }
});

test("equaliser spectrum updates quickly with the original sharp shape only while visible", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.evaluate(async () => {
      const { eqChain, player } = await import("/src/lib/state.ts");
      const ui = await import("/src/ui/page-equaliser.ts");
      const snapshot = player.snapshot.bind(player);
      window.eqSpectrum = { reads: 0, level: 40, playing: true, capture: null, path: null };
      player.snapshot = () => ({ ...snapshot(), playing: window.eqSpectrum.playing });
      Object.defineProperty(eqChain, "live", { configurable: true, value: true });
      Object.defineProperty(eqChain, "analyserNode", {
        configurable: true,
        value: {
          frequencyBinCount: 1024,
          context: { sampleRate: 48000 },
          getByteFrequencyData(data) {
            window.eqSpectrum.reads += 1;
            window.eqSpectrum.capture = { level: window.eqSpectrum.level, points: [], lines: 0, curves: 0 };
            for (let index = 0; index < data.length; index += 1) {
              data[index] = index % 2 ? window.eqSpectrum.level : 0;
            }
          },
        },
      });
      const lineTo = CanvasRenderingContext2D.prototype.lineTo;
      CanvasRenderingContext2D.prototype.lineTo = function (x, y) {
        const capture = this.canvas.id === "eq-canvas" && window.eqSpectrum.capture;
        if (capture) {
          capture.lines += 1;
          if (capture.points.length < 3) capture.points.push(255 * (1 - y / this.canvas.clientHeight));
        }
        return lineTo.call(this, x, y);
      };
      const quadraticCurveTo = CanvasRenderingContext2D.prototype.quadraticCurveTo;
      CanvasRenderingContext2D.prototype.quadraticCurveTo = function (...args) {
        if (this.canvas.id === "eq-canvas" && window.eqSpectrum.capture) window.eqSpectrum.capture.curves += 1;
        return quadraticCurveTo.apply(this, args);
      };
      const fill = CanvasRenderingContext2D.prototype.fill;
      CanvasRenderingContext2D.prototype.fill = function (...args) {
        const capture = this.canvas.id === "eq-canvas" && window.eqSpectrum.capture;
        if (capture) {
          capture.colour = this.fillStyle;
          capture.alpha = this.globalAlpha;
          window.eqSpectrum.path = capture;
          window.eqSpectrum.capture = null;
        }
        return fill.apply(this, args);
      };
      ui.openEq();
    });
    await page.waitForFunction(() => window.eqSpectrum.reads >= 3);
    const initial = await page.evaluate(() => window.eqSpectrum.reads);
    await page.waitForTimeout(300);
    assert.ok(await page.evaluate((count) => window.eqSpectrum.reads - count >= 8, initial));

    await page.evaluate(() => { window.eqSpectrum.level = 220; });
    await page.waitForFunction(() => window.eqSpectrum.path?.level === 220);
    const drawing = await page.evaluate(() => {
      const colour = document.createElement("canvas").getContext("2d");
      colour.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--accent-soft");
      return { ...window.eqSpectrum.path, expectedColour: colour.fillStyle };
    });
    assert.deepEqual(drawing.points.map(Math.round), [220, 0, 220]);
    assert.ok(drawing.lines > 800);
    assert.equal(drawing.curves, 0);
    assert.equal(drawing.colour, drawing.expectedColour);
    assert.equal(drawing.alpha, 1);

    const expectStopped = async () => {
      await page.waitForTimeout(100);
      const reads = await page.evaluate(() => window.eqSpectrum.reads);
      await page.waitForTimeout(200);
      assert.equal(await page.evaluate(() => window.eqSpectrum.reads), reads);
    };
    const expectResumed = async () => {
      const reads = await page.evaluate(() => window.eqSpectrum.reads);
      await page.waitForFunction((previous) => window.eqSpectrum.reads > previous + 2, reads);
    };

    await page.evaluate(async () => (await import("/src/lib/activity.ts")).setBackground(true));
    await expectStopped();
    await page.evaluate(async () => (await import("/src/lib/activity.ts")).setBackground(false));
    await expectResumed();

    await page.evaluate(async () => (await import("/src/lib/activity.ts")).setScreenBlanked(true));
    await expectStopped();
    await page.evaluate(async () => (await import("/src/lib/activity.ts")).setScreenBlanked(false));
    await expectResumed();

    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expectStopped();
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expectResumed();

    await page.evaluate(() => { document.querySelector(".eq-graph").style.display = "none"; });
    await expectStopped();
    await page.evaluate(() => { document.querySelector(".eq-graph").style.display = ""; });
    await expectResumed();

    await page.setViewportSize({ width: 720, height: 360 });
    await page.evaluate(() => {
      const body = document.querySelector("#eq-body");
      body.scrollTop = body.scrollHeight;
    });
    await expectStopped();
    await page.evaluate(() => { document.querySelector("#eq-body").scrollTop = 0; });
    await expectResumed();

    await page.evaluate(async () => {
      const { player } = await import("/src/lib/state.ts");
      window.eqSpectrum.playing = false;
      player.setRepeat(player.snapshot().repeat === "off" ? "all" : "off");
    });
    const pausedReads = await page.evaluate(() => window.eqSpectrum.reads);
    await page.waitForTimeout(300);
    assert.ok(await page.evaluate((previous) => window.eqSpectrum.reads - previous <= 2, pausedReads));
    await page.evaluate(async () => {
      const { player } = await import("/src/lib/state.ts");
      window.eqSpectrum.playing = true;
      player.setRepeat(player.snapshot().repeat === "off" ? "all" : "off");
    });
    await expectResumed();

    await page.emulateMedia({ reducedMotion: "reduce" });
    await expectStopped();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expectResumed();

    await page.locator("#eq-close").click();
    await expectStopped();
    await invoke(page, "page-equaliser", "openEq");
    await expectResumed();
  } finally {
    await context.close();
  }
});

test("equaliser graph starts sharp and highlights individual bands", async () => {
  const { context, page } = await openApp({ ...viewports[0], deviceScaleFactor: 1.25 });
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const initial = await page.evaluate(async () => {
      const state = await import("/src/lib/state.ts");
      const ui = await import("/src/ui/page-equaliser.ts");
      state.seedEqBands();
      const [first, second] = state.getState().settings.eqBands;
      state.updateEqBand(first.id, { gain: 5 });
      state.updateEqBand(second.id, { gain: -4 });
      state.setEqEnabled(true);

      const stroke = CanvasRenderingContext2D.prototype.stroke;
      window.eqTestStrokes = [];
      CanvasRenderingContext2D.prototype.stroke = function (...args) {
        if (this.canvas.id === "eq-canvas") {
          window.eqTestStrokes.push({
            width: this.lineWidth, colour: this.strokeStyle, alpha: this.globalAlpha, dash: this.getLineDash(),
          });
        }
        return stroke.apply(this, args);
      };
      ui.openEq();
      const canvas = document.querySelector("#eq-canvas");
      return {
        width: canvas.width,
        height: canvas.height,
        expectedWidth: Math.round(canvas.clientWidth * devicePixelRatio),
        expectedHeight: Math.round(canvas.clientHeight * devicePixelRatio),
        first: first.id,
        second: second.id,
        firstResponse: [...state.eqChain.bandCurve(first.id)],
        secondResponse: [...state.eqChain.bandCurve(second.id)],
        accent: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
        strokes: window.eqTestStrokes,
      };
    });
    assert.equal(initial.width, initial.expectedWidth);
    assert.equal(initial.height, initial.expectedHeight);
    assert.ok(initial.firstResponse.some((value) => value > 1));
    assert.ok(initial.secondResponse.some((value) => value < -1));
    const combined = initial.strokes.findIndex(
      (stroke) => stroke.width === 4 && stroke.colour === initial.accent && stroke.dash.length === 0,
    );
    const firstBand = initial.strokes.findIndex((stroke) => stroke.width === 1 && stroke.alpha === 0.55);
    assert.ok(combined >= 0 && firstBand > combined);
    assert.ok(initial.strokes.filter((stroke) => stroke.width === 1 && stroke.alpha === 0.55).length >= 2);
    assert.deepEqual(initial.strokes[firstBand].dash, []);
    assert.equal(await page.locator(".eq-legend").textContent(), "Combined response");
    assert.equal(await page.locator("#eq-side").getByText("Follows the output").count(), 0);

    await page.waitForTimeout(350);
    const canvas = page.locator("#eq-canvas");
    const settled = await canvas.evaluate((element) => ({
      width: element.width,
      height: element.height,
      expectedWidth: Math.round(element.clientWidth * devicePixelRatio),
      expectedHeight: Math.round(element.clientHeight * devicePixelRatio),
    }));
    assert.equal(settled.width, settled.expectedWidth);
    assert.equal(settled.height, settled.expectedHeight);
    const point = await canvas.evaluate(async (element) => {
      const state = await import("/src/lib/state.ts");
      const band = state.getState().settings.eqBands[0];
      const frequencies = state.eqChain.frequencies;
      const rect = element.getBoundingClientRect();
      const x = (Math.log(band.freq) - Math.log(frequencies[0])) /
        (Math.log(frequencies[frequencies.length - 1]) - Math.log(frequencies[0]));
      return { x: rect.left + rect.width * x, y: rect.top + rect.height * (18 - band.gain) / 36 };
    });
    await page.mouse.move(point.x, point.y);
    const row = page.locator(`[data-band-row="${initial.first}"]`);
    assert.equal(await row.evaluate((element) => element.classList.contains("is-hovered")), true);
    assert.equal(await page.locator(`[data-band-row="${initial.second}"]`).evaluate(
      (element) => element.classList.contains("is-hovered"),
    ), false);
    await page.mouse.move(2, 2);
    assert.equal(await row.evaluate((element) => element.classList.contains("is-hovered")), false);

    await page.evaluate(() => { window.eqTestStrokes = []; });
    await row.hover();
    const strokes = await page.evaluate(() => window.eqTestStrokes);
    assert.ok(strokes.some((stroke) => stroke.width === 1.5));
  } finally {
    await context.close();
  }
});

async function check(page, selector) {
  await page.locator(selector).waitFor({ state: "visible" });
  assert.deepEqual(await overflow(page, selector), [], `Horizontal scrolling in ${selector}`);
}

async function invoke(page, module, method, ...args) {
  await page.evaluate(async ({ module, method, args }) => {
    const exports = await import(`/src/ui/${module}.ts`);
    exports[method](...args);
  }, { module, method, args });
}

async function firstTrack(page) {
  return page.evaluate(async () => (await import("/src/lib/state.ts")).getState().tracks[0].id);
}

async function delayMiniWrites(page) {
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.miniWrites = [];
    window.__TAURI_INTERNALS__.invoke = (command, ...args) => {
      if (command !== "patch_settings" || typeof args[0]?.patch?.miniPlayer !== "boolean") {
        return invoke(command, ...args);
      }
      return new Promise((resolve, reject) => {
        window.miniWrites.push({
          reply: () => invoke(command, ...args).then(resolve, reject),
          fail: () => reject(new Error("Simulated settings failure")),
        });
      });
    };
  });
}

async function settleMiniWrite(page, fail = false) {
  await page.waitForFunction(() => window.miniWrites.length > 0);
  await page.evaluate((failed) => {
    const write = window.miniWrites.shift();
    if (failed) write.fail();
    else return write.reply();
  }, fail);
}

async function startMiniWrite(page) {
  await page.keyboard.press("m");
  await page.waitForFunction(() => window.miniWrites.length > 0);
}

test("mini-player entry is blocked while a panel is open", async (t) => {
  for (const kind of ["library", "queue", "settings", "search", "compact menu", "equaliser", "song editor"]) {
    await t.test(kind, async () => {
      const viewport = kind === "compact menu" ? { ...viewports[0], width: 720, height: 360 } : viewports[0];
      const { context, page } = await openApp(viewport);
      try {
        await delayMiniWrites(page);
        await page.evaluate(async () => {
          const { getState } = await import("/src/lib/state.ts");
          const state = getState();
          state.settings.shortcutSlots = ["toggle-mini-player", "snap-window", "snap-window-position"];
          state.windowSlots = [{ miniPlayer: true }, { miniPlayer: true }, { miniPlayer: true }];
          const invoke = window.__TAURI_INTERNALS__.invoke;
          window.miniSlotSnaps = 0;
          window.__TAURI_INTERNALS__.invoke = (command, ...args) => {
            if (command === "apply_window_slot") window.miniSlotSnaps++;
            return invoke(command, ...args);
          };
        });
        if (kind === "library") {
          await page.locator("#library-open").click();
        } else if (kind === "queue") {
          await page.evaluate(async () => (await import("/src/lib/state.ts")).toggleQueue(true));
        } else if (kind === "settings" || kind === "compact menu") {
          await page.locator("#settings-open").click();
        } else if (kind === "search") {
          await page.locator("#search-open").click();
          await page.locator("#search").evaluate((input) => input.blur());
        } else if (kind === "equaliser") {
          await invoke(page, "page-equaliser", "openEq");
        } else {
          await invoke(page, "page-song-editor", "openSongEditor", await firstTrack(page));
          await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
        }

        assert.equal(await page.evaluate(async () => (await import("/src/lib/state.ts")).miniPlayerEntryBlocked()), true);
        await page.keyboard.press("m");
        await page.keyboard.down("m");
        await page.keyboard.press("1");
        await page.keyboard.up("m");
        await page.keyboard.press("Control+Shift+1");
        const result = await page.evaluate(async () => {
          const state = await import("/src/lib/state.ts");
          const { runSlotAction } = await import("/src/ui/actions.ts");
          const saved = await state.updateSettings({ miniPlayer: true });
          await runSlotAction("toggle-mini-player", 0);
          await runSlotAction("snap-window", 1);
          await runSlotAction("snap-window-position", 2);
          return { saved, mini: state.getState().settings.miniPlayer, writes: window.miniWrites.length, snaps: window.miniSlotSnaps };
        });
        assert.deepEqual(result, { saved: false, mini: false, writes: 0, snaps: 0 });

        if (kind === "settings") {
          await page.locator("#settings-close").click();
          await page.locator("#settings-dialog").waitFor({ state: "hidden" });
          await startMiniWrite(page);
          await settleMiniWrite(page);
          await page.setViewportSize({ width: 340, height: 92 });
          await page.waitForFunction(() => document.documentElement.classList.contains("is-mini-player"));
          await invoke(page, "popup-seek-time", "openSeekTime");
          await page.locator("#seek-dialog").waitFor({ state: "visible" });
          await page.locator("#seek-cancel").focus();
          await page.keyboard.press("m");
          await settleMiniWrite(page);
          await page.setViewportSize({ width: viewport.width, height: viewport.height });
          await page.waitForFunction(() => !document.documentElement.classList.contains("is-mini-player"));
          assert.equal(await page.locator("#seek-dialog").isVisible(), true);
        }
      } finally {
        await context.close();
      }
    });
  }
});

test("mini player restores Library and Settings opened during native resize orderings", async (t) => {
  for (const resizeBeforeReply of [false, true]) {
    await t.test(resizeBeforeReply ? "resize before native reply" : "resize after native reply", async () => {
      const { context, page } = await openApp(viewports[0]);
      const fullSize = resizeBeforeReply
        ? { width: viewports[0].width - 20, height: viewports[0].height - 20 }
        : { width: viewports[0].width, height: viewports[0].height };
      const miniSize = { width: 340, height: 92 };
      try {
        await delayMiniWrites(page);
        await startMiniWrite(page);
        await page.locator("#library-open").click();
        await page.locator('#library-rows [data-collection="all"]').click();
        const detail = await page.locator("#library-pane").getAttribute("data-detail");
        assert.equal(await page.evaluate(async () => (await import("/src/lib/state.ts")).getState().libraryOpen), true, "after opening collection");
        await page.keyboard.press("p");
        await page.locator("#settings-dialog").waitFor({ state: "visible" });
        assert.equal(await page.evaluate(async () => (await import("/src/lib/state.ts")).getState().libraryOpen), true, "after opening Settings");
        await page.locator('[data-category="audiobooks"]').click();
        assert.equal(await page.evaluate(async () => (await import("/src/lib/state.ts")).getState().libraryOpen), true, "after selecting Settings section");
        let scrollTop = await page.locator("#settings-body").evaluate((body) => {
          body.scrollTop = 120;
          return body.scrollTop;
        });
        assert.ok(scrollTop > 0);
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        if (resizeBeforeReply) {
          await page.waitForTimeout(650);
          scrollTop = await page.locator("#settings-body").evaluate((body) => {
            body.scrollTop = 180;
            return body.scrollTop;
          });
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        }
        assert.equal(await page.evaluate(() => document.documentElement.classList.contains("is-mini-player")), false);
        assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.matches(":modal")), true);
        if (resizeBeforeReply) await page.setViewportSize(miniSize);
        await settleMiniWrite(page);
        if (!resizeBeforeReply) {
          assert.equal(await page.evaluate(() => document.documentElement.classList.contains("is-mini-player")), false);
          await page.setViewportSize(miniSize);
        }
        await page.waitForFunction(() => document.documentElement.classList.contains("is-mini-player"));
        assert.equal(await page.evaluate(async () => (await import("/src/lib/state.ts")).getState().libraryOpen), true, "after entering mini mode");
        assert.equal(await page.locator("#settings-dialog").isVisible(), false);
        assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.open && !dialog.matches(":modal")), true);
        await page.locator("#play").click();
        assert.equal(await page.evaluate(async () => (await import("/src/lib/state.ts")).getState().libraryOpen), true, "after clicking the mini player");

        await page.keyboard.press("m");
        if (resizeBeforeReply) {
          await page.waitForFunction(() => window.miniWrites.length > 0);
          await page.setViewportSize(fullSize);
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          assert.equal(await page.evaluate(() => document.documentElement.classList.contains("is-mini-player")), false);
          assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.matches(":modal")), true);
        }
        await settleMiniWrite(page);
        if (!resizeBeforeReply) await page.setViewportSize(fullSize);
        await page.locator("#settings-dialog").waitFor({ state: "visible" });
        assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.matches(":modal")), true);
        assert.equal(await page.locator('[data-settings-page="audiobooks"]').isVisible(), true);
        assert.equal(await page.locator("#settings-body").evaluate((body) => body.scrollTop), scrollTop);
        assert.equal(await page.locator("#sheet").evaluate((sheet) => sheet.classList.contains("is-open") && sheet.classList.contains("is-detail")), true);
        assert.equal(await page.locator("#library-pane").getAttribute("data-detail"), detail);

        await page.locator("#settings-close").click();
        await page.locator("#settings-dialog").waitFor({ state: "hidden" });
        await page.locator("#sheet-close").click();
        await page.keyboard.press("m");
        await settleMiniWrite(page);
        await page.setViewportSize(miniSize);
        await page.waitForFunction(() => document.documentElement.classList.contains("is-mini-player"));
        await page.keyboard.press("m");
        await settleMiniWrite(page);
        await page.setViewportSize(fullSize);
        await page.waitForFunction(() => !document.documentElement.classList.contains("is-mini-player"));
        assert.equal(await page.locator("#settings-dialog").isVisible(), false);
        assert.equal(await page.locator("#sheet").evaluate((sheet) => sheet.classList.contains("is-open")), false);
      } finally {
        await context.close();
      }
    });
  }
});

test("mini player preserves a song dialog opened during entry while a new seek dialog stays on top", async () => {
  const { context, page } = await openApp(viewports[0]);
  const fullSize = { width: 1200, height: 800 };
  const miniSize = { width: 340, height: 92 };
  try {
    await delayMiniWrites(page);
    await startMiniWrite(page);
    await invoke(page, "modal-track-editor", "openTrackEditor", await firstTrack(page));
    const title = page.locator('#track-editor-form [name="title"]');
    await title.fill("Unsaved title");
    await page.locator("#track-editor-cancel").focus();
    await settleMiniWrite(page);
    await page.setViewportSize(miniSize);
    await page.waitForFunction(() => document.documentElement.classList.contains("is-mini-player"));
    assert.equal(await page.locator("#track-editor-dialog").isVisible(), false);
    await invoke(page, "popup-seek-time", "openSeekTime");
    await page.locator("#seek-dialog").waitFor({ state: "visible" });
    await page.locator("#seek-input").fill("0:12");
    await page.locator("#seek-cancel").focus();
    await page.keyboard.press("m");
    await settleMiniWrite(page);
    await page.setViewportSize(fullSize);
    await page.waitForFunction(() => !document.documentElement.classList.contains("is-mini-player"));
    assert.equal(await page.locator("#seek-dialog").evaluate((dialog) => dialog.matches(":modal")), true);
    assert.equal(await page.locator("#seek-input").inputValue(), "0:12");
    await page.locator("#seek-cancel").click();
    await page.locator("#seek-dialog").waitFor({ state: "hidden" });
    assert.equal(await page.locator("#track-editor-dialog").evaluate((dialog) => dialog.matches(":modal")), true);
    assert.equal(await title.inputValue(), "Unsaved title");
  } finally {
    await context.close();
  }
});

test("mini player keeps edits in a song editor opened during entry", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await delayMiniWrites(page);
    await startMiniWrite(page);
    await invoke(page, "page-song-editor", "openSongEditor", await firstTrack(page));
    await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
    await page.locator("#song-editor-add-line").click();
    const line = page.locator("#song-editor-lines [data-lyric-text]").last();
    await line.fill("An unsaved lyric");
    await page.locator("#song-editor-close").focus();
    await settleMiniWrite(page);
    await page.setViewportSize({ width: 340, height: 92 });
    await page.waitForFunction(() => document.documentElement.classList.contains("is-mini-player"));
    assert.equal(await page.locator("#song-editor-modal").isVisible(), false);
    await page.locator("#play").click();
    await page.keyboard.press("m");
    await settleMiniWrite(page);
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.locator("#song-editor-modal").waitFor({ state: "visible" });
    assert.equal(await line.inputValue(), "An unsaved lyric");
    assert.equal(await page.locator("#song-editor-save").isEnabled(), true);
    await page.locator("#song-editor-close").click();
    await page.locator("#confirm-dialog").waitFor({ state: "visible" });
    assert.match(await page.locator("#confirm-title").textContent(), /Discard unsaved changes/);
    await page.locator("#confirm-cancel").click();
    await page.locator("#confirm-dialog").waitFor({ state: "hidden" });
    assert.equal(await line.inputValue(), "An unsaved lyric");
  } finally {
    await context.close();
  }
});

test("mini player preserves search, import drafts and compact drops opened during entry", async (t) => {
  for (const kind of ["search", "import", "compact"]) {
    await t.test(kind, async () => {
      const size = kind === "compact" ? { width: 720, height: 360 } : { width: 1200, height: 800 };
      const { context, page } = await openApp({ ...viewports[0], ...size });
      try {
        await delayMiniWrites(page);
        await startMiniWrite(page);
        if (kind === "search") {
          await page.locator("#search-open").click();
          await page.locator("#search").fill("wave");
          await page.locator("#search").evaluate((input) => input.blur());
        } else if (kind === "import") {
          await page.locator("#import-open").click();
          await selectImportSection(page, "link");
          await page.locator("#import-link-url").fill("https://youtu.be/unsaved");
          await page.locator("#import-close").focus();
        } else {
          await page.locator("#settings-open").click();
          assert.equal(await page.locator("#settings-toggle").evaluate((toggle) => toggle.classList.contains("is-open")), true);
        }
        await settleMiniWrite(page);
        await page.setViewportSize({ width: 340, height: 92 });
        await page.waitForFunction(() => document.documentElement.classList.contains("is-mini-player"));
        await page.locator("#play").click();
        await page.keyboard.press("m");
        await settleMiniWrite(page);
        await page.setViewportSize(size);
        await page.waitForFunction(() => !document.documentElement.classList.contains("is-mini-player"));
        if (kind === "search") {
          assert.equal(await page.locator("#search-modal").isVisible(), true);
          assert.equal(await page.locator("#search").inputValue(), "wave");
          assert.equal(await page.locator("#search-wrap").evaluate((wrap) => wrap.classList.contains("is-open")), true);
        } else if (kind === "import") {
          assert.equal(await page.locator("#import-dialog").evaluate((dialog) => dialog.matches(":modal")), true);
          assert.equal(await page.locator("#import-link-url").inputValue(), "https://youtu.be/unsaved");
        } else {
          assert.equal(await page.locator("#settings-toggle").evaluate((toggle) => toggle.classList.contains("is-open")), true);
        }
      } finally {
        await context.close();
      }
    });
  }
});

test("mini player preserves the equaliser, menus and confirmations opened during entry", async (t) => {
  for (const kind of ["equaliser", "menu", "confirmation"]) {
    await t.test(kind, async () => {
      const { context, page } = await openApp(viewports[0]);
      try {
        await delayMiniWrites(page);
        await startMiniWrite(page);
        if (kind === "equaliser") {
          await invoke(page, "page-equaliser", "openEq");
          await page.locator("#eq-close").focus();
        } else if (kind === "menu") {
          await page.locator("#library-open").click();
          await page.locator("#sheet-sort").click();
          await page.locator(".menu").waitFor({ state: "visible" });
        } else {
          await page.evaluate(async () => {
            const { confirmDialog } = await import("/src/ui/popup-confirm.ts");
            window.confirmResult = "pending";
            void confirmDialog({ title: "Keep this question", message: "Continue?", confirmLabel: "Yes" })
              .then((result) => { window.confirmResult = result; });
          });
          await page.locator("#confirm-cancel").focus();
        }
        await settleMiniWrite(page);
        await page.setViewportSize({ width: 340, height: 92 });
        await page.waitForFunction(() => document.documentElement.classList.contains("is-mini-player"));
        await page.locator("#play").click();
        await page.keyboard.press("m");
        await settleMiniWrite(page);
        await page.setViewportSize({ width: 1200, height: 800 });
        await page.waitForFunction(() => !document.documentElement.classList.contains("is-mini-player"));
        if (kind === "equaliser") {
          assert.equal(await page.locator("#eq-modal").isVisible(), true);
        } else if (kind === "menu") {
          assert.equal(await page.locator(".menu").isVisible(), true);
          assert.equal(await page.locator("#sheet").evaluate((sheet) => sheet.classList.contains("is-open")), true);
        } else {
          assert.equal(await page.locator("#confirm-dialog").evaluate((dialog) => dialog.matches(":modal")), true);
          assert.equal(await page.evaluate(() => window.confirmResult), "pending");
          await page.locator("#confirm-cancel").click();
          await page.waitForFunction(() => window.confirmResult === false);
          assert.equal(await page.locator("#confirm-dialog").isVisible(), false);
        }
      } finally {
        await context.close();
      }
    });
  }
});

test("a failed mini-player transition restores the open interface", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await delayMiniWrites(page);
    await startMiniWrite(page);
    await page.locator("#settings-open").click();
    await page.locator('[data-category="audiobooks"]').click();
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains("is-mini-player")), false);
    await settleMiniWrite(page, true);
    await page.locator("#settings-dialog").waitFor({ state: "visible" });
    assert.equal(await page.locator('[data-settings-page="audiobooks"]').isVisible(), true);
    assert.equal(await page.evaluate(async () => (await import("/src/lib/state.ts")).getState().settings.miniPlayer), false);

    await page.locator("#settings-close").click();
    await page.locator("#settings-dialog").waitFor({ state: "hidden" });
    await startMiniWrite(page);
    await page.locator("#settings-open").click();
    await settleMiniWrite(page);
    await page.setViewportSize({ width: 340, height: 92 });
    await page.waitForFunction(() => document.documentElement.classList.contains("is-mini-player"));
    await page.keyboard.press("m");
    await settleMiniWrite(page, true);
    await page.waitForFunction(async () => (await import("/src/lib/state.ts")).getState().settings.miniPlayer);
    assert.equal(await page.locator("#settings-dialog").isVisible(), false);
    await page.keyboard.press("m");
    await settleMiniWrite(page);
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.locator("#settings-dialog").waitFor({ state: "visible" });
    assert.equal(await page.locator('[data-settings-page="audiobooks"]').isVisible(), true);
  } finally {
    await context.close();
  }
});

test("mini player waits for queued transitions before restoring the interface", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await delayMiniWrites(page);
    await startMiniWrite(page);
    await page.locator("#settings-open").click();
    await page.locator('[data-category="audiobooks"]').click();
    await page.keyboard.press("m");
    await page.setViewportSize({ width: 1199, height: 799 });
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains("is-mini-player")), false);
    await page.waitForTimeout(650);
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains("is-mini-player")), false);
    assert.equal(await page.locator("#settings-dialog").isVisible(), true);

    await page.setViewportSize({ width: 340, height: 92 });
    await page.waitForFunction(() => document.documentElement.classList.contains("is-mini-player"));
    assert.equal(await page.locator("#settings-dialog").isVisible(), false);
    await settleMiniWrite(page);
    await settleMiniWrite(page);
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.locator("#settings-dialog").waitFor({ state: "visible" });
    assert.equal(await page.locator('[data-settings-page="audiobooks"]').isVisible(), true);
    assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.matches(":modal")), true);
  } finally {
    await context.close();
  }
});

test("mini player refreshes Settings opened during entry after it is hidden", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await delayMiniWrites(page);
    await startMiniWrite(page);
    await page.locator("#settings-open").click();
    const toggle = page.locator('[data-toggle="resumeOnLaunch"]');
    const original = await toggle.getAttribute("aria-checked");
    await settleMiniWrite(page);
    await page.setViewportSize({ width: 340, height: 92 });
    await page.waitForFunction(() => document.documentElement.classList.contains("is-mini-player"));
    await page.evaluate(async (enabled) =>
      (await import("/src/lib/state.ts")).updateSettings({ resumeOnLaunch: enabled }), original !== "true");
    await page.keyboard.press("m");
    await settleMiniWrite(page);
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.waitForFunction(() => !document.documentElement.classList.contains("is-mini-player"));
    assert.notEqual(await toggle.getAttribute("aria-checked"), original);
  } finally {
    await context.close();
  }
});

test("mini player preserves Library scroll and selection when opened during entry", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await delayMiniWrites(page);
    await startMiniWrite(page);
    await page.locator("#library-open").click();
    await page.locator('#library-rows [data-collection="all"]').click();
    const scrollTop = await page.locator("#library").evaluate((list) => {
      list.scrollTop = 700;
      return list.scrollTop;
    });
    assert.ok(scrollTop > 0);
    await page.waitForFunction(() => Number(document.querySelector("#library [data-track-index]")?.dataset.trackIndex) > 0);
    const row = page.locator("#library [data-track-index]").nth(8);
    const id = await row.getAttribute("data-track");
    await row.locator(".track-title").click();
    assert.equal(await row.evaluate((item) => item.classList.contains("is-selected")), true);
    await settleMiniWrite(page);
    await page.setViewportSize({ width: 340, height: 92 });
    await page.waitForFunction(() => document.documentElement.classList.contains("is-mini-player"));
    await page.keyboard.press("Escape");
    await page.locator("#play").click();
    await page.keyboard.press("m");
    await settleMiniWrite(page);
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.waitForFunction(() => !document.documentElement.classList.contains("is-mini-player"));
    assert.equal(await page.locator("#library").evaluate((list) => list.scrollTop), scrollTop);
    await page.waitForFunction((trackId) =>
      document.querySelector(`#library [data-track="${trackId}"]`)?.classList.contains("is-selected"), id);
  } finally {
    await context.close();
  }
});

test("mini player preserves an unfinished Library playlist name opened during entry", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await delayMiniWrites(page);
    await startMiniWrite(page);
    await page.locator("#library-open").click();
    await page.locator("#new-playlist").click();
    await page.getByRole("menuitem", { name: "Empty playlist" }).click();
    const name = page.getByRole("textbox", { name: "New playlist name" });
    await name.fill("Unfinished playlist");
    await settleMiniWrite(page);
    await page.setViewportSize({ width: 340, height: 92 });
    await page.waitForFunction(() => document.documentElement.classList.contains("is-mini-player"));
    await page.locator("#play").click();
    await page.evaluate(async () => {
      const { getState, setNotice } = await import("/src/lib/state.ts");
      const state = getState();
      state.collections = [...state.collections];
      setNotice("Library refreshed");
    });
    await page.keyboard.press("m");
    await settleMiniWrite(page);
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.waitForFunction(() => !document.documentElement.classList.contains("is-mini-player"));
    assert.equal(await name.inputValue(), "Unfinished playlist");
    assert.equal(await name.isVisible(), true);
    await name.press("Enter");
    await page.waitForFunction(async () =>
      (await import("/src/lib/state.ts")).getState().playlists.some((playlist) => playlist.name === "Unfinished playlist"));
  } finally {
    await context.close();
  }
});

test("search restores its query, selection and scroll after reopening", async (t) => {
  for (const viewport of [viewports[0], viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: viewport.device !== "desktop" });
      try {
        await page.evaluate(async () => {
          const state = (await import("/src/lib/state.ts")).getState();
          const first = state.tracks[0];
          state.tracks = [...state.tracks, ...Array.from({ length: 40 }, (_, index) => ({
            ...first, id: `search-test-${index}`, title: `Search fixture ${index}`,
          }))];
        });
        await page.locator("#search-open").click();
        await page.locator("#search").fill("Search fixture");
        assert.equal(await page.locator("#results-list [data-track]").count(), 40);
        await page.keyboard.press("ArrowDown");
        const selected = await page.locator("#results-list .is-active").getAttribute("data-track");
        const scrollTop = await page.locator("#results-list").evaluate((list) => {
          list.scrollTop = 300;
          return list.scrollTop;
        });
        assert.ok(scrollTop > 0);
        await page.keyboard.press("Escape");
        assert.equal(await page.evaluate(async () => (await import("/src/lib/state.ts")).getState().search), "");
        await invoke(page, "popup-search", "focusSearch");
        assert.equal(await page.locator("#search").inputValue(), "Search fixture");
        assert.equal(await page.locator("#results-list .is-active").getAttribute("data-track"), selected);
        assert.equal(await page.locator("#results-list").evaluate((list) => list.scrollTop), scrollTop);
        await page.evaluate(() => {
          document.querySelector("#search-panel").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
          document.querySelector("#search").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });
        await page.waitForFunction(() => document.querySelector("#search-modal").hidden);
        await page.locator("#search-open").click();
        assert.equal(await page.locator("#search").inputValue(), "Search fixture");
        assert.equal(await page.locator("#results-list .is-active").getAttribute("data-track"), selected);
        assert.equal(await page.locator("#results-list").evaluate((list) => list.scrollTop), scrollTop);
        await page.locator("#search").fill("Search fixture 1");
        assert.ok(await page.locator("#results-list").evaluate((list) => list.scrollTop) < scrollTop);
      } finally {
        await context.close();
      }
    });
  }
});

test("modal sections and scroll positions survive reopening", async (t) => {
  for (const viewport of [viewports[0], viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const phone = viewport.device !== "desktop";
      const { context, page } = await openApp({ ...viewport, hasTouch: phone });
      const scroll = (selector, position = Number.MAX_SAFE_INTEGER) => page.locator(selector).evaluate((element, top) => {
        element.scrollTop = top;
        return element.scrollTop;
      }, position);
      try {
        await page.evaluate(() => {
          for (const selector of ["#settings-categories", "#import-nav", "#import-body"]) {
            document.querySelector(selector).style.maxHeight = "12rem";
          }
        });
        await invoke(page, "modal-settings", "openSettings");
        await page.locator('[data-category="audiobooks"]').click();
        const settingsScroll = await scroll("#settings-body");
        assert.ok(settingsScroll > 0);
        await page.locator("#settings-close").click();
        await page.locator("#settings-dialog").waitFor({ state: "hidden" });
        await invoke(page, "modal-settings", "openSettings");
        assert.equal(await page.locator('[data-settings-page="audiobooks"]').isVisible(), true);
        assert.equal(await page.locator("#settings-body").evaluate((element) => element.scrollTop), settingsScroll);
        if (phone) {
          await page.locator("#settings-back").click();
          const categoriesScroll = await scroll("#settings-categories");
          assert.ok(categoriesScroll > 0);
          await page.locator("#settings-close").click();
          await page.locator("#settings-dialog").waitFor({ state: "hidden" });
          await invoke(page, "modal-settings", "openSettings");
          assert.equal(await page.locator("#settings-categories").evaluate((element) => element.scrollTop), categoriesScroll);
        }
        await page.locator('[data-category="library"]').click();
        if (phone) await page.locator("#settings-back").click();
        await page.locator('[data-category="audiobooks"]').click();
        assert.equal(await page.locator("#settings-body").evaluate((element) => element.scrollTop), settingsScroll);
        await page.locator("#settings-close").click();
        await page.locator("#settings-dialog").waitFor({ state: "hidden" });

        await invoke(page, "modal-import", "openImport");
        await selectImportSection(page, "spotify-setup");
        await page.waitForFunction(() => !document.querySelector("#import-client-secret").disabled);
        await page.locator("#import-client-secret").fill("unsaved");
        const importScroll = await scroll("#import-body", 120);
        assert.ok(importScroll > 0);
        await page.locator("#import-close").click();
        await page.locator("#import-dialog").waitFor({ state: "hidden" });
        await invoke(page, "modal-import", "openImport");
        assert.equal(await page.locator("#import-panel-spotify-setup").isVisible(), true);
        await page.waitForFunction(() => !document.querySelector("#import-client-secret").disabled);
        assert.equal(await page.locator("#import-client-secret").inputValue(), "");
        assert.equal(await page.locator("#import-body").evaluate((element) => element.scrollTop), importScroll);
        if (phone) {
          await page.locator("#import-back").click();
          const navScroll = await scroll("#import-nav");
          assert.ok(navScroll > 0);
          await page.locator("#import-close").click();
          await page.locator("#import-dialog").waitFor({ state: "hidden" });
          await invoke(page, "modal-import", "openImport");
          assert.equal(await page.locator("#import-nav").evaluate((element) => element.scrollTop), navScroll);
        }
        await selectImportSection(page, "local");
        await selectImportSection(page, "spotify-setup");
        assert.equal(await page.locator("#import-body").evaluate((element) => element.scrollTop), importScroll);
      } finally {
        await context.close();
      }
    });
  }
});

test("other scrollable dialogs restore their positions", async (t) => {
  for (const viewport of [viewports[0], viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const phone = viewport.device !== "desktop";
      const { context, page } = await openApp({ ...viewport, hasTouch: phone });
      const scroll = (selector) => page.locator(selector).evaluate((element) => {
        element.scrollTop = 120;
        return element.scrollTop;
      });
      try {
        await page.evaluate(async () => {
          const { getState } = await import("/src/lib/state.ts");
          const state = getState();
          state.settings.eqPresets = Array.from({ length: 30 }, (_, index) => ({
            id: `test-${index}`, name: `Test ${index}`, source: "saved",
          }));
          state.settings.recentColours = Array.from({ length: 30 }, (_, index) =>
            `#${index.toString(16).padStart(6, "0")}`);
          state.update = {
            version: "99.0.0", features: Array.from({ length: 30 }, (_, index) => `Feature ${index}`),
            automatic: false, assetName: "", url: "", publishedAt: "",
          };
        });
        await invoke(page, "page-equaliser", "openEq");
        const eqScroll = await scroll("#eq-side");
        assert.ok(eqScroll > 0);
        await page.locator("#eq-close").click();
        await page.locator("#eq-modal").waitFor({ state: "hidden" });
        await invoke(page, "page-equaliser", "openEq");
        assert.equal(await page.locator("#eq-side").evaluate((element) => element.scrollTop), eqScroll);
        await page.locator("#eq-close").click();
        await page.locator("#eq-modal").waitFor({ state: "hidden" });

        await invoke(page, "modal-update", "openUpdate");
        const updateScroll = await scroll("#update-body");
        assert.ok(updateScroll > 0);
        await invoke(page, "modal-update", "openUpdate");
        assert.equal(await page.locator("#update-body").evaluate((element) => element.scrollTop), updateScroll);
        await page.locator("#update-close").click();
        await page.locator("#update-dialog").waitFor({ state: "hidden" });
        await invoke(page, "modal-update", "openUpdate");
        assert.equal(await page.locator("#update-body").evaluate((element) => element.scrollTop), updateScroll);
        await page.locator("#update-close").click();
        await page.locator("#update-dialog").waitFor({ state: "hidden" });

        await page.locator("#track-editor-dialog").evaluate((dialog) => { dialog.style.maxHeight = "12rem"; });
        await invoke(page, "modal-track-editor", "openTrackEditor", await firstTrack(page));
        const trackScroll = await scroll("#track-editor-dialog");
        assert.ok(trackScroll > 0);
        await page.locator("#track-editor-cancel").evaluate((button) => button.click());
        await page.locator("#track-editor-dialog").waitFor({ state: "hidden" });
        await invoke(page, "modal-track-editor", "openTrackEditor", await firstTrack(page));
        assert.equal(await page.locator("#track-editor-dialog").evaluate((element) => element.scrollTop), trackScroll);
        await page.locator("#track-editor-cancel").evaluate((button) => button.click());
        await page.locator("#track-editor-dialog").waitFor({ state: "hidden" });

        if (phone) {
          await invoke(page, "modal-theme", "openTheme");
          const themeScroll = await scroll("#theme-dialog");
          assert.ok(themeScroll > 0);
          await page.locator("#theme-close").evaluate((button) => button.click());
          await page.locator("#theme-dialog").waitFor({ state: "hidden" });
          await invoke(page, "modal-theme", "openTheme");
          assert.equal(await page.locator("#theme-dialog").evaluate((element) => element.scrollTop), themeScroll);
        }
      } finally {
        await context.close();
      }
    });
  }
});

test("song editor restores each track's view on desktop and phones", async (t) => {
  for (const viewport of [viewports[0], viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const phone = viewport.device !== "desktop";
      const { context, page } = await openApp({ ...viewport, hasTouch: phone });
      try {
        const tracks = await page.evaluate(async () => {
          const internals = window.__TAURI_INTERNALS__;
          const invoke = internals.invoke;
          internals.invoke = (command, ...args) => command === "load_lyrics"
            ? Promise.resolve(Array.from({ length: 60 }, (_, index) => `[00:${String(index).padStart(2, "0")}.00]Line ${index}`).join("\n"))
            : invoke(command, ...args);
          return (await import("/src/lib/state.ts")).getState().tracks.slice(0, 2).map((track) => track.id);
        });
        await invoke(page, "page-song-editor", "openSongEditor", tracks[0]);
        await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
        const lyricsScroll = await page.locator("#song-editor-lines").evaluate((element) => {
          element.scrollTop = 300;
          return element.scrollTop;
        });
        assert.ok(lyricsScroll > 0);
        if (phone) await page.locator("#song-editor-tab-cuts").click();
        const timelineScroll = await page.locator("#song-editor-viewport").evaluate((element) => {
          element.scrollLeft = 450;
          return element.scrollLeft;
        });
        assert.ok(timelineScroll > 0);
        await page.locator("#song-editor-close").click();
        await page.locator("#song-editor-modal").waitFor({ state: "hidden" });
        await invoke(page, "page-song-editor", "openSongEditor", tracks[0]);
        await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
        if (phone) {
          assert.equal(await page.locator("#song-editor-tab-cuts").getAttribute("aria-pressed"), "true");
          await page.locator("#song-editor-tab-lyrics").click();
        }
        assert.equal(await page.locator("#song-editor-viewport").evaluate((element) => element.scrollLeft), timelineScroll);
        assert.equal(await page.locator("#song-editor-lines").evaluate((element) => element.scrollTop), lyricsScroll);
        await page.locator("#song-editor-close").click();
        await page.locator("#song-editor-modal").waitFor({ state: "hidden" });
        await invoke(page, "page-song-editor", "openSongEditor", tracks[1]);
        await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
        assert.equal(await page.locator("#song-editor-viewport").evaluate((element) => element.scrollLeft), 0);
      } finally {
        await context.close();
      }
    });
  }
});

test("phone editor sheet backdrop dismisses without activating the editor", async (t) => {
  for (const viewport of [viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: true });
      try {
        await invoke(page, "page-song-editor", "openSongEditor", await firstTrack(page));
        await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
        await page.locator("#song-editor-viewport").dispatchEvent("contextmenu", { bubbles: true });
        const menu = page.locator(".menu.is-phone-sheet:not(.is-closed)");
        await menu.waitFor({ state: "visible" });
        const close = await page.locator("#song-editor-close").boundingBox();
        const point = { x: close.x + close.width / 2, y: close.y + close.height / 2 };
        const hit = await page.evaluate(({ x, y }) => {
          const element = document.elementFromPoint(x, y);
          return { tag: element?.tagName, classes: element?.className, scrim: element?.classList.contains("menu-scrim") };
        }, point);
        assert.equal(hit.scrim, true, JSON.stringify(hit));
        await page.touchscreen.tap(point.x, point.y);
        await menu.waitFor({ state: "hidden" });
        assert.equal(await page.locator("#song-editor-modal").isVisible(), true);
      } finally {
        await context.close();
      }
    });
  }
});

test("phone editor tabs animate and switch on horizontal swipes", async (t) => {
  for (const viewport of [viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: true, reducedMotion: "no-preference" });
      const session = await context.newCDPSession(page);
      try {
        await page.evaluate(() => window.__WAVE_SIM__.setLyricsAvailable(true));
        await invoke(page, "page-song-editor", "openSongEditor", await firstTrack(page));
        await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
        await page.locator(".song-editor-panel").evaluate(
          (panel) => Promise.all(panel.getAnimations().map((animation) => animation.finished)),
        );
        await page.evaluate(() => {
          window.editorTabAnimations = [];
          for (const panel of document.querySelectorAll("#song-editor-lyrics-panel, #song-editor-cuts-panel")) {
            const animate = panel.animate;
            panel.animate = function (frames, options) {
              window.editorTabAnimations.push({ panel: this.id, frames });
              return animate.call(this, frames, options);
            };
          }
        });

        await swipe(session, page, "#song-editor-lyrics-panel", "left");
        assert.equal(await page.locator("#song-editor-tab-cuts").getAttribute("aria-pressed"), "true");
        await swipe(session, page, "#song-editor-cuts-panel", "right");
        assert.equal(await page.locator("#song-editor-tab-lyrics").getAttribute("aria-pressed"), "true");
        await page.locator("#song-editor-tab-cuts").click();
        await page.locator("#song-editor-tab-lyrics").click();
        const animations = await page.evaluate(() => window.editorTabAnimations);
        assert.deepEqual(animations.map(({ panel }) => panel), [
          "song-editor-cuts-panel", "song-editor-lyrics-panel",
          "song-editor-cuts-panel", "song-editor-lyrics-panel",
        ]);
        assert.equal(animations[0].frames[0].transform, "translateX(1.75rem)");
        assert.equal(animations[1].frames[0].transform, "translateX(-1.75rem)");

        await swipe(session, page, '#song-editor-lines [data-lyric-text="0"]', "left");
        assert.equal(await page.locator("#song-editor-tab-lyrics").getAttribute("aria-pressed"), "true");
        await swipe(session, page, ".song-editor-tabs", "left");
        assert.equal(await page.locator("#song-editor-tab-cuts").getAttribute("aria-pressed"), "true");
        await swipe(session, page, ".song-editor-tabs", "right");
        assert.equal(await page.locator("#song-editor-tab-lyrics").getAttribute("aria-pressed"), "true");
        await page.evaluate(async () => (await import("/src/lib/state.ts")).updateSettings({ reduceMotion: "on" }));
        await page.locator("#song-editor-tab-cuts").click();
        assert.equal(await page.locator("#song-editor-tab-cuts").getAttribute("aria-pressed"), "true");
        assert.equal(await page.evaluate(() => window.editorTabAnimations.length), 6);
      } finally {
        await session.detach();
        await context.close();
      }
    });
  }
});

test("song editor follows the playhead on device pixels", async () => {
  const { context, page } = await openApp({ ...viewports[0], width: 720, deviceScaleFactor: 1.25 });
  try {
    await page.evaluate(() => {
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        window.editorFollowAudio = this;
        return play.call(this);
      };
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (command, ...args) => command === "editor_waveform"
        ? Promise.resolve(Array(2000).fill(0.9))
        : invoke(command, ...args);
      const fillRect = CanvasRenderingContext2D.prototype.fillRect;
      CanvasRenderingContext2D.prototype.fillRect = function (...args) {
        if (this.canvas.id === "song-editor-wave") {
          window.editorFollowPaintScroll = document.querySelector("#song-editor-viewport").scrollLeft;
        }
        return fillRect.apply(this, args);
      };
      const clearRect = CanvasRenderingContext2D.prototype.clearRect;
      window.editorFollowPaints = 0;
      CanvasRenderingContext2D.prototype.clearRect = function (...args) {
        if (this.canvas.id === "song-editor-wave") window.editorFollowPaints += 1;
        return clearRect.apply(this, args);
      };
    });
    const trackId = await firstTrack(page);
    await invoke(page, "page-song-editor", "openSongEditor", trackId);
    await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert
      && window.editorFollowPaintScroll !== undefined);
    await page.locator("#song-editor-play").click();
    await page.waitForFunction(() => window.editorFollowAudio && !window.editorFollowAudio.paused);
    const positions = await page.evaluate(async () => {
      window.editorFollowTime = 60;
      Object.defineProperty(window.editorFollowAudio, "currentTime", {
        configurable: true,
        get: () => window.editorFollowTime,
        set: (value) => { window.editorFollowTime = value; },
      });
      const inner = document.querySelector("#song-editor-timeline-inner");
      const viewport = document.querySelector("#song-editor-viewport");
      const wave = document.querySelector("#song-editor-wave");
      const playhead = document.querySelector("#song-editor-playhead");
      for (let frame = 0; frame < 120 && !inner.style.transform; frame += 1) {
        await new Promise(requestAnimationFrame);
      }
      const samples = [];
      for (let index = 0; index < 8; index += 1) {
        window.editorFollowTime = 60 + index * 0.02;
        await new Promise(requestAnimationFrame);
        const left = inner.getBoundingClientRect().left;
        const shown = viewport.scrollLeft - new DOMMatrix(getComputedStyle(inner).transform).m41;
        samples.push({
          left,
          shown,
          expected: Math.round((window.editorFollowTime * 10 - viewport.clientWidth / 2) * devicePixelRatio) / devicePixelRatio,
          playhead: new DOMMatrix(getComputedStyle(playhead).transform).m41 - shown,
          anchor: Math.round(viewport.clientWidth / 2 * devicePixelRatio) / devicePixelRatio,
          waveOffset: wave.getBoundingClientRect().left - left,
          scroll: viewport.scrollLeft,
          paints: window.editorFollowPaints,
        });
      }
      return samples;
    });
    assert.ok(positions.some((position, index) => index > 0 && Math.abs(position.shown - positions[index - 1].shown) < 0.01));
    assert.ok(positions.some((position, index) => index > 0 && position.shown > positions[index - 1].shown + 0.1));
    for (const position of positions) {
      assert.ok(Math.abs(position.shown - position.expected) < 0.001, JSON.stringify(positions));
      assert.ok(Math.abs(position.playhead - position.anchor) < 0.001, JSON.stringify(positions));
    }
    for (let index = 1; index < positions.length; index += 1) {
      const step = positions[index - 1].left - positions[index].left;
      assert.ok(Math.abs(step * 1.25 - Math.round(step * 1.25)) < 0.01, JSON.stringify(positions));
      assert.ok(Math.abs(positions[index].waveOffset - positions[0].waveOffset) < 0.01, JSON.stringify(positions));
      assert.equal(positions[index].paints, positions[0].paints, JSON.stringify(positions));
    }
    assert.equal(positions.at(-1).scroll, positions[0].scroll, JSON.stringify(positions));
    const opacity = await page.locator("#song-editor-wave").evaluate((wave) => {
      const pixels = wave.getContext("2d").getImageData(20, Math.floor(wave.height / 2), 120, 1).data;
      return Array.from(pixels).filter((_, index) => index % 4 === 3);
    });
    assert.equal(Math.min(...opacity), 0);
    assert.ok(Math.max(...opacity) >= 139 && Math.max(...opacity) <= 141);
    assert.equal(await page.locator("#song-editor-wave-track").evaluate((track) => getComputedStyle(track).backgroundColor),
      "rgba(0, 0, 0, 0)");
    await page.locator("#song-editor-viewport").focus();
    await page.keyboard.press("Home");
    const clip = await page.evaluate(() => {
      const viewport = document.querySelector("#song-editor-viewport").getBoundingClientRect();
      const wave = document.querySelector("#song-editor-wave-track").getBoundingClientRect();
      return {
        x: Math.ceil(viewport.left + 4), y: Math.floor(wave.top + wave.height / 2),
        width: Math.floor(viewport.width - 8), height: 2,
      };
    });
    const times = await page.evaluate(() => {
      const anchor = document.querySelector("#song-editor-viewport").clientWidth / 2;
      const centre = Math.round((600 - anchor) * devicePixelRatio) / devicePixelRatio + anchor;
      return [(centre - 0.1 / devicePixelRatio) / 10, (centre + 0.1 / devicePixelRatio) / 10];
    });
    const frames = [];
    for (const time of times) {
      await page.evaluate(async (position) => {
        window.editorFollowTime = position;
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
      }, time);
      frames.push(await page.screenshot({ clip, scale: "device" }));
    }
    assert.deepEqual(frames[1], frames[0]);
    const beforeManualScroll = await page.locator("#song-editor-timeline-inner").evaluate((inner) => inner.getBoundingClientRect().left);
    await page.locator("#song-editor-viewport").dispatchEvent("wheel", { shiftKey: true, deltaY: 20 });
    const afterManualScroll = await page.locator("#song-editor-timeline-inner").evaluate((inner) => ({
      left: inner.getBoundingClientRect().left, transform: inner.style.transform,
    }));
    assert.equal(afterManualScroll.transform, "");
    assert.ok(Math.abs(beforeManualScroll - afterManualScroll.left - 20) < 1);
    await page.locator("#song-editor-follow").click();
    await page.evaluate(() => { window.editorFollowTime = 90; });
    await page.waitForFunction(() => Math.abs(new DOMMatrix(
      getComputedStyle(document.querySelector("#song-editor-timeline-inner")).transform,
    ).m41) > 100);
    await page.evaluate(() => { document.querySelector("#song-editor-wave-status").textContent = "Loading waveform..."; });
    const visualPosition = () => page.evaluate(() => {
      const viewport = document.querySelector("#song-editor-viewport");
      const inner = document.querySelector("#song-editor-timeline-inner");
      const wave = document.querySelector("#song-editor-wave");
      return {
        left: viewport.getBoundingClientRect().left + viewport.clientLeft - inner.getBoundingClientRect().left,
        shown: viewport.scrollLeft - new DOMMatrix(getComputedStyle(inner).transform).m41,
        native: viewport.scrollLeft,
        status: document.querySelector("#song-editor-wave-status").getBoundingClientRect().left - viewport.getBoundingClientRect().left,
        waveStart: parseFloat(wave.style.left),
        waveEnd: parseFloat(wave.style.left) + parseFloat(wave.style.width),
        width: viewport.clientWidth,
        ticks: document.querySelectorAll("#song-editor-ruler .song-editor-tick").length,
      };
    });
    const beforeResize = await visualPosition();
    assert.ok(beforeResize.native > 0, JSON.stringify(beforeResize));
    assert.ok(Math.abs(beforeResize.shown * 1.25 - Math.round(beforeResize.shown * 1.25)) < 0.001, JSON.stringify(beforeResize));
    assert.ok(beforeResize.waveStart <= beforeResize.left
      && beforeResize.waveEnd >= beforeResize.left + beforeResize.width, JSON.stringify(beforeResize));
    assert.ok(beforeResize.ticks > 0, JSON.stringify(beforeResize));
    assert.ok(beforeResize.status >= 0 && beforeResize.status < 30, JSON.stringify(beforeResize));
    await page.evaluate(() => window.dispatchEvent(new Event("resize")));
    assert.ok(Math.abs((await visualPosition()).left - beforeResize.left) < 1);
    await page.evaluate(() => { window.editorFollowTime = 100; });
    await page.waitForFunction(() => Math.abs(new DOMMatrix(
      getComputedStyle(document.querySelector("#song-editor-timeline-inner")).transform,
    ).m41) > 10);
    const saved = await visualPosition();
    await page.locator("#song-editor-close").click();
    await page.locator("#song-editor-modal").waitFor({ state: "hidden" });
    await invoke(page, "page-song-editor", "openSongEditor", trackId);
    await page.waitForFunction((left) => !document.querySelector(".song-editor-body").inert
      && Math.abs(document.querySelector("#song-editor-viewport").scrollLeft - left) < 1, saved.left);
    assert.ok(Math.abs((await visualPosition()).left - saved.left) < 1);
  } finally {
    await context.close();
  }
});

test("phone timeline can scroll in either direction after following playback", async () => {
  const { context, page } = await openApp({ ...viewports[4], hasTouch: true });
  const session = await context.newCDPSession(page);
  try {
    await page.evaluate(() => {
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        window.editorFollowAudio = this;
        return play.call(this);
      };
    });
    await invoke(page, "page-song-editor", "openSongEditor", await firstTrack(page));
    await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
    await page.locator("#song-editor-play").tap();
    await page.waitForFunction(() => window.editorFollowAudio && !window.editorFollowAudio.paused);
    await page.evaluate(() => {
      Object.defineProperty(window.editorFollowAudio, "currentTime", {
        configurable: true, get: () => 60, set: () => {},
      });
    });
    await page.waitForFunction(() => !!document.querySelector("#song-editor-timeline-inner").style.transform);
    const position = () => page.evaluate(() => {
      const viewport = document.querySelector("#song-editor-viewport");
      const inner = document.querySelector("#song-editor-timeline-inner");
      return {
        left: viewport.getBoundingClientRect().left - inner.getBoundingClientRect().left,
        native: viewport.scrollLeft,
        follow: document.querySelector("#song-editor-follow").getAttribute("aria-pressed"),
      };
    });
    const before = await position();
    assert.ok(before.left > 100 && before.native === 0, JSON.stringify(before));
    await swipe(session, page, "#song-editor-viewport", "right");
    await page.waitForTimeout(150);
    const after = await position();
    assert.equal(after.follow, "false", JSON.stringify({ before, after }));
    assert.ok(after.left < before.left - 10, JSON.stringify({ before, after }));
    await page.evaluate(() => document.querySelector("#song-editor-follow").click());
    await page.waitForFunction(() => !!document.querySelector("#song-editor-timeline-inner").style.transform);
    const beforeForward = await position();
    await swipe(session, page, "#song-editor-viewport", "left");
    await page.waitForTimeout(150);
    const afterForward = await position();
    assert.equal(afterForward.follow, "false", JSON.stringify({ beforeForward, afterForward }));
    assert.ok(afterForward.left > beforeForward.left + 10, JSON.stringify({ beforeForward, afterForward }));
  } finally {
    await session.detach();
    await context.close();
  }
});

test("song editor waveform bars stay anchored while the timeline scrolls", async () => {
  const { context, page } = await openApp({ ...viewports[4], hasTouch: true, deviceScaleFactor: 1.25 });
  try {
    await page.evaluate(() => {
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (command, ...args) => command === "editor_waveform"
        ? Promise.resolve(Array.from({ length: 2000 }, (_, index) => ((index * 73) % 100) / 100))
        : invoke(command, ...args);
      const fillRect = CanvasRenderingContext2D.prototype.fillRect;
      window.editorWaveBars = [];
      CanvasRenderingContext2D.prototype.fillRect = function (x, y, width, height) {
        if (this.canvas.id === "song-editor-wave") {
          window.editorWaveBars.push({ x: Math.round((x + parseFloat(this.canvas.style.left)) * 1000) / 1000, height, width });
        }
        return fillRect.call(this, x, y, width, height);
      };
    });
    await invoke(page, "page-song-editor", "openSongEditor", await firstTrack(page));
    await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert
      && !document.querySelector("#song-editor-wave-status").textContent && window.editorWaveBars.length > 0);
    const before = await page.evaluate(() => {
      window.editorWaveBars = [];
      document.querySelector("#song-editor-zoom-in").click();
      const canvas = document.querySelector("#song-editor-wave");
      const pixels = canvas.getContext("2d").getImageData(0, Math.floor(canvas.height / 2), canvas.width, 1).data;
      return {
        bars: window.editorWaveBars.map(({ x, height }) => [x, height]),
        widths: window.editorWaveBars.map(({ width }) => width),
        start: Math.round(parseFloat(canvas.style.left) * devicePixelRatio),
        pixels: Array.from(pixels).filter((_, index) => index % 4 === 3),
      };
    });
    assert.ok(before.widths.length > 1 && before.widths.every((width) => Math.abs(width * 1.25 - 3) < 0.001));
    assert.ok(Math.abs((before.bars[1][0] - before.bars[0][0]) * 1.25 - 4) < 0.001);
    const sample = (offset) => page.evaluate((scroll) => {
      const viewport = document.querySelector("#song-editor-viewport");
      viewport.scrollLeft = scroll;
      window.editorWaveBars = [];
      viewport.dispatchEvent(new Event("scroll"));
      const canvas = document.querySelector("#song-editor-wave");
      const pixels = canvas.getContext("2d").getImageData(0, Math.floor(canvas.height / 2), canvas.width, 1).data;
      return {
        bars: window.editorWaveBars.map(({ x, height }) => [x, height]),
        start: parseFloat(canvas.style.left),
        end: parseFloat(canvas.style.left) + parseFloat(canvas.style.width),
        scroll: viewport.scrollLeft,
        width: viewport.clientWidth,
        startPixel: Math.round(parseFloat(canvas.style.left) * devicePixelRatio),
        pixels: Array.from(pixels).filter((_, index) => index % 4 === 3),
      };
    }, offset);
    const stable = await sample(200);
    assert.deepEqual(stable.bars, []);
    const clip = await page.evaluate(() => {
      const viewport = document.querySelector("#song-editor-viewport").getBoundingClientRect();
      const wave = document.querySelector("#song-editor-wave-track").getBoundingClientRect();
      return { x: Math.ceil(viewport.left + 4), y: Math.floor(wave.top + wave.height / 2), width: 120, height: 2 };
    });
    const originalFrame = await page.screenshot({ clip, scale: "device" });
    const after = await sample(stable.end - stable.width - 32);
    assert.ok(after.scroll + after.width < stable.end);
    assert.ok(after.start <= after.scroll && after.end >= after.scroll + after.width);
    const original = new Map(before.bars);
    const shared = after.bars.filter(([position]) => original.has(position));
    assert.ok(shared.length > 50);
    for (const [position, height] of shared) assert.equal(height, original.get(position));
    const start = Math.max(before.start, after.startPixel) + 4;
    const end = Math.min(before.start + before.pixels.length, after.startPixel + after.pixels.length) - 4;
    assert.ok(end - start > 100);
    assert.deepEqual(
      after.pixels.slice(start - after.startPixel, end - after.startPixel),
      before.pixels.slice(start - before.start, end - before.start),
    );
    await sample(stable.scroll);
    assert.deepEqual(await page.screenshot({ clip, scale: "device" }), originalFrame);
    const restored = await sample(0);
    assert.equal(restored.start, 0);
    assert.deepEqual(restored.pixels, before.pixels);
    const last = await sample(100000);
    assert.ok(last.start <= last.scroll && last.end >= last.scroll + last.width);
  } finally {
    await context.close();
  }
});

test("phone editor controls are centred and zoom follows the playhead", async (t) => {
  for (const viewport of [viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: true });
      try {
        await invoke(page, "page-song-editor", "openSongEditor", await firstTrack(page));
        await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
        for (const id of ["play", "save", "select-mode"]) {
          const alignment = await page.locator(`#song-editor-${id}`).evaluate((button) => {
            const style = getComputedStyle(button);
            return { justify: style.justifyContent, align: style.alignItems, gap: style.columnGap };
          });
          assert.deepEqual(alignment, { justify: "center", align: "center", gap: "0px" }, id);
        }

        await page.locator("#song-editor-viewport").evaluate((element) => { element.scrollLeft = 450; });
        const point = await page.evaluate(() => {
          const viewport = document.querySelector("#song-editor-viewport");
          const box = viewport.getBoundingClientRect();
          const ruler = document.querySelector("#song-editor-ruler").getBoundingClientRect();
          return { x: box.left + viewport.clientLeft + viewport.clientWidth * 0.35, y: (ruler.top + ruler.bottom) / 2 };
        });
        await page.touchscreen.tap(point.x, point.y);
        const measure = () => page.evaluate(() => {
          const viewport = document.querySelector("#song-editor-viewport");
          const bounds = viewport.getBoundingClientRect();
          const playhead = document.querySelector("#song-editor-playhead").getBoundingClientRect();
          return {
            position: playhead.left - bounds.left - viewport.clientLeft,
            width: viewport.clientWidth,
            timeline: document.querySelector("#song-editor-timeline-inner").clientWidth,
          };
        });
        const before = await measure();
        assert.ok(before.position > 0 && before.position < before.width * 0.45, JSON.stringify(before));
        await page.locator("#song-editor-zoom-in").tap();
        const zoomed = await measure();
        assert.ok(zoomed.timeline > before.timeline);
        assert.ok(Math.abs(zoomed.position - before.position) < 2, JSON.stringify({ before, zoomed }));
        await page.locator("#song-editor-zoom-out").tap();
        const restored = await measure();
        assert.ok(Math.abs(restored.position - before.position) < 2, JSON.stringify({ before, restored }));

        await page.locator("#song-editor-viewport").evaluate((element) => { element.scrollLeft = element.scrollWidth; });
        assert.ok((await measure()).position < 0);
        await page.locator("#song-editor-zoom-in").tap();
        const returned = await measure();
        assert.ok(Math.abs(returned.position - returned.width / 2) < 2, JSON.stringify(returned));
      } finally {
        await context.close();
      }
    });
  }
});

test("phone editor actions fit and restore their labels when space permits", async (t) => {
  for (const viewport of [viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: true });
      try {
        await invoke(page, "page-song-editor", "openSongEditor", await firstTrack(page));
        await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
        const check = async (compact) => {
          await page.waitForFunction((expected) =>
            document.querySelector(".song-editor-lyric-actions").classList.contains("is-compact") === expected, compact);
          const layout = await page.evaluate(() => {
            const bounds = (element) => {
              const { left, right, top, bottom } = element.getBoundingClientRect();
              return { left, right, top, bottom };
            };
            const transport = document.querySelector(".song-editor-transport");
            const actions = document.querySelector(".song-editor-lyric-actions");
            const controls = ["#song-editor-play", ".song-editor-clock", "#song-editor-zoom-out", "#song-editor-zoom-in", "#song-editor-select-mode"];
            return {
              transport: bounds(transport),
              controls: controls.map((selector) => bounds(document.querySelector(selector))),
              select: document.querySelector("#song-editor-select-mode .song-editor-control-label").innerText,
              selectName: document.querySelector("#song-editor-select-mode").getAttribute("aria-label"),
              actions: bounds(actions),
              buttons: [...actions.querySelectorAll("button")].map(bounds),
              labels: [...actions.querySelectorAll(".song-editor-action-label")].map((label) => getComputedStyle(label).display),
            };
          });
          assert.equal(layout.select, "Select");
          assert.equal(layout.selectName, "Select range");
          assert.equal(layout.labels.every((display) => (display === "none") === compact), true, JSON.stringify(layout));
          for (const [container, elements] of [[layout.transport, layout.controls], [layout.actions, layout.buttons]]) {
            for (const [index, element] of elements.entries()) {
              assert.ok(element.left >= container.left - 1 && element.right <= container.right + 1, JSON.stringify(layout));
              assert.ok(Math.abs(element.top + element.bottom - elements[0].top - elements[0].bottom) < 4, JSON.stringify(layout));
              if (index) assert.ok(element.left >= elements[index - 1].right - 1, JSON.stringify(layout));
            }
          }
        };

        await check(true);
        await page.setViewportSize({ width: 520, height: 720 });
        await check(false);
        await page.evaluate(() => document.documentElement.style.setProperty("--inset-right", "160px"));
        await check(true);
        await page.evaluate(() => document.documentElement.style.setProperty("--inset-right", "0px"));
        await check(false);
        await page.setViewportSize({ width: 320, height: 640 });
        await check(true);
      } finally {
        await context.close();
      }
    });
  }
});

test("phone song editor preserves editing, touch navigation and saved cuts", async (t) => {
  for (const viewport of [viewports[2], viewports[3], viewports[5], { ...viewports[2], name: "Android landscape", width: 720, height: 360 }]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: true });
      const session = await context.newCDPSession(page);
      try {
        await page.evaluate(() => window.__WAVE_SIM__.setLyricsAvailable(true));
        const id = await firstTrack(page);
        await page.evaluate(async (trackId) => {
          const { openTrackMenu } = await import("/src/ui/library.ts");
          openTrackMenu(document.querySelector("#library-open"), null, [trackId], { x: 20, y: 20 });
        }, id);
        await page.getByRole("menuitem", { name: "Edit audio & lyrics" }).click();
        await page.locator("#song-editor-play").waitFor({ state: "visible" });
        await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
        assert.equal(await page.locator("#song-editor-lyrics-panel").isVisible(), true);
        assert.equal(await page.locator("#song-editor-cuts-panel").isHidden(), true);
        assert.deepEqual(await overflow(page, "#song-editor-modal"), []);
        for (const selector of ["#song-editor-add-line", "#song-editor-sort-lines", "#song-editor-import-lyrics", "#song-editor-timing-toggle"]) {
          assert.equal(await page.locator(selector).isVisible(), true, selector);
        }
        assert.equal(await page.locator("#song-editor-timing-controls").isHidden(), true);
        const dimensions = await page.evaluate(() => {
          const lower = document.querySelector("#song-editor-lower").getBoundingClientRect();
          const tabs = document.querySelector(".song-editor-tabs").getBoundingClientRect();
          const clock = document.querySelector(".song-editor-clock");
          const lines = document.querySelector("#song-editor-lines").getBoundingClientRect();
          return { lower: lower.height, lines: lines.height, tabsBottom: tabs.bottom, height: innerHeight, clock: clock.clientWidth, clockContent: clock.scrollWidth };
        });
        assert.ok(dimensions.lower > (viewport.height > 400 ? 300 : 200), JSON.stringify(dimensions));
        assert.ok(dimensions.lines > (viewport.height > 400 ? 150 : 100), JSON.stringify(dimensions));
        assert.ok(dimensions.tabsBottom <= dimensions.height + 1, JSON.stringify(dimensions));
        assert.ok(dimensions.clockContent <= dimensions.clock + 1, JSON.stringify(dimensions));

        const row = page.locator("#song-editor-lines [data-line]").first();
        const rowToggle = row.locator("[data-lyric-select]");
        assert.equal(await row.locator("[data-lyric-seek]").isHidden(), true);
        await rowToggle.click();
        assert.equal(await rowToggle.getAttribute("aria-pressed"), "true");
        for (const selector of ["[data-lyric-seek]", "[data-lyric-mark]", "[data-lyric-remove]"]) {
          assert.equal(await row.locator(selector).isVisible(), true, selector);
        }
        await rowToggle.click();
        assert.equal(await rowToggle.getAttribute("aria-pressed"), "false");
        assert.equal(await row.locator("[data-lyric-seek]").isHidden(), true);

        const originalWidth = await page.locator("#song-editor-timeline-inner").evaluate((element) => element.clientWidth);
        await page.locator("#song-editor-zoom-in").click();
        assert.ok(await page.locator("#song-editor-timeline-inner").evaluate((element) => element.clientWidth) > originalWidth);
        const scrollBefore = await page.locator("#song-editor-viewport").evaluate((element) => element.scrollLeft);
        await swipe(session, page, "#song-editor-viewport", "left");
        await page.waitForFunction((before) => document.querySelector("#song-editor-viewport").scrollLeft > before, scrollBefore);
        await page.locator("#song-editor-select-mode").click();
        const wave = await page.locator("#song-editor-wave-track").boundingBox();
        const viewportBox = await page.locator("#song-editor-viewport").boundingBox();
        const from = { x: viewportBox.x + 40, y: wave.y + wave.height / 2 };
        const to = { x: from.x + 50, y: from.y };
        const selectRange = async () => {
          await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
          await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [to] });
          await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        };
        await selectRange();
        assert.equal(await page.locator("#song-editor-selection").isVisible(), true);
        await page.locator("#song-editor-tab-cuts").click();
        assert.equal(await page.locator("#song-editor-import-audio-phone").isVisible(), true);
        await page.evaluate(() => {
          document.querySelector("#song-editor-import-audio").addEventListener("click", () => { window.editorImportClicked = true; }, { once: true });
        });
        await page.locator("#song-editor-import-audio-phone").click();
        assert.equal(await page.evaluate(() => window.editorImportClicked), true);
        await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
        await page.locator("#song-editor-clear-selection").click();
        assert.equal(await page.locator("#song-editor-selection").isHidden(), true);
        await selectRange();
        assert.equal(await page.locator("#song-editor-lyrics-panel").isHidden(), true);
        await page.locator("#song-editor-add-cut").click();
        await page.waitForFunction(() => document.querySelector("#song-editor-cuts [data-remove-cut]"));
        await page.locator("#song-editor-undo").click();
        await page.waitForFunction(() => !document.querySelector("#song-editor-cuts [data-remove-cut]"));
        await page.locator("#song-editor-redo").click();
        await page.waitForFunction(() => document.querySelector("#song-editor-cuts [data-remove-cut]"));

        await page.locator("#song-editor-tab-lyrics").click();
        const time = page.locator("#song-editor-lines [data-lyric-time]").first();
        await time.fill("00:10.000");
        await page.locator("#song-editor-timing-toggle").click();
        assert.equal(await page.locator("#song-editor-timing-toggle").getAttribute("aria-expanded"), "true");
        assert.equal(await page.locator("#song-editor-timing-controls").isVisible(), true);
        const popup = await page.locator("#song-editor-timing-controls").boundingBox();
        assert.ok(popup.x >= 0 && popup.y >= 0 && popup.x + popup.width <= viewport.width
          && popup.y + popup.height <= viewport.height, JSON.stringify(popup));
        assert.equal(await page.locator("#song-editor-shift-from-forward-large").isEnabled(), true);
        await page.locator("#song-editor-shift-from-forward-large").click();
        assert.equal(await time.inputValue(), "00:10.500");
        await page.locator("#song-editor-timing-toggle").click();
        assert.equal(await page.locator("#song-editor-timing-controls").isHidden(), true);
        const input = page.locator("#song-editor-lines [data-lyric-text]").first();
        await input.fill("Edited on a phone");
        await page.locator("#song-editor-save").click();
        await page.locator("#song-editor-modal").waitFor({ state: "hidden" });
        await invoke(page, "page-song-editor", "openSongEditor", id);
        await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
        assert.equal(await page.locator("#song-editor-lines [data-lyric-text]").first().inputValue(), "Edited on a phone");
        await page.locator("#song-editor-tab-cuts").click();
        assert.equal(await page.locator("#song-editor-cuts [data-remove-cut]").count(), 1);
        await page.locator("#song-editor-cuts [data-remove-cut]").click();
        await page.waitForFunction(() => !document.querySelector("#song-editor-cuts [data-remove-cut]"));
        await page.locator("#song-editor-save").click();
        await page.locator("#song-editor-modal").waitFor({ state: "hidden" });
      } finally {
        await context.close();
      }
    });
  }
});

test("song editor shortcut list opens without interrupting edits", async (t) => {
  for (const viewport of [viewports[0], viewports[1], viewports[3], viewports[5]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        let settingsSize = null;
        if (viewport.name === "desktop") {
          await invoke(page, "modal-settings", "openSettings");
          settingsSize = await page.locator("#settings-dialog").boundingBox();
          assert.ok(settingsSize);
          await page.locator("#settings-close").click();
          await page.locator("#settings-dialog").waitFor({ state: "hidden" });
        }
        await page.evaluate(() => window.__WAVE_SIM__.setLyricsAvailable(true));
        await invoke(page, "page-song-editor", "openSongEditor", await firstTrack(page));
        await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
        const input = page.locator("#song-editor-lines [data-lyric-text]").first();
        const shortcuts = page.locator("#song-editor-shortcuts-backdrop");
        const content = page.locator("#song-editor-shortcuts-content");
        const close = page.locator("#song-editor-shortcuts-close");
        await input.fill("Unsaved edit");
        await page.keyboard.press("Shift+Backquote");
        assert.equal(await shortcuts.isHidden(), true);
        assert.equal(await input.inputValue(), "Unsaved edit~");
        await page.locator("#song-editor-viewport").focus();
        await page.keyboard.press("i");
        await page.keyboard.press("ArrowRight");
        await page.keyboard.press("o");
        assert.equal(await page.locator("#song-editor-selection").isVisible(), true);
        await page.keyboard.press("s");
        assert.equal(await page.locator("#song-editor-timing-controls").isVisible(), true);
        await page.keyboard.press("Shift+Backquote");
        assert.equal(await shortcuts.isVisible(), true);
        assert.equal(await page.locator("#song-editor-timing-controls").isHidden(), true);
        assert.equal(await close.evaluate((button) => button === document.activeElement), true);

        const expected = await page.evaluate(async () => {
          const { KEYBIND_GROUPS } = await import("/src/lib/keybinds.ts");
          return KEYBIND_GROUPS.filter((group) => group.title.startsWith("Audio & lyrics editor"))
            .map((group) => ({ title: group.shortTitle ?? group.title, binds: group.binds }));
        });
        const actual = await content.locator(".keybind-group").evaluateAll((groups) =>
          groups.map((group) => ({
            title: group.querySelector(".keybind-title").textContent,
            binds: [...group.querySelectorAll(".keybind-row")].map((row) => ({
              keys: row.querySelector(".keybind-keys").textContent,
              action: row.querySelector(".keybind-action").textContent,
            })),
          })));
        assert.deepEqual(actual, expected);
        const size = await page.locator(".song-editor-shortcuts").evaluate((dialog) => {
          const box = dialog.getBoundingClientRect();
          const list = dialog.querySelector(".song-editor-shortcuts-content");
          return {
            left: box.left, right: box.right, top: box.top, bottom: box.bottom,
            width: innerWidth, height: innerHeight, dialogWidth: box.width, dialogHeight: box.height,
            scrollWidth: list.scrollWidth, clientWidth: list.clientWidth,
            scrollHeight: list.scrollHeight, clientHeight: list.clientHeight,
          };
        });
        assert.ok(size.left >= 0 && size.right <= size.width && size.top >= 0 && size.bottom <= size.height, JSON.stringify(size));
        assert.ok(Math.abs(size.dialogHeight - Math.min(608, size.height - 32)) < 1, JSON.stringify(size));
        if (viewport.device === "desktop") {
          assert.ok(Math.abs(size.dialogWidth - Math.min(832, size.width * 0.94)) < 1, JSON.stringify(size));
        }
        if (settingsSize) {
          assert.ok(Math.abs(size.dialogWidth - settingsSize.width) < 1, JSON.stringify(size));
          assert.ok(Math.abs(size.dialogHeight - settingsSize.height) < 1, JSON.stringify(size));
        }
        assert.ok(size.scrollWidth <= size.clientWidth + 1 && size.scrollHeight > size.clientHeight, JSON.stringify(size));
        await page.keyboard.press("Tab");
        assert.equal(await content.evaluate((element) => element === document.activeElement), true);
        await page.keyboard.press("End");
        await page.waitForFunction(() => document.querySelector("#song-editor-shortcuts-content").scrollTop > 0);
        await page.keyboard.press("Tab");
        assert.equal(await close.evaluate((button) => button === document.activeElement), true);
        await page.keyboard.press("Shift+Tab");
        assert.equal(await content.evaluate((element) => element === document.activeElement), true);
        await page.keyboard.press("x");
        assert.equal(await page.locator("#song-editor-cuts [data-remove-cut]").count(), 0);
        await page.keyboard.press("Escape");
        assert.equal(await shortcuts.isHidden(), true);
        assert.equal(await page.locator("#song-editor-modal").isVisible(), true);
        await page.evaluate(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", repeat: true, bubbles: true })));
        assert.equal(await page.locator("#song-editor-selection").isVisible(), true);
        assert.equal(await page.locator("#song-editor-lines .song-editor-line.is-selected").count(), 1);
        assert.equal(await input.inputValue(), "Unsaved edit~");
        assert.equal(await page.locator("#song-editor-viewport").evaluate((element) => element === document.activeElement), true);

        await page.keyboard.press("Shift+Backquote");
        await page.keyboard.press("Shift+Backquote");
        assert.equal(await shortcuts.isHidden(), true);
        await page.keyboard.press("Shift+Backquote");
        await page.keyboard.press("Enter");
        assert.equal(await shortcuts.isHidden(), true);
        await page.keyboard.press("Shift+Backquote");
        await page.mouse.click(3, 3);
        assert.equal(await shortcuts.isHidden(), true);
        assert.equal(await page.locator("#song-editor-modal").isVisible(), true);
        assert.equal(await page.locator("#song-editor-selection").isVisible(), true);
        assert.equal(await page.locator("#song-editor-lines .song-editor-line.is-selected").count(), 1);
        assert.equal(await input.inputValue(), "Unsaved edit~");
      } finally {
        await context.close();
      }
    });
  }
});

test("song editor popup, icons and playback shortcuts work together", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await page.evaluate(() => {
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (command, ...args) => {
        if (command === "load_lyrics") return Promise.resolve("[00:01.000]First\n[00:03.000]Second");
        if (command === "load_editor_cuts") return Promise.resolve({ record: null, lyricsMatch: true });
        return invoke(command, ...args);
      };
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        window.editorRateAudio = this;
        return play.call(this);
      };
      const create = AudioContext.prototype.createBufferSource;
      window.editorRateNodes = [];
      AudioContext.prototype.createBufferSource = function () {
        const node = create.call(this);
        window.editorRateNodes.push(node);
        return node;
      };
    });
    await invoke(page, "page-song-editor", "openSongEditor", await firstTrack(page));
    await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
    for (const id of ["play", "undo", "redo", "zoom-in", "zoom-out", "zoom-fit", "follow", "add-line", "sort-lines", "timing-toggle", "add-cut"]) {
      assert.equal(await page.locator(`#song-editor-${id} svg`).count(), 1, id);
    }

    assert.equal(await page.locator("#song-editor-close").evaluate((button) => button === document.activeElement), true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    assert.equal(await page.locator('[data-lyric-text="0"]').evaluate((input) => input === document.activeElement), true);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Shift+Enter");
    assert.equal(await page.locator('[data-lyric-time="0"]').evaluate((input) => input === document.activeElement), true);
    await page.keyboard.press("Escape");

    await page.locator("#song-editor-timing-toggle").click();
    const popup = page.locator("#song-editor-timing-controls");
    const box = await popup.boundingBox();
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= 1200 && box.y + box.height <= 800, JSON.stringify(box));
    assert.equal(await page.locator("#song-editor-shift-from-forward").isEnabled(), true);
    await page.locator("#song-editor-shift-from-forward").click();
    await page.locator("#song-editor-shift-from-forward").click();
    assert.equal(await page.locator('[data-lyric-time="0"]').inputValue(), "00:01.200");
    assert.equal(await popup.isVisible(), true);
    await page.keyboard.press("Escape");
    assert.equal(await popup.isHidden(), true);

    const invalidTime = page.locator('[data-lyric-time="0"]');
    await invalidTime.fill("not a time");
    await page.keyboard.press("Escape");
    await page.keyboard.press("u");
    assert.equal(await invalidTime.inputValue(), "not a time");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Delete");
    assert.equal(await invalidTime.inputValue(), "not a time");
    assert.equal(await page.locator("#song-editor-lines [data-line]").count(), 2);
    await invalidTime.fill("00:01.200");

    await page.evaluate(() => {
      window.editorShortcutClicks = [];
      for (const id of ["save", "import-lyrics", "import-audio"]) {
        document.querySelector(`#song-editor-${id}`).addEventListener("click", (event) => {
          window.editorShortcutClicks.push(id);
          event.stopImmediatePropagation();
        }, true);
      }
    });
    await page.locator('[data-lyric-text="0"]').focus();
    await page.keyboard.press("Control+o");
    await page.keyboard.press("Control+Shift+o");
    await page.keyboard.press("Control+s");
    assert.deepEqual(await page.evaluate(() => window.editorShortcutClicks), ["import-lyrics", "import-audio", "save"]);
    await page.locator('[data-lyric-time="0"]').fill("00:05.000");
    await page.locator('[data-lyric-time="1"]').fill("00:02.000");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Shift+s");
    assert.deepEqual(await page.locator("#song-editor-lines [data-lyric-time]").evaluateAll((inputs) => inputs.map((input) => input.value)),
      ["00:02.000", "00:05.000"]);
    await page.keyboard.press("n");
    assert.equal(await page.locator("#song-editor-lines [data-line]").count(), 3);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Backspace");
    assert.equal(await page.locator("#song-editor-lines [data-line]").count(), 2);

    await page.locator("#song-editor-close").focus();
    await page.locator("#song-editor-close").click({ button: "right" });
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    assert.equal(await page.locator("#song-editor-modal").isVisible(), true);
    await page.keyboard.press("Escape");
    await page.keyboard.down("m");
    await page.keyboard.press("2");
    await page.keyboard.up("m");
    assert.equal(await page.locator("html").evaluate((root) => root.classList.contains("is-mini-player")), false);
    assert.equal(await page.locator("#song-editor-tab-cuts").getAttribute("aria-pressed"), "true");
    await page.keyboard.press("1");
    await page.keyboard.press("s");
    await page.keyboard.press("2");
    assert.equal(await popup.isHidden(), true);
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.locator("#song-editor-position").textContent(), "00:01.000");

    await page.keyboard.down("Space");
    await page.waitForFunction(() => window.editorRateAudio && !window.editorRateAudio.paused);
    await page.waitForTimeout(350);
    assert.equal(await page.evaluate(() => window.editorRateAudio.playbackRate), 1);
    await page.keyboard.up("Space");
    await page.keyboard.down("Space");
    await page.waitForFunction(() => window.editorRateAudio.playbackRate === 2);
    await page.keyboard.up("Space");
    assert.equal(await page.evaluate(() => window.editorRateAudio.playbackRate), 1);
    assert.equal(await page.evaluate(() => window.editorRateAudio.paused), false);
    await page.keyboard.down("Space");
    await page.waitForFunction(() => window.editorRateAudio.playbackRate === 2);
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    assert.equal(await page.evaluate(() => window.editorRateAudio.playbackRate), 1);
    await page.keyboard.up("Space");
    assert.equal(await page.evaluate(() => window.editorRateAudio.paused), false);

    await page.locator("#song-editor-cut-start").fill("00:02.000");
    await page.locator("#song-editor-cut-end").fill("00:04.000");
    await page.locator("#song-editor-add-cut").click();
    await page.waitForFunction(() => document.querySelector("#song-editor-cuts [data-remove-cut]")
      && document.querySelector("#song-editor-play").getAttribute("aria-label") === "Pause");
    await page.locator("#song-editor-viewport").focus();
    await page.keyboard.down("Space");
    await page.waitForFunction(() => window.editorRateNodes.at(-1)?.playbackRate.value === 2);
    await page.keyboard.up("Space");
    await page.waitForFunction(() => window.editorRateNodes.at(-1)?.playbackRate.value === 1);
    assert.equal(await page.locator("#song-editor-play").getAttribute("aria-label"), "Pause");
    await page.keyboard.press("Space");
    assert.equal(await page.locator("#song-editor-play").getAttribute("aria-label"), "Play");
  } finally {
    await context.close();
  }
});

test("song editor preview and shortcuts follow the editing workflow", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await page.evaluate(() => {
      const internals = window.__TAURI_INTERNALS__;
      const invoke = internals.invoke;
      internals.invoke = (command, ...args) => {
        if (command === "load_lyrics") return Promise.resolve("[00:01.000]Alpha\n[00:03.000]Beta\n[00:05.000]Gamma\nUntimed");
        if (command === "load_editor_cuts") return Promise.resolve({ record: null, lyricsMatch: true });
        return invoke(command, ...args);
      };
      const position = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime");
      Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
        ...position,
        set(value) { window.editorShortcutSeek = value; position.set.call(this, value); },
      });
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        window.editorShortcutAudio = this;
        return play.call(this);
      };
    });
    await invoke(page, "page-song-editor", "openSongEditor", await firstTrack(page));
    await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
    const viewport = page.locator("#song-editor-viewport");
    const clock = page.locator("#song-editor-position");
    const lines = page.locator("#song-editor-lines");
    const time = (index) => lines.locator(`[data-lyric-time="${index}"]`);
    const selected = () => lines.locator(".song-editor-line.is-selected").getAttribute("data-line");
    const press = (keys) => page.keyboard.press(keys);
    await viewport.focus();
    await press("ArrowRight");
    await press("Shift+ArrowRight");
    assert.equal(await clock.textContent(), "00:01.200");
    await press("PageDown");
    assert.equal(await clock.textContent(), "00:11.200");
    await press("PageUp");
    await press("Home");
    for (let index = 0; index < 4; index += 1) await press("ArrowRight");
    assert.equal(await page.locator(".song-editor-preview-line").count(), 3);
    assert.equal(await page.locator(".song-editor-preview-line.is-active").textContent(), "Beta");
    await page.waitForFunction(() => {
      const preview = document.querySelector(".song-editor-preview-window").getBoundingClientRect();
      const line = document.querySelector(".song-editor-preview-line.is-active").getBoundingClientRect();
      return Math.abs((preview.top + preview.bottom - line.top - line.bottom) / 2) < 2;
    });
    const highlight = await page.evaluate(() => {
      const active = document.querySelector("#song-editor-lines .song-editor-line.is-active");
      const other = document.querySelector('#song-editor-lines [data-line="0"]');
      const preview = document.querySelector(".song-editor-preview-window").getBoundingClientRect();
      const previewLine = document.querySelector(".song-editor-preview-line.is-active").getBoundingClientRect();
      const host = document.querySelector("#song-editor-lines-content");
      const pseudo = getComputedStyle(host, "::before");
      const transform = new DOMMatrixReadOnly(pseudo.transform);
      const row = active.getBoundingClientRect();
      return {
        active: active?.dataset.line,
        moving: document.querySelector("#song-editor-lines-content").classList.contains("is-highlighted"),
        activeWeight: getComputedStyle(active.querySelector("[data-lyric-text]")).fontWeight,
        otherWeight: getComputedStyle(other.querySelector("[data-lyric-text]")).fontWeight,
        centre: Math.abs((preview.top + preview.bottom - previewLine.top - previewLine.bottom) / 2),
        rowOffset: Math.abs(host.getBoundingClientRect().top + transform.m42 - row.top),
        rowHeight: Math.abs(parseFloat(pseudo.height) - row.height),
        border: parseFloat(getComputedStyle(other).borderTopWidth),
      };
    });
    assert.equal(highlight.active, "1");
    assert.equal(highlight.moving, true);
    assert.equal(highlight.activeWeight, highlight.otherWeight);
    assert.ok(highlight.centre < 2, JSON.stringify(highlight));
    assert.ok(highlight.rowOffset < 1 && highlight.rowHeight < 1 && highlight.border > 0, JSON.stringify(highlight));

    await press("Home");
    await press("ArrowDown");
    assert.equal(await selected(), "0");
    await press("k");
    await press("Shift+k");
    await press("Alt+k");
    await press("Alt+Shift+k");
    assert.equal(await time(0).inputValue(), "00:01.800");
    assert.equal(await time(1).inputValue(), "00:03.200");
    await press("s");
    assert.equal(await page.locator("#song-editor-timing-controls").isVisible(), true);
    await press("Shift+ArrowRight");
    assert.equal(await time(0).inputValue(), "00:02.300");
    await press("s");
    await press("Enter");
    assert.equal(await page.locator('[data-lyric-text="0"]').evaluate((input) => input === document.activeElement), true);
    await press("ArrowDown");
    assert.equal(await page.locator('[data-lyric-text="1"]').evaluate((input) => input === document.activeElement), true);
    await press("Shift+Enter");
    await press("Escape");
    await press("Shift+t");
    assert.equal(await time(0).inputValue(), "00:00.000");
    assert.equal(await selected(), "0");
    await press("t");
    assert.equal(await selected(), "1");
    await press("u");
    assert.equal(await time(1).inputValue(), "");
    await press("Control+z");
    assert.equal(await time(1).inputValue(), "00:03.700");
    await press("Control+y");
    assert.equal(await time(1).inputValue(), "");

    await press("Shift+End");
    await press("ArrowUp");
    assert.equal(await selected(), "2");
    await press("Shift+p");
    await page.waitForFunction(() => window.editorShortcutAudio && !window.editorShortcutAudio.paused);
    assert.equal(await page.evaluate(() => window.editorShortcutSeek), 5.4);
    await press("Space");
    await press("p");
    assert.equal(await page.evaluate(() => window.editorShortcutSeek), 5.7);
    await press("Space");
    await press("Home");
    await press("f");
    assert.equal(await page.locator("#song-editor-follow").getAttribute("aria-pressed"), "false");
    await press("f");
    assert.equal(await page.locator("#song-editor-follow").getAttribute("aria-pressed"), "true");
    await press("+");
    const zoomed = await page.locator("#song-editor-timeline-inner").evaluate((element) => element.clientWidth);
    await press("0");
    assert.ok(await page.locator("#song-editor-timeline-inner").evaluate((element) => element.clientWidth) < zoomed);
    await press("2");
    assert.equal(await page.locator("#song-editor-tab-cuts").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#song-editor-cuts-panel").evaluate((panel) => panel === document.activeElement), true);
    await press("1");
    assert.equal(await page.locator("#song-editor-lyrics-panel").evaluate((panel) => panel === document.activeElement), true);
    await press("ArrowRight");
    await press("i");
    await press("Shift+ArrowRight");
    await press("o");
    await press("Alt+ArrowLeft");
    await press("Alt+Shift+ArrowRight");
    assert.equal(await page.locator("#song-editor-cut-start").inputValue(), "00:00.900");
    assert.equal(await page.locator("#song-editor-cut-end").inputValue(), "00:01.300");
    await press("b");
    assert.equal(await clock.textContent(), "00:00.900");
    await press("e");
    assert.equal(await clock.textContent(), "00:01.300");
    await press("r");
    await page.waitForFunction(() => window.editorShortcutAudio?.paused && window.editorShortcutAudio.currentTime >= 1.29);
    await press("Shift+x");
    await page.waitForFunction(() => document.querySelector("#song-editor-cuts [data-remove-cut]"));
    assert.equal(await time(2).inputValue(), "00:05.300");
    await press("Shift+Delete");
    await page.waitForFunction(() => !document.querySelector("#song-editor-cuts [data-remove-cut]"));
    assert.equal(await time(2).inputValue(), "00:05.700");
  } finally {
    await context.close();
  }
});

test("song editor sorts existing lyrics and inserts a line at the playhead", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await page.evaluate(() => {
      const internals = window.__TAURI_INTERNALS__;
      const invoke = internals.invoke;
      internals.invoke = (command, ...args) => {
        if (command === "load_lyrics") return Promise.resolve("[00:01.000]First\nUntimed\n[00:08.000]Last\n[00:04.000]Middle");
        if (command === "load_editor_cuts") return Promise.resolve({ record: null, lyricsMatch: true });
        return invoke(command, ...args);
      };
    });
    await invoke(page, "page-song-editor", "openSongEditor", await firstTrack(page));
    await page.waitForFunction(() => !document.querySelector(".song-editor-body").inert);
    const texts = page.locator("#song-editor-lines [data-lyric-text]");
    const values = () => texts.evaluateAll((inputs) => inputs.map((input) => input.value));
    await page.locator("#song-editor-sort-lines").click();
    assert.deepEqual(await values(), ["First", "Untimed", "Middle", "Last"]);
    await page.locator('#song-editor-lines [data-line="2"]').hover();
    await page.locator('#song-editor-lines [data-lyric-seek="2"]').click();
    await page.locator("#song-editor-add-line").click();
    const added = page.locator('#song-editor-lines [data-lyric-text="3"]');
    assert.equal(await added.evaluate((input) => input === document.activeElement), true);
    await added.fill("New line");
    assert.deepEqual(await values(), ["First", "Untimed", "Middle", "New line", "Last"]);
  } finally {
    await context.close();
  }
});

test("song editor playback continues while seeking and dragging lyrics", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await page.evaluate(() => {
      window.__WAVE_SIM__.setLyricsAvailable(true);
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (command, ...args) => {
        if (command === "editor_waveform") return Promise.resolve(Array(1000).fill(0.5));
        if (command === "load_editor_cuts") return Promise.resolve({ record: null, lyricsMatch: true });
        return invoke(command, ...args);
      };
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        window.__editorPreview = this;
        return play.call(this);
      };
    });
    await invoke(page, "page-song-editor", "openSongEditor", await firstTrack(page));
    const toolbar = await page.locator(".song-editor-lyric-actions").evaluate((element) =>
      [...element.querySelectorAll("button")].filter((button) => button.getClientRects().length).map((button) => button.id));
    assert.deepEqual(toolbar, [
      "song-editor-add-line", "song-editor-sort-lines", "song-editor-timing-toggle", "song-editor-import-lyrics",
    ]);
    await page.locator("#song-editor-play").click();
    await page.waitForFunction(() => window.__editorPreview?.currentTime > 0.1 && !window.__editorPreview.paused);
    await page.locator("#song-editor-ruler").click({ position: { x: 80, y: 8 } });
    await page.waitForFunction(() => window.__editorPreview.currentTime > 2 && !window.__editorPreview.seeking);
    const afterSeek = await page.evaluate(() => window.__editorPreview.currentTime);
    await page.waitForFunction((time) => window.__editorPreview.currentTime > time + 0.1, afterSeek);

    const chip = await page.locator("#song-editor-lyric-track [data-chip]").first().boundingBox();
    assert.ok(chip);
    await page.mouse.move(chip.x + 10, chip.y + chip.height / 2);
    await page.mouse.down();
    await page.mouse.move(chip.x + 50, chip.y + chip.height / 2, { steps: 20 });
    await page.mouse.up();
    const afterDrag = await page.evaluate(() => window.__editorPreview.currentTime);
    await page.waitForFunction((time) => !window.__editorPreview.paused
      && window.__editorPreview.currentTime > time + 0.1, afterDrag);
    const alignment = await page.evaluate(() => {
      const audio = window.__editorPreview;
      const inner = document.querySelector("#song-editor-timeline-inner");
      const playhead = document.querySelector("#song-editor-playhead");
      return Math.abs(playhead.getBoundingClientRect().left - inner.getBoundingClientRect().left
        - audio.currentTime / audio.duration * inner.clientWidth);
    });
    assert.ok(alignment < 3);

    await page.locator("#song-editor-play").click();
    assert.equal(await page.evaluate(() => window.__editorPreview.paused), true);
    await page.locator("#song-editor-ruler").click({ position: { x: 150, y: 8 } });
    await page.locator("#song-editor-play").click();
    const resumedAt = await page.evaluate(() => window.__editorPreview.currentTime);
    await page.waitForFunction((time) => !window.__editorPreview.paused
      && window.__editorPreview.currentTime > time + 0.1, resumedAt);
  } finally {
    await context.close();
  }
});

async function openPanel(page, button, dialog, toggle) {
  await page.locator(button).click();
  await page.waitForFunction(({ dialog, toggle }) =>
    document.querySelector(dialog).open || document.querySelector(toggle).classList.contains("is-open"),
  { dialog, toggle });
  return await page.locator(dialog).evaluate((element) => element.open) ? dialog : toggle;
}

async function selectImportSection(page, section) {
  const tab = page.locator(`#import-nav [data-import-tab="${section}"]`);
  for (let i = 0; i < 3 && !await tab.isVisible(); i += 1) {
    if (!await page.locator("#import-back").isVisible()) return;
    await page.locator("#import-back").click();
  }
  if (await tab.isVisible()) await tab.click();
}

async function scrollTo(page, selector) {
  await page.waitForFunction((target) => {
    const element = document.querySelector(target);
    if (!element) return false;
    element.scrollIntoView({ block: "nearest" });
    return true;
  }, selector);
  await page.waitForTimeout(150);
}

async function swipe(session, page, selector, direction) {
  const rect = await page.locator(selector).boundingBox();
  assert.ok(rect, `Missing swipe target ${selector}`);
  const y = rect.y + Math.min(rect.height / 2, 30);
  const left = rect.x + rect.width * 0.2;
  const right = rect.x + rect.width * 0.8;
  const from = direction === "left" ? right : left;
  const to = direction === "left" ? left : right;
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from, y }] });
  await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: to, y }] });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

test("library swipes back from collection and Wave Swell details", async (t) => {
  for (const viewport of [
    { ...viewports[2], reducedMotion: "no-preference" },
    { ...viewports[4], reducedMotion: "no-preference" },
    { ...viewports[2], name: "Android with reduced motion", reducedMotion: "reduce" },
    { ...viewports[0], name: "touchscreen desktop", reducedMotion: "no-preference" },
  ]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: true });
      const session = await context.newCDPSession(page);
      try {
        await page.locator("#library-open").click();
        await page.locator("#sheet.is-open").waitFor();
        await page.locator("#sheet").evaluate(
          (sheet) => Promise.all(sheet.getAnimations().map((animation) => animation.finished)),
        );
        await page.locator("#library-rows").evaluate((rows) => {
          const animate = rows.animate;
          window.librarySwipeFrames = [];
          rows.animate = function (frames, options) {
            window.librarySwipeFrames.push(frames);
            return animate.call(this, frames, options);
          };
        });

        await swipe(session, page, "#library", "right");
        assert.equal(await page.locator("#sheet").evaluate((sheet) => sheet.classList.contains("is-open")), true);
        assert.equal(await page.locator("#sheet-back").isVisible(), false);

        for (const id of ["all", "pl-focus", "swell"]) {
          if (id === "pl-focus") await page.locator('[data-filter="playlists"]').click();
          if (id === "swell") await page.locator('[data-filter="all"]').click();
          await page.locator(`#library-rows [data-collection="${id}"]`).click();
          assert.equal(await page.locator("#sheet-back").isVisible(), true);

          if (id === "all") {
            const rect = await page.locator("#library").boundingBox();
            const x = rect.x + rect.width / 2;
            await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: rect.y + rect.height * 0.8 }] });
            await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: rect.y + rect.height * 0.3 }] });
            await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
            await page.waitForFunction(() => document.querySelector("#library").scrollTop > 0);
            assert.equal(await page.locator("#sheet-back").isVisible(), true);
          }

          await swipe(session, page, "#library", "left");
          assert.equal(await page.locator("#sheet-back").isVisible(), true);

          await page.evaluate(() => { window.librarySwipeFrames = []; });
          await swipe(session, page, "#library", "right");
          assert.equal(await page.locator("#sheet-back").isVisible(), false);
          assert.equal(await page.locator("#sheet").evaluate((sheet) => sheet.classList.contains("is-open")), true);
          const frames = await page.evaluate(() => window.librarySwipeFrames);
          if (viewport.reducedMotion === "reduce") {
            assert.equal(frames.length, 0);
          } else {
            assert.equal(frames.length, 1);
            assert.equal(frames[0][0].transform, "translateX(-1.75rem)");
            assert.equal(frames[0][1].transform, "none");
          }
        }
      } finally {
        await session.detach();
        await context.close();
      }
    });
  }
});

test("phone navigation keeps changes and supports swipe back", async (t) => {
  for (const viewport of [viewports[3], viewports[5]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: true });
      const session = await context.newCDPSession(page);
      try {
        await page.locator("#settings-open").click();
        await page.locator('[data-category="playback"]').click();
        const toggle = page.locator('[data-toggle="resumeOnLaunch"]');
        const original = await toggle.getAttribute("aria-checked");
        await toggle.click();
        await page.waitForFunction(async (checked) =>
          (await import("/src/lib/state.ts")).getState().settings.resumeOnLaunch === (checked !== "true"), original);
        await page.setViewportSize({ width: 640, height: 320 });
        await page.waitForTimeout(100);
        assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.open && !dialog.classList.contains("is-closed")), true);
        assert.notEqual(await toggle.getAttribute("aria-checked"), original);
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await swipe(session, page, "#settings-body", "right");
        assert.equal(await page.locator("#settings-categories").isVisible(), true);
        await page.locator('[data-category="playback"]').click();
        assert.notEqual(await toggle.getAttribute("aria-checked"), original);
        await page.waitForFunction(async (checked) =>
          (await import("/src/lib/state.ts")).getState().settings.resumeOnLaunch === (checked !== "true"), original);
        await page.locator("#settings-close").click();
        await page.locator("#settings-dialog").waitFor({ state: "hidden" });
        await page.locator("#settings-open").click();
        assert.equal(await toggle.isVisible(), true);
        assert.notEqual(await toggle.getAttribute("aria-checked"), original);
        await page.locator("#settings-close").click();
        await page.locator("#settings-dialog").waitFor({ state: "hidden" });

        await page.locator("#import-open").click();
        await page.locator("#import-dialog").evaluate(
          (dialog) => Promise.all(dialog.getAnimations().map((animation) => animation.finished)),
        );
        assert.equal(await page.locator("#import-nav").isVisible(), true);
        await page.locator('.import-nav [data-import-tab="local"]').click();
        await swipe(session, page, "#import-body", "left");
        assert.equal(await page.locator("#import-panel-local").isVisible(), true);
        await swipe(session, page, "#import-body", "right");
        assert.equal(await page.locator("#import-nav").isVisible(), true);
        await selectImportSection(page, "link");
        const link = page.locator("#import-link-url");
        await link.fill("https://youtu.be/example");
        await page.setViewportSize({ width: 640, height: 320 });
        await page.waitForTimeout(100);
        assert.equal(await page.locator("#import-dialog").evaluate((dialog) => dialog.open && !dialog.classList.contains("is-closed")), true);
        assert.equal(await link.inputValue(), "https://youtu.be/example");
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await swipe(session, page, "#import-panel-link details:first-of-type > summary", "left");
        assert.equal(await page.locator("#import-panel-link").isVisible(), true);
        await swipe(session, page, "#import-link-url", "right");
        assert.equal(await page.locator("#import-panel-link").isVisible(), true);
        await swipe(session, page, "#import-panel-link details:first-of-type > summary", "right");
        assert.equal(await page.locator("#import-nav").isVisible(), true);
        await selectImportSection(page, "tools");
        await swipe(session, page, "#import-panel-tools .import-group:first-of-type", "right");
        assert.equal(await page.locator("#import-nav").isVisible(), true);
        await selectImportSection(page, "link");
        assert.equal(await link.inputValue(), "https://youtu.be/example");
        const body = page.locator("#import-body");
        await page.locator("#import-panel-link").evaluate((panel) => { panel.style.minHeight = "900px"; });
        await body.evaluate((element) => { element.scrollTop = 0; });
        const rect = await body.boundingBox();
        const x = rect.x + rect.width / 2;
        await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: rect.y + rect.height * 0.8 }] });
        await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: rect.y + rect.height * 0.3 }] });
        await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await page.waitForFunction(() => document.querySelector("#import-body").scrollTop > 0);
      } finally {
        await session.detach();
        await context.close();
      }
    });
  }
});

test("redesigned dialogs keep their dimensions while changing views", async (t) => {
  for (const viewport of [viewports[0], viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      const dimensions = (selector) => page.locator(selector).evaluate((element) => ({
        width: element.offsetWidth, height: element.offsetHeight,
      }));
      try {
        await page.locator("#settings-open").click();
        const settings = await dimensions("#settings-dialog");
        assert.equal(await page.locator("#settings-save, .settings-foot").count(), 0);
        await page.locator('[data-category="appearance"]').click();
        assert.deepEqual(await dimensions("#settings-dialog"), settings);
        if (viewport.device !== "desktop") await page.locator("#settings-back").click();
        if (await page.locator('[data-category="shortcuts"]').count()) {
          await page.locator('[data-category="shortcuts"]').click();
        }
        assert.deepEqual(await dimensions("#settings-dialog"), settings);
        await page.locator("#settings-close").click();
        await page.locator("#settings-dialog").waitFor({ state: "hidden" });

        await page.locator("#import-open").click();
        const importing = await dimensions("#import-dialog");
        for (const section of ["link", "tools", "local"]) {
          await selectImportSection(page, section);
          assert.deepEqual(await dimensions("#import-dialog"), importing);
        }
        await page.locator("#import-dialog").evaluate((dialog) => dialog.classList.add("is-link-only"));
        assert.deepEqual(await dimensions("#import-dialog"), importing);
      } finally {
        await context.close();
      }
    });
  }
});

test("audiobook seek controls replace playback modes across layouts", async (t) => {
  for (const viewport of [
    viewports[0],
    { ...viewports[3], hasTouch: true },
    { ...viewports[5], hasTouch: true },
    { ...viewports[0], name: "mini player", mini: true },
  ]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        await page.evaluate(async () => {
          const { currentTrack, getState, player } = await import("/src/lib/state.ts");
          getState().settings.audiobookMatchMode = "any";
          currentTrack().genre = "Audiobook";
          const snapshot = player.snapshot();
          player.setQueue(snapshot.sourceId, snapshot.sourceName, [...snapshot.order], snapshot.currentId, false);
          player.finishTransitions();
          player.seek(30000);
        });
        if (viewport.mini) {
          await page.setViewportSize({ width: 340, height: 92 });
          await page.evaluate(async () => (await import("/src/lib/state.ts")).toggleMiniPlayer());
          await page.locator("html.is-mini-player").waitFor();
        }
        const back = page.locator("#seek-back");
        const forward = page.locator("#seek-forward");
        assert.equal(await page.locator("#shuffle").isHidden(), true);
        assert.equal(await page.locator("#repeat").isHidden(), true);
        assert.equal(await back.isVisible(), true);
        assert.equal(await forward.isVisible(), true);
        assert.equal(await back.getAttribute("aria-label"), "Back 10 seconds");
        assert.equal(await forward.getAttribute("aria-label"), "Forward 10 seconds");
        assert.equal(await back.locator("svg").count(), 1);
        assert.equal(await forward.locator("svg").count(), 1);
        await check(page, "#stage");

        const position = () => page.evaluate(async () => (await import("/src/lib/state.ts")).player.snapshot().positionMs);
        const press = (button) => viewport.hasTouch ? button.tap() : button.click();
        await press(back);
        assert.equal(await position(), 20000);
        await press(forward);
        assert.equal(await position(), 30000);
        await page.evaluate(async () => (await import("/src/lib/state.ts")).player.seek(2000));
        await press(back);
        assert.equal(await position(), 0);
        const duration = await page.evaluate(async () => {
          const { player } = await import("/src/lib/state.ts");
          const duration = player.snapshot().durationMs;
          player.seek(duration - 2000);
          return duration;
        });
        await press(forward);
        assert.equal(await position(), duration);

        await page.evaluate(async () => (await import("/src/lib/state.ts")).updateSettings({
          audiobookShowShuffleRepeat: true, miniShowShuffleRepeat: true,
        }));
        assert.equal(await back.isHidden(), true);
        assert.equal(await forward.isHidden(), true);
        assert.equal(await page.locator("#shuffle").isVisible(), true);
        assert.equal(await page.locator("#repeat").isVisible(), true);
        await page.evaluate(async () => (await import("/src/lib/state.ts")).updateSettings({
          audiobookShowShuffleRepeat: false, miniShowShuffleRepeat: false,
        }));
        assert.equal(await back.isVisible(), true);
        assert.equal(await forward.isVisible(), true);
      } finally {
        await context.close();
      }
    });
  }
});

test("segmented settings wrap when their descriptions need space", async (t) => {
  for (const viewport of [
    { ...viewports[0], stacked: false },
    { ...viewports[0], name: "desktop narrow", width: 480, stacked: true },
    { ...viewports[2], stacked: true },
    { ...viewports[3], stacked: true },
    { ...viewports[4], stacked: true },
    { ...viewports[5], stacked: true },
    { ...viewports[2], name: "Android wide", width: 720, stacked: false },
  ]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        await page.locator("#settings-open").click();
        for (const category of ["audiobooks", "appearance"]) {
          await page.locator(`[data-category="${category}"]`).click();
          const row = page.locator(`[data-settings-page="${category}"] .settings-row.is-segmented`);
          await row.waitFor({ state: "visible" });
          const layout = await row.evaluate((element) => {
            const text = element.querySelector(".settings-text").getBoundingClientRect();
            const control = element.querySelector(".segmented").getBoundingClientRect();
            const bounds = element.getBoundingClientRect();
            const style = getComputedStyle(element);
            return {
              textWidth: text.width,
              availableWidth: bounds.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
              textBottom: text.bottom,
              controlTop: control.top,
              controlRight: control.right,
              rowRight: bounds.right,
            };
          });
          if (viewport.stacked) {
            assert.ok(layout.controlTop >= layout.textBottom, JSON.stringify(layout));
            assert.ok(Math.abs(layout.textWidth - layout.availableWidth) < 1, JSON.stringify(layout));
          } else {
            assert.ok(layout.controlTop < layout.textBottom, JSON.stringify(layout));
          }
          assert.ok(layout.controlRight <= layout.rowRight, JSON.stringify(layout));
          if (category === "audiobooks") {
            const choice = row.locator('[data-audiobook-match="one"]');
            await choice.click();
            await page.waitForFunction(async () =>
              (await import("/src/lib/state.ts")).getState().settings.audiobookMatchMode === "one");
            assert.equal(await choice.getAttribute("aria-pressed"), "true");
          }
          if (viewport.device !== "desktop") await page.locator("#settings-back").click();
        }
      } finally {
        await context.close();
      }
    });
  }
});

test("audiobook identification and playback settings work across layouts", async (t) => {
  for (const viewport of [viewports[0], viewports[3], viewports[5]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        await page.locator("#settings-open").click();
        await page.locator('[data-category="audiobooks"]').click();
        await check(page, "#settings-dialog");
        const percentage = page.locator('[data-toggle="audiobookProgressPercentage"]');
        const placement = page.locator('[data-toggle="audiobookPercentageOnElapsed"]');
        const rewind = page.locator('[data-toggle="audiobookRewindEnabled"]');
        const genre = page.locator('[data-toggle="audiobookIdentifyByGenre"]');
        const length = page.locator('[data-toggle="audiobookIdentifyByLength"]');
        const extensions = page.locator("#audiobook-extensions");
        const seconds = page.locator("#audiobook-rewind-seconds");
        const minutes = page.locator("#audiobook-minutes");
        await page.evaluate(async () => {
          const { currentTrack } = await import("/src/lib/state.ts");
          currentTrack().genre = "Audiobook";
          currentTrack().relativePath = "chapter.mp3";
          currentTrack().audioExtension = "mp3";
        });
        const all = page.locator('[data-audiobook-match="all"]');
        const any = page.locator('[data-audiobook-match="any"]');
        const one = page.locator('[data-audiobook-match="one"]');
        const off = page.locator('[data-audiobook-match="off"]');
        assert.equal(await all.getAttribute("aria-pressed"), "true");
        for (const [choice, mode] of [[any, "any"], [one, "one"], [all, "all"], [off, "off"], [any, "any"]]) {
          await choice.click();
          await page.waitForFunction(async (value) =>
            (await import("/src/lib/state.ts")).getState().settings.audiobookMatchMode === value, mode);
          assert.equal(await choice.getAttribute("aria-pressed"), "true");
          assert.equal(await choice.evaluate((button) => {
            const thumb = button.parentElement.querySelector(".segmented-thumb");
            const selected = button.getBoundingClientRect();
            const highlight = thumb.getBoundingClientRect();
            return Math.abs(selected.left - highlight.left) < 1 && Math.abs(selected.width - highlight.width) < 1;
          }), true);
        }
        assert.equal(await percentage.getAttribute("aria-checked"), "false");
        assert.equal(await placement.isDisabled(), true);
        await percentage.click();
        await page.waitForFunction(() => document.querySelector("#time-total").textContent.endsWith("%"));
        await off.click();
        await page.waitForFunction(() => !document.querySelector("#time-total").textContent.endsWith("%"));
        await any.click();
        await page.waitForFunction(() => document.querySelector("#time-total").textContent.endsWith("%"));
        assert.equal(await placement.isEnabled(), true);
        await placement.click();
        await page.waitForFunction(() => document.querySelector("#time-now").textContent.endsWith("%")
          && !document.querySelector("#time-total").textContent.endsWith("%"));
        await percentage.click();
        await page.waitForFunction(() => !document.querySelector("#time-now").textContent.endsWith("%"));
        assert.equal(await placement.isDisabled(), true);
        await percentage.click();
        await page.waitForFunction(() => document.querySelector("#time-now").textContent.endsWith("%"));
        assert.equal(await placement.getAttribute("aria-checked"), "true");
        assert.equal(await rewind.getAttribute("aria-checked"), "false");
        assert.equal(await seconds.isDisabled(), true);
        assert.equal(await seconds.inputValue(), "30");
        assert.equal(await minutes.inputValue(), "120");
        for (const input of [minutes, seconds]) {
          assert.equal(await input.evaluate((element) => getComputedStyle(element).appearance), "textfield");
        }
        await minutes.focus();
        await minutes.press("ArrowUp");
        assert.equal(await minutes.inputValue(), "121");
        assert.equal(await length.getAttribute("aria-checked"), "false");
        await genre.click();
        await page.waitForFunction(() => !document.querySelector("#time-now").textContent.endsWith("%"));
        await extensions.fill(".M4B, mp3, m4a");
        await extensions.press("Tab");
        await page.waitForFunction(async () =>
          (await import("/src/lib/state.ts")).getState().settings.audiobookExtensions.join(",") === "m4b,mp3,m4a");
        await page.waitForFunction(() => document.querySelector("#time-now").textContent.endsWith("%"));
        assert.equal(await extensions.inputValue(), "m4b, mp3, m4a");
        await length.click();
        assert.equal(await length.getAttribute("aria-checked"), "true");
        await minutes.fill("0");
        await minutes.press("Tab");
        await page.waitForFunction(async () =>
          (await import("/src/lib/state.ts")).getState().settings.audiobookMinMinutes === 1);

        await rewind.click();
        assert.equal(await seconds.isEnabled(), true);
        await seconds.fill("400");
        await seconds.press("Tab");
        await page.waitForFunction(async () =>
          (await import("/src/lib/state.ts")).getState().settings.audiobookRewindSeconds === 300);
        await rewind.click();
        assert.equal(await seconds.isDisabled(), true);
        assert.equal(await minutes.isEnabled(), true);
        await off.click();
        await page.waitForFunction(async () =>
          (await import("/src/lib/state.ts")).getState().settings.audiobookMatchMode === "off");
        await page.locator("#settings-close").click();
        await page.locator("#settings-dialog").waitFor({ state: "hidden" });
        await page.locator("#settings-open").click();
        assert.equal(await off.getAttribute("aria-pressed"), "true");
        assert.equal(await extensions.inputValue(), "m4b, mp3, m4a");
        assert.equal(await length.getAttribute("aria-checked"), "true");
      } finally {
        await context.close();
      }
    });
  }
});

test("audiobook extension suggestions support multiple and custom values", async (t) => {
  for (const viewport of [viewports[0], viewports[3], viewports[5]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: viewport.device !== "desktop" });
      try {
        await page.locator("#settings-open").click();
        await page.locator('[data-category="audiobooks"]').click();
        const extensions = page.locator("#audiobook-extensions");
        const picker = page.locator("#settings-body .import-picker");
        await page.evaluate(async () => {
          window.__extensionSettings = (await import("/src/lib/state.ts")).getState;
        });
        await extensions.fill("m4b, ");
        assert.equal(await extensions.getAttribute("aria-expanded"), "true");
        assert.ok(await picker.locator('[role="option"]').count() > 80);
        const rows = await picker.evaluate((element) => {
          const options = [...element.querySelectorAll('[role="option"]')];
          return {
            scrollable: element.scrollHeight > element.clientHeight,
            sizes: [options[0], options.at(-1)].map((option) => {
              const style = getComputedStyle(option);
              return {
                height: option.getBoundingClientRect().height,
                content: option.querySelector(".slot-option-name").getBoundingClientRect().height
                  + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom),
              };
            }),
          };
        });
        assert.equal(rows.scrollable, true);
        for (const row of rows.sizes) {
          assert.ok(row.height >= row.content - 1, "Suggestion text should not be clipped");
        }
        await check(page, "#settings-dialog");
        if (viewport.device !== "desktop") {
          const session = await context.newCDPSession(page);
          try {
            const rect = await picker.boundingBox();
            const x = rect.x + rect.width / 2;
            await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: rect.y + rect.height * 0.8 }] });
            await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: rect.y + rect.height * 0.2 }] });
            await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
            await page.waitForFunction(() => document.querySelector("#settings-body .import-picker")?.scrollTop > 0);
            assert.equal(await extensions.inputValue(), "m4b, ");
            await page.waitForTimeout(500);
          } finally {
            await session.detach();
          }
        }

        await extensions.fill("m4b, .mp");
        const mp3 = picker.getByRole("option", { name: ".mp3", exact: true });
        if (viewport.device === "desktop") await mp3.click();
        else await mp3.tap();
        await page.waitForFunction(() =>
          window.__extensionSettings().settings.audiobookExtensions.join(",") === "m4b,mp3"
          && document.querySelector("#audiobook-extensions")?.value === "m4b, mp3");
        assert.equal(await extensions.inputValue(), "m4b, mp3");

        await extensions.fill("m4b, mp3, fl");
        await extensions.press("ArrowDown");
        assert.ok(await extensions.getAttribute("aria-activedescendant"));
        await extensions.press("Enter");
        await page.waitForFunction(() =>
          window.__extensionSettings().settings.audiobookExtensions.join(",") === "m4b,mp3,flac");

        await extensions.fill("m4b, mp3, flac, mp");
        await extensions.press("Enter");
        await page.waitForFunction(() =>
          window.__extensionSettings().settings.audiobookExtensions.join(",") === "m4b,mp3,flac,mp");

        await extensions.fill("m4b, mp3, flac, custom-audio");
        assert.match(await picker.textContent(), /No suggestions/);
        await extensions.press("Enter");
        await page.waitForFunction(() =>
          window.__extensionSettings().settings.audiobookExtensions.join(",") === "m4b,mp3,flac,custom-audio");

        await extensions.fill("m4b, wa, mp3, custom-audio");
        await extensions.evaluate((input) => {
          input.setSelectionRange(7, 7);
          input.dispatchEvent(new Event("select", { bubbles: true }));
        });
        await picker.getByRole("option", { name: ".wav", exact: true }).click();
        await page.waitForFunction(() =>
          window.__extensionSettings().settings.audiobookExtensions.join(",") === "m4b,wav,mp3,custom-audio");

        await extensions.fill("m4b, wav, mp3, custom-audio, myformat");
        await extensions.press("Tab");
        await page.waitForFunction(() =>
          window.__extensionSettings().settings.audiobookExtensions.at(-1) === "myformat");
      } finally {
        await context.close();
      }
    });
  }
});

test("export collection suggestions keep their keyboard and restore behaviour", async (t) => {
  for (const viewport of [viewports[0], viewports[3]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, hasTouch: viewport.device !== "desktop" });
      try {
        await page.locator("#settings-open").click();
        await page.locator('[data-category="library"]').click();
        const field = page.locator("[data-export-collection]");
        await field.focus();
        const first = await field.getAttribute("aria-activedescendant");
        await field.press("Tab");
        assert.notEqual(await field.getAttribute("aria-activedescendant"), first);
        await field.fill("Focus");
        await field.press("Enter");
        assert.equal(await field.inputValue(), "Focus");
        assert.equal(await field.getAttribute("aria-expanded"), "false");
        await field.click();
        await field.fill("not a collection");
        await field.press("Escape");
        assert.equal(await field.inputValue(), "Focus");
        assert.equal(await field.getAttribute("aria-expanded"), "false");
        if (viewport.device !== "desktop") {
          await field.click();
          await field.fill("Late Night Drive");
          await page.getByRole("option", { name: /Late Night Drive/ }).tap();
          assert.equal(await field.inputValue(), "Late Night Drive");
        }
      } finally {
        await context.close();
      }
    });
  }
});

test("turning off a hovered switch does not redraw its highlight", async () => {
  const { context, page } = await openApp({ ...viewports[0], reducedMotion: "no-preference" });
  try {
    await page.locator("#settings-open").click();
    const toggle = page.locator('[data-toggle="resumeOnLaunch"]');
    await toggle.hover();
    await page.waitForTimeout(300);
    await toggle.evaluate((button) => {
      window.__switchColours = [];
      const sample = () => {
        const current = document.querySelector('[data-toggle="resumeOnLaunch"]');
        window.__switchColours.push({
          colour: getComputedStyle(current).backgroundColor,
          hovered: current.matches(":hover"),
          transferred: current.classList.contains("is-hovered"),
          same: current === button,
        });
        if (window.__switchColours.length < 45) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await toggle.click();
    await page.waitForTimeout(750);
    const samples = await page.evaluate(() => window.__switchColours);
    const colours = samples.map((sample) => sample.colour);
    const settled = colours.indexOf("rgba(255, 255, 255, 0.16)");
    const redrawn = samples.findIndex((sample) => !sample.same);
    assert.notEqual(settled, -1);
    assert.notEqual(redrawn, -1);
    assert.equal(samples[redrawn].colour, "rgba(255, 255, 255, 0.16)");
    assert.ok(colours.slice(settled).every((colour) => colour === colours[settled]), JSON.stringify(samples));
    assert.equal(await toggle.getAttribute("aria-checked"), "false");
    await page.mouse.move(5, 5);
    await page.waitForTimeout(250);
    assert.equal(await toggle.evaluate((button) => getComputedStyle(button).backgroundColor), "rgba(255, 255, 255, 0.08)");
  } finally {
    await context.close();
  }
});

test("switches slide in settings and the equaliser unless motion is reduced", async (t) => {
  for (const viewport of [viewports[0], viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp({ ...viewport, reducedMotion: "no-preference" });
      const slide = (selector) => page.evaluate(async (target) => {
        const button = document.querySelector(target);
        const knob = button.querySelector(".switch-knob");
        const before = button.getAttribute("aria-checked");
        const initialPosition = new DOMMatrixReadOnly(getComputedStyle(knob).transform).m41
          / parseFloat(getComputedStyle(document.documentElement).fontSize);
        button.click();
        const animation = knob.getAnimations().find((item) => item.transitionProperty === "transform");
        if (animation) {
          animation.pause();
          animation.currentTime = animation.effect.getTiming().duration / 2;
        }
        await new Promise((resolve) => setTimeout(resolve, 75));
        const position = new DOMMatrixReadOnly(getComputedStyle(knob).transform).m41
          / parseFloat(getComputedStyle(document.documentElement).fontSize);
        const moving = animation?.playState === "paused";
        animation?.play();
        return {
          sameButton: button === document.querySelector(target),
          checked: button.getAttribute("aria-checked"),
          before,
          moving,
          initialPosition,
          position,
        };
      }, selector);
      const expectSlide = async (selector) => {
        const result = await slide(selector);
        assert.equal(result.sameButton, true, selector);
        assert.notEqual(result.checked, result.before, selector);
        assert.equal(result.moving, true, selector);
        assert.ok(result.position > 0 && result.position < 1, `${selector}: ${JSON.stringify(result)}`);
      };
      try {
        await page.locator("#settings-open").click();
        if (viewport.device !== "desktop") await page.locator('[data-category="playback"]').click();
        await expectSlide('[data-toggle="resumeOnLaunch"]');
        await page.waitForTimeout(300);
        await expectSlide('[data-toggle="resumeOnLaunch"]');
        await page.waitForTimeout(300);
        if (viewport.device !== "desktop") await page.locator("#settings-back").click();
        await page.locator('[data-category="audiobooks"]').click();
        await expectSlide('[data-toggle="audiobookRewindEnabled"]');
        await expectSlide('[data-toggle="audiobookIdentifyByLength"]');
        assert.equal(await page.locator("#audiobook-minutes").isEnabled(), true);
        await page.waitForTimeout(300);
        await page.locator("#settings-close").click();
        await page.locator("#settings-dialog").waitFor({ state: "hidden" });

        await invoke(page, "page-equaliser", "openEq");
        await expectSlide("#eq-auto");
        await expectSlide("#eq-limiter");

        await page.evaluate(async () => (await import("/src/lib/state.ts")).updateSettings({ reduceMotion: "on" }));
        await page.waitForFunction(() => document.documentElement.classList.contains("is-reduced-motion"));
        assert.equal(await page.locator("#eq-auto .switch-knob").evaluate((knob) =>
          getComputedStyle(knob).transitionProperty), "none");
        await page.evaluate(async () => (await import("/src/lib/state.ts")).updateSettings({ reduceMotion: "off" }));
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.waitForFunction(() => !document.documentElement.classList.contains("is-reduced-motion"));
        await expectSlide("#eq-auto");
        await page.locator("#eq-close").click();
        await page.locator("#eq-modal").waitFor({ state: "hidden" });
        await page.locator("#settings-open").click();
        if (viewport.device !== "desktop" && await page.locator("#settings-back").isVisible()) {
          await page.locator("#settings-back").click();
        }
        await page.locator('[data-category="playback"]').click();
        await expectSlide('[data-toggle="resumeOnLaunch"]');
        await page.evaluate(async () => (await import("/src/lib/state.ts")).updateSettings({ reduceMotion: "system" }));
        await page.waitForFunction(() => document.documentElement.classList.contains("is-reduced-motion"));
        assert.equal(await page.locator('[data-toggle="resumeOnLaunch"] .switch-knob').evaluate((knob) =>
          getComputedStyle(knob).transitionProperty), "none");
      } finally {
        await context.close();
      }
    });
  }
});

test("automatic settings saves retain focus and the motion-choice animation", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.locator("#settings-open").click();
    await page.locator('[data-category="appearance"]').click();
    const choice = page.locator('[data-motion="off"]');
    await choice.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(async () =>
      (await import("/src/lib/state.ts")).getState().settings.reduceMotion === "off");
    assert.equal(await choice.evaluate((button) => document.activeElement === button), true);
    assert.ok(await page.locator('[data-settings-page="appearance"] .segmented-thumb').evaluate((thumb) =>
      thumb.getAnimations().some((animation) => animation.playState === "running")));
    await page.waitForTimeout(350);
    assert.equal(await choice.evaluate((button) => document.activeElement === button), true);
  } finally {
    await context.close();
  }
});

test("rapid automatic saves survive reopening and restore the last successful value on failure", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await page.evaluate(() => {
      const internals = window.__TAURI_INTERNALS__;
      const invoke = internals.invoke;
      window.__settingsWrites = [];
      internals.invoke = (command, ...args) => {
        if (command !== "patch_settings" || !("resumeOnLaunch" in args[0].patch)) {
          return invoke(command, ...args);
        }
        return new Promise((resolve, reject) => {
          window.__settingsWrites.push({
            succeed: () => invoke(command, ...args).then(resolve, reject),
            fail: () => reject(new Error("Settings unavailable")),
          });
        });
      };
    });
    await page.locator("#settings-open").click();
    const toggle = page.locator('[data-toggle="resumeOnLaunch"]');
    const original = await toggle.getAttribute("aria-checked");
    await toggle.click();
    await page.waitForFunction(() => window.__settingsWrites.length === 1);
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-checked"), original);
    await page.locator("#settings-close").click();
    await page.locator("#settings-dialog").waitFor({ state: "hidden" });
    await page.locator("#settings-open").click();
    assert.equal(await toggle.getAttribute("aria-checked"), original);
    await page.evaluate(() => window.__settingsWrites[0].succeed());
    await page.waitForFunction(() => window.__settingsWrites.length === 2);
    assert.equal(await toggle.getAttribute("aria-checked"), original);
    await page.evaluate(() => window.__settingsWrites[1].fail());
    await page.waitForFunction((checked) =>
      document.querySelector('[data-toggle="resumeOnLaunch"]').getAttribute("aria-checked") !== checked, original);
    assert.match(await page.locator("#status").textContent(), /Settings unavailable/);
    assert.equal(await page.evaluate(async (checked) =>
      (await import("/src/lib/state.ts")).getState().settings.resumeOnLaunch !== (checked === "true"), original), true);
  } finally {
    await context.close();
  }
});

test("phone notices stay below overlays and above the playback bar", async (t) => {
  for (const viewport of [viewports[2], viewports[4]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        await page.evaluate(async () => (await import("/src/lib/state.ts")).setNotice("Test notice"));
        const position = await page.locator("#status").evaluate((status) => {
          const notice = status.getBoundingClientRect();
          const topbar = document.querySelector(".topbar").getBoundingClientRect();
          const dock = document.querySelector("#dock").getBoundingClientRect();
          return { top: notice.top, bottom: notice.bottom, topbarBottom: topbar.bottom, dockTop: dock.top };
        });
        assert.ok(Math.abs(position.top - position.topbarBottom - 8) < 1, JSON.stringify(position));
        assert.ok(position.bottom < position.dockTop);
        const expectOverlayAboveNotice = async (selector) => {
          await page.evaluate(async (overlay) =>
            (await import("/src/lib/state.ts")).setNotice(`Test notice ${overlay}`), selector);
          const result = await page.locator("#status").evaluate((status, overlay) => {
            const rect = status.getBoundingClientRect();
            const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            return { parent: status.parentElement.id, covered: !!hit?.closest(overlay) };
          }, selector);
          assert.equal(result.parent, "stage");
          assert.equal(result.covered, true, `${selector} should cover the notice`);
        };

        await page.locator("#library-open").click();
        await page.locator("#sheet").evaluate(
          (sheet) => Promise.all(sheet.getAnimations().map((animation) => animation.finished)),
        );
        await expectOverlayAboveNotice("#sheet");
        await page.locator("#sheet-close").click();
        await page.locator("#sheet").evaluate(
          (sheet) => Promise.all(sheet.getAnimations().map((animation) => animation.finished)),
        );

        await page.evaluate(async () => {
          const { openMenu } = await import("/src/ui/popup-menu.ts");
          openMenu(document.querySelector("#search-open"), [{ label: "Test", action() {} }]);
        });
        await expectOverlayAboveNotice(".menu-scrim");
        await page.keyboard.press("Escape");

        await page.locator("#search-open").click();
        await expectOverlayAboveNotice("#search-modal");
        await page.keyboard.press("Escape");
        await page.locator("#search-modal").waitFor({ state: "hidden" });

        await invoke(page, "page-equaliser", "openEq");
        await expectOverlayAboveNotice("#eq-modal");
        await page.locator("#eq-close").click();
        await page.locator("#eq-modal").waitFor({ state: "hidden" });

        await page.evaluate(() => {
          const internals = window.__TAURI_INTERNALS__;
          const invoke = internals.invoke;
          internals.invoke = (command, ...args) => command === "youtube_plan"
            ? Promise.resolve({ name: "Example", total: 2, duplicates: 1, examples: ["Song"] })
            : invoke(command, ...args);
        });
        await page.locator("#import-open").click();
        await expectOverlayAboveNotice("#import-dialog");
        await selectImportSection(page, "link");
        await page.locator("#import-link-url").fill("https://youtu.be/example");
        await page.locator('[data-import="link"]').click();
        await page.locator("#confirm-dialog").waitFor({ state: "visible" });
        assert.equal(await page.locator("#import-dialog").evaluate((dialog) => dialog.open), true);
        await page.evaluate(async () => (await import("/src/lib/state.ts")).setNotice("Test notice"));
        await expectOverlayAboveNotice("#confirm-dialog");
        await page.mouse.click(5, 5);
        await page.locator("#confirm-dialog").waitFor({ state: "hidden" });
        await expectOverlayAboveNotice("#import-dialog");
        assert.equal(await page.locator("#import-dialog").evaluate((dialog) => dialog.open), true);
        await page.locator("#import-close").click();
        await page.locator("#import-dialog").waitFor({ state: "hidden" });
        assert.equal(await page.locator("#status").evaluate((status) => status.parentElement.id), "stage");
        await page.locator("#settings-open").click();
        await expectOverlayAboveNotice("#settings-dialog");
        await page.locator('[data-category="appearance"]').click();
        await page.locator("#settings-close").click();
        await page.locator("#settings-dialog").waitFor({ state: "hidden" });
        assert.equal(await page.locator("#status").evaluate((status) => status.parentElement.id), "stage");
        assert.equal(await page.locator("#status").evaluate((status) => {
          const rect = status.getBoundingClientRect();
          return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === status;
        }), true);
      } finally {
        await context.close();
      }
    });
  }
});

test("import shows both service statuses before a link is entered", async (t) => {
  for (const viewport of [viewports[0], viewports[3]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        await page.waitForFunction(async () => {
          const { getState } = await import("/src/lib/state.ts");
          const state = getState();
          return state.spotify !== null && state.tidal !== null && !state.spotifyChecking && !state.tidalChecking;
        });
        await page.evaluate(async () => {
          const state = await import("/src/lib/state.ts");
          await state.saveImportCredentials("spotify", "spotify-id", "spotify-secret", null);
          await state.saveImportCredentials("tidal", "tidal-id", "tidal-secret", null);
        });
        await page.waitForFunction(async () => {
          const { getState } = await import("/src/lib/state.ts");
          const state = getState();
          return state.spotify?.configured && state.tidal?.configured && !state.spotifyChecking && !state.tidalChecking;
        });
        const panel = await openPanel(page, "#import-open", "#import-dialog", "#import-toggle");
        if (panel !== "#import-dialog") await page.locator('[data-import="link-panel"]').click();
        await selectImportSection(page, "link");
        const status = page.locator("#import-link-state");
        await page.waitForFunction(() => document.querySelector("#import-link-state")?.textContent.includes("Spotify"));
        assert.match(await status.innerText(), /Spotify/);
        assert.match(await status.innerText(), /Tidal: Credentials are set/);
        await check(page, "#import-dialog");

        const link = page.locator("#import-link-url");
        await link.fill("https://tidal.com/browse/track/example");
        assert.match(await status.innerText(), /Tidal: Credentials are set/);
        assert.doesNotMatch(await status.innerText(), /Spotify/);
        await link.fill("");
        assert.match(await status.innerText(), /Spotify/);
        assert.match(await status.innerText(), /Tidal: Credentials are set/);
      } finally {
        await context.close();
      }
    });
  }
});

test("shortcut selectors support keyboard selection and dismissal", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await page.locator("#settings-open").click();
    await page.locator('[data-category="action-slots"]').click();
    const trigger = page.locator('[data-slot-open="0"]');
    await trigger.focus();
    await trigger.press("ArrowDown");
    const picker = page.locator("#settings-dialog .slot-selector");
    await picker.waitFor({ state: "visible" });
    await trigger.press("End");
    await trigger.press("Enter");
    await page.waitForFunction(async () =>
      (await import("/src/lib/state.ts")).getState().settings.shortcutSlots[0] === "cycle-accent");
    assert.match(await trigger.innerText(), /Cycle accent/);
    await trigger.press("Space");
    assert.equal(await trigger.getAttribute("aria-expanded"), "true");
    await trigger.press("Escape");
    assert.equal(await trigger.getAttribute("aria-expanded"), "false");
    assert.equal(await page.locator("#settings-dialog").evaluate((dialog) => dialog.open), true);
  } finally {
    await context.close();
  }
});

test("new shortcut slots select actions and preserve editor drafts", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await page.locator("#settings-open").click();
    await page.locator('[data-category="action-slots"]').click();
    const trigger = page.locator('[data-slot-open="0"]');
    await trigger.click();
    const picker = page.locator("#settings-dialog .slot-selector");
    assert.ok(await picker.evaluate((element) => element.scrollHeight > element.clientHeight));
    await picker.getByRole("option", { name: "Edit current audio and lyrics" }).click();
    await page.waitForFunction(async () =>
      (await import("/src/lib/state.ts")).getState().settings.shortcutSlots[0] === "open-song-editor");
    const saved = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("get_state"));
    assert.equal(saved.settings.shortcutSlots[0], "open-song-editor");
    await page.locator("#settings-close").click();
    await page.locator("#settings-dialog").waitFor({ state: "hidden" });

    const trackId = await page.evaluate(async () => {
      const { getState, updateSettings, currentTrack, player } = await import("/src/lib/state.ts");
      const slots = [...getState().settings.shortcutSlots];
      slots[1] = "open-settings";
      slots[2] = "jump-to-time";
      slots[3] = "seek-forward";
      slots[4] = "add-current-to-playlist";
      await updateSettings({ shortcutSlots: slots });
      player.pause();
      return currentTrack().id;
    });
    await page.keyboard.press("Control+Shift+5");
    await page.getByRole("dialog", { name: "Add to playlist" }).waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "Add to playlist" }).waitFor({ state: "hidden" });
    await page.keyboard.press("Control+Shift+1");
    await page.waitForFunction(() => document.querySelector(".song-editor-body") && !document.querySelector(".song-editor-body").inert);
    assert.equal(await page.evaluate(async () => (await import("/src/lib/state.ts")).currentTrack().id), trackId);
    await page.locator("#song-editor-add-line").click();
    const line = page.locator("#song-editor-lines [data-lyric-text]").last();
    await line.fill("Unsaved shortcut edit");
    await page.locator("#song-editor-close").focus();
    await page.keyboard.press("Control+Shift+2");
    assert.equal(await page.locator("#settings-dialog").isVisible(), false);
    assert.equal(await line.inputValue(), "Unsaved shortcut edit");

    await delayMiniWrites(page);
    await page.keyboard.press("Home");
    await page.keyboard.press("m");
    assert.equal(await page.locator("#song-editor-position").textContent(), "00:10.000");
    assert.equal(await page.evaluate(() => window.miniWrites.length), 0);
    assert.equal(await page.locator("#song-editor-modal").isVisible(), true);
    assert.equal(await line.inputValue(), "Unsaved shortcut edit");
  } finally {
    await context.close();
  }
});

test("shortcut slots open song, bookmark and sound panels", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    const trackId = await page.evaluate(async () => {
      const { currentTrack, updateSettings, player } = await import("/src/lib/state.ts");
      const track = currentTrack();
      track.genre = "Audiobook";
      player.pause();
      await updateSettings({
        audiobookMatchMode: "any", audiobookIdentifyByGenre: true,
        shortcutSlots: [
          "open-track-editor", "open-theme", "open-eq", "open-bookmarks", "open-current-bookmarks",
          "toggle-eq", "toggle-normalisation", "", "",
        ],
      });
      return track.id;
    });
    const press = async (number) => {
      await page.locator("#play").focus();
      await page.keyboard.press(`Control+Shift+${number}`);
    };
    await press(1);
    await page.locator("#track-editor-dialog").waitFor({ state: "visible" });
    assert.equal(await page.locator('#track-editor-form [name="title"]').inputValue(),
      await page.evaluate(async () => (await import("/src/lib/state.ts")).currentTrack().title));
    await page.locator("#track-editor-cancel").click();
    await page.locator("#track-editor-dialog").waitFor({ state: "hidden" });

    await press(2);
    await page.locator("#theme-dialog").waitFor({ state: "visible" });
    await page.locator("#theme-close").click();
    await page.locator("#theme-dialog").waitFor({ state: "hidden" });
    await press(3);
    await page.locator("#eq-modal").waitFor({ state: "visible" });
    await page.locator("#eq-close").click();
    await page.locator("#eq-modal").waitFor({ state: "hidden" });

    await press(4);
    await page.locator("#bookmark-dialog").waitFor({ state: "visible" });
    await page.locator("#bookmark-close").click();
    await page.locator("#bookmark-dialog").waitFor({ state: "hidden" });
    await press(5);
    await page.locator("#bookmark-dialog").waitFor({ state: "visible" });
    assert.equal(await page.locator(`#bookmark-categories [data-book="${trackId}"]`).getAttribute("aria-current"), "page");
    await page.locator("#bookmark-close").click();
    await page.locator("#bookmark-dialog").waitFor({ state: "hidden" });

    const before = await page.evaluate(async () => {
      const { settings } = (await import("/src/lib/state.ts")).getState();
      return { eq: settings.eqEnabled, normalisation: settings.normalizeVolume };
    });
    await press(6);
    await press(7);
    await page.waitForFunction(async (previous) => {
      const { settings } = (await import("/src/lib/state.ts")).getState();
      return settings.eqEnabled !== previous.eq && settings.normalizeVolume !== previous.normalisation;
    }, before);
  } finally {
    await context.close();
  }
});

test("Tidal quality selection is usable and remembered", async (t) => {
  for (const viewport of [viewports[0], viewports[1], viewports[3], viewports[5]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        const panel = await openPanel(page, "#import-open", "#import-dialog", "#import-toggle");
        if (panel !== "#import-dialog") await page.locator('[data-import="link-panel"]').click();
        await selectImportSection(page, "link");
        const link = page.locator("#import-link-url");
        const quality = page.locator("[data-tidal-quality]");
        assert.equal(await quality.isVisible(), false);
        await link.fill("https://tidal.com/browse/track/123");
        assert.equal(await quality.isVisible(), true);
        await check(page, "#import-dialog");
        await quality.locator('input[value="low"]').check();
        const bitrate = quality.locator("#tidal-quality-bitrate");
        await bitrate.click();
        const picker = page.locator("#import-dialog .selector-picker");
        assert.equal(await bitrate.getAttribute("aria-expanded"), "true");
        await picker.getByRole("option", { name: "96 kbps" }).click();
        await page.waitForFunction(async () => (await import("/src/lib/state.ts")).getState().settings.tidalQuality === "low96");
        assert.match(await bitrate.innerText(), /96 kbps/);
        await bitrate.focus();
        await bitrate.press("ArrowDown");
        assert.equal(await bitrate.getAttribute("aria-expanded"), "true");
        await bitrate.press("Escape");
        assert.equal(await bitrate.getAttribute("aria-expanded"), "false");
        assert.equal(await page.locator("#import-dialog").evaluate((dialog) => dialog.open), true);
        await quality.locator('input[value="high"]').check();
        await page.waitForFunction(async () => (await import("/src/lib/state.ts")).getState().settings.tidalQuality === "high");
        await quality.locator('input[value="low"]').check();
        await page.waitForFunction(async () => (await import("/src/lib/state.ts")).getState().settings.tidalQuality === "low96");
        await link.fill("https://youtu.be/example");
        assert.equal(await quality.isVisible(), false);
        await link.fill("https://tidal.com/browse/track/123");
        assert.equal(await quality.locator('input[value="low"]').isChecked(), true);
        assert.match(await bitrate.innerText(), /96 kbps/);
      } finally {
        await context.close();
      }
    });
  }
});

test("service setup remains editable during status updates on desktop and phones", async (t) => {
  for (const viewport of [viewports[0], viewports[1], viewports[3], viewports[5]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        const panel = await openPanel(page, "#import-open", "#import-dialog", "#import-toggle");
        if (panel !== "#import-dialog") {
          await page.locator('[data-import="all-imports"]').click();
        }
        for (const service of ["spotify", "tidal"]) {
          await selectImportSection(page, `${service}-setup`);
          const id = page.locator("#import-client-id");
          const secret = page.locator("#import-client-secret");
          await id.fill("example-id");
          await secret.fill("example-secret");
          if (service === "tidal") await page.locator("#import-country-code").fill("GB");
          await secret.focus();
          await page.evaluate(async () => (await import("/src/lib/state.ts")).setNotice("Test update"));
          assert.equal(await secret.inputValue(), "example-secret");
          assert.equal(await secret.evaluate((element) => document.activeElement === element), true);
          await check(page, "#import-dialog");
          await page.locator('[data-import="recheck-setup"]').click();
          await page.waitForFunction(() => document.querySelector("[data-setup-result]")?.textContent.includes("Credentials saved"));
          assert.equal(await id.inputValue(), "example-id");
          assert.equal(await secret.inputValue(), "example-secret");
          await selectImportSection(page, service === "spotify" ? "tidal-setup" : "spotify-setup");
          await selectImportSection(page, `${service}-setup`);
          await page.waitForFunction(() => document.querySelector("#import-client-id")?.value === "example-id");
          assert.equal(await secret.inputValue(), "example-secret");
          assert.equal(await secret.getAttribute("type"), "password");
          if (service === "tidal") assert.equal(await page.locator("#import-country-code").inputValue(), "GB");
          const toggle = page.locator('[data-import="toggle-secret"]');
          const position = await toggle.evaluate((element) => {
            const button = element.getBoundingClientRect();
            const input = document.querySelector("#import-client-secret").getBoundingClientRect();
            return button.left >= input.left && button.right <= input.right
              && button.top >= input.top && button.bottom <= input.bottom;
          });
          assert.equal(position, true);
          assert.equal(await toggle.getAttribute("aria-label"), "Show client secret");
          assert.equal(await toggle.getAttribute("aria-pressed"), "false");
          assert.equal(await toggle.locator("svg").count(), 1);
          const slash = toggle.locator(".eye-slash");
          assert.equal(await slash.evaluate((line) => parseFloat(getComputedStyle(line).strokeDashoffset)), 1.1);
          await toggle.click();
          assert.equal(await secret.getAttribute("type"), "text");
          assert.equal(await toggle.getAttribute("aria-pressed"), "true");
          assert.equal(await slash.evaluate((line) => parseFloat(getComputedStyle(line).strokeDashoffset)), 0);
          await toggle.press("Enter");
          assert.equal(await secret.getAttribute("type"), "password");
          assert.equal(await toggle.getAttribute("aria-pressed"), "false");
        }
      } finally {
        await context.close();
      }
    });
  }
});

test("Spotify account shows playlists and imports them through the link flow", async (t) => {
  for (const viewport of [viewports[0], viewports[1], viewports[3], viewports[5]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        await page.route("https://example.com/spotify-avatar.png", (route) => route.fulfill({
          status: 200, contentType: "image/png",
          body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=", "base64"),
        }));
        await page.evaluate(() => {
          const internals = window.__TAURI_INTERNALS__;
          const invoke = internals.invoke;
          window.__spotifyImportCalls = [];
          window.__spotifyFetchCalls = 0;
          internals.invoke = (command, ...args) => {
            if (command === "spotify_plan" || command === "spotify_import") {
              window.__spotifyImportCalls.push([command, args[0].url]);
            }
            if (command === "spotify_connect") {
              if (!window.__spotifyRefused) {
                window.__spotifyRefused = true;
                return Promise.reject("Spotify sign-in was interrupted.");
              }
              window.__holdSpotifyFetch = true;
              return new Promise((resolve) => { window.__finishSpotifySignIn = () => resolve(invoke(command, ...args)); });
            }
            if (command === "spotify_account") {
              window.__spotifyFetchCalls += 1;
              const fetchAccount = () => Promise.resolve(invoke(command, ...args)).then((account) => {
                if (account) {
                  account.avatarUrl = "https://example.com/spotify-avatar.png";
                  account.playlists[0].name = "longplaylistname".repeat(20);
                }
                return account;
              });
              if (window.__holdSpotifyFetch) {
                return new Promise((resolve, reject) => {
                  window.__finishSpotifyFetch = () => { window.__holdSpotifyFetch = false; resolve(fetchAccount()); };
                  window.__failSpotifyFetch = () => { window.__holdSpotifyFetch = false; reject("Spotify is offline."); };
                });
              }
              return fetchAccount();
            }
            return invoke(command, ...args);
          };
        });
        const panel = await openPanel(page, "#import-open", "#import-dialog", "#import-toggle");
        if (panel !== "#import-dialog") await page.locator('[data-import="all-imports"]').click();
        await selectImportSection(page, "spotify-account");
        assert.equal(await page.evaluate(() => window.__spotifyFetchCalls), 0);
        await page.locator('[aria-label="Connect Spotify"]').click();
        await page.getByRole("alert").waitFor({ state: "visible" });
        assert.match(await page.getByRole("alert").innerText(), /sign-in was interrupted/);
        for (const label of ["Try again", "Reconnect Spotify"]) {
          const button = page.getByRole("button", { name: label });
          await button.locator("svg").waitFor({ state: "visible" });
          const sizes = await button.evaluate((element) => ({
            button: element.getBoundingClientRect().width,
            icon: element.querySelector("svg").getBoundingClientRect().width,
            rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
          }));
          assert.equal(sizes.button, 2 * sizes.rem);
          assert.equal(sizes.icon, sizes.rem);
        }
        await check(page, "#import-dialog");
        await page.getByRole("button", { name: "Reconnect Spotify" }).click();
        assert.match(await page.locator("#spotify-account-content").innerText(), /Sign in in the Spotify window/);
        await page.evaluate(() => window.__finishSpotifySignIn());
        await page.getByText("Fetching your Spotify account and playlists...").waitFor({ state: "visible" });
        await check(page, "#import-dialog");
        await page.evaluate(() => window.__finishSpotifyFetch());
        const playlistRow = page.locator('.account-playlist-row:has([data-playlist-action="spotify"][data-playlist-id="simulated1"])');
        const likedSongs = page.locator('.account-playlist-row:has([data-playlist-action="spotify"][data-playlist-id="liked-songs"])');
        await playlistRow.waitFor({ state: "visible" });
        assert.match(await page.locator("#spotify-account-content").innerText(), /Simulated listener/);
        assert.match(await playlistRow.innerText(), /12 songs · 49 min/);
        assert.match(await likedSongs.innerText(), /25 songs · 1 hr 30 min/);
        const likedSongsGap = await likedSongs.evaluate((row) =>
          row.getBoundingClientRect().top - document.querySelector("#spotify-account-content .spotify-account-heading").getBoundingClientRect().bottom);
        assert.ok(likedSongsGap >= 8, `Liked songs should be separated from the account heading (gap: ${likedSongsGap}px)`);
        await page.waitForFunction(() => document.querySelector("[data-spotify-avatar]")?.naturalWidth > 0);
        assert.equal(await page.locator("[data-spotify-avatar]").count(), 1);
        assert.equal(await page.locator('[aria-label="Refresh playlists"] svg').count(), 1);
        await check(page, "#import-dialog");
        await page.evaluate(() => {
          window.__holdSpotifyFetch = true;
        });
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await page.getByRole("button", { name: "Refresh playlists" }).click();
        const indicator = page.locator("[data-spotify-account-refreshing]");
        await indicator.waitFor({ state: "visible" });
        await page.waitForFunction(() =>
          document.querySelector('[data-playlist-action="spotify"][data-playlist-id="simulated1"]')?.dataset.playlistActionState === "download");
        await page.evaluate(() => {
          window.__savedSpotifyRow = document.querySelector('[data-playlist-action="spotify"][data-playlist-id="simulated1"]').closest(".account-playlist-row");
        });
        const spinner = indicator.locator(".refresh-spinner");
        const centred = await indicator.evaluate((element) => {
          const area = element.getBoundingClientRect();
          const spinner = element.querySelector(".refresh-spinner").getBoundingClientRect();
          return Math.abs((area.left + area.right - spinner.left - spinner.right) / 2) < 1;
        });
        assert.equal(centred, true);
        assert.equal(await spinner.evaluate((element) => getComputedStyle(element).animationName), "refresh-spinner-spin");
        await page.emulateMedia({ reducedMotion: "reduce" });
        assert.equal(await spinner.evaluate((element) => getComputedStyle(element).animationName), "none");
        await page.emulateMedia({ reducedMotion: "no-preference" });
        assert.equal(await playlistRow.evaluate((row) => row === window.__savedSpotifyRow), true);
        assert.equal(await page.getByRole("button", { name: "Refresh playlists" }).isDisabled(), true);
        await check(page, "#import-dialog");
        await page.evaluate(() => window.__failSpotifyFetch());
        await page.getByRole("alert").waitFor({ state: "visible" });
        assert.match(await page.getByRole("alert").innerText(), /Spotify is offline/);
        assert.equal(await playlistRow.evaluate((row) => row === window.__savedSpotifyRow), true);
        await page.evaluate(() => { window.__holdSpotifyFetch = true; });
        await page.getByRole("button", { name: "Refresh playlists" }).click();
        await page.locator("#import-close").click();
        await page.locator("#import-dialog").waitFor({ state: "hidden" });
        await page.evaluate(() => window.__finishSpotifyFetch());
        await page.waitForFunction(() => !window.__holdSpotifyFetch);
        const reopened = await openPanel(page, "#import-open", "#import-dialog", "#import-toggle");
        if (reopened !== "#import-dialog") await page.locator('[data-import="all-imports"]').click();
        await selectImportSection(page, "spotify-account");
        await playlistRow.waitFor({ state: "visible" });
        assert.equal(await page.evaluate(() => window.__spotifyFetchCalls), 3);
        await playlistRow.hover();
        await playlistRow.locator('[data-playlist-action="spotify"][data-playlist-id="simulated1"]').click();
        await page.waitForFunction(() => window.__spotifyImportCalls.length === 2);
        assert.deepEqual(await page.evaluate(() => window.__spotifyImportCalls), [
          ["spotify_plan", "https://open.spotify.com/playlist/simulated1"],
          ["spotify_import", "https://open.spotify.com/playlist/simulated1"],
        ]);
      } finally {
        await context.close();
      }
    });
  }
});

test("Tidal sign-in survives navigation and accepts the redirect", async (t) => {
  for (const viewport of [viewports[0], viewports[3], viewports[5]]) {
    await t.test(viewport.name, async () => {
      const { context, page } = await openApp(viewport);
      try {
        await page.evaluate(() => {
          const internals = window.__TAURI_INTERNALS__;
          const invoke = internals.invoke;
          let signedIn = false;
          window.__tidalImportCalls = [];
          internals.invoke = (command, ...args) => {
            if (command === "tidal_auth_start") return Promise.resolve("https://example.com/authorise");
            if (command === "tidal_auth_status") return Promise.resolve(signedIn);
            if (command === "tidal_account") return Promise.resolve({
              id: "42", name: "Listener",
              playlists: [{ id: "private-1", name: "Private playlist", owner: "You", tracks: 2, durationMs: 420000 }],
            });
            if (command === "tidal_plan" || command === "tidal_import") {
              window.__tidalImportCalls.push([command, args[0].url]);
            }
            if (command === "tidal_auth_finish") {
              window.__tidalRedirect = args[0].redirectUrl;
              signedIn = true;
              return Promise.resolve(true);
            }
            if (command === "tidal_auth_sign_out") {
              signedIn = false;
              return Promise.resolve();
            }
            return invoke(command, ...args);
          };
        });
        await page.locator("#import-open").click();
        await selectImportSection(page, "tidal-account");
        await page.locator('[data-import="tidal-auth-start"]').click();
        await page.locator("#tidal-auth-redirect").fill("https://example.com/redirect?code=test");
        if (viewport.device === "desktop") await selectImportSection(page, "link");
        else await page.locator("#import-back").click();
        await selectImportSection(page, "tidal-account");
        assert.equal(await page.locator("#tidal-auth-redirect").inputValue(), "https://example.com/redirect?code=test");
        await page.locator('[data-import="tidal-auth-finish"]').click();
        await page.waitForFunction(() => document.querySelector("[data-tidal-auth-status]")?.textContent.includes("subscriber signed in"));
        assert.equal(await page.evaluate(() => window.__tidalRedirect), "https://example.com/redirect?code=test");
        const playlist = page.locator('[data-tidal-playlist="private-1"]');
        await playlist.waitFor({ state: "visible" });
        assert.match(await playlist.innerText(), /Private playlist/);
        const gap = await page.locator("#tidal-account-content .spotify-account-heading").evaluate((heading) =>
          heading.getBoundingClientRect().top - document.querySelector(".import-auth").getBoundingClientRect().bottom);
        assert.ok(gap >= 8, `Tidal account details should be separated from sign-in (gap: ${gap}px)`);
        await check(page, "#import-dialog");
        await playlist.click();
        await page.waitForFunction(() => window.__tidalImportCalls.length === 2);
        assert.deepEqual(await page.evaluate(() => window.__tidalImportCalls), [
          ["tidal_plan", "tidal:account-playlist:private-1"],
          ["tidal_import", "tidal:account-playlist:private-1"],
        ]);
        await page.locator('[data-import="tidal-auth-sign-out"]').click();
        await page.waitForFunction(() => document.querySelector("[data-tidal-auth-status]")?.textContent.includes("not signed in"));
        assert.equal(await playlist.count(), 0);
      } finally {
        await context.close();
      }
    });
  }
});

test("client secret eye line animates unless motion is reduced", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.waitForFunction(() => !document.documentElement.classList.contains("is-reduced-motion"));
    await page.locator("#import-open").click();
    await selectImportSection(page, "spotify-setup");
    const toggle = page.locator('[data-import="toggle-secret"]');
    const slash = toggle.locator(".eye-slash");
    await slash.evaluate((line) => {
      line.addEventListener("transitionrun", (event) => {
        if (event.propertyName === "stroke-dashoffset") {
          line.setAttribute("data-transitions", String(Number(line.getAttribute("data-transitions")) + 1));
        }
      });
    });
    await toggle.click();
    await page.waitForFunction(() => document.querySelector('[data-import="toggle-secret"] .eye-slash')
      ?.getAttribute("data-transitions") === "1");
    await page.waitForFunction(() => parseFloat(getComputedStyle(
      document.querySelector('[data-import="toggle-secret"] .eye-slash'),
    ).strokeDashoffset) === 0);
    assert.equal(await toggle.locator("svg").evaluate((icon) => getComputedStyle(icon).transform), "none");
    await toggle.click();
    await page.waitForFunction(() => document.querySelector('[data-import="toggle-secret"] .eye-slash')
      ?.getAttribute("data-transitions") === "2");
    await page.waitForFunction(() => parseFloat(getComputedStyle(
      document.querySelector('[data-import="toggle-secret"] .eye-slash'),
    ).strokeDashoffset) === 1.1);

    await page.evaluate(async () => (await import("/src/lib/state.ts")).updateSettings({ reduceMotion: "on" }));
    await page.waitForFunction(() => document.documentElement.classList.contains("is-reduced-motion"));
    assert.equal(await slash.evaluate((line) => getComputedStyle(line).transitionDuration), "0s");
    await toggle.click();
    assert.equal(await slash.evaluate((line) => parseFloat(getComputedStyle(line).strokeDashoffset)), 0);

    await page.evaluate(async () => (await import("/src/lib/state.ts")).updateSettings({ reduceMotion: "system" }));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => document.documentElement.classList.contains("is-reduced-motion"));
    assert.equal(await slash.evaluate((line) => getComputedStyle(line).transitionDuration), "0s");
    await toggle.click();
    assert.equal(await slash.evaluate((line) => parseFloat(getComputedStyle(line).strokeDashoffset)), 1.1);
  } finally {
    await context.close();
  }
});

test("mini player settings control button visibility and cover background", async () => {
  const { context, page } = await openApp(viewports[0]);
  try {
    assert.equal(await page.locator("#shuffle").isVisible(), true);
    assert.equal(await page.locator("#repeat").isVisible(), true);
    await page.locator("#settings-open").click();
    await page.locator('[data-category="mini-player"]').click();
    const controls = page.locator('[data-toggle="miniShowShuffleRepeat"]');
    const cover = page.locator('[data-toggle="miniCoverBackground"]');
    assert.equal(await controls.getAttribute("aria-checked"), "false");
    assert.equal(await cover.getAttribute("aria-checked"), "true");
    await controls.click();
    await page.waitForFunction(async () => (await import("/src/lib/state.ts")).getState().settings.miniShowShuffleRepeat);
    await controls.click();
    await page.waitForFunction(async () => !(await import("/src/lib/state.ts")).getState().settings.miniShowShuffleRepeat);
    await page.locator("#settings-close").click();
    await page.locator("#settings-dialog").waitFor({ state: "hidden" });

    await page.setViewportSize({ width: 340, height: 92 });
    await page.evaluate(async () => (await import("/src/lib/state.ts")).toggleMiniPlayer());
    await page.locator("html.is-mini-player #dock.has-mini-cover").waitFor();
    assert.equal(await page.locator("#shuffle").isVisible(), false);
    assert.equal(await page.locator("#repeat").isVisible(), false);
    const background = await page.locator("#dock").evaluate((dock) => getComputedStyle(dock).backgroundImage);
    assert.match(background, /blob:/);
    await check(page, "#stage");

    await page.keyboard.press("s");
    assert.deepEqual(await page.evaluate(async () => {
      const { shuffle, repeat } = (await import("/src/lib/state.ts")).player.snapshot();
      return { shuffle, repeat };
    }), { shuffle: true, repeat: "off" });
    await page.keyboard.press("r");
    assert.deepEqual(await page.evaluate(async () => {
      const { shuffle, repeat } = (await import("/src/lib/state.ts")).player.snapshot();
      return { shuffle, repeat };
    }), { shuffle: true, repeat: "all" });

    await page.evaluate(async () => (await import("/src/lib/state.ts")).updateSettings({ miniShowShuffleRepeat: true }));
    assert.equal(await page.locator("#shuffle").isVisible(), true);
    assert.equal(await page.locator("#repeat").isVisible(), true);
    await check(page, "#stage");
    await page.locator("#shuffle").click();
    assert.deepEqual(await page.evaluate(async () => {
      const { shuffle, repeat } = (await import("/src/lib/state.ts")).player.snapshot();
      return { shuffle, repeat };
    }), { shuffle: false, repeat: "all" });
    await page.locator("#repeat").click();
    assert.deepEqual(await page.evaluate(async () => {
      const { shuffle, repeat } = (await import("/src/lib/state.ts")).player.snapshot();
      return { shuffle, repeat };
    }), { shuffle: false, repeat: "off" });
    await page.evaluate(async () => (await import("/src/lib/state.ts")).updateSettings({ miniShowShuffleRepeat: false }));
    assert.equal(await page.locator("#shuffle").isVisible(), false);
    assert.equal(await page.locator("#repeat").isVisible(), false);

    await page.evaluate(async () => (await import("/src/lib/state.ts")).player.next());
    await page.waitForFunction((previous) => getComputedStyle(document.querySelector("#dock")).backgroundImage !== previous, background);
    await page.evaluate(async () => (await import("/src/lib/state.ts")).updateSettings({ miniCoverBackground: false }));
    assert.equal(await page.locator("#dock").evaluate((dock) => getComputedStyle(dock).backgroundImage), "none");

    await page.setViewportSize({ width: viewports[0].width, height: viewports[0].height });
    await page.evaluate(async () => (await import("/src/lib/state.ts")).toggleMiniPlayer());
    await page.waitForFunction(() => !document.documentElement.classList.contains("is-mini-player"));
    assert.equal(await page.locator("#shuffle").isVisible(), true);
    assert.equal(await page.locator("#repeat").isVisible(), true);
  } finally {
    await context.close();
  }
});

const cases = [
  {
    name: "main view",
    run: (page) => check(page, "#stage"),
  },
  {
    name: "queue",
    unavailableInCompact: true,
    async run(page) {
      await page.evaluate(async () => (await import("/src/lib/state.ts")).toggleQueue(true));
      await page.locator("#carousel .card.is-current").waitFor({ state: "visible" });
      await check(page, "#stage");
    },
  },
  {
    name: "lyrics",
    unavailableInCompact: true,
    async run(page, viewport) {
      await page.evaluate(() => window.__WAVE_SIM__.setLyricsAvailable(true));
      try {
        await page.reload();
        await page.locator("#lyrics-panel:not([hidden])").waitFor();
        if (viewport.device !== "desktop") {
          await page.locator("#dock-grab").click();
          await page.waitForFunction(() => document.querySelector("#dock-grab").getAttribute("aria-expanded") === "true");
        }
        await check(page, "#lyrics-panel");
      } finally {
        await page.evaluate(() => window.__WAVE_SIM__.setLyricsAvailable(false));
      }
    },
  },
  {
    name: "library and collection",
    unavailableInCompact: true,
    async run(page) {
      await page.locator("#library-open").click();
      await check(page, "#sheet");
      await page.locator("#library-rows [data-collection]").first().click();
      await check(page, "#sheet");
    },
  },
  {
    name: "search and results",
    async run(page) {
      await page.locator("#search-open").click();
      await page.locator("#search").fill("Neon");
      await page.locator("#results-list").waitFor({ state: "visible" });
      await check(page, "#search-modal");
    },
  },
  {
    name: "theme panel",
    async run(page) {
      await invoke(page, "modal-theme", "openTheme");
      await check(page, "#theme-dialog");
    },
  },
  {
    name: "settings panel or compact menu",
    async run(page, viewport) {
      const panel = await openPanel(page, "#settings-open", "#settings-dialog", "#settings-toggle");
      await check(page, panel);
      if (panel === "#settings-dialog") {
        await page.locator('[data-category="library"]').click();
        const exportField = page.locator("[data-export-collection]");
        await scrollTo(page, "[data-export-collection]");
        await exportField.focus();
        await check(page, "#settings-body .import-picker");
        const slot = page.locator("[data-slot-open]").first();
        if (viewport.device !== "android") {
          if (viewport.device !== "desktop") await page.locator("#settings-back").click();
          await page.locator('[data-category="action-slots"]').click();
          await scrollTo(page, "[data-slot-open]");
          await slot.click();
          await check(page, "#settings-dialog .slot-selector");
        }
      }
    },
  },
  {
    name: "import panel or compact menu",
    async run(page, viewport) {
      const panel = await openPanel(page, "#import-open", "#import-dialog", "#import-toggle");
      await check(page, panel);
      if (panel === "#import-dialog" && viewport.device !== "android") {
        const hint = page.locator("#import-log-hint");
        await hint.waitFor();
        await page.waitForFunction((path) => document.querySelector("#import-log-hint")?.textContent.includes(path), logPaths[0]);
        for (const path of logPaths) {
          await hint.evaluate((element, value) => { element.textContent = `Log: ${value}`; }, path);
          assert.equal(await hint.evaluate((element) => element.textContent), `Log: ${path}`);
          await check(page, "#import-dialog");
        }
        await hint.evaluate((element) => { element.style.overflowWrap = "normal"; });
        const scroller = viewport.device === "desktop" ? "#import-body" : "#import-nav";
        assert.ok((await overflow(page, "#import-dialog")).some((entry) => entry.element === scroller));
        await hint.evaluate((element) => { element.style.removeProperty("overflow-wrap"); });
        await check(page, "#import-dialog");
      }
      if (panel === "#import-dialog") {
        await selectImportSection(page, "tools");
        const combo = page.locator("[data-combo]").first();
        await scrollTo(page, "[data-combo]");
        await combo.focus();
        await check(page, "#import-body .import-picker");
      }
    },
  },
  {
    name: "equaliser and picker",
    async run(page, viewport) {
      await invoke(page, "page-equaliser", "openEq");
      await check(page, "#eq-panel");
      const drop = page.locator(viewport.device === "desktop" ? ".eq-band-shape" : "#eq-side .eq-drop").first();
      assert.ok(await drop.count(), "The equaliser picker trigger is missing");
      await drop.scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
      await drop.click();
      await check(page, ".eq-picker");
    },
  },
  {
    name: "update",
    async run(page) {
      await invoke(page, "modal-update", "openUpdate");
      await check(page, "#update-dialog");
      await page.evaluate(async () => {
        window.__WAVE_SIM__.setUpdateAvailable(true);
        await (await import("/src/lib/state.ts")).checkForUpdates();
      });
      await page.waitForFunction(() => document.querySelector("#update-body").textContent.includes("0.3.0"));
      await check(page, "#update-dialog");
    },
  },
  {
    name: "confirmation",
    async run(page) {
      await invoke(page, "popup-confirm", "confirmDialog", {
        title: "Import this folder",
        message: "Add only the songs to your library, or also create a playlist from this folder?",
        confirmLabel: "As a playlist",
        cancelLabel: "Songs only",
      });
      await check(page, "#confirm-dialog");
    },
  },
  {
    name: "seek",
    async run(page) {
      await invoke(page, "popup-seek-time", "openSeekTime");
      await check(page, "#seek-dialog");
    },
  },
  {
    name: "track editor",
    async run(page) {
      await invoke(page, "modal-track-editor", "openTrackEditor", await firstTrack(page));
      await check(page, "#track-editor-dialog");
    },
  },
  {
    name: "add to playlist",
    async run(page) {
      const id = await firstTrack(page);
      await page.evaluate(async (trackId) => {
        const { openAddToPlaylist } = await import("/src/ui/popup-add-to-playlist.ts");
        openAddToPlaylist(document.querySelector("#search-open"), [trackId]);
      }, id);
      await check(page, ".add-to");
      await page.locator(".add-to-new-button").click();
      await check(page, ".add-to");
    },
  },
  {
    name: "context menu",
    unavailableInCompact: true,
    async run(page) {
      await page.locator("#library-open").click();
      await page.locator("#sheet-sort").click();
      await check(page, ".menu");
    },
  },
  {
    name: "Wave Swell",
    async run(page) {
      await invoke(page, "library", "openSwell");
      await check(page, "#sheet");
    },
  },
  {
    name: "song editor",
    async run(page) {
      await invoke(page, "page-song-editor", "openSongEditor", await firstTrack(page));
      await check(page, "#song-editor-modal");
    },
  },
  {
    name: "mini player and seek",
    desktopOnly: true,
    async run(page, viewport) {
      await page.setViewportSize({ width: 400, height: 160 });
      try {
        await page.evaluate(async () => (await import("/src/lib/state.ts")).toggleMiniPlayer());
        await page.locator("html.is-mini-player").waitFor();
        await check(page, "#stage");
        await invoke(page, "popup-seek-time", "openSeekTime");
        await check(page, "#seek-dialog");
      } finally {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
      }
    },
  },
];

for (const viewport of viewports) {
  test(viewport.name, async (t) => {
    const { context, page } = await openApp(viewport);
    try {
      for (const entry of cases) {
        if (entry.desktopOnly && viewport.device !== "desktop") continue;
        if (entry.unavailableInCompact && viewport.name === "desktop compact") continue;
        await t.test(entry.name, async () => {
          await page.reload();
          await page.waitForFunction(async () => {
            const { getState } = await import("/src/lib/state.ts");
            return getState().ready && !document.documentElement.classList.contains("is-starting");
          });
          await entry.run(page, viewport);
        });
      }
    } finally {
      await context.close();
    }
  });
}
