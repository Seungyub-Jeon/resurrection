/*
 * HTTP + upgrade routing with the access zones (ARCHITECTURE §5).
 *
 *   public  /pair, /unsupported, /favicon.ico, /manifest.webmanifest, icons   no auth; pairing attempts rate-limited
 *   tablet  /, /assets/*, /api/*, /ws               device token (cookie only)
 *   local   /local/<id>/*                           loopback peer AND a request signed with the local secret
 *                                                   (X-RZ-Auth-* headers, verified by local-proof.ts; never the secret in clear)
 *   media   /local/media/*                          loopback peer AND (signed request OR media token);
 *                                                   the extension socket authenticates in-band (below)
 *   console /console/*                              loopback peer, loopback Host, same-origin, then a session cookie from
 *                                                   a ticket or from a typed address (Sec-Fetch-* rules, console.ts)
 *
 * Module routes in the tablet zone live under /api/m/<id>/* (ctx.tablet.http, tablet.ts).
 *
 * Host: tablet and public requests (and the /ws upgrade) must name this Mac —
 * one of its interface addresses, localhost / 127.0.0.1 / [::1], its host name
 * (and <name>.local), or a name in config.allowedHosts — with the server port.
 * A DNS-rebinding page sends its own name in Host and is refused before the
 * Origin check (which compares against that Host).
 *
 * Any request carrying an Origin header must match an allowed origin:
 * tablet/public zones accept the server's own origin plus config.allowedOrigins;
 * the local zone accepts only config.allowedOrigins; media paths also accept the
 * pinned Watch extension origin.
 *
 * The media token (MediaTokens, auth.ts) opens /local/media/* and nothing else.
 * The extension's WebSocket (/local/media/ext) carries no credential in the URL;
 * after the upgrade the core runs this handshake before the module sees the socket:
 *
 *   ext → {"t":"auth","v":1,"id":"<token id>","nonce":"<base64url, ≥16 bytes>"}
 *   srv → {"t":"proof","v":1,"proof":"<mediaServerProof(sha256(token), nonce)>"}
 *         (the extension checks the proof and sends the token only if it matches,
 *          so a stranger holding the port while the server is down learns nothing)
 *   ext → {"t":"token","token":"<id>.<secret>"}
 *   srv → {"t":"ready","v":1}        then the module's own frames ("hello", …)
 *
 * Failures close the socket: 4400 malformed or out of order, 4401 unknown or wrong
 * token, 4408 no handshake within 5 s, 4426 an `auth` frame with a handshake version
 * we do not speak (reason `want=<repository extension version>`). Revoking a token
 * closes its sockets with 4403.
 *
 * Older builds (0.1.x) open `/local/media/ext?secret=...` and start with
 * `{"t":"hello","ext":{"version":...}}`. That still fails (4400), but the attempt is
 * reported through `media.onLegacyAttempt(version)` so the console page, the tablet
 * and the log can say "reload the extension". The secret in that URL is never logged.
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { hostname as osHostname, networkInterfaces } from 'node:os';
import type { Duplex } from 'node:stream';
import type { WebSocket, WebSocketServer } from 'ws';
import { DEVICE_COOKIE, PATH_ALIVE, PATH_POLL, PATH_SEND, PATH_WS } from '../../shared/protocol.js';
import type { Assets } from './assets.js';
import {
  browserLabel,
  isLoopback,
  mediaServerProof,
  parseCookies,
  WATCH_EXTENSION_ORIGIN,
  type DeviceRecord,
  type DeviceRegistry,
  type LinkRequests,
  type MediaTokenRecord,
  type MediaTokens,
  type PairingCodes,
  type RateLimiter,
} from './auth.js';
import {
  authorizeConsole,
  CONSOLE_HEADER,
  CONSOLE_PAIR_PATH,
  CONSOLE_PREFIX,
  consoleHostAllowed,
  consoleSessionCookie,
  directOpenAllowed,
  consoleSessionFrom,
  type ConsoleAuth,
  type ConsoleState,
} from './console.js';
import { consoleCsp, consoleDeniedPage, consolePairPage } from './console-page.js';
import type { Hub, Timing } from './hub.js';
import { HttpError, makeInfo, readJson, sendJson, type LocalRoutes } from './local.js';
import { isLocalVerified } from './local-proof.js';
import { logSafe } from './log.js';
import type { PollSessions } from './longpoll.js';
import { makeTabletInfo, type TabletRoutes } from './tablet.js';
import { cleanVersion } from './extension-info.js';
import { indexPage, manifestJson, notFoundPage, notPairedPage, pairErrorMessage, pairPage, rateLimitedPage, unknownHostPage, unsupportedPage } from './pages.js';
import type { Logger } from './types.js';
import { attachTabletSocket } from './ws.js';

export interface HttpDeps {
  devices: DeviceRegistry;
  pairing: PairingCodes;
  pairLimitPerIp: RateLimiter;
  pairLimitGlobal: RateLimiter;
  allowedOrigins: () => string[];
  /** Extra Host names for the tablet/public zones (config.allowedHosts). */
  allowedHosts: () => string[];
  /** The address the server listens on (config.host): a specific address is accepted as a Host name. */
  listenHost: () => string;
  idleReloadMinutes: () => number;
  assets: Assets;
  hub: Hub;
  polls: PollSessions;
  routes: LocalRoutes;
  tabletRoutes: TabletRoutes;
  /** Tablet `/ws` upgrades (small frame cap). */
  wss: WebSocketServer;
  /** Local-zone upgrades: one server per frame cap a route declared (ctx.local.ws opts). */
  localWss: (maxPayload: number) => WebSocketServer;
  timing: Timing;
  log: Logger;
  onPaired?: (device: { id: string; name: string }) => void;
  /** The Watch extension's credential (media paths only) and its console-approved hand-over. */
  media: {
    tokens: MediaTokens;
    links: LinkRequests;
    /** Link requests allowed per minute (all callers together). */
    linkLimit: RateLimiter;
    /** Fires when an extension asks to be connected (the console page shows it). */
    onLinkRequest?: () => void;
    /** Version in the repository's extension/manifest.json (sent with 4426). */
    wantVersion?: string;
    /** An older extension build tried the old handshake (version '' when it did not say). */
    onLegacyAttempt?: (version: string) => void;
    /** An extension finished the handshake. */
    onAuthenticated?: () => void;
    /** An extension's handshake did not finish (refused, timed out, or it hung up): see mediaHandshake. */
    onHandshakeFailed?: (f: { code: number; reason: string; byPeer: boolean; tokenId: string }) => void;
  };
  /** Mac-side pairing page (console zone). */
  console: ConsoleApi;
  /** The port actually listened on (Host-header checks). */
  port: () => number;
  /** Interface table, injectable for tests (defaults to os.networkInterfaces). */
  interfaces?: () => ReturnType<typeof networkInterfaces>;
  /** Host name, injectable for tests (defaults to os.hostname). */
  hostname?: () => string;
}

