/*
 * Caption line helpers for the host: validation of what the extension sends,
 * lookup by position, and the bounded windows that go to the tablet.
 *
 * A line is [startSec, endSec, text]. Lines are sorted by start.
 */

export type Line = [number, number, string];

export const MAX_LINES = 20_000;
export const MAX_LINE_CHARS = 400;

/** Validate untrusted lines from the extension: drop malformed ones, clamp text, sort, bound. */
export function sanitizeLines(raw: unknown, max = MAX_LINES): Line[] {
  if (!Array.isArray(raw)) return [];
  const out: Line[] = [];
  for (const r of raw) {
    if (out.length >= max) break;
    if (!Array.isArray(r) || r.length < 3) continue;
    const s = Number(r[0]);
    let e = Number(r[1]);
    const t = typeof r[2] === 'string' ? r[2].trim() : '';
    if (!Number.isFinite(s) || s < 0 || !t) continue;
    if (!Number.isFinite(e) || e <= s) e = s + 0.5;
    out.push([Math.round(s * 100) / 100, Math.round(e * 100) / 100, t.length > MAX_LINE_CHARS ? t.slice(0, MAX_LINE_CHARS) : t]);
  }
  let sorted = true;
  for (let i = 1; i < out.length; i++) {
    if (out[i]![0] < out[i - 1]![0]) {
      sorted = false;
      break;
    }
  }
  if (!sorted) out.sort((a, b) => a[0] - b[0]);
  return out;
}

/** Index of the last line that starts at or before `pos` (+ a small tolerance); -1 before the first. */
export function indexAt(lines: Line[], pos: number, tolerance = 0.05): number {
  let lo = 0;
  let hi = lines.length - 1;
  let ans = -1;
  const p = pos + tolerance;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid]![0] <= p) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

export interface Window {
  from: number;
  lines: Line[];
}

/** `before` lines before and `after` lines after (and including) index `idx`, clamped to the list. */
export function windowAround(lines: Line[], idx: number, before: number, after: number): Window {
  const total = lines.length;
  const centre = Math.min(Math.max(idx, 0), Math.max(total - 1, 0));
  const from = Math.max(0, centre - before);
  const to = Math.min(total, from + before + after);
  return { from, lines: lines.slice(from, to) };
}

/** A page for the paging action; `count` is capped so one reply stays small. */
export function page(lines: Line[], from: number, count: number, cap = 200): Window {
  const f = Math.min(Math.max(Math.floor(Number(from) || 0), 0), lines.length);
  const c = Math.min(Math.max(Math.floor(Number(count) || 0), 0), cap);
  return { from: f, lines: lines.slice(f, f + c) };
}

/** Does the window around the current index still have room on the side we are heading to? */
export function needsRecentre(win: { from: number; to: number }, total: number, idx: number, margin: number): boolean {
  if (idx < 0) idx = 0;
  if (idx < win.from || idx >= win.to) return true;
  if (win.from > 0 && idx < win.from + margin) return true;
  if (win.to < total && idx >= win.to - margin) return true;
  return false;
}

/** "1:05" or "1:02:03". */
export function clock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p = (n: number) => (n < 10 ? '0' + n : String(n));
  return h > 0 ? `${h}:${p(m)}:${p(ss)}` : `${m}:${p(ss)}`;
}
