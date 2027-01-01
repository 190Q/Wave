import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const source = readFileSync(new URL("../src/lib/swell-card.ts", import.meta.url), "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext },
}).outputText;
const { drawSwellShareCard } = await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);

process.env.TZ = "Europe/London";

function summary(overrides = {}) {
  return {
    minutesListened: 1234,
    plays: 42,
    uniqueArtists: 12,
    firstPlayAt: null,
    listeningTime: [],
    topArtists: [],
    topSongs: [],
    topGenres: [],
    ...overrides,
  };
}

function date(year, month, day, hour = 0) {
  return new Date(year, month - 1, day, hour).getTime();
}

function setupCanvas() {
  const calls = { text: [], curves: [], fills: [], fonts: [] };
  const context = {
    font: "",
    createLinearGradient: () => ({ addColorStop() {} }),
    fillRect() {},
    save() {},
    restore() {},
    translate() {},
    scale() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    bezierCurveTo(...args) { calls.curves.push(args); },
    closePath() {},
    stroke() {},
    fill() { calls.fills.push(this.fillStyle); },
    fillText(value, x, y, width) { calls.text.push({ value, x, y, width }); },
    measureText(value) { return { width: [...value].length * (Number.parseInt(this.font.split(" ")[1]) || 40) * 0.5 }; },
  };
  const canvas = { getContext: () => context };
  globalThis.document = {
    fonts: { load: async (font) => { calls.fonts.push(font); return [{}]; } },
    createElement: () => canvas,
  };
  return { canvas, calls };
}

function labels(calls) {
  return calls.text.filter((entry) => entry.y === 866).map((entry) => entry.value);
}

test("charts current and historical windows with inclusive days and exclusive bounds", async () => {
  const { canvas, calls } = setupCanvas();
  const data = summary({ listeningTime: [
    { key: "2026-03-08", ms: 120_000 },
    { key: "2026-03-28", ms: 600_000 },
    { key: "2026-03-31", ms: 900_000 },
  ] });
  const result = await drawSwellShareCard(data, {
    title: "March 2026",
    from: date(2026, 3, 1),
    to: date(2026, 4, 1),
    capturedAt: date(2026, 3, 29),
    period: "month",
  });
  assert.equal(result, canvas);
  assert.deepEqual([canvas.width, canvas.height], [1080, 1920]);
  assert.deepEqual(labels(calls), ["1 Mar", "29 Mar", "Biggest day: 28 Mar, 10 min"]);
  assert.equal(calls.curves.length, 28 * 3);
  assert.equal(calls.fonts.length, 2);

  const historical = setupCanvas().calls;
  await drawSwellShareCard(data, {
    title: "March 2026",
    from: date(2026, 3, 1),
    to: date(2026, 3, 29),
    capturedAt: date(2026, 4, 10),
    period: "month",
  });
  assert.deepEqual(labels(historical), ["1 Mar", "28 Mar", "Biggest day: 28 Mar, 10 min"]);
});

test("uses the first listen for all time and a decorative wave for fewer than seven days", async () => {
  const data = summary({
    firstPlayAt: date(2025, 12, 29, 18),
    listeningTime: [{ key: "2026-01-02", ms: 180_000 }],
  });
  const options = {
    title: "All time",
    from: 0,
    to: date(2026, 1, 7),
    capturedAt: date(2026, 1, 6, 12),
    period: "all",
  };
  const long = setupCanvas().calls;
  await drawSwellShareCard(data, options);
  assert.deepEqual(labels(long), ["29 Dec 2025", "6 Jan 2026", "Biggest day: 2 Jan 2026, 3 min"]);

  const fallback = setupCanvas().calls;
  await drawSwellShareCard({ ...data, firstPlayAt: null }, options);
  assert.deepEqual(labels(fallback), []);
  assert.equal(fallback.curves.length, 0);
  assert.deepEqual(fallback.fills, ["#3b4a63", "#5a6f99", "#8fa6d6"]);

  const exactlySeven = setupCanvas().calls;
  await drawSwellShareCard(summary(), {
    ...options,
    from: date(2026, 1, 1),
    to: date(2026, 1, 8),
    capturedAt: date(2026, 1, 10),
    period: "month",
  });
  assert.deepEqual(labels(exactlySeven), ["1 Jan", "7 Jan", "Biggest day: 1 Jan, 0 min"]);
});

