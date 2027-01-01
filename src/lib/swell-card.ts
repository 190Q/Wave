import type { SwellPeriod, SwellSummary } from "../types";

const DAY_MS = 86_400_000;
const WIDTH = 1080;
const HEIGHT = 1920;
const INK = "#ececf1";
const MUTED = "#a3a3b0";
const BLUE = "#8fa6d6";
const FONT = '"Alte Haas Grotesk", sans-serif';

interface Chart {
  first: number;
  last: number;
  peak: number;
  peakMs: number;
  smooth: number[];
}

function localDay(time: number): number {
  const date = new Date(time);
  const utc = new Date(0);
  utc.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate());
  utc.setUTCHours(0, 0, 0, 0);
  return utc.getTime() / DAY_MS;
}

function keyDay(key: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(0, 0, 0, 0);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day) return null;
  return date.getTime() / DAY_MS;
}

function chartData(data: SwellSummary, options: { from: number; to: number; capturedAt: number; period: SwellPeriod }): Chart | null {
  const end = Math.min(options.to, options.capturedAt + 1);
  if (!Number.isFinite(end) || !Number.isFinite(options.from) || end <= options.from) return null;

  const values = new Map<number, number>();
  for (const point of data.listeningTime ?? []) {
    const day = keyDay(point.key);
    if (day === null || !Number.isFinite(point.ms) || point.ms < 0) continue;
    values.set(day, (values.get(day) ?? 0) + point.ms);
  }

  let first = localDay(options.from);
  const last = localDay(end - 1);
  if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) return null;

  if (options.period === "all") {
    if (data.firstPlayAt != null && Number.isFinite(data.firstPlayAt) && data.firstPlayAt < end) {
      first = Math.max(first, localDay(data.firstPlayAt));
    } else {
      let firstRecorded = Infinity;
      for (const day of values.keys()) {
        if (day >= first && day <= last) firstRecorded = Math.min(firstRecorded, day);
      }
      first = Number.isFinite(firstRecorded) ? firstRecorded : last;
    }
  }

  const days = last - first + 1;
  const smooth = new Array<number>(Math.min(days, WIDTH * 2)).fill(0);
  const sums = new Map<number, number>();
  let peak = first;
  let peakMs = 0;
  for (const [day, ms] of values) {
    if (day < first || day > last) continue;
    if (ms > peakMs || (ms === peakMs && day < peak)) {
      peak = day;
      peakMs = ms;
    }
    for (let near = Math.max(first, day - 2); near <= Math.min(last, day + 2); near += 1) {
      sums.set(near, (sums.get(near) ?? 0) + ms);
    }
  }
  for (const [day, sum] of sums) {
    const count = Math.min(last, day + 2) - Math.max(first, day - 2) + 1;
    const index = Math.floor((day - first) * (smooth.length - 1) / Math.max(1, days - 1));
    smooth[index] = Math.max(smooth[index], sum / count);
  }
  return { first, last, peak, peakMs, smooth };
}

function dayLabel(day: number, withYear: boolean): string {
  const options: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", timeZone: "UTC" };
  if (withYear) options.year = "numeric";
  return new Date(day * DAY_MS).toLocaleDateString("en-GB", options);
}

function number(value: number): string {
  return Math.round(Number.isFinite(value) ? value : 0).toLocaleString("en-GB");
}

async function loadFonts(): Promise<void> {
  await Promise.all([400, 700].map(async (weight) => {
    const loaded = await document.fonts.load(`${weight} 40px "Alte Haas Grotesk"`);
    if (loaded.length > 0) return;
    const file = weight === 700 ? "AlteHaasGroteskBold.ttf" : "AlteHaasGroteskRegular.ttf";
    const face = new FontFace("Alte Haas Grotesk", `url("/fonts/${file}")`, { weight: String(weight) });
    document.fonts.add(await face.load());
  }));
}