/** What the console page can do; implemented by server.ts. Every method returns the fresh page state. */
export interface ConsoleApi {
  auth: ConsoleAuth;
  /** Current state. Never mints a pairing code. */
  state(session: string | undefined): ConsoleState;
  /** Replace the pairing code now and return the new state. */
  newCode(session: string | undefined): ConsoleState;
  revokeDevice(id: string): boolean;
  approveLink(ref: string): boolean;
  denyLink(ref: string): boolean;
  /** Mint a media token and return the one-piece connection code for the extension's options page. */
  extensionCode(): string;
  revokeToken(id: string): boolean;
  revokeAllTokens(): number;
}

const COOKIE_MAX_AGE = 10 * 365 * 24 * 3600;
const MODULE_SEGMENT_RE = /^\/local\/([a-z][a-z0-9-]{0,31})(\/.*)?$/;
const TABLET_MODULE_RE = /^\/api\/m\/([a-z][a-z0-9-]{0,31})(\/.*)?$/;

/** The module whose paths the media token opens. */
export const MEDIA_MODULE = 'media';
/** Header carrying the media token on plain HTTP requests to /local/media/*. */
export const MEDIA_TOKEN_HEADER = 'x-resurrection-media-token';
/** Pre-auth endpoints for the console-approved link (handled by the core, before module routes). */
export const MEDIA_LINK_PATH = '/local/media/link';
export const MEDIA_LINK_CLAIM_PATH = '/local/media/link/claim';

export const CLOSE_MEDIA_BAD_HANDSHAKE = 4400;
export const CLOSE_MEDIA_UNAUTHORIZED = 4401;
export const CLOSE_MEDIA_REVOKED = 4403;
export const CLOSE_MEDIA_HANDSHAKE_TIMEOUT = 4408;
export const CLOSE_MEDIA_UPGRADE_REQUIRED = 4426;
export const MEDIA_HANDSHAKE_MS = 5000;
const NONCE_RE = /^[A-Za-z0-9_-]{22,128}$/;

// ------------------------------------------------------------------ guards

export { isLoopback };

/** Origin policy. `sameHostAllowed` is false for the local zone. Callers check Host first (tablet zone). */
export function originAllowed(req: IncomingMessage, allowed: string[], sameHostAllowed: boolean): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (allowed.includes(origin)) return true;
  if (!sameHostAllowed) return false;
  const host = req.headers.host;
  return !!host && (origin === `http://${host}` || origin === `https://${host}`);
}

/**
 * Local-zone check: loopback peer, acceptable Origin, and a request signed with
 * the local secret (verified by local-proof.ts before this runs). The secret is
 * never accepted in clear — not in a header, not in `?secret=`.
 */
export function authorizeLocal(req: IncomingMessage, allowedOrigins: string[]): { ok: true } | { ok: false; status: number; reason: string } {
  if (!isLoopback(req.socket.remoteAddress)) return { ok: false, status: 403, reason: 'loopback only' };
  if (!originAllowed(req, allowedOrigins, false)) return { ok: false, status: 403, reason: 'origin not allowed' };
  if (!isLocalVerified(req)) return { ok: false, status: 401, reason: 'signed request required' };
  return { ok: true };
}

