import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { authorizeConsole, ConsoleAuth, consoleHostAllowed, CONSOLE_COOKIE } from '../src/host/core/console.js';
import { http, local, pair, startServer, type TestServer } from './helpers.js';

const H = 'x-resurrection-console';

describe('ConsoleAuth (tickets and sessions)', () => {
  test('a ticket works once and becomes a session', () => {
    const a = new ConsoleAuth();
    const { ticket } = a.mintTicket();
    const s = a.redeemTicket(ticket);
    assert.ok(s && s.length >= 40);
    assert.equal(a.redeemTicket(ticket), null, 'ticket is single-use');
    assert.equal(a.verifySession(s), true);
    assert.equal(a.verifySession(ticket), false, 'a ticket is not a session');
  });

  test('expired tickets and idle sessions are refused', () => {
    let now = 1_000;
    const a = new ConsoleAuth(() => now, 1000, 5000);
    const t1 = a.mintTicket().ticket;
    now += 1001;
    assert.equal(a.redeemTicket(t1), null, 'expired ticket');
    const s = a.redeemTicket(a.mintTicket().ticket)!;
    now += 4000;
    assert.equal(a.verifySession(s), true, 'within idle window (and slides)');
    now += 4000;
    assert.equal(a.verifySession(s), true, 'slid forward');
    now += 5001;
    assert.equal(a.verifySession(s), false, 'idle too long');
  });

  test('polling cannot keep a session past its hard cap', () => {
    let now = 0;
    const a = new ConsoleAuth(() => now, 1000, 60_000, 3 * 60_000);
    const s = a.redeemTicket(a.mintTicket().ticket)!;
    for (let i = 0; i < 5; i++) {
      now += 30_000;
      assert.equal(a.verifySession(s), true, 'polled every 30 s');
    }
    now += 30_001;
    assert.equal(a.verifySession(s), false, 'ended at the cap even while polling');
  });

  test('automatic code replacement: allowed for a while after opening, reopened by a click', () => {
    let now = 0;
    const a = new ConsoleAuth(() => now, 1000, 3600_000, 8 * 3600_000, 10 * 60_000);
    const s = a.redeemTicket(a.mintTicket().ticket)!;
    assert.equal(a.autoCodeAllowed(s), true);
    assert.equal(a.autoCodeUntil(s), 10 * 60_000);
    now += 10 * 60_000;
    assert.equal(a.autoCodeAllowed(s), false, 'closed after ten minutes');
    a.renewAutoCode(s);
    assert.equal(a.autoCodeAllowed(s), true, 'a click opens it again');
    assert.equal(a.autoCodeAllowed('nope'), false);
  });

  test('garbage tokens are refused', () => {
    const a = new ConsoleAuth();
    for (const v of [undefined, null, '', 'x', 'y'.repeat(500)]) {
      assert.equal(a.redeemTicket(v as any), null);
      assert.equal(a.verifySession(v as any), false);
    }
  });
});

describe('console guard (unit)', () => {
  const req = (remoteAddress: string, headers: Record<string, string>) => ({ socket: { remoteAddress }, headers, url: '/console/pair' }) as any;

  test('Host must be loopback with the server port', () => {
    assert.equal(consoleHostAllowed('127.0.0.1:8787', 8787), true);
    assert.equal(consoleHostAllowed('localhost:8787', 8787), true);
    assert.equal(consoleHostAllowed('[::1]:8787', 8787), true);
    assert.equal(consoleHostAllowed('127.0.0.1:9999', 8787), false);
    assert.equal(consoleHostAllowed('evil.example:8787', 8787), false, 'DNS rebinding');
    assert.equal(consoleHostAllowed('192.168.0.10:8787', 8787), false);
    assert.equal(consoleHostAllowed(undefined, 8787), false);
  });

  test('non-loopback peers, foreign Host/Origin and cross-site fetches are refused', () => {
    const host = { host: '127.0.0.1:8787' };
    assert.deepEqual(authorizeConsole(req('192.168.0.10', host), 8787), { ok: false, status: 403, reason: 'loopback only' });
    assert.deepEqual(authorizeConsole(req('::ffff:10.0.0.2', host), 8787), { ok: false, status: 403, reason: 'loopback only' });
    assert.deepEqual(authorizeConsole(req('127.0.0.1', { host: 'evil.example:8787' }), 8787), { ok: false, status: 403, reason: 'bad host' });
    assert.deepEqual(authorizeConsole(req('127.0.0.1', { ...host, origin: 'http://evil.example' }), 8787), { ok: false, status: 403, reason: 'origin not allowed' });
    assert.deepEqual(authorizeConsole(req('127.0.0.1', { ...host, origin: 'http://127.0.0.1:3000' }), 8787), { ok: false, status: 403, reason: 'origin not allowed' });
    assert.deepEqual(authorizeConsole(req('127.0.0.1', { ...host, 'sec-fetch-site': 'cross-site' }), 8787), { ok: false, status: 403, reason: 'cross-site request' });
    assert.deepEqual(authorizeConsole(req('127.0.0.1', { ...host, 'sec-fetch-site': 'same-site' }), 8787), { ok: false, status: 403, reason: 'cross-site request' });
    assert.deepEqual(authorizeConsole(req('127.0.0.1', { ...host, origin: 'http://127.0.0.1:8787', 'sec-fetch-site': 'same-origin' }), 8787), { ok: true });
    assert.deepEqual(authorizeConsole(req('127.0.0.1', { ...host, 'sec-fetch-site': 'none' }), 8787), { ok: true });
  });
});