export async function drawSwellShareCard(
  data: SwellSummary,
  options: { title: string; from: number; to: number; capturedAt: number; period: SwellPeriod },
): Promise<HTMLCanvasElement> {
  await loadFonts();
  const canvas = document.createElement("canvas");
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const c = canvas.getContext("2d");
  if (!c) throw new Error("Could not create the Wave Swell card.");

  const font = (size: number, weight = 400): void => { c.font = `${weight} ${size}px ${FONT}`; };
  const text = (
    value: string, x: number, y: number, size: number, colour = INK, weight = 400,
    align: CanvasTextAlign = "left", maxWidth?: number,
  ): void => {
    font(size, weight);
    c.fillStyle = colour;
    c.textAlign = align;
    if (maxWidth === undefined) c.fillText(value, x, y);
    else c.fillText(value, x, y, maxWidth);
  };

  const background = c.createLinearGradient(0, 0, 0, HEIGHT);
  background.addColorStop(0, "#1b1e2b");
  background.addColorStop(1, "#07070a");
  c.fillStyle = background;
  c.fillRect(0, 0, WIDTH, HEIGHT);

  c.save();
  c.translate(72, 72);
  c.scale(3, 3);
  c.strokeStyle = BLUE;
  c.lineWidth = 2;
  c.lineCap = "round";
  for (const y of [9, 15]) {
    c.beginPath();
    c.moveTo(2, y);
    for (let i = 0; i < 4; i += 1) {
      c.quadraticCurveTo(4.5 + i * 5, y + (i % 2 === 0 ? -3 : 3), 7 + i * 5, y);
    }
    c.stroke();
  }
  c.restore();
  text("Wave Swell", 160, 122, 40, INK, 700);
  text(options.title ?? "", 1008, 122, 40, MUTED, 700, "right", 580);
  text(number(data.minutesListened), 66, 380, 232, INK, 700, "left", 948);
  text("minutes listened", 76, 472, 48, BLUE, 700);

  const chart = chartData(data, options);
  const base = 820;
  if (!chart || chart.last - chart.first + 1 < 7) {
    for (const [y, colour] of [[640, "#3b4a63"], [700, "#5a6f99"], [760, BLUE]] as const) {
      c.beginPath();
      c.moveTo(0, y);
      for (let px = 0; px <= WIDTH; px += 8) c.lineTo(px, y + Math.sin(px / 86) * 28);
      c.lineTo(WIDTH, base);
      c.lineTo(0, base);
      c.fillStyle = colour;
      c.fill();
    }
  } else {
    let max = 1;
    for (const value of chart.smooth) max = Math.max(max, value);
    const x = (index: number): number => index / (chart.smooth.length - 1) * WIDTH;
    for (const [scale, colour] of [[1, "#3b4a63"], [0.66, "#5a6f99"], [0.36, BLUE]] as const) {
      c.beginPath();
      c.moveTo(0, base - chart.smooth[0] / max * 290 * scale);
      for (let i = 1; i < chart.smooth.length; i += 1) {
        const middle = (x(i - 1) + x(i)) / 2;
        c.bezierCurveTo(
          middle, base - chart.smooth[i - 1] / max * 290 * scale,
          middle, base - chart.smooth[i] / max * 290 * scale,
          x(i), base - chart.smooth[i] / max * 290 * scale,
        );
      }
      c.lineTo(WIDTH, base);
      c.lineTo(0, base);
      c.closePath();
      c.fillStyle = colour;
      c.fill();
    }
    const withYear = new Date(chart.first * DAY_MS).getUTCFullYear() !== new Date(chart.last * DAY_MS).getUTCFullYear();
    text(dayLabel(chart.first, withYear), 72, 866, 30, MUTED, 400, "left", 180);
    text(dayLabel(chart.last, withYear), 1008, 866, 30, MUTED, 400, "right", 180);
    text(`Biggest day: ${dayLabel(chart.peak, withYear)}, ${number(chart.peakMs / 60_000)} min`, 540, 866, 30, INK, 400, "center", 590);
  }

  const wrap = (value: string, width: number): string[] => {
    if (c.measureText(value).width <= width) return [value];
    let low = 0;
    let high = value.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (c.measureText(value.slice(0, middle)).width <= width) low = middle;
      else high = middle - 1;
    }
    if (low > 0 && /[\uD800-\uDBFF]/.test(value[low - 1])) low -= 1;
    const space = value.lastIndexOf(" ", low);
    const split = space > 0 ? space : Math.max(1, low);
    return [value.slice(0, split).trim(), value.slice(split).trim()];
  };
  const column = (heading: string, items: { name: string; sub: string }[], left: number): void => {
    text(heading, left, 980, 38, BLUE, 700);
    items.slice(0, 5).forEach((item, index) => {
      const y = 1060 + index * 136;
      text(String(index + 1), left, y, 36, MUTED, 700);
      let size = 36;
      font(size, 700);
      let lines = wrap(item.name, 382);
      if (lines.length > 1 && c.measureText(lines[1]).width > 382) {
        size = 30;
        font(size, 700);
        lines = wrap(item.name, 382);
      }
      lines.forEach((line, row) => text(line, left + 50, y + row * 40, size, INK, 700, "left", 382));
      text(item.sub, left + 50, y + lines.length * 40 - 2, 28, MUTED, 400, "left", 382);
    });
  };
  column("Top artists", (data.topArtists ?? []).map((artist) => ({
    name: artist.artist?.trim() || "Unknown artist",
    sub: `${number(artist.plays)} streams`,
  })), 72);
  column("Top songs", (data.topSongs ?? []).map((song) => ({
    name: song.title === song.trackId ? "Unknown song" : song.title?.trim() || "Untitled",
    sub: song.artist?.trim() || "Unknown artist",
  })), 576);

  c.fillStyle = "#ffffff29";
  c.fillRect(72, 1722, 936, 2);
  const stat = (label: string, value: string, left: number, width: number): void => {
    text(label, left, 1778, 28, MUTED);
    text(value, left, 1834, 44, INK, 700, "left", width);
  };
  stat("Top genre", data.topGenres?.[0]?.genre?.trim() || "None yet", 72, 450);
  stat("Streams", number(data.plays), 576, 210);
  stat("Artists", number(data.uniqueArtists), 840, 168);
  return canvas;
}
