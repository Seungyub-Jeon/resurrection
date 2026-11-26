/*
 * Console zone: the Mac's management page (/console/*), ARCHITECTURE §5.
 *
 * The page is opened from the Mac's own browser, so it cannot send the local
 * secret header. Two ways in:
 *
 *   A. Typed or bookmarked address (no ticket): GET /console or /console/pair is
 *      answered with a fresh session when `directOpenAllowed` holds — loopback
 *      peer, loopback Host with our port (authorizeConsole), method GET,
 *      `Sec-Fetch-Site: none` (address bar, bookmark) or `same-origin` (a link on
 *      our own `/` page), and `Sec-Fetch-Dest: document` (a top-level page, not an
 *      iframe/fetch/img). Browsers set Sec-Fetch-* themselves and pages cannot
 *      forge them, so another website can neither open this page in a frame, nor
 *      navigate a tab to it and have it succeed, nor read it. A browser that sends
 *      no Sec-Fetch-* headers gets the "type localhost:<port>" page instead.
 *      Residual risk: a program on this Mac can forge the headers, but such a
 *      program can also read the local secret in the home folder (same trust
 *      boundary as the local zone).
 *   B. Ticket (`npm run pair`, main.ts at start):
 *
 *   1. Someone who already holds the local secret (the CLI via POST
 *      /local/core/console-ticket, or main.ts in-process) mints a one-time,
 *      short-lived TICKET and opens  http://127.0.0.1:<port>/console/pair?t=<ticket>.
 *   2. GET /console/pair?t=… consumes the ticket and answers 302 → /console/pair
 *      with a SESSION cookie (`rz_console`, HttpOnly, SameSite=Strict,
 *      Path=/console). The ticket is useless afterwards (history/log leaks are harmless).
 *   3. The page polls GET /console/api/state with that cookie plus the
 *      `X-Resurrection-Console: 1` header, and POSTs its actions to /console/api/*
 *      (new pairing code, revoke a device, approve/deny an extension link request,
 *      copy an extension connection code, revoke extension tokens).
 *      State never mints a pairing code; the page asks for one, and may do so on
 *      its own (`?auto=1`) only within CONSOLE_AUTO_CODE_MS of opening or of the
 *      last click. Sessions idle out after CONSOLE_SESSION_IDLE_MS and end at
 *      CONSOLE_SESSION_MAX_MS regardless of polling.
 *
 * Every /console request must also pass `authorizeConsole`:
 *   - the peer is loopback (another device on the Wi-Fi never gets a code),
 *   - the Host header is 127.0.0.1 / localhost / [::1] with the server's port
 *     (defeats DNS rebinding: a rebound evil.example still sends Host: evil.example),
 *   - Origin, when present, is exactly the page's own origin, and
 *     Sec-Fetch-Site, when present, is `same-origin` or `none` (no cross-site or
 *     other-port "same-site" requests).
 * The API additionally requires the custom header, which a cross-origin page
 * cannot add without a CORS preflight this server never approves.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isLoopback, parseCookies } from './auth.js';

export const CONSOLE_COOKIE = 'rz_console';
export const CONSOLE_HEADER = 'x-resurrection-console';
export const CONSOLE_PREFIX = '/console';
export const CONSOLE_PAIR_PATH = '/console/pair';

/** Ticket lifetime: long enough for a browser to launch at login, short enough to be useless later. */
export const CONSOLE_TICKET_TTL_MS = 3 * 60_000;
/** Sessions slide: each authorised request extends them by this much (the page polls while open). */
export const CONSOLE_SESSION_IDLE_MS = 20 * 60_000;
/** ...but never past this age: a tab left open does not keep a session forever. */
export const CONSOLE_SESSION_MAX_MS = 8 * 3600_000;
/**
 * The page may replace a used or expired pairing code by itself only this long
 * after it was opened or after the person last pressed "새 코드 받기". Past that
 * the pairing window stays closed until someone asks again.
 */
export const CONSOLE_AUTO_CODE_MS = 10 * 60_000;
const MAX_TICKETS = 32;
const MAX_SESSIONS = 32;

function hash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

interface ConsoleSession {
  /** Idle expiry (slides). */
  idleAt: number;
  /** Hard expiry (fixed at creation). */
  maxAt: number;
  /** Automatic code replacement is allowed until then. */
  autoUntil: number;
}

