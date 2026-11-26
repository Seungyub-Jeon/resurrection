/*
 * Composition root: wires config, auth, store, director, hub, transports,
 * modules and the HTTP listener. `createServer()` is what main.ts and the
 * tests use.
 */
import { existsSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { CLOSE_REVOKED, CLOSE_SHUTDOWN } from '../../shared/protocol.js';
import { Assets } from './assets.js';
import { DeviceRegistry, LinkRequests, MediaTokens, PairingCodes, RateLimiter, type PairingCode, type PublicDevice, type PublicMediaToken } from './auth.js';
import { ConsoleAuth, consoleTicketUrl, type ConsoleAddress, type ConsoleState, type ExtensionStatus } from './console.js';
import { EXTENSION_DIR, extensionWantVersion } from './extension-info.js';
import { ensureHome, loadConfig, loadOrCreateLocalSecret, type HostConfig, type HomePaths } from './config.js';
import { Director } from './director.js';
import { createHttpHandlers } from './http.js';
import { DEFAULT_TIMING, Hub, type Timing } from './hub.js';
import { LocalRoutes } from './local.js';
import { createLocalGuard } from './local-proof.js';
import { connLabel, handshakeMeaning, RepeatGate, skippedNote } from './ext-log.js';
import { createLogger, type LogLevel, type LogSink } from './log.js';
import { PollSessions } from './longpoll.js';
import { ModuleHost } from './modules.js';
import { createPlatform } from './platform/index.js';
import { baseUrls, rankedLanAddresses, renderQrSvg } from './qr.js';
import { StateStore } from './store.js';
import { TabletRoutes } from './tablet.js';
import type { HostModule, Platform } from './types.js';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Node's 'clientError' (a malformed request, or headersTimeout). A connection that timed out before sending a single
 * byte is a browser's spare (preconnected) socket: close it silently. Writing a response into it would be read as the
 * answer to the next request the browser sends on it (a photo upload got "400" that way); a closed spare socket is
 * retried by the browser on a fresh one.
 */
export function answerClientError(err: NodeJS.ErrnoException, socket: { writable: boolean; bytesRead?: number; end(s: string): unknown; destroy(): unknown }): void {
  if (!socket.writable || err.code === 'ECONNRESET') {
    socket.destroy();
    return;
  }
  if (err.code === 'ERR_HTTP_REQUEST_TIMEOUT') {
    if (!socket.bytesRead) socket.destroy();
    else socket.end('HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n');
    return;
  }
  socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
}
/** dist/src/host/core → dist/client */
const DEFAULT_ASSETS_DIR = join(here, '..', '..', '..', 'client');
const DEFAULT_MODULES_DIR = join(here, '..', 'modules');
/** Inbound frame cap for tablet `/ws` sockets. */
export const TABLET_WS_MAX_PAYLOAD = 1024 * 1024;
/** How long an older extension build's knock keeps `ext.state` at 'stale' (and its log line quiet). */
export const STALE_EXTENSION_MS = 10 * 60_000;

/**
 * The slice store, with one addition: the `media` slice published by the media
 * module gets `ext` completed with what only the core knows (an older build that
 * knocked with the old handshake, a link request waiting for [허용], the port).
 * `refresh(name)` republishes the module's last value with a fresh overlay; the
 * store's own de-duplication keeps that silent when nothing changed.
 */
class OverlayStore extends StateStore {
  private raw = new Map<string, unknown>();
  private overlays = new Map<string, (raw: Record<string, unknown>) => Record<string, unknown>>();

  overlay(slice: string, fn: (raw: Record<string, unknown>) => Record<string, unknown>): void {
    this.overlays.set(slice, fn);
  }

  override set(slice: string, value: unknown): boolean {
    const fn = this.overlays.get(slice);
    if (!fn) return super.set(slice, value);
    this.raw.set(slice, value);
    return super.set(slice, value && typeof value === 'object' && !Array.isArray(value) ? fn(value as Record<string, unknown>) : value);
  }

  /** The value the module last set, before the overlay. */
  rawValue(slice: string): unknown {
    return this.raw.get(slice);
  }

  refresh(slice: string): void {
    if (this.raw.has(slice)) this.set(slice, this.raw.get(slice));
  }
}

export interface ServerOptions {
  /** Home directory; defaults to RESURRECTION_HOME or ~/.resurrection. Tests must pass a temp dir. */
  home: string;
  port?: number;
  host?: string;
  /** Override config.modules: ids (loaded from src/host/modules/<id>) or module objects. */
  modules?: Array<string | HostModule>;
  platform?: Platform;
  assetsDir?: string;
  modulesDir?: string;
  watchAssets?: boolean;
  logLevel?: LogLevel;
  /** Where log lines go (tests capture them; default: the terminal). */
  logSink?: LogSink;
  timing?: Partial<Timing>;
  /** Pairing attempts allowed per remote address per minute (default 10). */
  pairAttemptsPerMinute?: number;
  /** Interface table and host name for the tablet-zone Host check (tests). */
  networkInterfaces?: () => ReturnType<typeof networkInterfaces>;
  hostname?: () => string;
  /** Leave out the "모듈 시작: …" line (main.ts in a terminal; RESURRECTION_LOG=debug still shows each module). */
  quietStartup?: boolean;
}

export interface ResurrectionServer {
  readonly config: HostConfig;
  readonly paths: HomePaths;
  readonly localSecret: string;
  readonly store: StateStore;
  readonly director: Director;
  readonly devices: DeviceRegistry;
  /** Resolves once listening. */
  start(): Promise<{ port: number; host: string }>;
  close(): Promise<void>;
  port(): number;
  build(): string;
  /** Base URLs the tablet can use. */
  urls(): string[];
  mintPairingCode(): PairingCode;
  activePairingCode(): PairingCode | null;
  listDevices(): Array<PublicDevice & { connected: boolean }>;
  revokeDevice(id: string): boolean;
  /** Fires after a new device has paired. */
  onPaired(fn: (d: { id: string; name: string }) => void): void;
  /**
   * One-time ticket for the Mac-side pairing page; `url` is what a browser on
   * this Mac opens (http://127.0.0.1:<port>/console/pair?t=…).
   */
  mintConsoleTicket(): { ticket: string; url: string; expiresAt: number };
  /** Issue a Watch extension token (opens /local/media/* only). The clear token exists only in the result. */
  mintMediaToken(label?: string): { token: string; record: PublicMediaToken };
  /** Revoke one extension token (and close its sockets), or all of them with no id. */
  revokeMediaTokens(id?: string): number;
  /** Fires when the extension asks to be connected (the console page lists the request). */
  onExtensionLinkRequest(fn: () => void): void;
  /** When an open pairing page last polled the server (epoch ms, 0 if never): "is the page open?" */
  consoleSeenAt(): number;
  /** How far the Chrome extension got (the tablet's `media.ext`, the console card, doctor). */
  extensionStatus(): ExtensionStatus;
}

export async function createServer(opts: ServerOptions): Promise<ResurrectionServer> {
  const log = createLogger('core', opts.logLevel, opts.logSink);
  const paths = ensureHome(opts.home);
  const config = loadConfig(paths);
  if (opts.port !== undefined) config.port = opts.port;
  if (opts.host !== undefined) config.host = opts.host;
  const timing: Timing = { ...DEFAULT_TIMING, ...(opts.timing ?? {}) };
  const localSecret = loadOrCreateLocalSecret(paths);
  const devices = new DeviceRegistry(paths.devices);
  const pairing = new PairingCodes(config.pairingCodeMinutes * 60_000);
  const store = new OverlayStore();
  const director = new Director(store, join(paths.data, 'director.json'));
  const routes = new LocalRoutes();
  const tabletRoutes = new TabletRoutes();
  const platform = opts.platform ?? createPlatform();
  const assets = new Assets(opts.assetsDir ?? DEFAULT_ASSETS_DIR);
  const pairedListeners: Array<(d: { id: string; name: string }) => void> = [];
  const linkListeners: Array<() => void> = [];
  /** Last time a console page with a valid session polled its state (0 = never). */
  let consoleSeenAt = 0;
  const consoleAuth = new ConsoleAuth();
  const mediaTokens = new MediaTokens(join(paths.home, 'media-tokens.json'));
  const linkRequests = new LinkRequests();
  const wantVersion = extensionWantVersion();
  /** The last older-build knock (memory only), and when each version's log line was last written. */
  let staleKnock: { version: string; at: number } | null = null;
  const staleLogged = new Map<string, number>();
  const extLog = log.child('media');
  /** Refused extension handshakes: the same refusal over and over is written once per 10 minutes. */
  const refusals = new RepeatGate();

  let moduleHost: ModuleHost | null = null;
  const hub: Hub = new Hub(
    store,
    () => assets.build,
    (msg, who) => moduleHost!.dispatch(msg, who),
    log.child('hub'),
    timing,
  );
  const polls = new PollSessions(hub, store, timing);
  moduleHost = new ModuleHost({
    store,
    director,
    routes,
    tabletRoutes,
    platform,
    dataRoot: paths.data,
    log,
    clients: () => hub.clients(),
    modulesDir: opts.modulesDir ?? DEFAULT_MODULES_DIR,
  });

  // Tablets send small JSON (ws.ts drops anything over 64 KiB anyway): keep their frame cap small.
  // Local module sockets (the media extension streams whole caption tracks) get a server per
  // declared cap; `ws` fixes maxPayload per server, so they cannot share the tablet one.
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: TABLET_WS_MAX_PAYLOAD });
  const localServers = new Map<number, WebSocketServer>();
  const localWss = (maxPayload: number): WebSocketServer => {
    let s = localServers.get(maxPayload);
    if (!s) {
      s = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload });
      localServers.set(maxPayload, s);
    }
    return s;
  };
  const allSockets = () => [...wss.clients, ...[...localServers.values()].flatMap((s) => [...s.clients])];
  const handlers = createHttpHandlers({
    devices,
    pairing,
    pairLimitPerIp: new RateLimiter(opts.pairAttemptsPerMinute ?? 10, 60_000),
    pairLimitGlobal: new RateLimiter(60, 60_000),
    allowedOrigins: () => config.allowedOrigins,
    allowedHosts: () => config.allowedHosts,
    listenHost: () => config.host,
    interfaces: opts.networkInterfaces,
    hostname: opts.hostname,
    idleReloadMinutes: () => config.idleReloadMinutes,
    assets,
    hub,
    polls,
    routes,
    tabletRoutes,
    wss,
    localWss,
    timing,
    log: log.child('http'),
    onPaired: (d) => pairedListeners.forEach((fn) => fn(d)),
    media: {
      tokens: mediaTokens,
      links: linkRequests,
      linkLimit: new RateLimiter(10, 60_000),
      onLinkRequest: () => {
        // A current build is asking: whatever older one knocked before is being replaced.
        staleKnock = null;
        refreshExt();
        linkListeners.forEach((fn) => fn());
      },
      wantVersion,
      onLegacyAttempt: (version) => {
        const now = Date.now();
        const v = version || '0.1.x';
        staleKnock = { version: v, at: now };
        if (now - (staleLogged.get(v) ?? -Infinity) >= STALE_EXTENSION_MS) {
          staleLogged.set(v, now);
          extLog.warn(`옛 버전 Chrome 확장 프로그램(${v})이 연결을 시도했습니다. Chrome 확장 프로그램 화면(chrome://extensions) 맨 위의 [업데이트]를 누르세요.`);
        }
        refreshExt();
      },
      onAuthenticated: () => {
        staleKnock = null;
        const skipped = refusals.take();
        if (skipped) extLog.info(`Chrome 확장 프로그램이 연결 절차를 통과했습니다 (그 전에 줄로 남기지 않고 센 같은 실패가 ${skipped}번 있었습니다)`);
        refreshExt();
      },
      onHandshakeFailed: (f) => {
        const why = handshakeMeaning(f.code, f.reason, f.byPeer);
        const g = refusals.pass(`${f.byPeer ? 'p' : 's'}${f.code}:${f.reason}`);
        if (!g.write) return;
        const who = connLabel(f.tokenId);
        extLog.info(`Chrome 확장 프로그램 연결 실패${who ? ` (${who})` : ''}: ${why}${skippedNote(g.skipped, g.since)}`);
      },
    },
    console: {
      auth: consoleAuth,
      state: (session) => {
        // The open page polls this (every 1.5 s visible, 15 s hidden): main.ts asks when it last did.
        consoleSeenAt = Date.now();
        return consoleState(session, false);
      },
      newCode: (session) => consoleState(session, true),
      revokeDevice: (id) => revokeDevice(id),
      approveLink: (ref) => {
        const ok = linkRequests.approve(ref, (label) => mintMediaToken(label).token);
        refreshExt();
        return ok;
      },
      denyLink: (ref) => {
        const ok = linkRequests.deny(ref);
        refreshExt();
        return ok;
      },
      extensionCode: () => `rzx1:${server.port()}:${mintMediaToken('연결 코드').token}`,
      revokeToken: (id) => revokeMediaTokens(id) > 0,
      revokeAllTokens: () => revokeMediaTokens(),
    },
    port: () => server.port(),
  });

  // Signed /local requests and the server's proof of the secret (local-proof.ts) sit in front of http.ts.
  const localGuard = createLocalGuard({ secret: localSecret });
  const httpServer: Server = createHttpServer((req, res) => {
    if (localGuard.request(req, res)) handlers.onRequest(req, res);
  });
  httpServer.on('upgrade', (req, socket, head) => {
    if (localGuard.upgrade(req, socket)) handlers.onUpgrade(req, socket, head);
  });
  httpServer.on('clientError', (err, socket) => answerClientError(err as NodeJS.ErrnoException, socket));
  // Held-open local requests (hook bridge) may last ~10 minutes.
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 30_000;
  httpServer.keepAliveTimeout = 5_000;

  let started = false;
  let closing: Promise<void> | null = null;

  const listDevices = () => {
    const connected = new Set(hub.clients().map((c) => c.id));
    return devices.list().map((d) => ({ ...d, connected: connected.has(d.id) }));
  };
  const revokeDevice = (id: string) => {
    const ok = devices.revoke(id);
    if (ok) hub.disconnectDevice(id, CLOSE_REVOKED, 'revoked');
    return ok;
  };

  /**
   * `media.ext` / the console card / doctor. Priority: a connected extension (or one
   * that said it is out of date) as the module reports it, then a link request
   * waiting for [허용], then an older build's knock within STALE_EXTENSION_MS, else none.
   */
  const extensionStatus = (): ExtensionStatus => {
    const raw = store.rawValue('media') as { ext?: Partial<ExtensionStatus> } | null | undefined;
    const mod = raw && typeof raw === 'object' && raw.ext && typeof raw.ext === 'object' ? raw.ext : {};
    const port = server.port();
    const version = typeof mod.version === 'string' && mod.version ? { version: mod.version } : {};
    if (mod.state === 'stale') return { state: 'stale', staleVersion: mod.staleVersion || '?', wantVersion, port, ...version };
    const connected = mod.state === 'connected' || handlers.mediaConnections().size > 0;
    const unreached = typeof mod.unreached === 'number' && mod.unreached > 0 ? { unreached: mod.unreached } : {};
    if (connected) return { state: 'connected', wantVersion, port, ...version, ...unreached };
    const pending = linkRequests.pending();
    if (pending.length) return { state: 'pending', wantVersion, pendingCode: pending[pending.length - 1]!.code, port };
    if (staleKnock && Date.now() - staleKnock.at < STALE_EXTENSION_MS) return { state: 'stale', staleVersion: staleKnock.version, wantVersion, port };
    // The last connection that closed since this server started (the module keeps it).
    const last = mod.last && typeof mod.last === 'object' ? { last: mod.last } : {};
    return { state: 'none', wantVersion, port, ...last };
  };
  store.overlay('media', (raw) => ({ ...raw, ext: extensionStatus() }));
  function refreshExt(): void {
    store.refresh('media');
  }
  // Link requests and knocks expire on their own: re-check now and then (silent when unchanged).
  const extTimer = setInterval(refreshExt, 5000);
  extTimer.unref();

  /** Addresses for the pairing page: doctor-logic ranking, best first. */
  const consoleAddresses = (): { list: Array<Omit<ConsoleAddress, 'pairUrl'>>; noLan: boolean } => {
    const port = server.port();
    const h = config.host;
    if (h === '0.0.0.0' || h === '::' || h === '') {
      // Link-local (169.254.x.x) is never reachable from the tablet: leave it out.
      const ranked = rankedLanAddresses();
      const usable = ranked.filter((a) => a.kind !== 'link-local');
      const list = (usable.length ? usable : ranked).map((a) => ({ url: `http://${a.address}:${port}/`, address: a.address, iface: a.iface, kind: a.kind }));
      if (list.length) return { list, noLan: false };
      return { list: [{ url: `http://127.0.0.1:${port}/`, address: '127.0.0.1', iface: 'lo0', kind: 'loopback' }], noLan: true };
    }
    const shown = h.includes(':') ? `[${h}]` : h;
    return { list: [{ url: `http://${shown}:${port}/`, address: h, iface: '', kind: 'configured' }], noLan: false };
  };
  let qrCache = { text: '', svg: '' };
  /** Page state. Only `fresh` (an explicit request from the page) mints a pairing code. */
  const consoleState = (session: string | undefined, fresh: boolean): ConsoleState => {
    let code = pairing.active();
    if (fresh) {
      code = pairing.mint();
      log.info('새 연결 코드 발급 (맥 관리 화면)'); // never the code itself: logs end up in files
    }
    const { list, noLan } = consoleAddresses();
    const withPair = list.map((a) => ({ ...a, pairUrl: code ? `${a.url}pair?c=${code.code}` : `${a.url}pair` }));
    const primary = withPair[0]!;
    if (code && qrCache.text !== primary.pairUrl) qrCache = { text: primary.pairUrl, svg: renderQrSvg(primary.pairUrl) };
    const conns = handlers.mediaConnections();
    return {
      ok: true,
      code: code ? code.code : null,
      expiresAt: code ? code.expiresAt : 0,
      serverNow: Date.now(),
      autoCodeUntil: consoleAuth.autoCodeUntil(session),
      primary,
      others: withPair.slice(1),
      noLan,
      qrSvg: code ? qrCache.svg : '',
      devices: numberDevices(listDevices()).map((d) => ({ id: d.id, name: d.name, connected: d.connected, createdAt: d.createdAt, lastSeen: d.lastSeen, n: d.n })),
      ext: {
        ...extensionStatus(),
        staleAt: staleKnock && Date.now() - staleKnock.at < STALE_EXTENSION_MS ? staleKnock.at : 0,
        available: !!routes.matchWs('media', '/ext'),
        port: server.port(),
        folder: existsSync(join(EXTENSION_DIR, 'manifest.json')) ? EXTENSION_DIR : null,
        connections: [...conns.values()].reduce((a, b) => a + b, 0),
        tokens: mediaTokens.list().map((t) => ({ id: t.id, label: t.label, createdAt: t.createdAt, lastUsed: t.lastUsed, connected: conns.has(t.id) })),
        requests: linkRequests.pending().map(({ ref, code: c, label, fromExtension, expiresAt }) => ({ ref, code: c, label, fromExtension, expiresAt })),
      },
    };
  };
  const mintConsoleTicket = () => {
    const t = consoleAuth.mintTicket();
    return { ...t, url: consoleTicketUrl(server.port(), t.ticket) };
  };
  const mintMediaToken = (label = 'Chrome 확장 프로그램') => mediaTokens.mint(label);
  const revokeMediaTokens = (id?: string): number => {
    const ids = id === undefined ? mediaTokens.revokeAll() : mediaTokens.revoke(id) ? [id] : [];
    for (const x of ids) handlers.closeMediaToken(x);
    if (ids.length) log.info(`Chrome 확장 프로그램 연결 해제: ${ids.length}개`);
    return ids.length;
  };

  // Core's own local API (used by `npm run pair|devices|revoke`).
  const core = routes.routerFor('core');
  core.http('GET', '/status', (_req, _res, info) =>
    info.sendJson(200, {
      ok: true,
      build: assets.build,
      port: server.port(),
      urls: server.urls(),
      connections: hub.connectionCount(),
      devices: listDevices(),
      modules: moduleHost!.status().modules,
      ext: { ...extensionStatus(), available: !!routes.matchWs('media', '/ext'), tokens: mediaTokens.list().length },
    }),
  );
  core.http('POST', '/pair', (_req, _res, info) => {
    const code = pairing.mint();
    const urls = server.urls().map((u) => `${u}/pair?c=${code.code}`);
    log.info('새 연결 코드 발급 (npm run pair)');
    info.sendJson(200, { ok: true, code: code.code, expiresAt: code.expiresAt, urls });
  });
  // Ticket for the Mac-side pairing page (`npm run pair` opens the returned URL).
  core.http('POST', '/console-ticket', (_req, _res, info) => info.sendJson(200, { ok: true, ...mintConsoleTicket() }));
  core.http('GET', '/devices', (_req, _res, info) => info.sendJson(200, { ok: true, devices: listDevices() }));
  core.http('POST', '/devices/:id/revoke', (_req, _res, info) => {
    const ok = revokeDevice(info.params.id!);
    info.sendJson(ok ? 200 : 404, { ok });
  });
  core.http('DELETE', '/devices/:id', (_req, _res, info) => {
    const ok = revokeDevice(info.params.id!);
    info.sendJson(ok ? 200 : 404, { ok });
  });

  const server: ResurrectionServer = {
    config,
    paths,
    localSecret,
    store,
    director,
    devices,
    async start() {
      if (started) throw new Error('already started');
      started = true;
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          httpServer.off('listening', onListening);
          started = false; // e.g. EADDRINUSE: main.ts may try again later
          reject(err);
        };
        const onListening = () => {
          httpServer.off('error', onError);
          resolve();
        };
        httpServer.once('error', onError);
        httpServer.once('listening', onListening);
        httpServer.listen(config.port, config.host);
      });
      httpServer.on('error', (err) => log.error('HTTP 서버 오류', err));
      if (opts.watchAssets) {
        assets.watch((build) => {
          log.info(`클라이언트 빌드 변경: ${build} — 태블릿을 새로고침합니다`);
          hub.rehello();
        });
      }
      const entries = (opts.modules ?? Object.keys(config.modules).filter((id) => config.modules[id] !== false)).map((m) =>
        typeof m === 'string' ? { id: m, config: config.modules[m] ?? {} } : { module: m, config: config.modules[m.id] ?? {} },
      );
      await moduleHost!.startAll(entries);
      const running = moduleHost!.status().modules.filter((m) => m.ok).map((m) => m.id);
      if (!opts.quietStartup && running.length) log.info(`모듈 시작: ${running.join(', ')}`);
      return { port: server.port(), host: config.host };
    },
    close() {
      if (closing) return closing;
      closing = (async () => {
        log.info('종료하는 중…');
        clearInterval(extTimer);
        await new Promise<void>((resolve) => {
          httpServer.close(() => resolve());
          // Release keep-alive sockets and the held-open requests promptly.
          setTimeout(() => httpServer.closeAllConnections(), 1500).unref();
          httpServer.closeIdleConnections();
          hub.closeAll(CLOSE_SHUTDOWN, 'server shutdown');
          polls.closeAll();
          for (const c of allSockets()) c.close(CLOSE_SHUTDOWN, 'server shutdown');
          setTimeout(() => {
            for (const c of allSockets()) c.terminate();
          }, 1000).unref();
        });
        await moduleHost!.stopAll();
        hub.dispose();
        assets.close();
        wss.close();
        for (const s of localServers.values()) s.close();
        devices.flush();
        mediaTokens.flush();
      })();
      return closing;
    },
    port() {
      const a = httpServer.address();
      return a && typeof a === 'object' ? a.port : config.port;
    },
    build: () => assets.build,
    urls: () => baseUrls(config.host, server.port()),
    mintPairingCode: () => pairing.mint(),
    activePairingCode: () => pairing.active(),
    listDevices,
    revokeDevice,
    onPaired(fn) {
      pairedListeners.push(fn);
    },
    mintConsoleTicket,
    mintMediaToken,
    revokeMediaTokens,
    onExtensionLinkRequest(fn) {
      linkListeners.push(fn);
    },
    consoleSeenAt: () => consoleSeenAt,
    extensionStatus,
  };
  return server;
}

/** 1-based pairing order (oldest first), kept in the list's own order. */
function numberDevices<T extends { id: string; createdAt: number }>(list: T[]): Array<T & { n: number }> {
  const order = [...list].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  const n = new Map(order.map((d, i) => [d.id, i + 1]));
  return list.map((d) => ({ ...d, n: n.get(d.id)! }));
}
