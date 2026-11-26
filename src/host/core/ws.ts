/*
 * WebSocket transport for tablets (`/ws`). Speaks the §4 envelope as text frames.
 */
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import type { ServerMsg } from '../../shared/protocol.js';
import type { Conn, Hub, Timing } from './hub.js';

const MAX_INBOUND = 64 * 1024;
/**
 * Outbound back-pressure: while more than this is queued for a slow or wedged tablet,
 * state patches are skipped (not queued without bound) and the connection is marked
 * stale; the next message after it drains is preceded by a full `state` snapshot —
 * the same resync a reconnect gets (§4), so skipping patches loses nothing.
 */
export const MAX_BUFFERED_BYTES = 1024 * 1024;

export class WsConn implements Conn {
  readonly id = 'w' + randomBytes(6).toString('hex');
  readonly transport = 'ws' as const;
  view: Conn['view'] = null;
  lastSeen = Date.now();
  /** Patches were skipped under back-pressure; a full state must go out before anything else. */
  stale = false;

  constructor(
    private socket: WebSocket,
    readonly deviceId: string,
    readonly deviceName: string,
    private timing: Timing,
    /** Full `state` message for a resync (Hub.stateMsg). Without it there is no skipping. */
    private resync?: () => ServerMsg,
  ) {}

  send(msg: ServerMsg): void {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    if (this.resync) {
      const congested = this.socket.bufferedAmount > MAX_BUFFERED_BYTES;
      if (msg.t === 'patch' || msg.t === 'state') {
        if (congested) {
          this.stale = true;
          return;
        }
        // A fresh snapshot carries this patch's value and every one skipped before it.
        if (this.stale) msg = this.resync();
        this.stale = false;
      } else if (this.stale && !congested) {
        this.stale = false;
        this.write(this.resync());
      }
    }
    this.write(msg);
  }

  private write(msg: ServerMsg): void {
    try {
      this.socket.send(JSON.stringify(msg));
    } catch {
      /* socket died between the check and the write; the reaper will collect it */
    }
  }

  close(code: number, reason: string): void {
    try {
      if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) this.socket.close(code, reason);
      // Do not wait forever for a close handshake from a frozen tablet.
      setTimeout(() => this.socket.terminate(), 2000).unref();
    } catch {
      this.socket.terminate();
    }
  }

  isDead(now: number): boolean {
    return this.socket.readyState !== WebSocket.OPEN || now - this.lastSeen > this.timing.deadMs;
  }
}

/** Wire a freshly upgraded tablet socket into the hub. */
export function attachTabletSocket(hub: Hub, socket: WebSocket, device: { id: string; name: string }, timing: Timing, onSeen: () => void): void {
  const conn = new WsConn(socket, device.id, device.name, timing, () => hub.stateMsg());
  socket.on('message', (data, isBinary) => {
    if (isBinary) return;
    const text = data.toString();
    if (text.length > MAX_INBOUND) return;
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    onSeen();
    hub.receive(conn, msg);
  });
  // Protocol-level pongs also prove liveness.
  socket.on('pong', () => {
    conn.lastSeen = Date.now();
  });
  socket.on('close', () => hub.remove(conn));
  socket.on('error', () => hub.remove(conn));
  hub.add(conn);
}