/** One-time tickets and the sessions they turn into. Both are memory-only (lost on restart, by design). */
export class ConsoleAuth {
  private tickets = new Map<string, number>();
  private sessions = new Map<string, ConsoleSession>();
  constructor(
    private now: () => number = () => Date.now(),
    private ticketTtlMs = CONSOLE_TICKET_TTL_MS,
    private sessionIdleMs = CONSOLE_SESSION_IDLE_MS,
    private sessionMaxMs = CONSOLE_SESSION_MAX_MS,
    private autoCodeMs = CONSOLE_AUTO_CODE_MS,
  ) {}

  mintTicket(): { ticket: string; expiresAt: number } {
    this.prune();
    const ticket = newToken();
    const expiresAt = this.now() + this.ticketTtlMs;
    this.tickets.set(hash(ticket), expiresAt);
    while (this.tickets.size > MAX_TICKETS) this.tickets.delete(this.tickets.keys().next().value!);
    return { ticket, expiresAt };
  }

  /** Consume a ticket (one use). Returns a new session token, or null. */
  redeemTicket(ticket: string | null | undefined): string | null {
    if (!ticket || typeof ticket !== 'string' || ticket.length > 100) return null;
    const h = hash(ticket);
    const exp = this.tickets.get(h);
    if (exp === undefined) return null;
    this.tickets.delete(h);
    if (exp <= this.now()) return null;
    return this.openSession();
  }

  /** A new session without a ticket (caller already checked `directOpenAllowed`). */
  openSession(): string {
    this.prune();
    const session = newToken();
    const t = this.now();
    this.sessions.set(hash(session), { idleAt: t + this.sessionIdleMs, maxAt: t + this.sessionMaxMs, autoUntil: t + this.autoCodeMs });
    while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
    return session;
  }

  /** True when the session token is known and fresh; slides its idle expiry (never past the hard cap). */
  verifySession(token: string | null | undefined): boolean {
    return this.session(token, true) !== null;
  }

  /** May this session replace the pairing code without a click? (see CONSOLE_AUTO_CODE_MS) */
  autoCodeAllowed(token: string | null | undefined): boolean {
    const s = this.session(token, false);
    return !!s && s.autoUntil > this.now();
  }

  /** The person asked for a code: reopen the automatic window from now. */
  renewAutoCode(token: string | null | undefined): void {
    const s = this.session(token, false);
    if (s) s.autoUntil = this.now() + this.autoCodeMs;
  }

  /** When automatic code replacement stops for this session (0 if unknown). */
  autoCodeUntil(token: string | null | undefined): number {
    return this.session(token, false)?.autoUntil ?? 0;
  }

  private session(token: string | null | undefined, slide: boolean): ConsoleSession | null {
    if (!token || typeof token !== 'string' || token.length > 100) return null;
    const h = hash(token);
    const s = this.sessions.get(h);
    if (!s) return null;
    const t = this.now();
    if (s.idleAt <= t || s.maxAt <= t) {
      this.sessions.delete(h);
      return null;
    }
    if (slide) s.idleAt = Math.min(t + this.sessionIdleMs, s.maxAt);
    return s;
  }

  private prune(): void {
    const t = this.now();
    for (const [k, e] of this.tickets) if (e <= t) this.tickets.delete(k);
    for (const [k, s] of this.sessions) if (s.idleAt <= t || s.maxAt <= t) this.sessions.delete(k);
  }
}

/** Host header values the console accepts for a server on `port`. */
export function consoleHostAllowed(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const h = host.toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === `[::1]:${port}`;
}

/** The URL the CLI / main.ts opens for a ticket. */
export function consoleTicketUrl(port: number, ticket: string): string {
  return `http://127.0.0.1:${port}${CONSOLE_PAIR_PATH}?t=${encodeURIComponent(ticket)}`;
}

export type ConsoleCheck = { ok: true } | { ok: false; status: number; reason: string };

/** Transport-level guard for every /console request (see the file header). */
export function authorizeConsole(req: IncomingMessage, port: number): ConsoleCheck {
  if (!isLoopback(req.socket.remoteAddress)) return { ok: false, status: 403, reason: 'loopback only' };
  const host = req.headers.host;
  if (!consoleHostAllowed(host, port)) return { ok: false, status: 403, reason: 'bad host' };
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://${host}`) return { ok: false, status: 403, reason: 'origin not allowed' };
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return { ok: false, status: 403, reason: 'cross-site request' };
  return { ok: true };
}