describe('console zone (server)', () => {
  let t: TestServer;
  let cookie = '';
  before(async () => {
    t = await startServer();
  });
  after(() => t.close());

  const api = (path: string, extra: Record<string, string> = {}, method = 'GET') => http(t.port, method, path, { headers: { cookie, [H]: '1', ...extra } });

  test('ticket minting needs the local secret', async () => {
    assert.equal((await http(t.port, 'POST', '/local/core/console-ticket')).status, 401);
    const r = await local(t, 'POST', '/local/core/console-ticket');
    assert.equal(r.status, 200);
    assert.match(r.json().url, new RegExp(`^http://127\\.0\\.0\\.1:${t.port}/console/pair\\?t=[A-Za-z0-9_-]{40,}$`));
  });

  test('page without a ticket or session is refused', async () => {
    const r = await http(t.port, 'GET', '/console/pair');
    assert.equal(r.status, 401);
    assert.equal(r.headers['set-cookie'], undefined);
    assert.match(r.body, /npm run pair/);
    assert.doesNotMatch(r.body, /<script/i);
  });

  test('wrong ticket is refused', async () => {
    const r = await http(t.port, 'GET', '/console/pair?t=' + 'A'.repeat(43));
    assert.equal(r.status, 403);
    assert.equal(r.headers['set-cookie'], undefined);
  });

  test('a valid ticket sets a strict session cookie once', async () => {
    const { url } = t.server.mintConsoleTicket();
    const path = new URL(url).pathname + new URL(url).search;
    const r = await http(t.port, 'GET', path);
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/console/pair');
    const set = String((r.headers['set-cookie'] as string[])[0]);
    assert.match(set, new RegExp(`^${CONSOLE_COOKIE}=[A-Za-z0-9_-]{40,};`));
    assert.match(set, /HttpOnly/);
    assert.match(set, /SameSite=Strict/);
    assert.match(set, /Path=\/console/);
    cookie = set.split(';')[0]!;
    assert.equal((await http(t.port, 'GET', path)).status, 403, 'ticket reuse');

    const page = await http(t.port, 'GET', '/console/pair', { headers: { cookie } });
    assert.equal(page.status, 200);
    const csp = String(page.headers['content-security-policy']);
    const nonce = /'nonce-([^']+)'/.exec(csp)![1]!;
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.ok(page.body.includes(`<script nonce="${nonce}">`));
    assert.equal(page.headers['x-frame-options'], 'DENY');
    assert.doesNotMatch(page.body, /<(script|link)[^>]+(src|href)=/i, 'no external resources');
  });

  test('wrong Host, foreign Origin or cross-site fetch is refused even with the cookie', async () => {
    assert.equal((await api('/console/api/state', { host: `evil.example:${t.port}` })).status, 403);
    assert.equal((await http(t.port, 'GET', '/console/pair', { headers: { cookie, host: `evil.example:${t.port}` } })).status, 403);
    assert.equal((await api('/console/api/state', { origin: 'http://evil.example' })).status, 403);
    assert.equal((await api('/console/api/state', { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await api('/console/api/state', { origin: `http://127.0.0.1:${t.port}`, 'sec-fetch-site': 'same-origin' })).status, 200);
    assert.equal((await api('/console/api/state', { host: `localhost:${t.port}`, origin: `http://localhost:${t.port}` })).status, 200);
  });

  test('API needs both the custom header and the session', async () => {
    assert.equal((await http(t.port, 'GET', '/console/api/state', { headers: { cookie } })).status, 403, 'no header');
    assert.equal((await http(t.port, 'GET', '/console/api/state', { headers: { [H]: '1' } })).status, 401, 'no cookie');
    assert.equal((await http(t.port, 'GET', '/console/api/state', { headers: { [H]: '1', cookie: `${CONSOLE_COOKIE}=forged` } })).status, 401);
    const { cookie: tablet } = await pair(t);
    assert.equal((await http(t.port, 'GET', '/console/api/state', { headers: { [H]: '1', cookie: tablet } })).status, 401, 'a tablet cookie is not a console session');
    assert.equal((await http(t.port, 'GET', '/', { headers: { cookie } })).status, 401, 'a console session is not a tablet login');
    assert.equal((await http(t.port, 'GET', '/local/core/status', { headers: { cookie } })).status, 401, 'nor a local secret');
  });

  test('consoleSeenAt: only a page with a valid session polling its state counts as "open"', async () => {
    const before = t.server.consoleSeenAt();
    await http(t.port, 'GET', '/console/api/state', { headers: { [H]: '1', cookie: `${CONSOLE_COOKIE}=forged` } });
    await http(t.port, 'GET', '/console/api/state', { headers: { cookie } }); // no custom header
    assert.equal(t.server.consoleSeenAt(), before, 'refused polls do not count');
    const t0 = Date.now();
    assert.equal((await api('/console/api/state')).status, 200);
    assert.ok(t.server.consoleSeenAt() >= t0);
  });

  test('state carries the code, QR and addresses; it never mints — the page asks, inside its window', async () => {
    const s0 = (await api('/console/api/state')).json();
    assert.equal(s0.code, null, 'no code until the page asks');
    assert.equal(s0.qrSvg, '');
    assert.ok(s0.autoCodeUntil > s0.serverNow, 'a fresh session may ask by itself');
    const s1 = (await api('/console/api/new-code?auto=1', {}, 'POST')).json();
    assert.equal(s1.ok, true);
    assert.match(s1.code, /^[A-Z2-9]{6}$/);
    assert.equal(t.server.activePairingCode()!.code, s1.code);
    assert.ok(s1.qrSvg.startsWith('<svg'));
    assert.equal(s1.primary.url, `http://127.0.0.1:${t.port}/`);
    assert.equal(s1.primary.pairUrl, `http://127.0.0.1:${t.port}/pair?c=${s1.code}`);
    assert.ok(s1.expiresAt > s1.serverNow);
    const again = (await api('/console/api/state')).json();
    assert.equal(again.code, s1.code, 'an active code is kept');

    const before = s1.devices.length;
    const used = await http(t.port, 'GET', `/pair?c=${s1.code}`, { headers: { 'user-agent': 'Mozilla/5.0 (iPad; CPU OS 12_5_8 like Mac OS X)' } });
    assert.equal(used.status, 302);
    const s2 = (await api('/console/api/state')).json();
    assert.equal(s2.code, null, 'a used code is not replaced by polling');
    assert.equal(s2.devices.length, before + 1);
    assert.ok(s2.devices.some((d: any) => d.name === 'iPad (iOS 12.5)' && d.connected === false));
  });

  test('a device can be revoked from the page', async () => {
    const { cookie: tabletCookie } = await pair(t);
    const id = t.server.listDevices().at(-1)!.id;
    assert.equal((await api(`/console/api/devices/${id}/revoke`, {}, 'GET')).status, 404, 'POST only');
    const r = await api(`/console/api/devices/${id}/revoke`, {}, 'POST');
    assert.equal(r.status, 200);
    assert.ok(!r.json().devices.some((d: any) => d.id === id));
    assert.equal((await http(t.port, 'GET', '/', { headers: { cookie: tabletCookie } })).status, 401);
    assert.equal((await api(`/console/api/devices/${id}/revoke`, {}, 'POST')).status, 404);
  });

  test('extension card: folder, tokens, connection code, revoke', async () => {
    const s = (await api('/console/api/state')).json();
    assert.equal(s.ext.available, false, 'no media module in this server');
    assert.equal(s.ext.port, t.port);
    assert.match(s.ext.folder, /\/extension$/);
    const c = (await api('/console/api/ext/code', {}, 'POST')).json();
    assert.match(c.connectionCode, new RegExp(`^rzx1:${t.port}:([0-9a-f]{8})\\.[A-Za-z0-9_-]{43}$`));
    const id = c.connectionCode.split(':')[2].slice(0, 8);
    assert.ok(c.ext.tokens.some((x: any) => x.id === id && x.connected === false));
    assert.equal((await api('/console/api/state')).json().connectionCode, undefined, 'the clear token appears only in the copy response');
    assert.equal((await api(`/console/api/ext/tokens/${id}/revoke`, {}, 'POST')).status, 200);
    assert.equal((await api(`/console/api/ext/tokens/${id}/revoke`, {}, 'POST')).status, 404);
    await api('/console/api/ext/code', {}, 'POST');
    await api('/console/api/ext/code', {}, 'POST');
    const all = (await api('/console/api/ext/revoke-all', {}, 'POST')).json();
    assert.equal(all.revoked, 2);
    assert.equal(all.ext.tokens.length, 0);
    assert.equal((await api('/console/api/ext/requests/abc/approve', {}, 'POST')).status, 404);
  });

  test('new-code replaces the code and invalidates the old one', async () => {
    const s1 = (await api('/console/api/state')).json();
    assert.equal((await api('/console/api/new-code', {}, 'GET')).status, 404, 'POST only');
    const s2 = (await api('/console/api/new-code', {}, 'POST')).json();
    assert.notEqual(s2.code, s1.code);
    assert.equal((await http(t.port, 'GET', `/pair?c=${s1.code}`)).status, 403);
  });

  test('unknown console paths are 404 only after the guard', async () => {
    assert.equal((await api('/console/api/nope')).status, 404);
    assert.equal((await http(t.port, 'GET', '/console/other', { headers: { host: `evil.example:${t.port}` } })).status, 403);
  });
});

