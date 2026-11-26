/*
 * Connection hub: one place that knows every tablet connection regardless of
 * transport (WebSocket or long-poll), fans out store changes, sends pings,
 * reaps dead connections and routes inbound messages.
 */
import {
  DEAD_AFTER_MS,
  PING_INTERVAL_MS,
  POLL_SESSION_TTL_MS,
  POLL_WAIT_MS,
  SLICE_MIN_INTERVAL_MS,
  type AckMsg,
  type ActMsg,
  type ClientMsg,
  type ServerMsg,
} from '../../shared/protocol.js';
import { logSafe } from './log.js';
import type { StateStore } from './store.js';
import type { DeviceInfo, Logger } from './types.js';

export interface Conn {
  readonly id: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly transport: 'ws' | 'poll';
  view: { surface: string; visible: boolean } | null;
  lastSeen: number;
  /** Queue or write a message. Must never throw. */
  send(msg: ServerMsg): void;
  /** Close the connection (code is a WebSocket close code; poll ignores it). */
  close(code: number, reason: string): void;
  /** True when the transport considers itself dead (checked by the reaper). */
  isDead(now: number): boolean;
}

/** Protocol timings; overridable so tests do not have to wait 20 s. */
export interface Timing {
  pingMs: number;
  deadMs: number;
  pollWaitMs: number;
  pollTtlMs: number;
  sliceMinMs: number;
}

export const DEFAULT_TIMING: Timing = {
  pingMs: PING_INTERVAL_MS,
  deadMs: DEAD_AFTER_MS,
  pollWaitMs: POLL_WAIT_MS,
  pollTtlMs: POLL_SESSION_TTL_MS,
  sliceMinMs: SLICE_MIN_INTERVAL_MS,
};

export type ActionDispatcher = (msg: ActMsg, who: DeviceInfo) => Promise<AckMsg>;

export class Hub {
  private conns = new Map<string, Conn>();
  private pending = new Map<string, NodeJS.Timeout>();
  private lastSent = new Map<string, number>();
  private pingTimer: NodeJS.Timeout;
  private unsubscribe: () => void;
  private changeListeners = new Set<() => void>();

  constructor(
    private store: StateStore,
    private getBuild: () => string,
    private dispatch: ActionDispatcher,
    private log: Logger,
    private timing: Timing = DEFAULT_TIMING,
  ) {
    this.unsubscribe = store.subscribe((slice) => this.onSliceChange(slice));
    this.pingTimer = setInterval(() => this.tick(), timing.pingMs);
    this.pingTimer.unref();
  }

  /** Register a connection and greet it with hello + full state. */
  add(conn: Conn): void {
    this.conns.set(conn.id, conn);
    conn.send(this.hello(conn.deviceId));
    conn.send(this.stateMsg());
    this.log.info(`연결: ${logSafe(conn.deviceName, 80)} (${conn.transport})`);
    this.emitChange();
  }

  remove(conn: Conn): void {
    if (this.conns.delete(conn.id)) {
      this.log.info(`연결 끊김: ${logSafe(conn.deviceName, 80)} (${conn.transport})`);
      this.emitChange();
    }
  }

  /** Full state snapshot (sent on connect, and to resync a connection that skipped patches). */
  stateMsg(): ServerMsg {
    return { t: 'state', ...this.store.snapshot() };
  }

  hello(deviceId: string): ServerMsg {
    return { t: 'hello', build: this.getBuild(), deviceId, serverTime: Date.now(), pollMs: this.timing.pollWaitMs };
  }

  /** Re-send hello to everyone (build id changed). */
  rehello(): void {
    for (const c of this.conns.values()) c.send(this.hello(c.deviceId));
  }

