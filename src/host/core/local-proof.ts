/*
 * Mutual proof of the local secret for /local/* (without sending the secret).
 *
 * Problem: a client on this Mac (hook bridge, CLI, doctor) talks to
 * 127.0.0.1:<port>. If the real server is down, any process can take the port,
 * collect a secret sent in a header and answer a permission request with "allow".
 *
 * 1. Signed request (the client proves it knows the secret; nothing reusable leaks):
 *      X-RZ-Auth-Ts:    unix time in seconds
 *      X-RZ-Auth-Nonce: 16-128 chars [A-Za-z0-9_-], fresh per request
 *      X-RZ-Auth-Body:  lowercase hex SHA-256 of the exact request body (empty body → EMPTY_SHA256)
 *      X-RZ-Auth-Sig:   lowercase hex HMAC-SHA256(key, "rz-req-v1\n<METHOD>\n<path?query>\n<ts>\n<nonce>\n<body sha256>")
 *    WebSocket upgrades to non-media /local/* routes carry the same four headers
 *    (method GET, body EMPTY_SHA256). Nothing goes in the URL. (Browsers cannot set
 *    upgrade headers; the only browser client, the Watch extension, uses its media
 *    token and the in-band handshake in http.ts instead.)
 *    The server accepts a timestamp within ±SIGNATURE_WINDOW_S and each nonce once.
 *
 * 2. Server proof (the server proves it knows the secret): for a /local/* HTTP
 *    request whose signature HMAC is correct (even if it is then refused as stale
 *    or replayed), the response has
 *      X-RZ-Proof: lowercase hex HMAC-SHA256(key, "rz-res-v1\n<nonce>\n<status code>\n<sha256 hex of the response body>")
 *    A client must not act on a response whose proof is missing or wrong.
 *    Requests that did not prove the secret (unsigned, media token, bad signature)
 *    never get a proof: otherwise any local process could have the server sign an
 *    unauthenticated answer (e.g. the 200 of /local/media/link) for a nonce it chose.
 *
 * key = the UTF-8 bytes of the local secret as stored in <home>/local-secret,
 * whitespace trimmed (64 lowercase hex characters for secrets this app creates).
 *
 * A signature is the ONLY way to use the secret: there is no plain-secret header.
 * A verified request is marked in memory (`isLocalVerified`), and http.ts stays the
 * single gate for the local zone by checking that mark.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { isLoopback } from './auth.js';
import { HttpError } from './local.js';

export const AUTH_TS_HEADER = 'x-rz-auth-ts';
export const AUTH_NONCE_HEADER = 'x-rz-auth-nonce';
export const AUTH_BODY_HEADER = 'x-rz-auth-body';
export const AUTH_SIG_HEADER = 'x-rz-auth-sig';
export const PROOF_HEADER = 'x-rz-proof';

export const REQUEST_CONTEXT = 'rz-req-v1';
export const PROOF_CONTEXT = 'rz-res-v1';
/** SHA-256 of zero bytes. */
export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
/** Accepted clock skew for X-RZ-Auth-Ts (same machine, so generous is fine). */
export const SIGNATURE_WINDOW_S = 120;

const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function hmacHex(secret: string, message: string): string {
  return createHmac('sha256', Buffer.from(secret, 'utf8')).update(message, 'utf8').digest('hex');
}

export function requestSigningString(method: string, url: string, ts: string | number, nonce: string, bodySha256: string): string {
  return `${REQUEST_CONTEXT}\n${method.toUpperCase()}\n${url}\n${ts}\n${nonce}\n${bodySha256}`;
}

export function proofSigningString(nonce: string, status: number, bodySha256: string): string {
  return `${PROOF_CONTEXT}\n${nonce}\n${status}\n${bodySha256}`;
}

/** Constant-time comparison of two hex digests (false on any shape mismatch). */
export function safeHexEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || !HEX64_RE.test(a) || !HEX64_RE.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export function newNonce(): string {
  return randomBytes(16).toString('hex');
}

/** Headers for a signed request (client side: CLI, doctor, tests). */
export function signedHeaders(secret: string, method: string, url: string, body: string | Buffer = '', opts: { now?: number; nonce?: string } = {}): Record<string, string> {
  const ts = String(Math.floor((opts.now ?? Date.now()) / 1000));
  const nonce = opts.nonce ?? newNonce();
  const bodySha = typeof body === 'string' && body === '' ? EMPTY_SHA256 : sha256Hex(body);
  return {
    'X-RZ-Auth-Ts': ts,
    'X-RZ-Auth-Nonce': nonce,
    'X-RZ-Auth-Body': bodySha,
    'X-RZ-Auth-Sig': hmacHex(secret, requestSigningString(method, url, ts, nonce, bodySha)),
  };
}