describe('pairing window', () => {
  let t: TestServer;
  before(async () => {
    t = await startServer();
  });
  after(() => t.close());

  test('state never mints; automatic requests stop when the window closes, a click reopens it', async () => {
    assert.equal(t.server.activePairingCode(), null);
    const { url } = t.server.mintConsoleTicket();
    const r = await http(t.port, 'GET', new URL(url).pathname + new URL(url).search);
    const cookie = String((r.headers['set-cookie'] as string[])[0]).split(';')[0]!;
    const call = (path: string, method = 'GET') => http(t.port, method, path, { headers: { cookie, [H]: '1' } });
    const s = (await call('/console/api/state')).json();
    assert.equal(s.code, null);
    assert.equal(t.server.activePairingCode(), null, 'polling did not open a pairing window');

    // Close this session's automatic window: move the clock eleven minutes on.
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 11 * 60_000;
      const refused = await call('/console/api/new-code?auto=1', 'POST');
      assert.equal(refused.status, 409);
      assert.equal(t.server.activePairingCode(), null);
      const clicked = await call('/console/api/new-code', 'POST');
      assert.equal(clicked.status, 200);
      assert.match(clicked.json().code, /^[A-Z2-9]{6}$/);
      assert.ok(clicked.json().autoCodeUntil > Date.now(), 'the click reopened the window');
      assert.equal((await call('/console/api/new-code?auto=1', 'POST')).status, 200);
    } finally {
      Date.now = realNow;
    }
  });
});

