/* Shared test helpers: temp homes, loopback servers, HTTP and WebSocket clients. */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { createServer, type ResurrectionServer, type ServerOptions } from '../src/host/core/server.js';
import type { Platform } from '../src/host/core/platform/types.js';
import { signedHeaders } from '../src/host/core/local-proof.js';

export function tempDir(prefix = 'rz-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Fake assets so tests do not depend on the client build. */
export function fakeAssets(): string {
  const dir = tempDir('rz-assets-');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'app.js'), 'var x=1;');
  writeFileSync(join(dir, 'app.css'), 'body{color:red}');
  return dir;
}

/** A platform that never touches the OS. */
export function fakePlatform(): Platform {
  const nope = () => Promise.reject(new Error('fake'));
  return {
    name: 'fake',
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    frontmostApp: async () => ({ bundleId: 'com.example.app', name: 'Example' }),
    terminals: { locate: async () => null, focus: nope, sendText: nope, sendKey: nope },
  };
}

export interface TestServer {
  server: ResurrectionServer;
  port: number;
  home: string;
  close(): Promise<void>;
}

export async function startServer(opts: Partial<ServerOptions> = {}): Promise<TestServer> {
  const home = opts.home ?? tempDir();
  const assetsDir = opts.assetsDir ?? fakeAssets();
  const server = await createServer({
    home,
    host: '127.0.0.1',
    port: 0,
    modules: [],
    platform: fakePlatform(),
    assetsDir,
    logLevel: 'silent',
    ...opts,
  });
  const { port } = await server.start();
  return {
    server,
    port,
    home,
    async close() {
      await server.close();
      rmSync(home, { recursive: true, force: true });
      if (!opts.assetsDir) rmSync(assetsDir, { recursive: true, force: true });
    },
  };
}

export interface Res {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json(): any;
}

export function http(port: number, method: string, path: string, opts: { headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, method, path, headers: opts.headers ?? {} }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (data += d));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: data,
          json: () => JSON.parse(data),
        }),
      );
    });
    r.on('error', reject);
    if (opts.body !== undefined) r.write(opts.body);
    r.end();
  });
}

/** A signed /local request (the only way to use the local secret; local-proof.ts). */
export function local(t: TestServer, method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<Res> {
  const text = body === undefined ? undefined : JSON.stringify(body);
  return http(t.port, method, path, {
    headers: { ...signedHeaders(t.server.localSecret, method, path, text ?? ''), 'content-type': 'application/json', ...extra },
    body: text,
  });
}

/** Headers that sign a /local request or WebSocket upgrade with this server's secret. */
export function signedFor(t: TestServer, method: string, path: string, body: string | Buffer = ''): Record<string, string> {
  return signedHeaders(t.server.localSecret, method, path, body);
}

/** Pair a new device; returns the Cookie header value. */
export async function pair(t: TestServer): Promise<{ cookie: string; token: string }> {
  const code = t.server.mintPairingCode().code;
  const res = await http(t.port, 'GET', `/pair?c=${code}`, { headers: { 'user-agent': 'Mozilla/5.0 (iPad; CPU OS 12_5_8 like Mac OS X)' } });
  if (res.status !== 302) throw new Error(`pairing failed: ${res.status}`);
  const set = String((res.headers['set-cookie'] as string[])[0]);
  const pairPart = set.split(';')[0]!;
  return { cookie: pairPart, token: pairPart.split('=')[1]! };
}

/** WebSocket client that records every message. */
export class WsClient {
  msgs: any[] = [];
  ws: WebSocket;
  closed: { code: number } | null = null;
  private waiters: Array<() => void> = [];
  constructor(url: string, headers: Record<string, string> = {}) {
    this.ws = new WebSocket(url, { headers });
    this.ws.on('message', (d) => {
      this.msgs.push(JSON.parse(d.toString()));
      this.waiters.splice(0).forEach((w) => w());
    });
    this.ws.on('close', (code) => {
      this.closed = { code };
      this.waiters.splice(0).forEach((w) => w());
    });
    this.ws.on('error', () => undefined);
  }
  send(m: unknown): void {
    this.ws.send(JSON.stringify(m));
  }
  /** Wait until a message matching `pred` has been received. */
  async waitFor(pred: (m: any) => boolean, timeoutMs = 3000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.msgs.find(pred);
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error('timeout waiting for message; got ' + JSON.stringify(this.msgs.map((m) => m.t)));
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 50);
      });
    }
  }
  close(): void {
    this.ws.close();
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function waitUntil(fn: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('waitUntil timed out');
    await sleep(20);
  }
}
