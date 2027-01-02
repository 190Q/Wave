import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { prepareAnalyticsTransfer } from "../lib/analytics";
import { isAndroidPlatform, needsAndroidShareCopy } from "../lib/device";
import * as ipc from "../lib/ipc";
import { ANDROID_SHARE_TEXT_LIMIT } from "../lib/share";
import { getState, setNotice } from "../lib/state";
import { drawSwellShareCard } from "../lib/swell-card";
import { swellText } from "../lib/swell-share";
import { swellHeading, swellWindow } from "../lib/swell";
import type { SwellPeriod, SwellSummary } from "../types";
import { openMenu, type MenuItem } from "./popup-menu";

type ShareKind = "text" | "copy" | "image" | "analytics";

let preparing = false;

export function openSwellShare(anchor: HTMLElement, period: SwellPeriod, summary: SwellSummary): void {
  const action = (kind: ShareKind): void => {
    const capturedAt = Date.now();
    const date = new Date(period === "all" ? capturedAt : summary.from);
    const window = swellWindow(period, date);
    const selection = {
      ...window,
      from: summary.from,
      to: period === "all" ? capturedAt + 1 : summary.to,
      capturedAt,
      title: swellHeading(window, date),
    };
    void shareSwell(kind, selection);
  };
  const items: MenuItem[] = [
    {
      label: "Plain text",
      hint: isAndroidPlatform ? "Share your listening recap." : "Copy your listening recap.",
      action: () => action("text"),
    },
    {
      label: "Image",
      hint: summary.listens === 0 ? "Nothing listened to in this period yet." : "Copy your Wave Swell as an image.",
      disabled: summary.listens === 0,
      action: () => action("image"),
    },
    {
      label: "Analytics database",
      hint: "Listening history for the selected period, without audio.",
      action: () => action("analytics"),
    },
  ];
  if (needsAndroidShareCopy()) {
    items.push({
      label: "Copy text",
      hint: "Copy your listening recap to the clipboard.",
      action: () => action("copy"),
    });
  }
  openMenu(anchor, items, undefined, { fitViewport: true, phoneSheet: true, title: "Share Wave Swell" });
}

interface Selection {
  period: SwellPeriod;
  from: number;
  to: number;
  bucket: "day" | "month" | "year";
  capturedAt: number;
  title: string;
}

async function shareSwell(kind: ShareKind, selection: Selection): Promise<void> {
  if (preparing) return;
  preparing = true;
  const notice = "Preparing Wave Swell to share...";
  try {
    await ipc.withProfileWork(async () => {
      const name = `Wave Swell - ${selection.title}`;
      let path: string | null = null;
      if (!isAndroidPlatform && kind === "analytics") {
        path = await ipc.pickSwellAnalytics(name);
        if (!path) return;
      }

      setNotice(notice, true);
      await prepareAnalyticsTransfer();
      if (kind === "analytics") {
        if (isAndroidPlatform) {
          await ipc.shareAnalyticsWindow(name, selection.from, selection.to);
        } else if (path) {
          await ipc.exportAnalyticsWindow(path, selection.from, selection.to);
          setNotice("Wave Swell analytics exported.", true);
        }
      } else {
        const summary = await ipc.analyticsSwell(selection.from, selection.to, selection.bucket, "day");
        if (kind === "image") {
          if (summary.listens === 0) throw new Error("Nothing has been listened to in this period yet.");
          const canvas = await drawSwellShareCard(summary, selection);
          const data = canvas.toDataURL("image/png");
          await ipc.copySwellImage(data);
          setNotice("Wave Swell image copied to the clipboard.", true);
        } else {
          const text = swellText(summary, selection.title);
          const share = kind === "text" && isAndroidPlatform;
          if (share && text.length <= ANDROID_SHARE_TEXT_LIMIT) {
            await ipc.shareText(text);
          } else {
            await writeText(text);
            setNotice(share
              ? "Wave Swell was too long to share, so it was copied to the clipboard instead."
              : "Wave Swell copied to the clipboard.", true);
          }
        }
      }
      if (getState().notice === notice) setNotice(null);
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setNotice(`Could not share Wave Swell: ${message}`, true);
  } finally {
    preparing = false;
  }
}
