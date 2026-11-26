/*
 * Extension wire protocol (JSON text frames over ws://127.0.0.1:<port>/local/media/ext).
 *
 * extension -> host
 *   {t:'hello', proto, ext:{version, id?}, diag?:1}   diag:1 = a {t:'diag'} frame follows (0.3.2+)
 *   {t:'diag', d:{start, from, closeAt, closeCode, closeWhy, tries, fail, failAt, maxGap,
 *                 defer:{why, n, first, last, want}|null, wantAt, reloadAt}}
 *        why the extension was away and how this run began, sent once right after hello
 *        (sanitizeDiag below lists every field; all optional, unknown values dropped)
 *   {t:'ping'}                                    every ~20 s; keeps the service worker alive
 *   {t:'meta', tab, meta}                         identity, chapters, capability flags (slow)
 *   {t:'tick', tab, s:{pos, playing, rate, volume, muted, ad, ended}}   transport state (fast)
 *   {t:'captions', tab, c:{state, path, lang, auto, translated, on}, lines?:[[s,e,text]]}
 *   {t:'gone', tab}
 *   {t:'result', id, ok, error?}                  reply to a cmd
 * host -> extension
 *   {t:'hello', proto, now}
 *   {t:'pong', now}
 *   {t:'cmd', id, tab, cmd, args}                 cmd: play pause seek rate volume mute captions loop next prev
 *
 * Everything the extension sends is untrusted (it relays what a web page
 * showed it): these functions bound and normalise it.
 */
import { sanitizeLines, type Line } from './captions.js';
import type { Caps, CaptionInfo, CaptionState, Chapter, Meta, Tick } from './engine.js';

/** 2: the socket is authenticated by the core's in-band handshake (media token), not `?secret=`. */
export const PROTO = 2;
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_CHAPTERS = 300;

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

function numOr(v: unknown, d: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

export function sanitizeCaps(raw: unknown): Caps {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const b = (k: string, d: boolean) => (typeof r[k] === 'boolean' ? (r[k] as boolean) : d);
  return {
    seek: b('seek', true),
    rate: b('rate', true),
    volume: b('volume', true),
    captions: b('captions', true),
    chapters: b('chapters', true),
    next: b('next', true),
    prev: b('prev', true),
    loop: b('loop', false),
  };
}

export function sanitizeMeta(raw: unknown): Meta | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const chapters: Chapter[] = [];
  if (Array.isArray(r.chapters)) {
    for (const c of r.chapters) {
      if (chapters.length >= MAX_CHAPTERS) break;
      if (!c || typeof c !== 'object') continue;
      const t = Number((c as Record<string, unknown>).t);
      const title = str((c as Record<string, unknown>).title, 120).trim();
      if (Number.isFinite(t) && t >= 0 && title) chapters.push({ t: Math.round(t * 100) / 100, title });
    }
    chapters.sort((a, b) => a.t - b.t);
  }
  const dur = Number(r.duration);
  const videoId = typeof r.videoId === 'string' && /^[\w-]{3,32}$/.test(r.videoId) ? r.videoId : null;
  return {
    videoId,
    url: str(r.url, 500),
    title: str(r.title, 300),
    channel: str(r.channel, 120),
    duration: Number.isFinite(dur) && dur > 0 ? dur : null,
    live: r.live === true,
    chapters,
    chaptersFrom: typeof r.chaptersFrom === 'string' ? str(r.chaptersFrom, 24) : null,
    can: sanitizeCaps(r.can),
  };
}

export function sanitizeTick(raw: unknown): Tick | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const pos = Number(r.pos);
  if (!Number.isFinite(pos) || pos < 0) return null;
  return {
    pos,
    playing: r.playing === true,
    rate: Math.min(Math.max(numOr(r.rate, 1), 0.1), 16),
    volume: Math.min(Math.max(numOr(r.volume, 1), 0), 1),
    muted: r.muted === true,
    ad: r.ad === true,
    ended: r.ended === true,
    loop: typeof r.loop === 'boolean' ? r.loop : undefined,
  };
}

const STATES = new Set<CaptionState>(['idle', 'loading', 'ok', 'off', 'none', 'failed']);

