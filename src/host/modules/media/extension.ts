/*
 * One WebSocket from the browser extension's service worker.
 *
 * Owns the framing, the heartbeat and the request/response bookkeeping for
 * commands, and feeds the engine. The engine does not know it is a socket.
 */
import type { WebSocket } from 'ws';
import { cleanVersion } from '../../core/extension-info.js';
import { logSafe } from '../../core/log.js';
import type { MediaEngine, CommandResult } from './engine.js';
import type { LinkEnd, LinkLog } from './linklog.js';
import { MAX_FRAME_BYTES, PROTO, sanitizeCaption, sanitizeCaptionLines, sanitizeDiag, sanitizeMeta, sanitizeTick } from './wire.js';

export interface LinkOptions {
  commandTimeoutMs: number;
  /** Drop the connection when nothing was heard for this long (the extension pings every 20 s). */
  deadAfterMs: number;
  /** The repository extension's manifest version, sent in our hello (the extension compares it). */
  wantVersion?: string;
  /** How long to wait for the {t:'diag'} frame a hello announced before logging without it. */
  diagWaitMs?: number;
}

export const DEFAULT_LINK_OPTIONS: LinkOptions = { commandTimeoutMs: 4000, deadAfterMs: 60_000 };

export class ExtensionLink {
  private pending = new Map<number, { resolve: (r: CommandResult) => void; timer: NodeJS.Timeout }>();
  private seq = 0;
  private lastHeard = Date.now();
  private reaper: NodeJS.Timeout;
  private tabs = new Set<string>();
  ext: { version?: string; id?: string } = {};
  closed = false;
  readonly openedAt = Date.now();
  /** Set when this side closes, so the log can say why (the close frame alone cannot). */
  private ending: LinkEnd | null = null;
  /** The open line: waiting for the diag frame a hello announced, then written once. */
  private openLogged = false;
  /** The last {t:'reach'} count: YouTube tabs the extension could not get into. */
  private unreached = 0;
  private diagTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly id: string,
    private socket: WebSocket,
    private engine: MediaEngine,
    private opts: LinkOptions,
    private log: { warn(m: string, ...r: unknown[]): void; info(m: string, ...r: unknown[]): void },
    private onClosed: (link: ExtensionLink) => void,
    private linkLog: LinkLog | null = null,
    /** The media token id the core's handshake accepted (logged as "연결 #<id>"). */
    readonly tokenId = '',
  ) {
    engine.addConn(id);
    socket.on('message', (data, isBinary) => this.onMessage(data, isBinary));
    socket.on('close', (code: number, reason: Buffer) => this.cleanup({ by: 'peer', code, reason: String(reason ?? '').slice(0, 40) }));
    // `ws` always emits 'close' after 'error' (with 1006 when the peer just vanished): clean up there.
    socket.on('error', () => undefined);
    this.reaper = setInterval(() => {
      if (Date.now() - this.lastHeard > this.opts.deadAfterMs) {
        this.log.warn(`Chrome 확장 프로그램이 응답하지 않아 연결을 끊습니다 (${this.id})`);
        this.ending = { by: 'server', code: 1006, reason: '', cause: 'no-response' };
        this.socket.terminate();
        this.cleanup();
      }
    }, Math.max(1000, Math.min(15_000, Math.floor(this.opts.deadAfterMs / 4))));
    this.reaper.unref();
    this.write({ t: 'hello', proto: PROTO, now: Date.now(), wantVersion: this.opts.wantVersion ?? '' });
  }

  private write(msg: unknown): void {
    if (this.closed || this.socket.readyState !== 1) return;
    try {
      this.socket.send(JSON.stringify(msg));
    } catch {
      /* the close handler will clean up */
    }
  }

  close(code = 1001, reason = 'shutdown'): void {
    this.ending ??= { by: 'server', code, reason, cause: 'shutdown' };
    try {
      this.socket.close(code, reason);
      setTimeout(() => this.socket.terminate(), 1000).unref();
    } catch {
      this.socket.terminate();
    }
    this.cleanup();
  }

  private cleanup(end?: LinkEnd): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.reaper);
    if (this.diagTimer) clearTimeout(this.diagTimer);
    this.logOpen(null, this.diagTimer !== null);
    this.linkLog?.closed({ version: this.ext.version ? cleanVersion(this.ext.version) : '', tokenId: this.tokenId, openedAt: this.openedAt, end: this.ending ?? end ?? { by: 'peer', code: 0, reason: '' } });
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: 'disconnected' });
    }
    this.pending.clear();
    this.engine.removeConn(this.id);
    this.onClosed(this);
  }

  /** Send a command to one browser tab and wait for its result. */
  request(tabId: number, cmd: string, args: unknown): Promise<CommandResult> {
    if (this.closed) return Promise.resolve({ ok: false, error: 'disconnected' });
    const id = ++this.seq;
    return new Promise<CommandResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: 'timeout' });
      }, this.opts.commandTimeoutMs);
      this.pending.set(id, { resolve, timer });
      this.write({ t: 'cmd', id, tab: tabId, cmd, args });
    });
  }

  private onMessage(data: unknown, isBinary: boolean): void {
    if (isBinary || this.closed) return;
    const text = String(data);
    if (text.length > MAX_FRAME_BYTES) {
      this.ending = { by: 'server', code: 1009, reason: '', cause: 'too-big' };
      this.socket.close(1009, 'frame too large');
      return;
    }
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!m || typeof m !== 'object') return;
    this.lastHeard = Date.now();
    switch (m.t) {
      case 'hello': {
        const e = (m.ext && typeof m.ext === 'object' ? m.ext : {}) as Record<string, unknown>;
        this.ext = { version: typeof e.version === 'string' ? e.version.slice(0, 20) : undefined, id: typeof e.id === 'string' ? e.id.slice(0, 40) : undefined };
        const v = cleanVersion(e.version);
        if (v) this.engine.setConnInfo(this.id, { version: v });
        if (m.proto !== PROTO) this.log.warn(`Chrome 확장 프로그램의 프로토콜 버전이 다릅니다: ${logSafe(m.proto, 32)} (Resurrection ${PROTO})`);
        // 0.3.2+ announce a {t:'diag'} frame right behind the hello: log the open line with it.
        if (m.diag === 1 && !this.openLogged && !this.diagTimer) {
          this.diagTimer = setTimeout(() => this.logOpen(null, true), this.opts.diagWaitMs ?? 3000);
          this.diagTimer.unref();
        } else this.logOpen(null);
        return;
      }
      case 'diag': {
        if (this.diagTimer) clearTimeout(this.diagTimer);
        this.diagTimer = null;
        this.logOpen(sanitizeDiag(m.d), true);
        return;
      }
      case 'stale': {
        // The extension runs an older build than its folder holds (loaded before a `git pull`).
        const running = cleanVersion(m.version) || '?';
        const disk = cleanVersion(m.disk);
        this.engine.setConnInfo(this.id, { staleVersion: running });
        this.log.warn(`Chrome 확장 프로그램이 옛 버전(${running})으로 실행 중입니다${disk ? ` (폴더에는 ${disk})` : ''}. Chrome 확장 프로그램 화면(chrome://extensions) 맨 위의 [업데이트]를 누르세요.`);
        return;
      }
      case 'reach': {
        // 0.3.4+: YouTube video tabs the extension could not get a working page script into.
        const n = Math.max(0, Math.min(99, Math.floor(Number(m.n)) || 0));
        if (n > 0 && n !== this.unreached) this.log.info(`Chrome 확장 프로그램이 유튜브 탭 ${n}개에 닿지 못했습니다 — 그 탭을 새로고침해야 합니다.`);
        else if (n === 0 && this.unreached > 0) this.log.info('Chrome 확장 프로그램이 닿지 못하던 유튜브 탭이 이제 없습니다.');
        this.unreached = n;
        this.engine.setConnInfo(this.id, { unreached: n });
        return;
      }
      case 'ping':
        this.write({ t: 'pong', now: Date.now() });
        return;
      case 'meta': {
        const tabId = this.tabId(m.tab);
        const meta = sanitizeMeta(m.meta);
        if (tabId === null || !meta) return;
        const key = this.engine.upsertTab(this.id, tabId, (cmd, args) => this.request(tabId, cmd, args));
        this.tabs.add(key);
        this.engine.setMeta(key, meta);
        return;
      }
      case 'tick': {
        const tabId = this.tabId(m.tab);
        const tick = sanitizeTick(m.s);
        if (tabId === null || !tick) return;
        this.engine.setTick(this.engine.tabKey(this.id, tabId), tick);
        return;
      }
      case 'captions': {
        const tabId = this.tabId(m.tab);
        const info = sanitizeCaption(m.c);
        if (tabId === null || !info) return;
        const lines = m.lines === undefined ? null : sanitizeCaptionLines(m.lines);
        this.engine.setCaptions(this.engine.tabKey(this.id, tabId), info, lines);
        return;
      }
      case 'gone': {
        const tabId = this.tabId(m.tab);
        if (tabId === null) return;
        const key = this.engine.tabKey(this.id, tabId);
        this.tabs.delete(key);
        this.engine.removeTab(key);
        return;
      }
      case 'result': {
        const id = Number(m.id);
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.resolve({ ok: m.ok === true, error: typeof m.error === 'string' ? m.error.slice(0, 120) : undefined });
        return;
      }
      default:
        return;
    }
  }

  /** Write the "연결:" line once (on hello, on the diag that follows it, or before the close line). */
  private logOpen(diag: ReturnType<typeof sanitizeDiag>, hasDiag = false): void {
    if (this.openLogged || !this.linkLog) return;
    this.openLogged = true;
    this.linkLog.opened({ version: this.ext.version ? cleanVersion(this.ext.version) : '', tokenId: this.tokenId, diag, hasDiag });
  }

  private tabId(v: unknown): number | null {
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
  }
}