  /** Handle a parsed message from a connection. */
  receive(conn: Conn, raw: unknown): void {
    conn.lastSeen = Date.now();
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as ClientMsg;
    switch (msg.t) {
      case 'pong':
        return;
      case 'view':
        if (typeof msg.surface === 'string' && msg.surface.length <= 64) {
          conn.view = { surface: msg.surface, visible: msg.visible !== false };
          this.emitChange();
        }
        return;
      case 'log': {
        // at most 30 reports per minute per connection, each capped: a looping tablet must not flood the terminal
        const now = Date.now();
        const c = conn as unknown as { logWindow?: number; logCount?: number };
        if (!c.logWindow || now - c.logWindow > 60_000) {
          c.logWindow = now;
          c.logCount = 0;
        }
        if ((c.logCount = (c.logCount ?? 0) + 1) > 30) return;
        // Everything here is tablet-supplied: no control/escape sequences may reach the terminal.
        const text = logSafe(String(msg.msg ?? '').slice(0, 2000), 300);
        const stack = typeof msg.stack === 'string' ? logSafe(msg.stack.slice(0, 4000)).replace(/\s+/g, ' ').slice(0, 400) : '';
        const line = `[태블릿 ${logSafe(conn.deviceName, 80)}] ${text}${stack ? ' | ' + stack : ''}`;
        if (msg.level === 'warn') this.log.warn(line);
        else this.log.error(line);
        return;
      }
      case 'act': {
        if (typeof msg.id !== 'string' || msg.id.length > 64) return;
        const who = this.deviceInfo(conn.deviceId, conn);
        this.dispatch(msg, who).then(
          (ack) => conn.send(ack),
          (err) => conn.send({ t: 'ack', id: msg.id, ok: false, error: String((err as Error)?.message ?? err) }),
        );
        return;
      }
      default:
        return;
    }
  }

  /** Close every connection belonging to a device (revoked). */
  disconnectDevice(deviceId: string, code: number, reason: string): void {
    for (const c of [...this.conns.values()]) {
      if (c.deviceId === deviceId) {
        c.close(code, reason);
        this.remove(c);
      }
    }
  }

  closeAll(code: number, reason: string): void {
    for (const c of [...this.conns.values()]) {
      c.close(code, reason);
      this.remove(c);
    }
  }

  connectionCount(): number {
    return this.conns.size;
  }

  /** One entry per connected device. */
  clients(): DeviceInfo[] {
    const byDevice = new Map<string, DeviceInfo>();
    for (const c of this.conns.values()) {
      const cur = byDevice.get(c.deviceId);
      if (cur) {
        cur.connections++;
        if (c.transport === 'ws') cur.transport = 'ws';
        if (c.view) cur.view = { ...c.view };
      } else {
        byDevice.set(c.deviceId, this.deviceInfo(c.deviceId, c));
      }
    }
    return [...byDevice.values()];
  }

  /** Called whenever the set of clients or their views change. */
  onClientsChange(fn: () => void): () => void {
    this.changeListeners.add(fn);
    return () => this.changeListeners.delete(fn);
  }

  dispose(): void {
    clearInterval(this.pingTimer);
    this.unsubscribe();
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
  }

  private deviceInfo(deviceId: string, conn: Conn): DeviceInfo {
    let connections = 0;
    for (const c of this.conns.values()) if (c.deviceId === deviceId) connections++;
    return {
      id: deviceId,
      name: conn.deviceName,
      transport: conn.transport,
      view: conn.view ? { ...conn.view } : null,
      connections,
    };
  }

  private emitChange(): void {
    for (const fn of this.changeListeners) {
      try {
        fn();
      } catch (err) {
        this.log.error('clients listener failed', err);
      }
    }
  }

  // Per-slice throttle: leading edge immediately, then at most one trailing
  // broadcast per sliceMinMs carrying the latest value and rev.
  private onSliceChange(slice: string): void {
    if (this.pending.has(slice)) return;
    const now = Date.now();
    const last = this.lastSent.get(slice) ?? 0;
    const wait = last + this.timing.sliceMinMs - now;
    if (wait <= 0) {
      this.flushSlice(slice);
    } else {
      const t = setTimeout(() => {
        this.pending.delete(slice);
        this.flushSlice(slice);
      }, wait);
      t.unref();
      this.pending.set(slice, t);
    }
  }

  private flushSlice(slice: string): void {
    this.lastSent.set(slice, Date.now());
    const value = this.store.get(slice);
    const msg: ServerMsg = { t: 'patch', rev: this.store.sliceRev(slice), slice, value: value === undefined ? null : value };
    for (const c of this.conns.values()) c.send(msg);
  }

  private tick(): void {
    const now = Date.now();
    for (const c of [...this.conns.values()]) {
      if (c.isDead(now)) {
        this.log.warn(`응답 없는 연결 정리: ${logSafe(c.deviceName, 80)} (${c.transport})`);
        c.close(1001, 'dead');
        this.remove(c);
        continue;
      }
      c.send({ t: 'ping', ts: now });
    }
  }
}