/** Origins accepted on /local/media/*: the configured ones plus the pinned Watch extension. */
function mediaOrigins(allowed: string[]): string[] {
  return allowed.includes(WATCH_EXTENSION_ORIGIN) ? allowed : [...allowed, WATCH_EXTENSION_ORIGIN];
}

/**
 * /local/media/* over plain HTTP: loopback, Origin, and either a request signed
 * with the local secret or a media token in `X-Resurrection-Media-Token`.
 */
export function authorizeMedia(req: IncomingMessage, tokens: MediaTokens, allowedOrigins: string[]): { ok: true; token: MediaTokenRecord | null } | { ok: false; status: number; reason: string } {
  if (!isLoopback(req.socket.remoteAddress)) return { ok: false, status: 403, reason: 'loopback only' };
  if (!originAllowed(req, mediaOrigins(allowedOrigins), false)) return { ok: false, status: 403, reason: 'origin not allowed' };
  if (isLocalVerified(req)) return { ok: true, token: null };
  let tk = req.headers[MEDIA_TOKEN_HEADER];
  if (Array.isArray(tk)) tk = tk[0];
  if (!tk) return { ok: false, status: 401, reason: 'media token required' };
  const rec = tokens.verify(tk);
  return rec ? { ok: true, token: rec } : { ok: false, status: 403, reason: 'bad media token' };
}

// ------------------------------------------------------------------ Host allowlist (tablet / public zones)

/** Lower-cased Host names (no port) that mean "this Mac". IPv6 literals are bracketed. */
export function localHostNames(opts: { extra?: string[]; listenHost?: string; interfaces?: ReturnType<typeof networkInterfaces>; hostname?: string } = {}): Set<string> {
  const names = new Set<string>(['localhost', '127.0.0.1', '[::1]']);
  const add = (n: string | undefined) => {
    if (!n) return;
    let v = n.trim().toLowerCase().replace(/\.$/, '');
    if (!v) return;
    if (v.includes(':') && !v.startsWith('[')) v = `[${v.replace(/%.*$/, '')}]`;
    names.add(v);
  };
  const ifs = opts.interfaces ?? networkInterfaces();
  for (const list of Object.values(ifs)) for (const a of list ?? []) add(a.address);
  const h = (opts.hostname ?? osHostname()).trim().toLowerCase().replace(/\.$/, '');
  if (h) {
    add(h);
    const bare = h.endsWith('.local') ? h.slice(0, -'.local'.length) : h;
    add(bare);
    add(`${bare}.local`);
  }
  if (opts.listenHost && opts.listenHost !== '0.0.0.0' && opts.listenHost !== '::') add(opts.listenHost);
  for (const e of opts.extra ?? []) add(String(e).replace(/:\d+$/, ''));
  return names;
}

/** Split a Host header into a lower-cased name (IPv6 bracketed) and port; null when malformed. */
export function parseHostHeader(host: string | undefined): { name: string; port: number | null } | null {
  if (typeof host !== 'string' || !host || host.length > 300) return null;
  const h = host.trim().toLowerCase();
  let name: string;
  let port: string | undefined;
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    if (end < 0) return null;
    name = h.slice(0, end + 1);
    const rest = h.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    port = rest ? rest.slice(1) : undefined;
  } else {
    const parts = h.split(':');
    if (parts.length > 2) return null;
    name = parts[0]!;
    port = parts[1];
    if (port !== undefined && !/^\d{1,5}$/.test(port)) return null;
  }
  name = name.replace(/\.$/, '');
  if (!name) return null;
  return { name, port: port === undefined ? null : Number(port) };
}

/** True when `host` names this Mac (one of `names`) with the server port (port 80 may be omitted). */
export function tabletHostAllowed(host: string | undefined, port: number, names: Set<string>): boolean {
  const p = parseHostHeader(host);
  if (!p) return false;
  if ((p.port ?? 80) !== port) return false;
  return names.has(p.name);
}

/** The paired device behind the request's `rz_device` cookie (the only login; tokens in URLs leak into logs/history). */
function deviceFromRequest(req: IncomingMessage, devices: DeviceRegistry): DeviceRecord | null {
  return devices.verify(parseCookies(req.headers.cookie)[DEVICE_COOKIE]);
}

function remoteKey(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

// ------------------------------------------------------------------ responses

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

function sendHtml(res: ServerResponse, status: number, html: string, extra: Record<string, string | string[]> = {}): void {
  const body = Buffer.from(html);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extra,
  });
  res.end(body);
}

function sendText(res: ServerResponse, status: number, text: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    /* ignore */
  }
  socket.destroy();
}

// ------------------------------------------------------------------ media handshake

export interface MediaHandshakeOptions {
  timeoutMs?: number;
  /** Repository extension version, named in the 4426 close reason. */
  wantVersion?: string;
  /** The upgrade URL carried `secret=` (only 0.1.x builds did that). */
  legacyUrl?: boolean;
  /** Called once when the socket turns out to be an older build (version '' if unknown). */
  onLegacy?: (version: string) => void;
  /**
   * Called once when the handshake does not finish for any other reason: the server refused
   * it (`byPeer` false, `code` is what we closed with) or the extension hung up first (`byPeer`
   * true, its close code and reason). `tokenId` is the token id the extension named, if valid.
   */
  onFail?: (f: { code: number; reason: string; byPeer: boolean; tokenId: string }) => void;
}

