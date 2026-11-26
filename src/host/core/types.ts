/*
 * Public interfaces for host module authors (ARCHITECTURE §6).
 * Import from here: `import type { HostModule, ModuleContext } from '../../core/types.js'`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebSocket } from 'ws';
import type { Attention, SurfaceHint } from '../../shared/protocol.js';
import type { Platform } from './platform/types.js';

export type { Attention, SurfaceHint } from '../../shared/protocol.js';
export type { Platform, TerminalControl } from './platform/types.js';

/** A paired tablet, as seen by modules. */
export interface DeviceInfo {
  /** Stable device id (from pairing). */
  id: string;
  /** Human-readable name derived from the user agent at pairing time. */
  name: string;
  /** How the device is currently connected, or null for an action-less lookup. */
  transport: 'ws' | 'poll' | null;
  /** Surface the device last reported via `view`, if any. */
  view: { surface: string; visible: boolean } | null;
  /** Number of open connections from this device. */
  connections: number;
}

export interface Logger {
  debug(msg: string, ...rest: unknown[]): void;
  info(msg: string, ...rest: unknown[]): void;
  warn(msg: string, ...rest: unknown[]): void;
  error(msg: string, ...rest: unknown[]): void;
}

/** Passed to every action. `signal` aborts when the core gives up on the action (its 30 s timeout). */
export interface ActionContext {
  signal: AbortSignal;
}

export type ActionHandler = (args: unknown, who: DeviceInfo, ctx: ActionContext) => unknown | Promise<unknown>;

export interface HostModule {
  /** Equals the slice name. Lowercase letters, digits and '-'; not `core` or `director`. */
  id: string;
  start(ctx: ModuleContext): void | Promise<void>;
  stop?(): void | Promise<void>;
  actions?: { [name: string]: ActionHandler };
}

export interface ModuleContext {
  /** Replace the module's main slice (`<id>`). Value must be JSON-serialisable. */
  setState(value: unknown): void;
  /** Replace an auxiliary slice `<id>.<name>`. */
  setSlice(name: string, value: unknown): void;
  /** Current value of the main slice. */
  getState(): unknown;
  /** Suggest a surface to the director (one hint per module; null withdraws it). */
  hint(h: SurfaceHint | null): void;
  /** Raise (or with null, clear) an attention banner identified by `key` within this module. */
  attention(key: string, a: Attention | null): void;
  /** Register loopback-only routes under `/local/<id>/*`. */
  local: LocalRouter;
  /** Register paired-tablet routes under `/api/m/<id>/*` (device cookie, tablet Origin rules). */
  tablet: TabletRouter;
  /** OS automation adapter. */
  platform: Platform;
  /** `modules.<id>` from config.json (`{}` when absent). */
  config: unknown;
  /** Private data folder `<home>/data/<id>/`, created before start(). */
  dataDir: string;
  log: Logger;
  /** Tablets connected right now (one entry per device). */
  clients(): DeviceInfo[];
}

// ------------------------------------------------------------------ local router

export interface LocalRequestInfo {
  /** Path below `/local/<id>`, always starting with '/'. */
  path: string;
  query: URLSearchParams;
  /** Values of `:name` segments in the registered pattern. */
  params: { [name: string]: string };
  /** Read the request body (default limit 1 MiB). */
  readBody(limitBytes?: number): Promise<Buffer>;
  /** Read and JSON-parse the request body; rejects with status 400 semantics on bad JSON. */
  readJson<T = unknown>(limitBytes?: number): Promise<T>;
  /** Convenience: write a JSON response and end it. */
  sendJson(status: number, body: unknown): void;
}

/**
 * HTTP handler for a local route. The handler owns `res`: it may answer
 * immediately or hold the request open (e.g. a hook waiting for a decision)
 * and answer later. Listen to `res.on('close')` to learn that the caller went away.
 * A thrown error or rejected promise becomes a 500 if nothing was sent yet.
 */
export type LocalHttpHandler = (req: IncomingMessage, res: ServerResponse, info: LocalRequestInfo) => void | Promise<void>;

/** WebSocket handler for a local route; called after the upgrade is authorised. */
export type LocalWsHandler = (
  socket: WebSocket,
  req: IncomingMessage,
  info: Omit<LocalRequestInfo, 'readBody' | 'readJson' | 'sendJson'> & {
    /** /local/media/* sockets: the id of the media token the core's handshake accepted (shown as "연결 #<id>"). */
    mediaTokenId?: string;
  },
) => void;

export interface LocalWsOptions {
  /** Largest inbound frame in bytes (default 1 MiB, capped at 64 MiB). */
  maxPayload?: number;
}

export interface LocalRouter {
  /**
   * Register an HTTP route. `pattern` is relative to `/local/<id>` and may contain
   * `:param` segments and a trailing `*` (e.g. '/hook', '/session/:sid', '/files/*').
   * `method` is an HTTP verb or '*' for any.
   */
  http(method: string, pattern: string, handler: LocalHttpHandler): void;
  /**
   * Register a WebSocket endpoint at `pattern` (same syntax). Inbound frames larger
   * than `opts.maxPayload` bytes (default 1 MiB, at most 64 MiB) close the socket with 1009.
   */
  ws(pattern: string, handler: LocalWsHandler, opts?: LocalWsOptions): void;
}

// ------------------------------------------------------------------ tablet router

export interface TabletRequestInfo {
  /** Path below `/api/m/<id>`, always starting with '/'. */
  path: string;
  query: URLSearchParams;
  params: { [name: string]: string };
  /** The paired device that sent the request (already authenticated by the core). */
  device: { id: string; name: string };
  /**
   * Read the whole body, enforcing `maxBytes` while it streams (and up front from
   * Content-Length). On overflow the promise rejects with an HttpError(413) at once and
   * the core answers `413 {ok:false, reason:'too-large', message}` itself: it discards
   * the rest of the body (at most 10 s / 64 MB, so the client can read the answer instead
   * of a reset), then replies with `Connection: close`; past that bound it replies and
   * destroys the socket. Rejects with HttpError(400) when the client aborts mid-body.
   */
  readBody(maxBytes: number): Promise<Buffer>;
  /**
   * Write a JSON response and end it. Answering before the body was read drains the
   * body first (same bounds) and adds `Connection: close`. No-op after a 413 from readBody.
   */
  sendJson(status: number, body: unknown): void;
}

/** HTTP handler for a tablet route; same ownership rules as LocalHttpHandler. */
export type TabletHttpHandler = (req: IncomingMessage, res: ServerResponse, info: TabletRequestInfo) => void | Promise<void>;

export interface TabletRouter {
  /** Register an HTTP route below `/api/m/<id>` (same pattern syntax as LocalRouter.http). */
  http(method: string, pattern: string, handler: TabletHttpHandler): void;
}
