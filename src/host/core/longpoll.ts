/*
 * Long-poll transport (ARCHITECTURE §4), same envelope as the WebSocket.
 *
 *   GET  /api/poll            → {sid, msgs:[hello, state]}   (new session)
 *   GET  /api/poll?sid=S&rev=N → {sid, msgs:[…]}  held up to pollWaitMs while empty
 *   POST /api/send  {sid, msgs:[…]} → {ok:true}; acks arrive via the next poll
 *
 * `rev` is the highest revision the client has applied. If it differs from
 * what this session last delivered, a response was lost in transit and the
 * session resynchronises by sending a fresh `state` first.
 * An unknown `sid` (server restarted, session expired) starts a new session.
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ServerMsg } from '../../shared/protocol.js';
import type { Conn, Hub, Timing } from './hub.js';
import { readJson, sendJson } from './local.js';
import type { StateStore } from './store.js';

const MAX_QUEUE = 300;

export class PollConn implements Conn {
  readonly id = randomBytes(12).toString('base64url');
  readonly transport = 'poll' as const;
  view: Conn['view'] = null;
  lastSeen = Date.now();
  deliveredRev = 0;
  closed = false;
  private queue: ServerMsg[] = [];
  private waiting: { res: ServerResponse; timer: NodeJS.Timeout } | null = null;

  constructor(
    readonly deviceId: string,
    readonly deviceName: string,
    private store: StateStore,
    private timing: Timing,
  ) {}

  send(msg: ServerMsg): void {
    if (this.closed) return;
    if (msg.t === 'state') {
      // A full state supersedes queued states and patches.
      this.queue = this.queue.filter((m) => m.t !== 'state' && m.t !== 'patch');
    } else if (msg.t === 'ping') {
      this.queue = this.queue.filter((m) => m.t !== 'ping');
    }
    this.queue.push(msg);
    if (this.queue.length > MAX_QUEUE) {
      this.queue = this.queue.filter((m) => m.t !== 'state' && m.t !== 'patch' && m.t !== 'ping');
      this.queue.push({ t: 'state', ...this.store.snapshot() });
    }
    if (this.waiting) this.flush();
  }

  /** Attach a poll request; answers now if anything is queued, otherwise holds it. */
  poll(res: ServerResponse, clientRev: number): void {
    this.lastSeen = Date.now();
    if (this.waiting) this.flush(); // never hold two requests
    if (clientRev !== this.deliveredRev) this.send({ t: 'state', ...this.store.snapshot() });
    if (this.queue.length) {
      this.respond(res);
      return;
    }
    const timer = setTimeout(() => {
      if (this.waiting && this.waiting.res === res) this.flush();
    }, this.timing.pollWaitMs);
    timer.unref();
    this.waiting = { res, timer };
    res.on('close', () => {
      if (this.waiting && this.waiting.res === res) {
        clearTimeout(this.waiting.timer);
        this.waiting = null;
        this.lastSeen = Date.now();
      }
    });
  }

  close(): void {
    this.closed = true;
    if (this.waiting) this.flush();
  }

  isDead(now: number): boolean {
    return this.closed || (!this.waiting && now - this.lastSeen > this.timing.pollTtlMs);
  }

  private flush(): void {
    const w = this.waiting;
    if (!w) return;
    this.waiting = null;
    clearTimeout(w.timer);
    this.lastSeen = Date.now();
    this.respond(w.res);
  }

  private respond(res: ServerResponse): void {
    const msgs = this.queue;
    this.queue = [];
    for (const m of msgs) {
      if ((m.t === 'state' || m.t === 'patch') && m.rev > this.deliveredRev) this.deliveredRev = m.rev;
    }
    sendJson(res, 200, { sid: this.id, msgs });
  }
}

export class PollSessions {
  private sessions = new Map<string, PollConn>();

  constructor(
    private hub: Hub,
    private store: StateStore,
    private timing: Timing,
  ) {}

  handlePoll(res: ServerResponse, url: URL, device: { id: string; name: string }): void {
    const sid = url.searchParams.get('sid');
    const revParam = Number(url.searchParams.get('rev'));
    let conn = sid ? this.sessions.get(sid) : undefined;
    if (conn && (conn.closed || conn.deviceId !== device.id)) conn = undefined;
    if (!conn) {
      conn = new PollConn(device.id, device.name, this.store, this.timing);
      this.sessions.set(conn.id, conn);
      this.hub.add(conn); // queues hello + state
      const c = conn;
      const sweep = setInterval(() => {
        if (c.closed || !this.sessions.has(c.id)) {
          clearInterval(sweep);
          this.sessions.delete(c.id);
        }
      }, this.timing.pollTtlMs);
      sweep.unref();
      conn.deliveredRev = this.store.rev; // the queued state is the baseline
      conn.poll(res, conn.deliveredRev);
      return;
    }
    conn.poll(res, Number.isFinite(revParam) ? revParam : -1);
  }

  async handleSend(req: IncomingMessage, res: ServerResponse, device: { id: string }): Promise<void> {
    const body = await readJson<{ sid?: unknown; msgs?: unknown }>(req, 64 * 1024);
    const conn = typeof body?.sid === 'string' ? this.sessions.get(body.sid) : undefined;
    if (!conn || conn.closed || conn.deviceId !== device.id) {
      sendJson(res, 409, { ok: false, error: 'unknown session' });
      return;
    }
    const msgs = Array.isArray(body.msgs) ? body.msgs.slice(0, 50) : [];
    for (const m of msgs) this.hub.receive(conn, m);
    sendJson(res, 200, { ok: true });
  }

  /** Called when the hub dropped a connection (dead, revoked, shutdown). */
  forget(conn: Conn): void {
    this.sessions.delete(conn.id);
  }

  closeAll(): void {
    for (const c of this.sessions.values()) c.close();
    this.sessions.clear();
  }
}