export function proofFor(secret: string, nonce: string, status: number, body: string | Buffer): string {
  return hmacHex(secret, proofSigningString(nonce, status, sha256Hex(body)));
}

/** Client side: does `proof` (the X-RZ-Proof value) show the server knows `secret`? */
export function verifyProof(secret: string, nonce: string, status: number, body: string | Buffer, proof: string | string[] | undefined): boolean {
  const p = Array.isArray(proof) ? proof[0] : proof;
  if (typeof p !== 'string') return false;
  return safeHexEqual(p.trim().toLowerCase(), proofFor(secret, nonce, status, body));
}

/** Requests whose signature the guard verified (the in-process stand-in for "knows the secret"). */
const verified = new WeakSet<IncomingMessage>();

/** True when this request carried a valid, fresh, unused signature (http.ts checks this). */
export function isLocalVerified(req: IncomingMessage): boolean {
  return verified.has(req);
}

/** The path http.ts routes on (dot segments resolved), so both agree on what is "/local". */
function routedPath(url: string): string {
  try {
    return new URL(url, 'http://host.invalid').pathname;
  } catch {
    return url.split('?')[0]!;
  }
}

function isLocalPath(path: string): boolean {
  return path === '/local' || path.startsWith('/local/');
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/** One-use nonces within the signature window. */
class NonceCache {
  private seen = new Map<string, number>();
  constructor(private max = 20_000) {}
  /** False if the nonce was already used (or the cache is saturated). */
  claim(nonce: string, nowMs: number): boolean {
    if (this.seen.size >= 1000) for (const [n, exp] of this.seen) if (exp <= nowMs) this.seen.delete(n);
    if (this.seen.has(nonce)) return false;
    if (this.seen.size >= this.max) return false;
    this.seen.set(nonce, nowMs + 2 * SIGNATURE_WINDOW_S * 1000);
    return true;
  }
}

/** `hmacOk`: the signature itself is right (the caller knows the secret), even when refused for freshness. */
export type SignatureCheck = { ok: true; hmacOk: true } | { ok: false; hmacOk: boolean; status: number; error: string };

export interface LocalGuardOptions {
  secret: string;
  now?: () => number;
}

/**
 * Sits in front of http.ts for /local/*: verifies signed requests and adds the
 * server proof to responses. Returns true when the request should go on to the
 * normal handlers, false when it has been answered here.
 */
export function createLocalGuard(opts: LocalGuardOptions) {
  const now = opts.now ?? Date.now;
  const nonces = new NonceCache();
  const secret = opts.secret;

  function checkSignature(method: string, url: string, ts: string | undefined, nonce: string | undefined, bodySha: string | undefined, sig: string | undefined): SignatureCheck {
    if (!ts || !/^\d{1,12}$/.test(ts) || !nonce || !NONCE_RE.test(nonce) || !bodySha || !HEX64_RE.test(bodySha) || !sig) {
      return { ok: false, hmacOk: false, status: 401, error: 'malformed local signature' };
    }
    if (!safeHexEqual(sig.toLowerCase(), hmacHex(secret, requestSigningString(method, url, ts, nonce, bodySha)))) {
      return { ok: false, hmacOk: false, status: 403, error: 'bad local signature' };
    }
    const t = now();
    if (Math.abs(t / 1000 - Number(ts)) > SIGNATURE_WINDOW_S) return { ok: false, hmacOk: true, status: 401, error: 'stale local signature' };
    if (!nonces.claim(nonce, t)) return { ok: false, hmacOk: true, status: 401, error: 'replayed local signature' };
    return { ok: true, hmacOk: true };
  }

  /** Buffer the response so its body hash can go into a header, then send it with X-RZ-Proof. */
  function attachProof(res: ServerResponse, nonce: string): void {
    const origWriteHead = res.writeHead.bind(res) as (...a: any[]) => ServerResponse;
    const origEnd = res.end.bind(res) as (...a: any[]) => ServerResponse;
    const chunks: Buffer[] = [];
    let status = 200;
    let statusMessage: string | undefined;
    let headers: Record<string, any> = {};
    let headPending = false;
    let done = false;
    const toBuf = (c: unknown, enc?: unknown) => (Buffer.isBuffer(c) ? c : typeof c === 'string' ? Buffer.from(c, (typeof enc === 'string' ? enc : 'utf8') as BufferEncoding) : Buffer.from(c as Uint8Array));
    // Handlers check headersSent before answering; a buffered head counts as sent.
    const sentDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Object.getPrototypeOf(res)), 'headersSent') ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(res), 'headersSent');
    Object.defineProperty(res, 'headersSent', {
      configurable: true,
      get: () => headPending || done || (sentDesc?.get ? sentDesc.get.call(res) : false),
    });
    (res as any).writeHead = (code: number, a?: unknown, b?: unknown) => {
      if (done || headPending) return res;
      status = code;
      let h: unknown = b;
      if (typeof a === 'string') statusMessage = a;
      else h = a;
      if (Array.isArray(h)) {
        for (let i = 0; i + 1 < h.length; i += 2) headers[String(h[i]).toLowerCase()] = h[i + 1];
      } else if (h && typeof h === 'object') {
        for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
      }
      headPending = true;
      return res;
    };
    (res as any).write = (c: unknown, enc?: unknown, cb?: unknown) => {
      if (done) return false;
      if (!headPending) {
        status = res.statusCode;
        headPending = true;
      }
      if (c !== undefined && c !== null) chunks.push(toBuf(c, enc));
      const fn = typeof enc === 'function' ? enc : cb;
      if (typeof fn === 'function') process.nextTick(fn as () => void);
      return true;
    };
    (res as any).end = (c?: unknown, enc?: unknown, cb?: unknown) => {
      if (done) return res;
      if (typeof c === 'function') {
        cb = c;
        c = undefined;
      } else if (typeof enc === 'function') {
        cb = enc;
        enc = undefined;
      }
      if (!headPending) status = res.statusCode;
      if (c !== undefined && c !== null) chunks.push(toBuf(c, enc));
      done = true;
      headPending = false;
      const body = Buffer.concat(chunks);
      const out: Record<string, any> = { ...headers };
      // A 204/304 has no body; everything else gets an exact length (we buffered it all).
      if (status !== 204 && status !== 304) out['content-length'] = body.length;
      out[PROOF_HEADER] = proofFor(secret, nonce, status, body);
      if (statusMessage !== undefined) origWriteHead(status, statusMessage, out);
      else origWriteHead(status, out);
      return origEnd(status === 204 || status === 304 ? undefined : body, cb as any);
    };
  }

  /** Reject the request body if it does not hash to the signed X-RZ-Auth-Body. */
  function enforceBodyHash(req: IncomingMessage, expected: string): void {
    const h = createHashStream();
    const origPush = req.push.bind(req);
    (req as any).push = (chunk: any, enc?: BufferEncoding) => {
      if (chunk === null) {
        if (h.digest() !== expected) {
          req.destroy(new HttpError(400, 'request body does not match its signature'));
          return false;
        }
        return origPush(null);
      }
      h.update(chunk);
      return origPush(chunk, enc);
    };
  }

  function request(req: IncomingMessage, res: ServerResponse): boolean {
    const url = req.url ?? '/';
    if (!isLocalPath(routedPath(url))) return true;
    if (!isLoopback(req.socket.remoteAddress)) return true; // http.ts answers 403
    const sig = header(req, AUTH_SIG_HEADER);
    if (sig === undefined) return true; // unsigned (or a media token): http.ts decides; no proof
    const nonce = header(req, AUTH_NONCE_HEADER);
    const bodySha = header(req, AUTH_BODY_HEADER);
    const check = checkSignature(req.method ?? 'GET', url, header(req, AUTH_TS_HEADER), nonce, bodySha, sig);
    // Only a caller that proved the secret gets the server's proof back (file header, point 2).
    if (check.hmacOk) attachProof(res, nonce!);
    if (!check.ok) {
      const data = Buffer.from(JSON.stringify({ ok: false, error: check.error, app: 'resurrection' }));
      res.writeHead(check.status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
      res.end(data);
      req.resume();
      return false;
    }
    verified.add(req);
    enforceBodyHash(req, bodySha!);
    return true;
  }

  /**
   * WebSocket upgrade to /local/*: signed headers (as for HTTP, body EMPTY_SHA256)
   * mark the request verified. Unsigned upgrades pass untouched: http.ts refuses
   * them, except the media socket, which authenticates in-band. False after rejecting.
   */
  function upgrade(req: IncomingMessage, socket: Duplex): boolean {
    const url = req.url ?? '/';
    if (!isLocalPath(routedPath(url))) return true;
    if (!isLoopback(req.socket.remoteAddress)) return true;
    const sig = header(req, AUTH_SIG_HEADER);
    if (sig === undefined) return true;
    const check = checkSignature('GET', url, header(req, AUTH_TS_HEADER), header(req, AUTH_NONCE_HEADER), header(req, AUTH_BODY_HEADER), sig);
    if (!check.ok) {
      try {
        socket.write(`HTTP/1.1 ${check.status} ${check.status === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      } catch {
        /* ignore */
      }
      socket.destroy();
      return false;
    }
    verified.add(req);
    return true;
  }

  return { request, upgrade };
}

function createHashStream() {
  const h = createHash('sha256');
  return {
    update: (c: Buffer | string) => h.update(c),
    digest: () => h.digest('hex'),
  };
}