/**
 * Run the in-band handshake (file header) on a fresh extension socket and call
 * `done` with the token record once the extension has proven it holds the token.
 */
export function mediaHandshake(ws: WebSocket, tokens: MediaTokens, done: (rec: MediaTokenRecord) => void, opts: MediaHandshakeOptions | number = {}): void {
  const o: MediaHandshakeOptions = typeof opts === 'number' ? { timeoutMs: opts } : opts;
  const timeoutMs = o.timeoutMs ?? MEDIA_HANDSHAKE_MS;
  let stage: 'auth' | 'token' | 'done' = 'auth';
  let id = '';
  let legacyVersion: string | null = null;
  let reported = false;
  const legacy = () => {
    if (reported || (legacyVersion === null && !o.legacyUrl)) return;
    reported = true;
    try {
      o.onLegacy?.(legacyVersion ?? '');
    } catch {
      /* reporting must not break the close */
    }
  };
  const finish = () => {
    clearTimeout(timer);
    ws.off('message', onMessage);
  };
  const failed = (code: number, reason: string, byPeer: boolean) => {
    if (reported) return; // an older build: onLegacy already told
    try {
      o.onFail?.({ code, reason, byPeer, tokenId: /^[0-9a-f]{8}$/.test(id) ? id : '' });
    } catch {
      /* reporting must not break the close */
    }
  };
  const fail = (code: number, reason: string) => {
    finish();
    if (stage === 'auth') legacy();
    stage = 'done';
    failed(code, reason, false);
    try {
      ws.close(code, reason);
    } catch {
      ws.terminate();
    }
  };
  const send = (m: unknown) => {
    try {
      ws.send(JSON.stringify(m));
    } catch {
      /* closing */
    }
  };
  const timer = setTimeout(() => fail(CLOSE_MEDIA_HANDSHAKE_TIMEOUT, 'handshake timeout'), timeoutMs);
  timer.unref();
  const onMessage = (data: unknown, isBinary: boolean) => {
    if (stage === 'done') return;
    const text = isBinary ? '' : String(data);
    let m: Record<string, unknown> | null = null;
    if (text && text.length <= 2048) {
      try {
        m = JSON.parse(text) as Record<string, unknown>;
      } catch {
        m = null;
      }
    }
    if (!m || typeof m !== 'object') return fail(CLOSE_MEDIA_BAD_HANDSHAKE, 'bad handshake');
    if (stage === 'auth') {
      if (m.t === 'hello') {
        // An older build: it skips the handshake and greets first.
        const e = m.ext && typeof m.ext === 'object' ? (m.ext as Record<string, unknown>) : {};
        legacyVersion = cleanVersion(e.version);
        return fail(CLOSE_MEDIA_BAD_HANDSHAKE, 'auth expected');
      }
      if (m.t === 'auth' && m.v !== 1) return fail(CLOSE_MEDIA_UPGRADE_REQUIRED, `want=${cleanVersion(o.wantVersion)}`);
      if (m.t !== 'auth' || typeof m.nonce !== 'string' || !NONCE_RE.test(m.nonce)) return fail(CLOSE_MEDIA_BAD_HANDSHAKE, 'auth expected');
      const hash = tokens.hashFor(m.id);
      if (typeof m.id === 'string' && /^[0-9a-f]{8}$/.test(m.id)) id = m.id;
      if (!hash) return fail(CLOSE_MEDIA_UNAUTHORIZED, 'unknown token');
      id = m.id as string;
      stage = 'token';
      send({ t: 'proof', v: 1, proof: mediaServerProof(hash, m.nonce) });
      return;
    }
    if (m.t !== 'token') return fail(CLOSE_MEDIA_BAD_HANDSHAKE, 'token expected');
    const rec = tokens.verify(m.token);
    if (!rec || rec.id !== id) return fail(CLOSE_MEDIA_UNAUTHORIZED, 'bad token');
    finish();
    stage = 'done';
    send({ t: 'ready', v: 1 });
    done(rec);
  };
  ws.on('message', onMessage);
  ws.once('close', (code: number, reason: Buffer) => {
    clearTimeout(timer);
    // An older build that hung up before saying anything still knocked with `?secret=`.
    if (stage === 'auth') legacy();
    if (stage !== 'done') failed(code, String(reason ?? '').slice(0, 40), true);
    stage = 'done';
  });
}

// ------------------------------------------------------------------ handlers