test("keeps old and recent daily data within a bounded chart for very long histories", async () => {
  const { calls } = setupCanvas();
  await drawSwellShareCard(summary({
    firstPlayAt: date(2000, 1, 1),
    listeningTime: [
      { key: "2000-01-01", ms: 180_000 },
      { key: "9998-01-04", ms: 600_000 },
      { key: "9998-01-04", ms: 120_000 },
    ],
  }), {
    title: "All time",
    from: 0,
    to: date(9998, 1, 6),
    capturedAt: date(9998, 1, 5, 12),
    period: "all",
  });
  assert.deepEqual(labels(calls), ["1 Jan 2000", "5 Jan 9998", "Biggest day: 4 Jan 9998, 12 min"]);
  assert.equal(calls.curves.length, (2160 - 1) * 3);
  assert.ok(calls.curves.every((curve) => curve.every(Number.isFinite)));
  assert.ok(calls.curves[0][1] < 820);
  assert.ok(calls.curves.slice(-10).some((curve) => curve[3] < 820));
});

test("fits long names and incomplete metadata without dropping their text", async () => {
  const { calls } = setupCanvas();
  const name = "A long song name with many additional words that must remain on the card";
  await drawSwellShareCard(summary({
    topArtists: [{ artist: null, plays: 7 }],
    topSongs: [{ title: name, artist: null }, { title: "", artist: "Someone" }, { trackId: "internal-id", title: "internal-id" }],
    topGenres: [{ genre: "" }],
  }), {
    title: "A very long period title",
    from: date(2026, 1, 1),
    to: date(2026, 1, 5),
    capturedAt: date(2026, 1, 4, 12),
    period: "month",
  });
  const nameLines = calls.text.filter((entry) => entry.x === 626 && (entry.y === 1060 || entry.y === 1100));
  assert.equal(nameLines.map((line) => line.value).join(" "), name);
  assert.ok(nameLines.every((line) => line.width === 382));
  assert.ok(calls.text.some((entry) => entry.value === "Unknown artist"));
  assert.ok(calls.text.some((entry) => entry.value === "Untitled"));
  assert.ok(calls.text.some((entry) => entry.value === "Unknown song"));
  assert.ok(!calls.text.some((entry) => entry.value === "internal-id"));
  assert.ok(calls.text.some((entry) => entry.value === "None yet"));
  assert.ok(calls.text.some((entry) => entry.value === "1,234"));
});

test("renders the card and loads both bundled fonts on a real canvas", async () => {
  const { chromium } = require("playwright");
  const executablePath = process.env.WAVE_TEST_BROWSER || chromium.executablePath();
  const browser = await chromium.launch(existsSync(executablePath)
    ? { executablePath, headless: true }
    : { channel: "chrome", headless: true });
  try {
    const page = await browser.newPage();
    await page.route("https://wave.test/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.startsWith("/fonts/")) {
        return route.fulfill({
          contentType: "font/ttf",
          body: readFileSync(new URL(`../public${path}`, import.meta.url)),
        });
      }
      return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Swell card</title>" });
    });
    await page.goto("https://wave.test/");
    const result = await page.evaluate(async ({ source, data, options }) => {
      const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      try {
        const { drawSwellShareCard } = await import(url);
        const canvas = await drawSwellShareCard(data, options);
        return {
          width: canvas.width,
          height: canvas.height,
          fonts: await Promise.all([400, 700].map(async (weight) =>
            (await document.fonts.load(`${weight} 40px "Alte Haas Grotesk"`)).length)),
          wave: Array.from(canvas.getContext("2d").getImageData(10, 800, 1, 1).data),
        };
      } finally {
        URL.revokeObjectURL(url);
      }
    }, {
      source: js,
      data: summary(),
      options: {
        title: "January 2026",
        from: date(2026, 1, 1),
        to: date(2026, 1, 5),
        capturedAt: date(2026, 1, 4, 12),
        period: "month",
      },
    });
    assert.deepEqual([result.width, result.height], [1080, 1920]);
    assert.deepEqual(result.fonts, [1, 1]);
    assert.deepEqual(result.wave, [143, 166, 214, 255]);
  } finally {
    await browser.close();
  }
});
