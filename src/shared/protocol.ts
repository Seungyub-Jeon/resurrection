/*
 * Wire protocol shared by host and client (ARCHITECTURE §4).
 *
 * This file is compiled into BOTH the Node host and the ES5 tablet bundle,
 * so it may only contain types and plain ES5-safe constants. No imports.
 *
 * Every message is a flat JSON object whose `t` field names its kind:
 *   {"t":"hello","build":"…","deviceId":"…","serverTime":0,"pollMs":25000}
 */

/** Default listener port (ARCHITECTURE §5). */
export var DEFAULT_PORT = 8787;
/** Server sends `ping` this often on every connection (ms). */
export var PING_INTERVAL_MS = 20000;
/** A connection with no inbound traffic for this long is considered dead (ms). */
export var DEAD_AFTER_MS = 50000;
/** Long-poll requests are held at most this long when nothing changes (ms). */
export var POLL_WAIT_MS = 25000;
/** A long-poll session that has not polled for this long is dropped (ms). */
export var POLL_SESSION_TTL_MS = 60000;
/** Minimum interval between two broadcasts of the same slice (ms) — at most 4/s. */
export var SLICE_MIN_INTERVAL_MS = 250;

/** Cookie that carries the device token. */
export var DEVICE_COOKIE = 'rz_device';

/** Paths. */
export var PATH_WS = '/ws';
export var PATH_POLL = '/api/poll';
export var PATH_SEND = '/api/send';
export var PATH_ALIVE = '/api/alive';

/** Slice names owned by the core. */
export var SLICE_DIRECTOR = 'director';
export var SLICE_CORE = 'core';
/** Surface shown when there is no pin and no hint. */
export var DEFAULT_SURFACE = 'ambient';

/** Application-level WebSocket close codes. */
export var CLOSE_UNAUTHORIZED = 4401;
export var CLOSE_REVOKED = 4403;
export var CLOSE_SHUTDOWN = 1001;

// ---------------------------------------------------------------- shared shapes

export type SliceMap = { [slice: string]: unknown };

/** "The user is needed on this surface" (e.g. an agent waits for an answer). Raise it only for that: a hint makes
 *  the director urgent, and an urgent director moves every tablet to the surface until the hint is withdrawn. */
export interface SurfaceHint {
  surface: string;
  priority: number;
  reason: string;
}

export interface Attention {
  title: string;
  detail?: string;
  surface: string;
  level: 'info' | 'urgent';
}

export interface DirectorHint extends SurfaceHint {
  module: string;
}

export interface DirectorAttention extends Attention {
  key: string;
  module: string;
  /** Epoch ms when this attention item was first raised. */
  since: number;
}

/** Value of the `director` slice (ARCHITECTURE §7). */
export interface DirectorState {
  surface: string;
  pinned: string | null;
  /** True when `surface` comes from a hint (something waits for the user's answer) and no pin is set: the only
   *  case in which a tablet switches screens by itself. */
  urgent: boolean;
  hints: DirectorHint[];
  attention: DirectorAttention[];
}

/** Value of the `core` slice: health of the host modules. */
export interface CoreState {
  modules: Array<{ id: string; ok: boolean; error?: string }>;
}

// ---------------------------------------------------------------- server → client

export interface HelloMsg {
  t: 'hello';
  build: string;
  deviceId: string;
  serverTime: number;
  /** Maximum time the server holds a long-poll request (ms). */
  pollMs: number;
}
export interface StateMsg {
  t: 'state';
  rev: number;
  slices: SliceMap;
}
export interface PatchMsg {
  t: 'patch';
  rev: number;
  slice: string;
  value: unknown;
}
export interface AckMsg {
  t: 'ack';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}
export interface PingMsg {
  t: 'ping';
  ts: number;
}
export type ServerMsg = HelloMsg | StateMsg | PatchMsg | AckMsg | PingMsg;

// ---------------------------------------------------------------- client → server

export interface ActMsg {
  t: 'act';
  id: string;
  module: string;
  name: string;
  args?: unknown;
}
export interface PongMsg {
  t: 'pong';
  ts: number;
}
export interface ViewMsg {
  t: 'view';
  surface: string;
  visible: boolean;
}
/** A client-side error report: shown in the server terminal so tablet-only failures become visible. */
export interface LogMsg {
  t: 'log';
  level: 'error' | 'warn';
  msg: string;
  stack?: string;
}
export type ClientMsg = ActMsg | PongMsg | ViewMsg | LogMsg;

// ---------------------------------------------------------------- long-poll bodies

/** Response of `GET /api/poll?sid=…&rev=…`. */
export interface PollResponse {
  sid: string;
  msgs: ServerMsg[];
}
/** Body of `POST /api/send`. */
export interface SendBody {
  sid: string;
  msgs: ClientMsg[];
}