export function createHttpHandlers(deps: HttpDeps) {
  const { devices, assets, hub, polls, routes, log } = deps;
  /** Authenticated extension sockets by token id (revocation closes them; the console shows them). */
  const mediaSockets = new Map<string, Set<WebSocket>>();

  // Interface addresses change (Wi-Fi roaming, VPN up/down): cache briefly, recheck on a miss.
  let hostCache: { at: number; names: Set<string> } = { at: 0, names: new Set() };
  const hostNames = (fresh: boolean): Set<string> => {
    const now = Date.now();
    if (now - hostCache.at > (fresh ? 1000 : 5000)) {
      hostCache = {
        at: now,
        names: localHostNames({ extra: deps.allowedHosts(), listenHost: deps.listenHost(), interfaces: deps.interfaces?.(), hostname: deps.hostname?.() }),
      };
    }
    return hostCache.names;
  };
  const hostOk = (req: IncomingMessage): boolean => {
    const host = req.headers.host;
    if (tabletHostAllowed(host, deps.port(), hostNames(false))) return true;
    return tabletHostAllowed(host, deps.port(), hostNames(true));
  };

  async function handleMediaLink(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!isLoopback(req.socket.remoteAddress)) return sendJson(res, 403, { ok: false, error: 'loopback only' });
    if (!originAllowed(req, mediaOrigins(deps.allowedOrigins()), false)) return sendJson(res, 403, { ok: false, error: 'origin not allowed' });
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    if (!routes.matchWs(MEDIA_MODULE, '/ext')) return sendJson(res, 404, { ok: false, error: 'media module off' });
    if (url.pathname === MEDIA_LINK_PATH) {
      if (!deps.media.linkLimit.hit('*')) return sendJson(res, 429, { ok: false, error: 'too many requests' });
      const fromExtension = req.headers.origin === WATCH_EXTENSION_ORIGIN;
      const r = deps.media.links.create(browserLabel(String(req.headers['user-agent'] ?? '')), fromExtension);
      log.info(`Chrome 확장 프로그램의 연결 요청 (확인 숫자 ${r.code})${fromExtension ? '' : ' — 확장 프로그램이 아닌 곳에서 온 요청'}`);
      deps.media.onLinkRequest?.();
      return sendJson(res, 200, { ok: true, claim: r.claim, code: r.code, expiresAt: r.expiresAt });
    }
    let body: { claim?: unknown } = {};
    try {
      body = (await readJson<{ claim?: unknown }>(req, 4096)) ?? {};
    } catch {
      return sendJson(res, 400, { ok: false, error: 'bad json' });
    }
    const c = deps.media.links.claim(body.claim);
    if (c.state === 'gone') return sendJson(res, 410, { ok: false, state: 'gone' });
    if (c.state === 'pending') return sendJson(res, 202, { ok: true, state: 'pending', expiresAt: c.expiresAt });
    log.info('Chrome 확장 프로그램이 연결 정보를 받았습니다');
    return sendJson(res, 200, { ok: true, state: 'approved', token: c.token });
  }

  async function handleLocal(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (url.pathname === MEDIA_LINK_PATH || url.pathname === MEDIA_LINK_CLAIM_PATH) return handleMediaLink(req, res, url);
    const m = MODULE_SEGMENT_RE.exec(url.pathname);
    const isMedia = !!m && m[1] === MEDIA_MODULE;
    if (isMedia) {
      const auth = authorizeMedia(req, deps.media.tokens, deps.allowedOrigins());
      if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.reason });
      if (auth.token) deps.media.tokens.touch(auth.token.id);
    } else {
      const auth = authorizeLocal(req, deps.allowedOrigins());
      if (!auth.ok) return sendJson(res, auth.status, { ok: false, error: auth.reason });
    }
    if (!m) {
      sendJson(res, 404, { ok: false, error: 'not found' });
      return;
    }
    const id = m[1]!;
    const sub = m[2] || '/';
    const match = routes.matchHttp(id, req.method ?? 'GET', sub);
    if (match === 'method') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return;
    }
    if (!match) {
      sendJson(res, 404, { ok: false, error: 'not found' });
      return;
    }
    try {
      await match.handler(req, res, makeInfo(req, res, sub, url.searchParams, match.params));
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) log.error(`로컬 경로 처리 실패 ${logSafe(req.method, 16)} ${logSafe(url.pathname, 200)}`, err);
      if (!res.headersSent) sendJson(res, status, { ok: false, error: status === 500 ? 'internal error' : (err as Error).message });
      else if (!res.writableEnded) res.end();
    }
  }

  /** POST /console/api/* actions (session and header already checked). Returns false when no route matched. */
  function consoleAction(res: ServerResponse, path: string, url: URL, session: string | undefined): boolean {
    const c = deps.console;
    const state = (extra: Record<string, unknown> = {}) => sendJson(res, 200, { ...c.state(session), ...extra });
    if (path === '/console/api/new-code') {
      if (url.searchParams.get('auto') === '1') {
        // The page replaces a used/expired code by itself only inside its window.
        if (!c.auth.autoCodeAllowed(session)) {
          sendJson(res, 409, { ok: false, error: 'auto-code window closed' });
          return true;
        }
      } else {
        c.auth.renewAutoCode(session);
      }
      sendJson(res, 200, c.newCode(session));
      return true;
    }
    let m = /^\/console\/api\/devices\/([0-9a-f]{1,32})\/revoke$/.exec(path);
    if (m) {
      const ok = c.revokeDevice(m[1]!);
      if (ok) log.info(`태블릿 연결 해제 (맥 관리 화면): ${m[1]}`);
      if (ok) state({ done: true });
      else sendJson(res, 404, { ok: false, error: 'no such device' });
      return true;
    }
    m = /^\/console\/api\/ext\/requests\/([0-9a-f]{1,32})\/(approve|deny)$/.exec(path);
    if (m) {
      const ok = m[2] === 'approve' ? c.approveLink(m[1]!) : c.denyLink(m[1]!);
      if (ok) log.info(`Chrome 확장 프로그램의 연결 요청 ${m[2] === 'approve' ? '허용' : '거절'} (맥 관리 화면)`);
      if (ok) state({ done: true });
      else sendJson(res, 404, { ok: false, error: 'no such request' });
      return true;
    }
    if (path === '/console/api/ext/code') {
      const code = c.extensionCode();
      log.info('Chrome 확장 프로그램 연결 코드 발급 (맥 관리 화면)');
      state({ connectionCode: code });
      return true;
    }
    m = /^\/console\/api\/ext\/tokens\/([0-9a-f]{8})\/revoke$/.exec(path);
    if (m) {
      const ok = c.revokeToken(m[1]!);
      if (ok) state({ done: true });
      else sendJson(res, 404, { ok: false, error: 'no such token' });
      return true;
    }
    if (path === '/console/api/ext/revoke-all') {
      const n = c.revokeAllTokens();
      state({ done: true, revoked: n });
      return true;
    }
    return false;
  }

  function handleConsole(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const guard = authorizeConsole(req, deps.port());
    const path = url.pathname;
    const method = req.method ?? 'GET';
    const isApi = path.startsWith('/console/api/');
    if (!guard.ok) {
      log.warn(`맥 관리 화면 요청 거부 (${guard.reason}): ${remoteKey(req)}`);
      if (isApi) sendJson(res, guard.status, { ok: false, error: guard.reason });
      else sendText(res, guard.status, 'forbidden');
      return;
    }
    const nonce = randomBytes(16).toString('base64');
    const pageHeaders = { 'Content-Security-Policy': consoleCsp(nonce) };
    const pagePath = path === CONSOLE_PAIR_PATH || path === CONSOLE_PREFIX;
    if (pagePath && (method === 'GET' || method === 'HEAD')) {
      const ticket = url.searchParams.get('t');
      if (ticket !== null) {
        const session = deps.console.auth.redeemTicket(ticket);
        if (!session) {
          sendHtml(res, 403, consoleDeniedPage(nonce, true, deps.port()), pageHeaders);
          return;
        }
        // Drop the (now spent) ticket from the address bar.
        res.writeHead(302, { ...SECURITY_HEADERS, Location: CONSOLE_PAIR_PATH, 'Cache-Control': 'no-store', 'Set-Cookie': consoleSessionCookie(session) });
        res.end();
        return;
      }
      if (!deps.console.auth.verifySession(consoleSessionFrom(req))) {
        // Typed into this Mac's address bar (or a link on our own page): open without a ticket.
        if (directOpenAllowed(req)) {
          const session = deps.console.auth.openSession();
          log.info('맥 관리 화면을 주소로 열었습니다');
          sendHtml(res, 200, consolePairPage(nonce), { ...pageHeaders, 'Set-Cookie': consoleSessionCookie(session) });
          return;
        }
        sendHtml(res, 401, consoleDeniedPage(nonce, false, deps.port()), pageHeaders);
        return;
      }
      sendHtml(res, 200, consolePairPage(nonce), pageHeaders);
      return;
    }
    if (isApi) {
      if (req.headers[CONSOLE_HEADER] !== '1') {
        sendJson(res, 403, { ok: false, error: 'console header required' });
        return;
      }
      const session = consoleSessionFrom(req);
      if (!deps.console.auth.verifySession(session)) {
        sendJson(res, 401, { ok: false, error: 'no console session' });
        return;
      }
      if (path === '/console/api/state' && method === 'GET') {
        sendJson(res, 200, deps.console.state(session));
        return;
      }
      if (method === 'POST' && consoleAction(res, path, url, session)) return;
      sendJson(res, 404, { ok: false, error: 'not found' });
      return;
    }
    sendText(res, 404, 'not found');
  }

  function handlePair(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const code = url.searchParams.get('c');
    if (code === null || code === '') {
      sendHtml(res, 200, pairPage());
      return;
    }
    const okIp = deps.pairLimitPerIp.hit(remoteKey(req));
    const okGlobal = deps.pairLimitGlobal.hit('*');
    if (!okIp || !okGlobal) {
      log.warn(`태블릿 연결 시도 제한: ${remoteKey(req)}`);
      sendHtml(res, 429, rateLimitedPage(), { 'Retry-After': '60' });
      return;
    }
    const result = deps.pairing.redeem(code);
    if (result !== 'ok') {
      log.warn(`태블릿 연결 실패 (${result}): ${remoteKey(req)}`);
      sendHtml(res, 403, pairPage(pairErrorMessage(result)));
      return;
    }
    const { device, token } = devices.add(String(req.headers['user-agent'] ?? ''));
    log.info(`새 태블릿 연결: ${logSafe(device.name, 80)} (${device.id})`);
    deps.onPaired?.(device);
    res.writeHead(302, {
      ...SECURITY_HEADERS,
      Location: '/',
      'Cache-Control': 'no-store',
      'Set-Cookie': `${DEVICE_COOKIE}=${token}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax`,
    });
    res.end();
  }

  function serveAsset(req: IncomingMessage, res: ServerResponse, url: URL, name: string): void {
    const a = assets.files.get(name);
    if (!a) {
      sendText(res, 404, 'asset not built — run npm run build');
      return;
    }
    const gz = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
    const body = gz ? a.gzip : a.body;
    const fresh = url.searchParams.get('v') === assets.build;
    const headers: Record<string, string | number> = {
      'Content-Type': a.type,
      'Content-Length': body.length,
      'Cache-Control': fresh ? 'public, max-age=31536000, immutable' : 'no-cache',
      Vary: 'Accept-Encoding',
      'X-Content-Type-Options': 'nosniff',
    };
    if (gz) headers['Content-Encoding'] = 'gzip';
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  async function handleTablet(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const device = deviceFromRequest(req, devices);
    const path = url.pathname;
    const method = req.method ?? 'GET';
    if (!device) {
      if (path === '/' || path === '/index.html') {
        // Opened on the Mac itself: point at the management page (a same-origin link passes its checks).
        const mac = isLoopback(req.socket.remoteAddress)
          ? { link: consoleHostAllowed(req.headers.host, deps.port()) ? CONSOLE_PREFIX : null, address: `localhost:${deps.port()}` }
          : undefined;
        sendHtml(res, 401, notPairedPage(mac));
      }
      else if (path.startsWith('/api/')) sendJson(res, 401, { ok: false, error: 'not paired' });
      else sendText(res, 401, 'not paired');
      return;
    }
    devices.touch(device.id);
    if ((path === '/' || path === '/index.html') && (method === 'GET' || method === 'HEAD')) {
      sendHtml(res, 200, indexPage(assets.build, deps.idleReloadMinutes(), assets.gzipBytes()));
      return;
    }
    if ((path === '/assets/app.js' || path === '/assets/app.css') && (method === 'GET' || method === 'HEAD')) {
      serveAsset(req, res, url, path.slice('/assets/'.length));
      return;
    }
    if (path === PATH_POLL && method === 'GET') {
      polls.handlePoll(res, url, device);
      return;
    }
    if (path === PATH_SEND && method === 'POST') {
      await polls.handleSend(req, res, device);
      return;
    }
    if (path === PATH_ALIVE && method === 'GET') {
      sendJson(res, 200, { ok: true, build: assets.build, serverTime: Date.now() });
      return;
    }
    const mod = TABLET_MODULE_RE.exec(path);
    if (mod) {
      await handleTabletModule(req, res, url, mod[1]!, mod[2] || '/', device);
      return;
    }
    sendHtml(res, 404, notFoundPage());
  }

  async function handleTabletModule(req: IncomingMessage, res: ServerResponse, url: URL, id: string, sub: string, device: DeviceRecord): Promise<void> {
    const match = deps.tabletRoutes.match(id, req.method ?? 'GET', sub);
    if (match === 'method' || !match) {
      const info = makeTabletInfo(req, res, sub, url.searchParams, {}, device);
      info.sendJson(match ? 405 : 404, { ok: false, error: match ? 'method not allowed' : 'not found' });
      return;
    }
    const info = makeTabletInfo(req, res, sub, url.searchParams, match.params, device);
    try {
      await match.handler(req, res, info);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) log.error(`태블릿 경로 처리 실패 ${logSafe(req.method, 16)} ${logSafe(url.pathname, 200)}`, err);
      if (!res.headersSent) info.sendJson(status, { ok: false, error: status === 500 ? 'internal error' : (err as Error).message });
      else if (!res.writableEnded) res.end();
    }
  }

  async function onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://host.invalid');
    } catch {
      sendText(res, 400, 'bad request');
      return;
    }
    const path = url.pathname;
    try {
      if (path === '/local' || path.startsWith('/local/')) {
        await handleLocal(req, res, url);
        return;
      }
      // Own Origin/Host policy (console.ts); config.allowedOrigins does not apply here.
      if (path === '/console' || path.startsWith('/console/')) return handleConsole(req, res, url);
      if (!hostOk(req)) {
        log.warn(`알 수 없는 Host로 온 요청 거부: ${logSafe(req.headers.host, 120)} (${remoteKey(req)})`);
        sendHtml(res, 403, unknownHostPage());
        return;
      }
      if (!originAllowed(req, deps.allowedOrigins(), true)) {
        sendText(res, 403, 'origin not allowed');
        return;
      }
      if (path === '/pair' && (req.method === 'GET' || req.method === 'HEAD')) return handlePair(req, res, url);
      if (path === '/unsupported') return sendHtml(res, 200, unsupportedPage());
      if (path === '/manifest.webmanifest' && (req.method === 'GET' || req.method === 'HEAD')) {
        const body = Buffer.from(manifestJson());
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/manifest+json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-cache' });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
      const iconName =
        path === '/apple-touch-icon.png' || path === '/apple-touch-icon-precomposed.png' ? 'icon-180.png' : path === '/icons/icon-192.png' ? 'icon-192.png' : path === '/icons/icon-512.png' ? 'icon-512.png' : null;
      const icon = iconName ? assets.icons.get(iconName) : undefined;
      if (icon) {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': icon.length, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
        res.end(req.method === 'HEAD' ? undefined : icon);
        return;
      }
      if (path === '/favicon.ico' || iconName) {
        res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
        res.end();
        return;
      }
      await handleTablet(req, res, url);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) log.error(`요청 처리 실패 ${logSafe(req.method, 16)} ${logSafe(path, 200)}`, err);
      if (!res.headersSent) sendJson(res, status, { ok: false, error: status === 500 ? 'internal error' : (err as Error).message });
      else if (!res.writableEnded) res.end();
    }
  }

  function trackMediaSocket(id: string, ws: WebSocket): void {
    let set = mediaSockets.get(id);
    if (!set) mediaSockets.set(id, (set = new Set()));
    set.add(ws);
    ws.once('close', () => {
      set!.delete(ws);
      if (!set!.size && mediaSockets.get(id) === set) mediaSockets.delete(id);
    });
  }

  function onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => socket.destroy());
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://host.invalid');
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    if (url.pathname === PATH_WS) {
      if (!hostOk(req)) return rejectUpgrade(socket, 403, 'Forbidden');
      if (!originAllowed(req, deps.allowedOrigins(), true)) return rejectUpgrade(socket, 403, 'Forbidden');
      const device = deviceFromRequest(req, devices);
      if (!device) return rejectUpgrade(socket, 401, 'Unauthorized');
      devices.touch(device.id);
      deps.wss.handleUpgrade(req, socket, head, (ws) => {
        attachTabletSocket(hub, ws, device, deps.timing, () => undefined);
      });
      return;
    }
    const m = MODULE_SEGMENT_RE.exec(url.pathname);
    if (m) {
      const id = m[1]!;
      const sub = m[2] || '/';
      const isMedia = id === MEDIA_MODULE;
      if (isMedia) {
        // No credential in the URL or headers: the core's handshake authenticates in-band.
        if (!isLoopback(req.socket.remoteAddress)) return rejectUpgrade(socket, 403, 'Forbidden');
        if (!originAllowed(req, mediaOrigins(deps.allowedOrigins()), false)) return rejectUpgrade(socket, 403, 'Forbidden');
      } else {
        const auth = authorizeLocal(req, deps.allowedOrigins());
        if (!auth.ok) return rejectUpgrade(socket, auth.status, auth.status === 401 ? 'Unauthorized' : 'Forbidden');
      }
      const match = routes.matchWs(id, sub);
      if (!match) return rejectUpgrade(socket, 404, 'Not Found');
      deps.localWss(match.maxPayload).handleUpgrade(req, socket, head, (ws) => {
        const hand = (mediaTokenId?: string) => {
          // The module may have stopped while the handshake ran.
          const now = isMedia ? routes.matchWs(id, sub) : match;
          if (!now) {
            ws.close(1011, 'module stopped');
            return;
          }
          try {
            now.handler(ws, req, { path: sub, query: url.searchParams, params: now.params, ...(mediaTokenId ? { mediaTokenId } : {}) });
          } catch (err) {
            log.error(`로컬 WebSocket 처리 실패 ${logSafe(url.pathname, 200)}`, err);
            ws.close(1011, 'internal error');
          }
        };
        if (!isMedia) return hand();
        mediaHandshake(
          ws,
          deps.media.tokens,
          (rec) => {
            deps.media.tokens.touch(rec.id);
            trackMediaSocket(rec.id, ws);
            deps.media.onAuthenticated?.();
            hand(rec.id);
          },
          {
            wantVersion: deps.media.wantVersion,
            // Only whether the key is there: its value is a credential and is never read or logged.
            legacyUrl: url.searchParams.has('secret'),
            onLegacy: (v) => deps.media.onLegacyAttempt?.(v),
            onFail: (f) => deps.media.onHandshakeFailed?.(f),
          },
        );
      });
      return;
    }
    rejectUpgrade(socket, 404, 'Not Found');
  }

  return {
    onRequest: (req: IncomingMessage, res: ServerResponse) => {
      void onRequest(req, res);
    },
    onUpgrade,
    /** Close every extension socket opened with this token (it was revoked). */
    closeMediaToken(id: string): void {
      for (const ws of mediaSockets.get(id) ?? []) {
        try {
          ws.close(CLOSE_MEDIA_REVOKED, 'revoked');
        } catch {
          ws.terminate();
        }
      }
    },
    /** Open authenticated extension sockets per token id. */
    mediaConnections(): Map<string, number> {
      const out = new Map<string, number>();
      for (const [id, set] of mediaSockets) {
        const open = [...set].filter((w) => w.readyState === 1).length;
        if (open) out.set(id, open);
      }
      return out;
    },
  };
}
