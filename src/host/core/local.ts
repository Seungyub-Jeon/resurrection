/*
 * Loopback-only routes under /local/<id>/* (ARCHITECTURE §5, §6).
 * Authorisation happens in http.ts / ws.ts before anything here runs.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { LocalHttpHandler, LocalRequestInfo, LocalRouter, LocalWsHandler } from './types.js';

/** Default and ceiling for a local WebSocket route's inbound frame size. */
export const LOCAL_WS_DEFAULT_MAX_PAYLOAD = 1024 * 1024;
export const LOCAL_WS_MAX_PAYLOAD_CEILING = 64 * 1024 * 1024;

interface CompiledRoute<H> {
  method: string;
  re: RegExp;
  keys: string[];
  handler: H;
  maxPayload?: number;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function compile(pattern: string): { re: RegExp; keys: string[] } {
  if (typeof pattern !== 'string' || !pattern.startsWith('/')) throw new TypeError(`local route pattern must start with '/': ${pattern}`);
  const keys: string[] = [];
  const parts = pattern.split('/').slice(1);
  let src = '';
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p === '*' && i === parts.length - 1) {
      keys.push('*');
      src += '(?:/(.*))?';
    } else if (p.startsWith(':')) {
      keys.push(p.slice(1));
      src += '/([^/]+)';
    } else {
      src += '/' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return { re: new RegExp('^' + (src || '/') + '/?$'), keys };
}

export class LocalRoutes {
  private http = new Map<string, CompiledRoute<LocalHttpHandler>[]>();
  private ws = new Map<string, CompiledRoute<LocalWsHandler>[]>();

  /** Router handed to a module (or the core) for its own `/local/<id>` prefix. */
  routerFor(id: string): LocalRouter {
    return {
      http: (method, pattern, handler) => {
        if (typeof handler !== 'function') throw new TypeError('handler must be a function');
        const { re, keys } = compile(pattern);
        const list = this.http.get(id) ?? [];
        list.push({ method: String(method).toUpperCase(), re, keys, handler });
        this.http.set(id, list);
      },
      ws: (pattern, handler, opts) => {
        if (typeof handler !== 'function') throw new TypeError('handler must be a function');
        const { re, keys } = compile(pattern);
        const want = opts?.maxPayload;
        const maxPayload =
          typeof want === 'number' && Number.isFinite(want) && want > 0 ? Math.min(Math.floor(want), LOCAL_WS_MAX_PAYLOAD_CEILING) : LOCAL_WS_DEFAULT_MAX_PAYLOAD;
        const list = this.ws.get(id) ?? [];
        list.push({ method: 'GET', re, keys, handler, maxPayload });
        this.ws.set(id, list);
      },
    };
  }

  /** Forget a module's routes (it failed or stopped). */
  drop(id: string): void {
    this.http.delete(id);
    this.ws.delete(id);
  }

  matchHttp(id: string, method: string, path: string): { handler: LocalHttpHandler; params: Record<string, string> } | 'method' | null {
    const list = this.http.get(id);
    if (!list) return null;
    let methodMismatch = false;
    for (const r of list) {
      const m = r.re.exec(path);
      if (!m) continue;
      if (r.method !== '*' && r.method !== method && !(method === 'HEAD' && r.method === 'GET')) {
        methodMismatch = true;
        continue;
      }
      return { handler: r.handler, params: params(r.keys, m) };
    }
    return methodMismatch ? 'method' : null;
  }

  matchWs(id: string, path: string): { handler: LocalWsHandler; params: Record<string, string>; maxPayload: number } | null {
    const list = this.ws.get(id);
    if (!list) return null;
    for (const r of list) {
      const m = r.re.exec(path);
      if (m) return { handler: r.handler, params: params(r.keys, m), maxPayload: r.maxPayload ?? LOCAL_WS_DEFAULT_MAX_PAYLOAD };
    }
    return null;
  }
}

export function params(keys: string[], m: RegExpExecArray): Record<string, string> {
  const out: Record<string, string> = {};
  keys.forEach((k, i) => {
    const v = m[i + 1];
    if (v !== undefined) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  });
  return out;
}

export function readBody(req: IncomingMessage, limit = 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on('data', (c: Buffer) => {
      if (failed) return;
      size += c.length;
      if (size > limit) {
        failed = true;
        reject(new HttpError(413, 'request body too large'));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on('error', (e) => {
      if (!failed) {
        failed = true;
        reject(e);
      }
    });
  });
}

export async function readJson<T>(req: IncomingMessage, limit?: number): Promise<T> {
  const buf = await readBody(req, limit);
  try {
    return JSON.parse(buf.toString('utf8') || 'null') as T;
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

export function makeInfo(req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams, p: Record<string, string>): LocalRequestInfo {
  return {
    path,
    query,
    params: p,
    readBody: (limit) => readBody(req, limit),
    readJson: <T>(limit?: number) => readJson<T>(req, limit),
    sendJson: (status, body) => sendJson(res, status, body),
  };
}
