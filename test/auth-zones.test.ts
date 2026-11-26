import assert from 'node:assert/strict';
import { statSync, readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { PairingCodes, RateLimiter, deviceNameFromUA, parseCookies } from '../src/host/core/auth.js';
import { authorizeLocal, isLoopback, originAllowed } from '../src/host/core/http.js';
import { WebSocket } from 'ws';
import { signedHeaders } from '../src/host/core/local-proof.js';
import { http, local, pair, startServer, WsClient, type TestServer } from './helpers.js';

describe('pairing and device auth', () => {
  let t: TestServer;
  before(async () => {
    t = await startServer();
  });
  after(() => t.close());

  test('unpaired requests are rejected in the tablet zone', async () => {
    const root = await http(t.port, 'GET', '/');
    assert.equal(root.status, 401);
    assert.match(root.body, /아직 연결되지 않은 태블릿입니다/);
    assert.match(root.body, /<form method="get" action="\/pair">/, 'not-paired page has a JS-free pairing form');
    assert.equal((await http(t.port, 'GET', '/api/poll')).status, 401);
    assert.equal((await http(t.port, 'GET', '/assets/app.js')).status, 401);
    assert.equal((await http(t.port, 'GET', '/', { headers: { cookie: 'rz_device=forged' } })).status, 401);
    const ws = new WsClient(`ws://127.0.0.1:${t.port}/ws`);
    await new Promise((r) => ws.ws.once('unexpected-response', (_req, res) => r(assert.equal(res.statusCode, 401))));
  });

  test('public pages work without auth', async () => {
    const p = await http(t.port, 'GET', '/pair');
    assert.equal(p.status, 200);
    assert.doesNotMatch(p.body, /<script/i, 'pairing page needs no JavaScript');
    assert.equal((await http(t.port, 'GET', '/unsupported')).status, 200);
  });

  test('pair → HttpOnly cookie → access; code is single-use', async () => {
    const code = t.server.mintPairingCode().code;
    const wrong = await http(t.port, 'GET', '/pair?c=ZZZZZZ');
    assert.equal(wrong.status, 403);
    const res = await http(t.port, 'GET', `/pair?c=${code.toLowerCase()}`, { headers: { 'user-agent': 'Mozilla/5.0 (iPad; CPU OS 12_5_8 like Mac OS X)' } });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/');
    const cookie = String((res.headers['set-cookie'] as string[])[0]);
    assert.match(cookie, /^rz_device=[A-Za-z0-9_-]{40,};/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    const again = await http(t.port, 'GET', `/pair?c=${code}`);
    assert.equal(again.status, 403, 'code cannot be reused');

    const index = await http(t.port, 'GET', '/', { headers: { cookie: cookie.split(';')[0]! } });
    assert.equal(index.status, 200);
    const build = t.server.build();
    assert.match(index.body, new RegExp(`<script src="/assets/app\\.js\\?v=${build}"></script>`));
    assert.match(index.body, new RegExp(`href="/assets/app\\.css\\?v=${build}"`));
    const asset = await http(t.port, 'GET', `/assets/app.js?v=${build}`, { headers: { cookie: cookie.split(';')[0]! } });
    assert.equal(asset.status, 200);
    assert.equal(asset.body, 'var x=1;');

    const devices = t.server.listDevices();
    assert.ok(devices.some((d) => d.name === 'iPad (iOS 12.5)'));
    const raw = readFileSync(t.server.paths.devices, 'utf8');
    assert.ok(!raw.includes(cookie.split(';')[0]!.split('=')[1]!), 'devices.json must not contain the clear token');
    assert.equal(statSync(t.server.paths.devices).mode & 0o777, 0o600);
  });

  test('revoke cuts HTTP access and open WebSockets', async () => {
    const { cookie } = await pair(t);
    const ws = new WsClient(`ws://127.0.0.1:${t.port}/ws`, { cookie });
    await ws.waitFor((m) => m.t === 'state');
    const id = t.server.listDevices().find((d) => d.connected)!.id;
    const r = await local(t, 'POST', `/local/core/devices/${id}/revoke`);
    assert.equal(r.status, 200);
    await ws.waitFor(() => ws.closed !== null);
    assert.equal(ws.closed!.code, 4403);
    assert.equal((await http(t.port, 'GET', '/', { headers: { cookie } })).status, 401);
    assert.equal((await local(t, 'POST', `/local/core/devices/${id}/revoke`)).status, 404);
  });

  test('a new code can be minted while running via the local API', async () => {
    const r = await local(t, 'POST', '/local/core/pair');
    assert.equal(r.status, 200);
    const body = r.json();
    assert.match(body.code, /^[A-Z2-9]{6}$/);
    assert.ok(body.urls[0].endsWith(`/pair?c=${body.code}`));
    assert.equal(t.server.activePairingCode()!.code, body.code);
  });
});

test('pairing attempts are rate limited per address', async () => {
  const t = await startServer({ pairAttemptsPerMinute: 3 });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await http(t.port, 'GET', '/pair?c=AAAAAA')).status, 403);
    assert.equal((await http(t.port, 'GET', '/pair?c=AAAAAA')).status, 429);
    // Even the right code is refused while limited.
    const code = t.server.mintPairingCode().code;
    assert.equal((await http(t.port, 'GET', `/pair?c=${code}`)).status, 429);
  } finally {
    await t.close();
  }
});

test('pairing codes expire', () => {
  let now = 0;
  const p = new PairingCodes(5 * 60_000, () => now);
  const c = p.mint();
  now = 5 * 60_000 + 1;
  assert.equal(p.consume(c.code), false);
  const c2 = p.mint();
  assert.equal(p.consume(c2.code.slice(0, 3) + '-' + c2.code.slice(3)), true, 'dashes/spaces tolerated');
});