/** Header value as one string (first of repeated headers), or undefined. */
function one(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * May this request open the page without a ticket? (file header, way A). Call it
 * only after `authorizeConsole` passed: this adds the method and fetch-metadata rules.
 */
export function directOpenAllowed(req: IncomingMessage): boolean {
  if (req.method !== 'GET') return false;
  if (!isLoopback(req.socket.remoteAddress)) return false;
  const site = one(req.headers['sec-fetch-site']);
  if (site !== 'none' && site !== 'same-origin') return false;
  if (one(req.headers['sec-fetch-dest']) !== 'document') return false;
  // A top-level navigation never carries an Origin for GET; when one is present it must be ours.
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://${req.headers.host}`) return false;
  return true;
}

export function consoleSessionFrom(req: IncomingMessage): string | undefined {
  return parseCookies(req.headers.cookie)[CONSOLE_COOKIE];
}

export function consoleSessionCookie(token: string): string {
  return `${CONSOLE_COOKIE}=${token}; Path=${CONSOLE_PREFIX}; HttpOnly; SameSite=Strict`;
}

// ------------------------------------------------------------------ page state

export interface ConsoleAddress {
  /** Base URL the tablet opens, e.g. http://192.168.0.10:8787/ */
  url: string;
  /** One-tap pairing URL for this address (what the QR encodes for the primary). */
  pairUrl: string;
  address: string;
  iface: string;
  kind: string;
}

export interface ConsoleDevice {
  id: string;
  name: string;
  connected: boolean;
  createdAt: number;
  lastSeen: number;
  /** 1-based position in pairing order (tells apart devices with the same name). */
  n: number;
}

/** How far the Chrome extension got; the same object the tablet gets as `media.ext`. */
export interface ExtensionStatus {
  state: 'none' | 'stale' | 'pending' | 'connected';
  /** Version of the older build that knocked (or that reported itself out of date). */
  staleVersion?: string;
  /** Version in this repository's extension/manifest.json ('' if unreadable). */
  wantVersion: string;
  /** The 4-digit number of the newest link request waiting for [허용]. */
  pendingCode?: string;
  /** The port the server listens on (the tablet shows "localhost:<port>"). */
  port: number;
  /** Version a connected extension announced. */
  version?: string;
  /** state 'connected': YouTube video tabs the extension could not get into (0.3.4+); reloading that tab helps. */
  unreached?: number;
  /** state 'none': the last connection that closed since the server started. */
  last?: LastExtensionLink;
}

/** A closed extension connection, for "when was it last here and why did it go" (doctor, status). */
export interface LastExtensionLink {
  /** Version it announced ('' if it never said). */
  version: string;
  openedAt: number;
  closedAt: number;
  /** WebSocket close code (0 when unknown). */
  code: number;
  /** Why it closed, in plain Korean. */
  why: string;
}

/** The Chrome extension card on the console page. */
export interface ConsoleExtension extends ExtensionStatus {
  /** False when the media module is not running (nothing to connect to). */
  available: boolean;
  port: number;
  /** When an older build last knocked (epoch ms, 0 if not in the last 10 minutes). */
  staleAt: number;
  /** Absolute path of the `extension/` folder to load in chrome://extensions, or null if not found. */
  folder: string | null;
  /** Open, authenticated extension connections right now. */
  connections: number;
  tokens: Array<{ id: string; label: string; createdAt: number; lastUsed: number; connected: boolean }>;
  requests: Array<{ ref: string; code: string; label: string; fromExtension: boolean; expiresAt: number }>;
}

export interface ConsoleState {
  ok: true;
  /** Null when no code is active: the page asks for one (automatically only while allowed). */
  code: string | null;
  expiresAt: number;
  serverNow: number;
  /** Until when this page may replace the code by itself (CONSOLE_AUTO_CODE_MS). */
  autoCodeUntil: number;
  primary: ConsoleAddress;
  others: ConsoleAddress[];
  /** True when no LAN address was found and the primary is only the loopback fallback. */
  noLan: boolean;
  /** QR for the primary pairing URL; empty when there is no code. */
  qrSvg: string;
  devices: ConsoleDevice[];
  ext: ConsoleExtension;
}
