// Live Browser card (andy#2576). After each page load, click, scroll or typing step, send the thread's Browser card
// one plain step line, plus a small JPEG frame at most every FRAME_GAP_MS. The bridge keeps one card per session
// (BU_NAME) and edits it at most every 3s. On only when DISCORD_THREAD_ID is set; BU_CARD=0 turns it off outside a
// detached job, BU_CARD=private everywhere.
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

/**
 * BU_CARD=0 turns the card off, except inside a detached job (ANDY_DETACHED_JOB set): its job card is the only place
 * Alex sees the browser, and helpers copy BU_CARD=0 from older runs pasted into their brief (Kit zap jobs, Wed Dec 30
 * and Thu Dec 31, ran frameless). BU_CARD=private turns it off everywhere, for a page that must stay out of the thread.
 */
function cardWanted(env: Record<string, string | undefined>): boolean {
  if (!env.DISCORD_THREAD_ID || env.BU_CARD === "private") return false;
  return env.BU_CARD !== "0" || !!env.ANDY_DETACHED_JOB;
}

export const cardOn = () => cardWanted(process.env);

// A drawn pointer and click ring for the frame: CDP clicks move no real cursor, and screenshots never show one.
const CURSOR_ID = "__bh_card_cursor";
// Built with createElementNS, never innerHTML: Trusted Types pages (Google, GitHub) block innerHTML.
const cursorJs = (x: number, y: number) => `(() => { const n = 'http://www.w3.org/2000/svg';
  // Twice the old size, so it reads on a phone. Near the bottom or right edge the pointer flips so it stays in frame.
  const fy = ${y} > innerHeight - 110 ? -1 : 1, fx = ${x} > innerWidth - 90 ? -1 : 1;
  // The page's CSS must not reach the cursor: example.com's 'svg { margin: -2.75em auto 0 }' moved the ring 44px up
  // (Thu Dec 31). A host div with all:initial holds the SVG inside a shadow root, where page selectors never match.
  const host = document.createElement('div'); host.id = '${CURSOR_ID}';
  host.style.cssText = 'all:initial;position:fixed;left:${x - 120}px;top:${y - 120}px;width:240px;height:240px;margin:0;z-index:2147483647;pointer-events:none;overflow:visible';
  const s = document.createElementNS(n, 'svg');
  s.setAttribute('width', '240'); s.setAttribute('height', '240'); s.setAttribute('viewBox', '-60 -60 120 120');
  s.style.cssText = 'display:block;margin:0;overflow:visible';
  host.attachShadow({ mode: 'open' }).appendChild(s);
  const g = s;   // the 240px box over a 120-unit viewBox draws everything at 2x
  const add = (tag, attrs, parent) => { const e = document.createElementNS(n, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); parent.appendChild(e); return e; };
  add('circle', { cx: 0, cy: 0, r: 15, fill: 'rgba(240,178,50,.32)', stroke: '#f0b232', 'stroke-width': 2.5 }, g);
  const arrow = add('g', { transform: 'scale(' + fx + ',' + fy + ')' }, g);
  add('path', { d: 'M0 0 L0 26 L7 19 L12 31 L17 29 L12 17 L22 17 Z', fill: '#111', stroke: '#fff', 'stroke-width': 2.2, 'stroke-linejoin': 'round' }, arrow);
  document.documentElement.appendChild(host); })()`;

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

// Stop on the live page (andy#2581): the bridge answers the next frame with stop: true, and the step that sent it throws
export const STOP_MESSAGE = "Alex pressed Stop on the live browser page. Stop this browser task now and ask him before doing any more browser work.";
let stopRequested = false;

// Faster Stop (andy#2582): the run asks the bridge once a second, so a Stop lands mid-wait too. On a stop it
// closes a tab new_tab was still opening (the caller never got its ID) and ends the process at once.
let openingTab: string | null = null;
export const setOpeningTab = (tid: string | null) => { openingTab = tid; };

