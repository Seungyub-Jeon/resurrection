/*
 * Module routes in the TABLET zone: /api/m/<id>/* (ARCHITECTURE §5, §6).
 *
 * http.ts authenticates the device cookie and applies the tablet Origin rules
 * before anything here runs, exactly as for POST /api/send. Modules register
 * with `ctx.tablet.http(method, pattern, handler)`; patterns use the same
 * syntax as `ctx.local.http`.
 *
 * Bodies are not read for the handler: it calls `info.readBody(maxBytes)`,
 * which enforces the cap while streaming and answers 413 itself on overflow.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { compile, HttpError, params } from './local.js';
import type { TabletHttpHandler, TabletRequestInfo, TabletRouter } from './types.js';

interface Route {
  method: string;
  re: RegExp;
  keys: string[];
  handler: TabletHttpHandler;
}

/**
 * A refused upload is drained (discarded) before the answer goes out, so the client can finish
 * sending and actually read it: answering mid-upload with `Connection: close` makes Node close
 * the socket at once and the client sees a reset instead of the 413. Bounded by time and bytes;
 * past either bound the answer is sent and the socket destroyed.
 */
const DRAIN_MS = 10_000;
const DRAIN_MAX_BYTES = 64 * 1024 * 1024;

export class TabletRoutes {
  private table = new Map<string, Route[]>();

  routerFor(id: string): TabletRouter {
    return {
      http: (method, pattern, handler) => {
        if (typeof handler !== 'function') throw new TypeError('handler must be a function');
        const { re, keys } = compile(pattern);
        const list = this.table.get(id) ?? [];
        list.push({ method: String(method).toUpperCase(), re, keys, handler });
        this.table.set(id, list);
      },
    };
  }

  drop(id: string): void {
    this.table.delete(id);
  }

  match(id: string, method: string, path: string): { handler: TabletHttpHandler; params: Record<string, string> } | 'method' | null {
    const list = this.table.get(id);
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
}

function hasBody(req: IncomingMessage): boolean {
  const len = req.headers['content-length'];
  if (len !== undefined) return Number(len) > 0;
  return req.headers['transfer-encoding'] !== undefined;
}

function writeJson(res: ServerResponse, status: number, body: unknown, close: boolean): void {
  if (res.headersSent || res.writableEnded) return;
  const data = Buffer.from(JSON.stringify(body));
  const headers: Record<string, string | number> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (close) headers.Connection = 'close';
  res.writeHead(status, headers);
  res.end(data);
}

/**
 * Answer a request whose body was not (fully) consumed: discard the rest first, then
 * write the JSON with `Connection: close`. Past DRAIN_MS / DRAIN_MAX_BYTES the answer is
 * written anyway and the socket destroyed once it is out.
 */
function answerAfterDrain(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
  if (req.complete) {
    writeJson(res, status, body, true);
    return;
  }
  let finished = false;
  let seen = 0;
  const finish = (force: boolean) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    req.off('data', onData);
    writeJson(res, status, body, true);
    if (force) {
      res.once('finish', () => req.socket.destroy());
      if (res.writableEnded) setImmediate(() => req.socket.destroy());
    }
  };
  const onData = (c: Buffer) => {
    seen += c.length;
    if (seen > DRAIN_MAX_BYTES) finish(true);
  };
  const timer = setTimeout(() => finish(true), DRAIN_MS);
  timer.unref();
  req.on('data', onData);
  req.once('end', () => finish(false));
  req.once('close', () => {
    // the client gave up: nobody to answer
    if (!finished && !req.complete) {
      finished = true;
      clearTimeout(timer);
      req.off('data', onData);
    }
  });
  req.resume();
}

function mib(n: number): string {
  const v = n / (1024 * 1024);
  return (v >= 10 || Math.round(v) === v ? Math.round(v) : v.toFixed(1)) + ' MB';
}

export function makeTabletInfo(req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams, p: Record<string, string>, device: { id: string; name: string }): TabletRequestInfo {
  let consumed = false;
  let answered = false;
  const info: TabletRequestInfo = {
    path,
    query,
    params: p,
    device: { id: device.id, name: device.name },
    readBody(maxBytes) {
      consumed = true;
      return new Promise<Buffer>((resolve, reject) => {
        const tooBig = () => {
          answered = true;
          answerAfterDrain(req, res, 413, { ok: false, reason: 'too-large', message: `보낸 데이터가 너무 큽니다 (최대 ${mib(maxBytes)}).` });
          reject(new HttpError(413, 'request body too large'));
        };
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) {
          tooBig();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        let done = false;
        const onData = (c: Buffer) => {
          if (done) return;
          size += c.length;
          if (size > maxBytes) {
            done = true;
            req.off('data', onData);
            chunks.length = 0;
            tooBig();
            return;
          }
          chunks.push(c);
        };
        req.on('data', onData);
        req.on('end', () => {
          if (done) return;
          done = true;
          resolve(Buffer.concat(chunks));
        });
        req.on('error', (e) => {
          if (done) return;
          done = true;
          reject(e);
        });
        req.on('close', () => {
          if (done || req.complete) return;
          done = true;
          reject(new HttpError(400, 'request aborted'));
        });
      });
    },
    sendJson(status, body) {
      if (answered) return;
      answered = true;
      if (!consumed && !req.complete && hasBody(req)) answerAfterDrain(req, res, status, body);
      else writeJson(res, status, body, false);
    },
  };
  return info;
}
