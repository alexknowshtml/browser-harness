// Live Browser card (andy#2576). After each page load, click, scroll or typing step, send the thread's Browser card
// one plain step line, plus a small JPEG frame at most every FRAME_GAP_MS. The bridge keeps one card per session
// (BU_NAME) and edits it at most every 3s. On only when DISCORD_THREAD_ID is set; BU_CARD=0 turns it off.
//
//   say("Scrolling to the main video")   your own words for the step (also sends a fresh frame)
//   done("Capacity changed from 40 to 60") settle the card: final frame + one-line result
import { cdp, current_tab, page_info, NAME } from "./helpers";

const BRIDGE = process.env.BU_CARD_URL || "http://localhost:2643/browser-card";
const FRAME_GAP_MS = 2500;
const FRAME_WIDTH = 960;

let lastFrameAt = 0;
let dirty = false;      // a step went out without a frame
let lastStep = "";
let busy = false;       // never report from inside a report (page_info/js calls back into helpers)

export const cardOn = () => !!process.env.DISCORD_THREAD_ID && process.env.BU_CARD !== "0";

async function frame(): Promise<string | undefined> {
  const info = await page_info();
  if (info?.dialog) return undefined;
  const scale = Math.min(1, FRAME_WIDTH / Math.max(1, info.w));
  const r = await cdp("Page.captureScreenshot", {
    format: "jpeg", quality: 60,
    clip: { x: info.sx, y: info.sy, width: info.w, height: info.h, scale },
  });
  return r.data;
}

async function post(body: Record<string, unknown>) {
  try {
    await fetch(BRIDGE, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threadId: process.env.DISCORD_THREAD_ID, key: NAME, ...body }),
      signal: AbortSignal.timeout(3000),
    });
  } catch {}
}

/** Send one step. shot: "auto" = a frame if FRAME_GAP_MS has passed, "force" = always, "none" = text only
 *  (right after a navigate the page is still the old one). Never throws: the card must not break browser work. */
export async function report(step: string, shot: "auto" | "force" | "none" = "auto", extra: Record<string, unknown> = {}) {
  if (!cardOn() || busy) return;
  busy = true;
  try {
    lastStep = step;
    const tab = await current_tab().catch(() => ({ targetId: null, url: "" }));
    const want = shot === "force" || (shot === "auto" && Date.now() - lastFrameAt >= FRAME_GAP_MS);
    const image = want ? await frame().catch(() => undefined) : undefined;
    if (image) { lastFrameAt = Date.now(); dirty = false; } else dirty = true;
    await post({ step, url: tab.url || undefined, targetId: tab.targetId || undefined, image, ...extra });
  } catch {} finally { busy = false; }
}

/** End of a harness run: if the last step went out without a frame, send one now so the card shows where it stopped. */
export async function flush_card() {
  if (cardOn() && dirty && lastStep) await report(lastStep, "force");
}

/** Your own words for what the browser is doing now. */
export async function say(step: string) { await report(step, "force"); }

/** Settle the card with a final frame and a one-line result. */
export async function done(result: string) {
  await report(lastStep || "Done", "force", { final: true, result });
  dirty = false;
}

/** Short label for the element under a click point: its text, aria-label or placeholder. */
export async function labelAt(x: number, y: number): Promise<string> {
  if (!cardOn()) return "";
  try {
    const r = await cdp("Runtime.evaluate", {
      returnByValue: true,
      expression: `(() => { let e = document.elementFromPoint(${Number(x)}, ${Number(y)});
        for (let i = 0; e && i < 4; i++, e = e.parentElement) {
          const t = (e.getAttribute('aria-label') || e.innerText || e.getAttribute('placeholder') || e.getAttribute('title') || '').trim().replace(/\\s+/g, ' ');
          if (t) return t.slice(0, 60);
        } return ''; })()`,
    });
    return r?.result?.value || "";
  } catch { return ""; }
}

export function hostOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; }
}