describe('page wording and structure', () => {
  test('the page has the paused state, device revoke, new-device banner and the extension card', async () => {
    const { consolePairPage } = await import('../src/host/core/console-page.js');
    const html = consolePairPage('n');
    for (const s of ['새 코드 받기', 'visibilitychange', "new-code?auto=1", '/revoke', 'id="banner"', '새 태블릿이 연결되었습니다', 'Chrome 확장 프로그램', 'id="stalebar"', 'id="reqbar"', '[업데이트]', '연결하는 중…', '오래 안 씀', 'chrome://extensions', '연결 코드 복사', '허용']) {
      assert.ok(html.includes(s), s);
    }
    assert.doesNotMatch(html, /local-secret/);
  });

  test('device list order: online first, then most recently seen, then #n', async () => {
    const { consolePairPage } = await import('../src/host/core/console-page.js');
    const html = consolePairPage('n');
    const m = /function compareDevices\(a, b\) \{[\s\S]*?\n\}\n/.exec(html);
    assert.ok(m, 'compareDevices is a named function in the page script');
    assert.ok(html.includes('.sort(compareDevices)'));
    const compare = new Function(`${m![0]}; return compareDevices;`)() as (a: unknown, b: unknown) => number;
    const list = [
      { id: 'a', n: 1, connected: false, lastSeen: 100 },
      { id: 'b', n: 2, connected: false, lastSeen: 300 },
      { id: 'c', n: 3, connected: true, lastSeen: 50 },
      { id: 'd', n: 4, connected: false },
      { id: 'e', n: 5, connected: false, lastSeen: 300 },
      { id: 'f', n: 6, connected: true, lastSeen: 50 },
    ];
    assert.deepEqual([...list].reverse().sort(compare).map((d) => d.id), ['c', 'f', 'b', 'e', 'a', 'd']);
  });
});

test('nothing under core/ opens a browser (only main.ts and the CLI do)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const coreDir = join(here, '..', 'src', 'host', 'core');
  for (const f of readdirSync(coreDir).filter((x) => x.endsWith('.js'))) {
    const src = readFileSync(join(coreDir, f), 'utf8');
    assert.doesNotMatch(src, /pair-page-open/, `${f} must not import the browser opener`);
  }
});
