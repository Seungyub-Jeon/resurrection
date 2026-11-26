/*
 * Start-up helpers for main.ts, kept free of process-wide side effects so they
 * are testable: the start banner's address choice, launchd log trimming and
 * the "port already in use" retry policy.
 */
import { closeSync, openSync, readSync, statSync, writeFileSync } from 'node:fs';
import type { LanAddress } from './doctor-logic.js';

// ------------------------------------------------------------------ banner

export interface BannerAddresses {
  /** The one URL to open on the tablet (doctor ranking), or null when there is no LAN address. */
  primary: string | null;
  /** Fallbacks, best first ("안 되면"). Never link-local (169.254.x.x). */
  others: Array<{ url: string; iface: string }>;
}

/** Pick the tablet URL(s) to print: ranked LAN addresses (doctor order), link-local left out. */
export function bannerAddresses(ranked: LanAddress[], host: string, port: number): BannerAddresses {
  if (host !== '0.0.0.0' && host !== '::' && host !== '') {
    return { primary: `http://${host.includes(':') ? `[${host}]` : host}:${port}/`, others: [] };
  }
  const usable = ranked.filter((a) => a.kind !== 'link-local');
  if (!usable.length) return { primary: null, others: [] };
  const [first, ...rest] = usable;
  return { primary: `http://${first!.address}:${port}/`, others: rest.map((a) => ({ url: `http://${a.address}:${port}/`, iface: a.iface })) };
}

// ------------------------------------------------------------------ logs

export const LOG_TRIM_AT = 5 * 1024 * 1024;
export const LOG_KEEP = 1024 * 1024;

/**
 * If `file` is larger than `maxBytes`, keep only its last `keepBytes` (from the
 * next line start) in place. Returns the bytes removed (0 when untouched).
 * Rewrites the same inode, so a writer holding it open in append mode
 * (launchd's StandardOutPath) keeps writing at the new end.
 */
export function trimLogFile(file: string, maxBytes = LOG_TRIM_AT, keepBytes = LOG_KEEP): number {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return 0;
  }
  if (size <= maxBytes) return 0;
  const fd = openSync(file, 'r');
  let tail: Buffer;
  try {
    const len = Math.min(keepBytes, size);
    tail = Buffer.alloc(len);
    readSync(fd, tail, 0, len, size - len);
  } finally {
    closeSync(fd);
  }
  const nl = tail.indexOf(0x0a);
  if (nl >= 0 && nl < tail.length - 1) tail = tail.subarray(nl + 1);
  const note = Buffer.from(`--- (로그가 커서 앞부분 ${Math.round((size - tail.length) / 1024)}KB를 지웠습니다: ${new Date().toISOString()}) ---\n`);
  writeFileSync(file, Buffer.concat([note, tail]));
  return size - tail.length;
}

// ------------------------------------------------------------------ port in use

/** Waits between attempts while the port is taken (launchd mode). */
export const RETRY_DELAYS_S = [5, 10, 20, 40, 60];
/** Give up (exit; launchd restarts us later) after this long. */
export const RETRY_GIVE_UP_MS = 30 * 60_000;

export interface RetryDeps {
  start: () => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Called once, on the first EADDRINUSE. */
  onBusy: () => void;
  /** Called when the port finally became free (only after onBusy). */
  onRecovered: (attempts: number) => void;
}

/**
 * Start; on EADDRINUSE wait progressively longer and try again, up to
 * RETRY_GIVE_UP_MS. Other errors, and the final EADDRINUSE, are rethrown.
 */
export async function startWithRetry(d: RetryDeps, delaysS = RETRY_DELAYS_S, giveUpMs = RETRY_GIVE_UP_MS): Promise<void> {
  const t0 = d.now();
  let attempt = 0;
  for (;;) {
    try {
      await d.start();
      if (attempt > 0) d.onRecovered(attempt);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
      if (attempt === 0) d.onBusy();
      const wait = delaysS[Math.min(attempt, delaysS.length - 1)]! * 1000;
      if (d.now() - t0 + wait > giveUpMs) throw err;
      attempt++;
      await d.sleep(wait);
    }
  }
}