export function startStopWatch(closeTab: (tid: string) => Promise<void>): void {
  if (!cardOn()) return;
  const q = new URLSearchParams({ threadId: process.env.DISCORD_THREAD_ID!, key: NAME });
  let asking = false;
  const timer = setInterval(async () => {
    if (asking) return;
    asking = true;
    try {
      const r = await fetch(`${BRIDGE}/stop?${q}`, { signal: AbortSignal.timeout(900) });
      if (!(((await r.json().catch(() => ({}))) as any)?.stop)) return;
      clearInterval(timer);
      if (openingTab) await closeTab(openingTab).catch(() => {});
      console.error(`Error: ${STOP_MESSAGE}`);
      process.exit(1);
    } catch {} finally { asking = false; }
  }, 1000);
  (timer as any).unref?.();
}

let stepSeq = 0, stepId = "";
const RUN_ID = `${process.pid.toString(36)}${Date.now().toString(36)}`;   // unique across the run's separate processes

async function post(body: Record<string, unknown>) {
  try {
    const r = await fetch(BRIDGE, {
      method: "POST", headers: { "Content-Type": "application/json" },
      // Inside a detached job the frames feed the job's own card instead of a second Browser card (andy#2576)
      body: JSON.stringify({ threadId: process.env.DISCORD_THREAD_ID, key: NAME, ...(process.env.ANDY_DETACHED_JOB ? { jobId: process.env.ANDY_DETACHED_JOB } : {}), ...body }),
      signal: AbortSignal.timeout(3000),
    });
    if (((await r.json().catch(() => ({}))) as any)?.stop) stopRequested = true;
  } catch {}
}

/** Send one step. shot: "auto" = a frame if FRAME_GAP_MS has passed, "force" = always, "none" = text only
 *  (right after a navigate the page is still the old one). Card failures never throw: the card must not break
 *  browser work. The one throw is Alex's Stop from the live page, which is meant to end the run. */
export async function report(step: string, shot: "auto" | "force" | "none" = "auto", extra: Record<string, unknown> = {}, cursor?: { x: number; y: number }, scrollFrom?: number) {
  if (!cardOn() || busy) return;
  busy = true;
  try {
    // Each browser action gets its own ID, so the card counts it even when its words repeat: four pages on one
    // site all read "Opening iana.org" and the count sat at 2 (Wed Dec 30). A re-send of the same step keeps its ID.
    const { again, ...rest } = extra;
    if (!again || !stepId) stepId = `${RUN_ID}-${++stepSeq}`;
    lastStep = step;
    const tab = await current_tab().catch(() => ({ targetId: null, url: "" }));
    const gap = cursor || scrollFrom !== undefined ? CLICK_GAP_MS : FRAME_GAP_MS;   // clicks and scrolls are the steps worth seeing
    const want = shot === "force" || (shot === "auto" && Date.now() - lastFrameAt >= gap);
    const image = want ? await frame(cursor).catch(() => undefined) : undefined;
    if (image) { lastFrameAt = Date.now(); dirty = false; } else dirty = true;
    const glide = image && scrollFrom !== undefined ? await glideShot(scrollFrom).catch(() => undefined) : undefined;
    // A click frame holds the card for one edit, so a page load right after can't replace it unseen
    const hold = image && cursor ? { hold: true } : {};
    await post({ step, stepId, url: tab.url || undefined, targetId: tab.targetId || undefined, image, ...(glide ? { scroll: glide } : {}), ...hold, ...rest });
  } catch {} finally { busy = false; }
  if (stopRequested) throw new Error(STOP_MESSAGE);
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

/** The page changed after the last frame (a click fires after its frame), so the end-of-run flush sends a fresh one. */
export function frame_stale() { if (cardOn()) dirty = true; }

/** End of a harness run: if the last step went out without a frame, send one now so the card shows where it stopped. */
export async function flush_card() {
  if (cardOn() && dirty && lastStep) await report(lastStep, "force", { again: true });
}

/** Your own words for what the browser is doing now. */
export async function say(step: string) { await report(step, "force"); }

/** Settle the card with a final frame and a one-line result. */
export async function done(result: string) {
  await report(lastStep || "Done", "force", { final: true, result, again: true });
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