export function sanitizeCaption(raw: unknown): CaptionInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const state = typeof r.state === 'string' && STATES.has(r.state as CaptionState) ? (r.state as CaptionState) : 'idle';
  return {
    state,
    path: typeof r.path === 'string' ? str(r.path, 24) : null,
    lang: typeof r.lang === 'string' ? str(r.lang, 16) : null,
    auto: r.auto === true,
    translated: r.translated === true,
    on: r.on === true,
  };
}

export function sanitizeCaptionLines(raw: unknown): Line[] {
  return sanitizeLines(raw);
}

// ---------------------------------------------------------------- diag (0.3.2+)

/** How this run of the extension's service worker began. */
export const DIAG_STARTS = ['wake', 'browser', 'install', 'update', 'self-reload', 'chrome-update', 'running'] as const;
/** Why the previous connection ended, as the extension saw it ('peer' = the other side closed or it dropped: see closeCode). */
export const DIAG_CLOSES = ['peer', 'no-heartbeat', 'handshake-timeout', 'connect-timeout', 'bad-proof', 'reconfigure', 'worker-ended'] as const;
/** The kind of the last failed attempt since then. */
export const DIAG_FAILS = ['refused', 'dropped', 'handshake-timeout', 'connect-timeout', 'impostor', 'want', 'unauthorized'] as const;
/** Why the extension did not reload itself although the server asked for another version (extension/lib/reload.js). */
export const DIAG_DEFERS = ['server-old', 'wait', 'limit', 'disk-incomplete', 'disk-mismatch', 'disk-broken', 'other-folder'] as const;

export interface ExtDiag {
  start: (typeof DIAG_STARTS)[number] | '';
  /** The version that ran before ('update', 'self-reload'). */
  from: string;
  closeAt: number;
  closeCode: number;
  closeWhy: (typeof DIAG_CLOSES)[number] | '';
  /** Failed attempts after that close. */
  tries: number;
  fail: (typeof DIAG_FAILS)[number] | '';
  failAt: number;
  /** Longest pause between two attempts (a sleeping service worker shows here). */
  maxGap: number;
  defer: { why: (typeof DIAG_DEFERS)[number]; n: number; first: number; last: number; want: string } | null;
  /** When the previous run first heard the server ask for another version, and when it reloaded. */
  wantAt: number;
  reloadAt: number;
}

const DIAG_PAST_MS = 30 * 24 * 3600_000;
const DIAG_VERSION_RE = /^\d{1,5}(\.\d{1,5}){0,3}$/;

/**
 * Bound an untrusted diag frame: enums from fixed lists, times within the last 30 days
 * (else 0), counts as small integers, versions in Chrome's format. Never null for an object.
 */
export function sanitizeDiag(raw: unknown, now: number = Date.now()): ExtDiag | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const pick = <T extends string>(v: unknown, list: readonly T[]): T | '' => (typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : '');
  const time = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > now - DIAG_PAST_MS && v < now + 60_000 ? Math.round(v) : 0);
  const count = (v: unknown, max: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), max) : 0);
  const version = (v: unknown) => (typeof v === 'string' && DIAG_VERSION_RE.test(v) ? v : '');
  let defer: ExtDiag['defer'] = null;
  if (r.defer && typeof r.defer === 'object') {
    const d = r.defer as Record<string, unknown>;
    const why = pick(d.why, DIAG_DEFERS);
    if (why) defer = { why, n: count(d.n, 1_000_000), first: time(d.first), last: time(d.last), want: version(d.want) };
  }
  return {
    start: pick(r.start, DIAG_STARTS),
    from: version(r.from),
    closeAt: time(r.closeAt),
    closeCode: count(r.closeCode, 4999),
    closeWhy: pick(r.closeWhy, DIAG_CLOSES),
    tries: count(r.tries, 1_000_000),
    fail: pick(r.fail, DIAG_FAILS),
    failAt: time(r.failAt),
    maxGap: count(r.maxGap, DIAG_PAST_MS),
    defer,
    wantAt: time(r.wantAt),
    reloadAt: time(r.reloadAt),
  };
}
