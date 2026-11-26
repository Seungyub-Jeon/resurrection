/*
 * Test-side client for the Watch extension socket (/local/media/ext): performs the
 * core's in-band handshake (core/http.ts header) the way extension/lib/hub.js does,
 * verifying the server's proof before sending the token.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';

export const EXT_ORIGIN = 'chrome-extension://gnpkoffmpfkoegcpniiekcanadjpimlm';

/** The proof a genuine server sends: HMAC-SHA256(key = SHA-256(token), 'rz-media-server-v1:' + nonce), base64url. */
export function expectedProof(token: string, nonce: string): string {
  const key = createHash('sha256').update(token).digest();
  return createHmac('sha256', key).update('rz-media-server-v1:' + nonce).digest('base64url');
}

export class HandshakeError extends Error {
  constructor(
    message: string,
    public status?: number,
    public code?: number,
  ) {
    super(message);
  }
}

export interface MediaConnectOptions {
  origin?: string;
  /** Extra query string (e.g. to prove `?secret=` is ignored). */
  query?: string;
  /** Called for every frame after `ready` (attached before `ready` arrives, so nothing is missed). */
  onMessage?: (m: any) => void;
  /** Send this instead of the real token in the second step. */
  sendToken?: string;
}

/** Open /local/media/ext and authenticate with `token`. Resolves once the server said `ready`. */
export function connectMedia(port: number, token: string, opts: MediaConnectOptions = {}): Promise<WebSocket> {
  const headers: Record<string, string> = {};
  if (opts.origin) headers.origin = opts.origin;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/local/media/ext${opts.query ?? ''}`, { headers });
  const nonce = randomBytes(32).toString('base64url');
  let phase: 'proof' | 'ready' | 'open' = 'proof';
  return new Promise((resolve, reject) => {
    ws.once('unexpected-response', (_req, res) => reject(new HandshakeError('refused', res.statusCode)));
    ws.on('error', () => undefined);
    ws.once('open', () => ws.send(JSON.stringify({ t: 'auth', v: 1, id: token.slice(0, 8), nonce })));
    ws.on('close', (code) => {
      if (phase !== 'open') reject(new HandshakeError('closed during handshake', undefined, code));
    });
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (phase === 'open') return opts.onMessage?.(m);
      if (phase === 'proof') {
        if (m.t !== 'proof' || m.proof !== expectedProof(token, nonce)) {
          ws.close();
          return reject(new HandshakeError('bad proof'));
        }
        phase = 'ready';
        ws.send(JSON.stringify({ t: 'token', token: opts.sendToken ?? token }));
        return;
      }
      if (m.t === 'ready') {
        phase = 'open';
        resolve(ws);
      }
    });
  });
}

/** Wait for a socket to close; resolves with the close code. */
export function closed(ws: WebSocket, ms = 3000): Promise<number> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve(-1);
    const t = setTimeout(() => reject(new Error('socket did not close')), ms);
    ws.once('close', (code) => {
      clearTimeout(t);
      resolve(code);
    });
  });
}
