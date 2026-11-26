/*
 * Tablet and public zones answer only to Host names that mean this Mac (DNS
 * rebinding defence), and the JS-free tablet pairing pages say where the code is.
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { WebSocket } from 'ws';
import { localHostNames, parseHostHeader, tabletHostAllowed } from '../src/host/core/http.js';
import { notPairedPage, pairErrorMessage, pairPage } from '../src/host/core/pages.js';
import { http, pair, sleep, startServer, type TestServer } from './helpers.js';

type Ifs = Record<string, Array<{ address: string; family: string; internal: boolean }>>;
const IFS: Ifs = {
  lo0: [
    { address: '127.0.0.1', family: 'IPv4', internal: true },
    { address: '::1', family: 'IPv6', internal: true },
  ],
  en0: [
    { address: '192.168.0.5', family: 'IPv4', internal: false },
    { address: 'fe80::1c2b:3a4d:5e6f:7a8b%en0', family: 'IPv6', internal: false },
  ],
  utun4: [{ address: '100.101.102.103', family: 'IPv4', internal: false }], // Tailscale
};

describe('Host allowlist (unit)', () => {
  test('parsing', () => {
    assert.deepEqual(parseHostHeader('192.168.0.5:8787'), { name: '192.168.0.5', port: 8787 });
    assert.deepEqual(parseHostHeader('Mac-Mini.Local.:8787'), { name: 'mac-mini.local', port: 8787 });
    assert.deepEqual(parseHostHeader('[::1]:8787'), { name: '[::1]', port: 8787 });
    assert.deepEqual(parseHostHeader('localhost'), { name: 'localhost', port: null });
    for (const bad of [undefined, '', '::1:8787', '[::1', 'a:b', 'host:99999x', 'x'.repeat(400)]) assert.equal(parseHostHeader(bad as any), null, String(bad));
  });

  test('names: loopback, every interface address, host name and .local, configured extras', () => {
    const names = localHostNames({ interfaces: IFS as any, hostname: 'Mac-Mini.local', extra: ['mac.tail1234.ts.net', 'Studio.lan:8787'] });
    for (const n of ['localhost', '127.0.0.1', '[::1]', '192.168.0.5', '100.101.102.103', '[fe80::1c2b:3a4d:5e6f:7a8b]', 'mac-mini', 'mac-mini.local', 'mac.tail1234.ts.net', 'studio.lan']) {
      assert.ok(names.has(n), n);
    }
    assert.ok(!names.has('evil.example'));
    const bare = localHostNames({ interfaces: {} as any, hostname: 'Office' });
    assert.ok(bare.has('office.local') && bare.has('office'));
    const bound = localHostNames({ interfaces: {} as any, hostname: 'x', listenHost: '10.1.2.3' });
    assert.ok(bound.has('10.1.2.3'));
  });

  test('port must match (80 may be omitted)', () => {
    const names = new Set(['192.168.0.5']);
    assert.equal(tabletHostAllowed('192.168.0.5:8787', 8787, names), true);
    assert.equal(tabletHostAllowed('192.168.0.5:8788', 8787, names), false);
    assert.equal(tabletHostAllowed('192.168.0.5', 8787, names), false);
    assert.equal(tabletHostAllowed('192.168.0.5', 80, names), true);
    assert.equal(tabletHostAllowed('evil.example:8787', 8787, names), false);
    assert.equal(tabletHostAllowed(undefined, 8787, names), false);
  });
});

describe('Host allowlist (server)', () => {
  let t: TestServer;
  let cookie = '';
  let ifs: Ifs = structuredClone(IFS);
  before(async () => {
    t = await startServer({ networkInterfaces: () => ifs as any, hostname: () => 'Mac-Mini.local' });
    cookie = (await pair(t)).cookie;
  });
  after(() => t.close());

  const get = (path: string, host: string, extra: Record<string, string> = {}) => http(t.port, 'GET', path, { headers: { host, ...extra } });
  const upgrade = (host: string) =>
    new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${t.port}/ws`, { headers: { host, cookie } });
      ws.on('error', () => undefined);
      ws.once('open', () => {
        ws.close();
        resolve(101);
      });
      ws.once('unexpected-response', (_q, res) => resolve(res.statusCode ?? 0));
    });

  test('a rebinding name is refused on every tablet and public path, the socket and the long poll', async () => {
    const evil = `evil.example:${t.port}`;
    for (const p of ['/', '/pair', '/pair?c=ABCDEF', '/manifest.webmanifest', '/unsupported', '/api/alive', '/api/poll', '/assets/app.js']) {
      const r = await get(p, evil, { cookie });
      assert.equal(r.status, 403, p);
      assert.match(r.body, /이 주소 이름으로는 열 수 없습니다/);
      assert.doesNotMatch(r.body, /evil|<script/i, 'nothing echoed back, no script');
    }
    assert.equal(await upgrade(evil), 403);
    // Even with an Origin that matches the (rebound) Host.
    assert.equal((await get('/api/alive', evil, { cookie, origin: `http://${evil}` })).status, 403);
  });

  test('normal use keeps working: LAN address, Tailscale address, 127.0.0.1, localhost, [::1], <name>.local', async () => {
    for (const h of ['192.168.0.5', '100.101.102.103', '127.0.0.1', 'localhost', '[::1]', 'mac-mini.local', 'Mac-Mini.local', 'mac-mini']) {
      const host = `${h}:${t.port}`;
      assert.equal((await get('/pair', host)).status, 200, h);
      assert.equal((await get('/api/alive', host, { cookie, origin: `http://${host}` })).status, 200, `${h} (tablet zone)`);
      assert.equal((await get(`/api/poll?rev=0`, host, { cookie })).status, 200, `${h} (long poll)`);
    }
    assert.equal(await upgrade(`192.168.0.5:${t.port}`), 101);
    assert.equal(await upgrade(`100.101.102.103:${t.port}`), 101);
    assert.equal((await get('/pair', `192.168.0.5:${t.port + 1}`)).status, 403, 'another port');
  });

  test('a new address (Wi-Fi changed) and a configured name are picked up without a restart', async () => {
    const host = `10.0.0.9:${t.port}`;
    assert.equal((await get('/pair', host)).status, 403);
    ifs = { ...ifs, en1: [{ address: '10.0.0.9', family: 'IPv4', internal: false }] };
    await sleep(1100);
    assert.equal((await get('/pair', host)).status, 200);
    t.server.config.allowedHosts = ['mac.tail1234.ts.net'];
    await sleep(1100);
    assert.equal((await get('/pair', `mac.tail1234.ts.net:${t.port}`)).status, 200);
  });

  test('the local and console zones keep their own rules', async () => {
    assert.equal((await get('/local/core/status', `evil.example:${t.port}`)).status, 401, 'local zone still needs the secret');
    assert.equal((await get('/console/pair', `192.168.0.5:${t.port}`)).status, 403, 'console stays loopback-Host only');
  });
});

describe('tablet pairing pages (no JavaScript, Mac-screen wording)', () => {
  test('they point at the Mac screen, not the terminal', () => {
    for (const html of [pairPage(), notPairedPage()]) {
      assert.match(html, /맥 화면의 6자리 코드/);
      assert.doesNotMatch(html, /터미널|Enter|npm run/);
      assert.doesNotMatch(html, /<script/i);
    }
  });

  test('the home-screen note is plain and short', () => {
    const html = notPairedPage();
    assert.match(html, /홈 화면에 추가한 뒤에는 코드를 한 번 더 입력해야 합니다/);
    assert.doesNotMatch(html, /쿠키/);
  });

  test('wrong, used and expired codes are told apart, all with the same next step', async () => {
    assert.match(pairErrorMessage('wrong'), /맞지 않습니다.*맥 화면/);
    assert.match(pairErrorMessage('used'), /이미 사용한 코드.*맥 화면에서 새 코드를 확인하세요/);
    assert.match(pairErrorMessage('expired'), /시간이 지난 코드.*맥 화면에서 새 코드를 확인하세요/);
    const t = await startServer();
    try {
      const wrong = await http(t.port, 'GET', '/pair?c=ZZZZZZ');
      assert.equal(wrong.status, 403);
      assert.match(wrong.body, /코드가 맞지 않습니다/);
      const c1 = t.server.mintPairingCode().code;
      assert.equal((await http(t.port, 'GET', `/pair?c=${c1}`)).status, 302);
      assert.match((await http(t.port, 'GET', `/pair?c=${c1}`)).body, /이미 사용한 코드입니다/);
      const c2 = t.server.mintPairingCode().code;
      t.server.mintPairingCode(); // replaced: c2 is no longer valid
      assert.match((await http(t.port, 'GET', `/pair?c=${c2.toLowerCase()}`)).body, /시간이 지난 코드입니다/);
    } finally {
      await t.close();
    }
  });
});