test('rate limiter window resets', () => {
  let now = 0;
  const r = new RateLimiter(2, 1000, () => now);
  assert.equal(r.hit('a'), true);
  assert.equal(r.hit('a'), true);
  assert.equal(r.hit('a'), false);
  assert.equal(r.hit('b'), true);
  now = 1001;
  assert.equal(r.hit('a'), true);
});

test('helpers: cookies and UA names', () => {
  assert.deepEqual(parseCookies('a=1; rz_device=abc%3D; a=2'), { a: '1', rz_device: 'abc=' });
  assert.equal(deviceNameFromUA('Mozilla/5.0 (Linux; Android 4.4.2; Nexus 7)'), 'Android 4.4');
});

describe('zone separation', () => {
  let t: TestServer;
  let cookie = '';
  before(async () => {
    t = await startServer();
    cookie = (await pair(t)).cookie;
  });
  after(() => t.close());

  test('local secret file exists with mode 600', () => {
    assert.equal(statSync(t.server.paths.localSecret).mode & 0o777, 0o600);
    assert.equal(readFileSync(t.server.paths.localSecret, 'utf8').trim(), t.server.localSecret);
  });

  test('tablet token cannot reach /local', async () => {
    const r = await http(t.port, 'GET', '/local/core/devices', { headers: { cookie } });
    assert.equal(r.status, 401);
  });

  test('unsigned or wrongly signed requests are rejected; a signed one is accepted', async () => {
    assert.equal((await http(t.port, 'GET', '/local/core/status')).status, 401);
    assert.equal((await http(t.port, 'GET', '/local/core/status', { headers: signedHeaders('x'.repeat(64), 'GET', '/local/core/status') })).status, 403);
    const ok = await local(t, 'GET', '/local/core/status');
    assert.equal(ok.status, 200);
    assert.equal(ok.json().ok, true);
  });

  test('the secret in clear opens nothing: not the old X-Resurrection-Local header, not ?secret=', async () => {
    const s = t.server.localSecret;
    for (const [path, headers] of [
      ['/local/core/status', { 'x-resurrection-local': s }],
      ['/local/core/devices', { 'X-Resurrection-Local': s, 'X-RZ-Auth-Nonce': 'n'.repeat(32) }],
      [`/local/core/status?secret=${s}`, {}],
      ['/local/media/status', { 'x-resurrection-local': s }],
    ] as Array<[string, Record<string, string>]>) {
      const r = await http(t.port, 'GET', path, { headers });
      assert.equal(r.status, 401, `${path} ${JSON.stringify(Object.keys(headers))}`);
      assert.equal(r.headers['x-rz-proof'], undefined, 'no proof for a caller that proved nothing');
    }
    // A forged internal marker cannot exist: verification is an in-memory mark, not a header.
    const wsOld = new WebSocket(`ws://127.0.0.1:${t.port}/local/core/x`, { headers: { 'x-resurrection-local': s } });
    const status = await new Promise<number>((r) => {
      wsOld.on('unexpected-response', (_q, res) => r(res.statusCode ?? 0));
      wsOld.on('open', () => r(101));
      wsOld.on('error', () => r(-1));
    });
    assert.equal(status, 401);
  });

  test('a foreign Origin is rejected even with a valid signature', async () => {
    const r = await local(t, 'GET', '/local/core/status', undefined, { origin: 'http://evil.example' });
    assert.equal(r.status, 403);
    // The tablet's own origin is not enough for the local zone either.
    const r2 = await local(t, 'GET', '/local/core/status', undefined, { origin: `http://127.0.0.1:${t.port}` });
    assert.equal(r2.status, 403);
  });

  test('tablet zone: foreign Origin rejected, own Origin accepted', async () => {
    assert.equal((await http(t.port, 'GET', '/api/alive', { headers: { cookie, origin: 'http://evil.example' } })).status, 403);
    assert.equal((await http(t.port, 'GET', '/api/alive', { headers: { cookie, origin: `http://127.0.0.1:${t.port}`, host: `127.0.0.1:${t.port}` } })).status, 200);
  });

  test('non-loopback peers are refused (guard unit test)', () => {
    assert.equal(isLoopback('127.0.0.1'), true);
    assert.equal(isLoopback('::1'), true);
    assert.equal(isLoopback('::ffff:127.0.0.1'), true);
    assert.equal(isLoopback('192.168.0.10'), false);
    assert.equal(isLoopback('::ffff:10.0.0.2'), false);
    assert.equal(isLoopback(undefined), false);
    const fake = (remoteAddress: string, headers: Record<string, string>) => ({ socket: { remoteAddress }, headers, url: '/local/x' }) as any;
    const secret = 's'.repeat(64);
    assert.deepEqual(authorizeLocal(fake('192.168.0.10', {}), []), { ok: false, status: 403, reason: 'loopback only' });
    // Only the guard's in-memory mark counts; neither a header nor the URL carries the secret.
    assert.deepEqual(authorizeLocal(fake('127.0.0.1', { 'x-resurrection-local': secret }), []), { ok: false, status: 401, reason: 'signed request required' });
    const viaQuery = { socket: { remoteAddress: '127.0.0.1' }, headers: {}, url: `/local/x?secret=${secret}` } as any;
    assert.deepEqual(authorizeLocal(viaQuery, []), { ok: false, status: 401, reason: 'signed request required' });
    assert.equal(originAllowed({ headers: { origin: 'chrome-extension://abc' } } as any, ['chrome-extension://abc'], false), true);
  });
});
