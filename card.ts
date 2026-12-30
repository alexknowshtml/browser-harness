// Live Browser card (andy#2576). After each page load, click, scroll or typing step, send the thread's Browser card
// one plain step line, plus a small JPEG frame at most every FRAME_GAP_MS. The bridge keeps one card per session
// (BU_NAME) and edits it at most every 3s. On only when DISCORD_THREAD_ID is set; BU_CARD=0 turns it off.
//
//   say("Scrolling to the main video")   your own words for the step (also sends a fresh frame)
//   done("Capacity changed from 40 to 60") settle the card: final frame + one-line result
import { cdp, current_tab, page_info, NAME } from "./helpers";

const BRIDGE = process.env.BU_CARD_URL || "http://localhost:2643/browser-card";
const FRAME_GAP_MS = 2500;
const CLICK_GAP_MS = 1000;
const GLIDE_MAX_SCREENS = 1.5;
const FRAME_WIDTH = 960;

let lastFrameAt = 0;
let dirty = false;      // a step went out without a frame
let lastStep = "";
let busy = false;       // never report from inside a report (page_info/js calls back into helpers)

export const cardOn = () => !!process.env.DISCORD_THREAD_ID && process.env.BU_CARD !== "0";

// A drawn pointer and click ring for the frame: CDP clicks move no real cursor, and screenshots never show one.
const CURSOR_ID = "__bh_card_cursor";
// Built with createElementNS, never innerHTML: Trusted Types pages (Google, GitHub) block innerHTML.
const cursorJs = (x: number, y: number) => `(() => { const n = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(n, 'svg'); s.id = '${CURSOR_ID}';
  s.setAttribute('width', '60'); s.setAttribute('height', '60'); s.setAttribute('viewBox', '0 0 60 60');
  s.style.cssText = 'position:fixed;left:${x - 18}px;top:${y - 18}px;z-index:2147483647;pointer-events:none';
  const add = (tag, attrs) => { const e = document.createElementNS(n, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); s.appendChild(e); };
  add('circle', { cx: 18, cy: 18, r: 15, fill: 'rgba(240,178,50,.28)', stroke: '#f0b232', 'stroke-width': 2.5 });
  add('path', { d: 'M18 18 L18 44 L25 37 L30 49 L35 47 L30 35 L40 35 Z', fill: '#111', stroke: '#fff', 'stroke-width': 2.2, 'stroke-linejoin': 'round' });
  document.documentElement.appendChild(s); })()`;

async function frame(cursor?: { x: number; y: number }): Promise<string | undefined> {
  const info = await page_info();
  if (info?.dialog) return undefined;
  if (cursor) await cdp("Runtime.evaluate", { expression: cursorJs(Number(cursor.x), Number(cursor.y)) }).catch(() => {});
  try { return await shot(info); } finally {
    if (cursor) await cdp("Runtime.evaluate", { expression: `document.getElementById('${CURSOR_ID}')?.remove()` }).catch(() => {});
  }
}

async function shot(info: any): Promise<string> {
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
export async function report(step: string, shot: "auto" | "force" | "none" = "auto", extra: Record<string, unknown> = {}, cursor?: { x: number; y: number }, scrollFrom?: number) {
  if (!cardOn() || busy) return;
  busy = true;
  try {
    lastStep = step;
    const tab = await current_tab().catch(() => ({ targetId: null, url: "" }));
    const gap = cursor || scrollFrom !== undefined ? CLICK_GAP_MS : FRAME_GAP_MS;   // clicks and scrolls are the steps worth seeing
    const want = shot === "force" || (shot === "auto" && Date.now() - lastFrameAt >= gap);
    const image = want ? await frame(cursor).catch(() => undefined) : undefined;
    if (image) { lastFrameAt = Date.now(); dirty = false; } else dirty = true;
    const glide = image && scrollFrom !== undefined ? await glideShot(scrollFrom).catch(() => undefined) : undefined;
    await post({ step, url: tab.url || undefined, targetId: tab.targetId || undefined, image, ...(glide ? { scroll: glide } : {}), ...extra });
  } catch {} finally { busy = false; }
}

/** Window scroll position before a scroll, so the frame after it can glide (null when the card is off). */
export async function scrollPos(): Promise<number | null> {
  if (!cardOn()) return null;
  try { return (await page_info()).sy ?? null; } catch { return null; }
}

/** One capture tall enough to hold the page before and after a scroll. The bridge slides a viewport-sized
 *  window down it (andy#2576 option A). Rows are in the image's own pixels. Long scrolls (over 1.5 screens) and
 *  scrolls inside an inner panel (the window didn't move) return undefined, and the card falls back to the fade. */
async function glideShot(from: number): Promise<{ image: string; from: number; to: number } | undefined> {
  const info = await page_info();
  const to = info.sy, d = to - from;
  if (!d || Math.abs(d) > info.h * GLIDE_MAX_SCREENS) return undefined;
  const top = Math.min(from, to);
  const scale = Math.min(1, FRAME_WIDTH / Math.max(1, info.w));
  const r = await cdp("Page.captureScreenshot", {
    format: "jpeg", quality: 60, captureBeyondViewport: true,
    clip: { x: info.sx, y: top, width: info.w, height: info.h + Math.abs(d), scale },
  });
  return { image: r.data, from: Math.round((from - top) * scale), to: Math.round((to - top) * scale) };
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
          if (t) return t.length > 48 ? t.slice(0, 47).trimEnd() + '…' : t;
        } return ''; })()`,
    });
    return r?.result?.value || "";
  } catch { return ""; }
}

export function hostOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; }
}
