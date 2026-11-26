/*
 * Opening the Mac-side pairing page (/console/pair) in the default browser.
 *
 * Only real entry points call this: main.ts (on server start, per
 * config.openPairPageOnStart) and `npm run pair`. createServer() never opens
 * anything, so tests and fixture servers cannot pop a browser. Setting
 * RESURRECTION_NO_OPEN=1 disables every automatic open.
 *
 * The decision is a pure function; the opener takes an injectable runner.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { writeJsonAtomic, type OpenPairPageMode } from './core/config.js';

/** Within one boot, do not auto-open again this soon (a crash loop under launchd KeepAlive would spam tabs). */
export const REOPEN_COOLDOWN_MS = 10 * 60_000;
/** Two boot-time estimates closer than this are the same boot. */
const SAME_BOOT_TOLERANCE_MS = 2 * 60_000;

export interface LastOpen {
  at: number;
  bootAt: number;
}

export interface OpenDecisionInput {
  mode: OpenPairPageMode;
  pairedDevices: number;
  env: NodeJS.ProcessEnv;
  now: number;
  /** Estimated boot time of this machine (now - uptime). */
  bootAt: number;
  lastOpen?: LastOpen | null;
}

export type OpenDecision = { open: true } | { open: false; reason: 'env' | 'never' | 'paired' | 'recent' };

export function noOpenFromEnv(env: NodeJS.ProcessEnv): boolean {
  const v = String(env.RESURRECTION_NO_OPEN ?? '').trim().toLowerCase();
  return v !== '' && v !== '0' && v !== 'false' && v !== 'no';
}

/** Should the server open the pairing page now that it has started? */
export function decideOpenOnStart(i: OpenDecisionInput): OpenDecision {
  if (noOpenFromEnv(i.env)) return { open: false, reason: 'env' };
  if (i.mode === 'never') return { open: false, reason: 'never' };
  if (i.mode === 'unpaired' && i.pairedDevices > 0) return { open: false, reason: 'paired' };
  const last = i.lastOpen;
  if (last && Math.abs(last.bootAt - i.bootAt) < SAME_BOOT_TOLERANCE_MS && i.now - last.at >= 0 && i.now - last.at < REOPEN_COOLDOWN_MS) {
    return { open: false, reason: 'recent' };
  }
  return { open: true };
}

/** An open pairing page polls every 1.5 s (15 s hidden; Chrome may stretch hidden timers to ~1 min). */
export const CONSOLE_OPEN_WINDOW_MS = 75_000;
/** At most one page open / notification per this long for extension link requests (double clicks, retries). */
export const LINK_REQUEST_COOLDOWN_MS = 30_000;

export interface LinkRequestInput {
  env: NodeJS.ProcessEnv;
  now: number;
  /** server.consoleSeenAt(): when an open pairing page last polled (0 = never). */
  consoleSeenAt: number;
  /** When we last reacted to a link request (0 = never). */
  lastReactedAt: number;
}

export type LinkRequestDecision =
  | { open: boolean; notify: true }
  | { open: false; notify: false; reason: 'env' | 'recent' };

/**
 * The Watch extension asked to be connected: the person has to press "허용" on the
 * pairing page. Open that page unless one is already open, and always notify
 * (a hidden tab would not be seen) — but not again within the cooldown.
 */
export function decideLinkRequest(i: LinkRequestInput): LinkRequestDecision {
  if (noOpenFromEnv(i.env)) return { open: false, notify: false, reason: 'env' };
  if (i.lastReactedAt && i.now - i.lastReactedAt >= 0 && i.now - i.lastReactedAt < LINK_REQUEST_COOLDOWN_MS) return { open: false, notify: false, reason: 'recent' };
  const pageOpen = i.consoleSeenAt > 0 && i.now - i.consoleSeenAt < CONSOLE_OPEN_WINDOW_MS;
  return { open: !pageOpen, notify: true };
}

export interface LinkRequestReactionDeps {
  consoleSeenAt(): number;
  /** One-time URL of the pairing page (server.mintConsoleTicket().url). */
  ticketUrl(): string;
  open(url: string): Promise<boolean>;
  notify(pageOpened: boolean): Promise<unknown>;
  env: NodeJS.ProcessEnv;
  now?: () => number;
  log?: (line: string) => void;
}

/** main.ts's server.onExtensionLinkRequest handler. Never throws; resolves with what it did. */
export function linkRequestReaction(d: LinkRequestReactionDeps): () => Promise<{ opened: boolean; notified: boolean }> {
  let lastReactedAt = 0;
  return async () => {
    const now = (d.now ?? Date.now)();
    const dec = decideLinkRequest({ env: d.env, now, consoleSeenAt: d.consoleSeenAt(), lastReactedAt });
    if (!dec.notify) return { opened: false, notified: false };
    lastReactedAt = now;
    let opened = false;
    try {
      if (dec.open) {
        opened = await d.open(d.ticketUrl());
        d.log?.(opened ? '  Chrome 확장 프로그램이 연결을 요청해 브라우저에 맥 관리 화면을 열었습니다.' : '  Chrome 확장 프로그램이 연결을 요청했습니다. 맥 관리 화면을 열지 못했습니다(npm run pair).');
      }
      await d.notify(opened);
    } catch {
      /* best effort */
    }
    return { opened, notified: true };
  };
}

export function readLastOpen(file: string): LastOpen | null {
  try {
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (raw && typeof raw.at === 'number' && typeof raw.bootAt === 'number') return { at: raw.at, bootAt: raw.bootAt };
  } catch {
    /* unreadable: treat as never opened */
  }
  return null;
}

export function writeLastOpen(file: string, v: LastOpen): void {
  try {
    writeJsonAtomic(file, v, 0o600);
  } catch {
    /* best effort */
  }
}

export type Runner = (cmd: string, args: string[]) => Promise<{ code: number; stderr: string }>;

export const defaultRunner: Runner = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: 10_000 }, (err, _stdout, stderr) => {
      if (!err) return resolve({ code: 0, stderr: String(stderr ?? '') });
      const c = (err as { code?: unknown }).code;
      // Non-zero exit → numeric code; spawn failure (ENOENT…) → string code.
      resolve({ code: typeof c === 'number' ? c : 127, stderr: String(stderr || err.message) });
    });
  });

/** The command that opens a URL in the default browser, or null where we do not know one. */
export function openCommand(url: string, platform: NodeJS.Platform): { cmd: string; args: string[] } | null {
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//.test(url)) return null;
  if (platform === 'darwin') return { cmd: 'open', args: [url] };
  if (platform === 'linux') return { cmd: 'xdg-open', args: [url] };
  return null;
}

/** Open `url` in the default browser. Resolves false (never throws) when it could not. */
export async function openInBrowser(url: string, opts: { platform?: NodeJS.Platform; run?: Runner } = {}): Promise<boolean> {
  const c = openCommand(url, opts.platform ?? process.platform);
  if (!c) return false;
  try {
    const r = await (opts.run ?? defaultRunner)(c.cmd, c.args);
    return r.code === 0;
  } catch {
    return false;
  }
}
