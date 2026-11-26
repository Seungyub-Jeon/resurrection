/*
 * Opening the Mac management page by typing its address (no ticket), and the
 * "opened on this Mac" path from `/`. The page must open for a top-level
 * navigation typed on this Mac and for nothing else: other websites (links,
 * frames, fetches, rebinding names) and other machines are refused.
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { authorizeConsole, directOpenAllowed } from '../src/host/core/console.js';
import { notPairedPage, unknownHostPage } from '../src/host/core/pages.js';
import { http, pair, startServer, type TestServer } from './helpers.js';

const NAV = { 'sec-fetch-site': 'none', 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' };

describe('directOpenAllowed (unit)', () => {
  const req = (remoteAddress: string, headers: Record<string, string>, method = 'GET') => ({ socket: { remoteAddress }, headers: { host: '127.0.0.1:8787', ...headers }, method, url: '/console' }) as any;

  test('typed address or a same-origin link, as a top-level page, from this Mac', () => {
    assert.equal(directOpenAllowed(req('127.0.0.1', NAV)), true);
    assert.equal(directOpenAllowed(req('::1', NAV)), true);
    assert.equal(directOpenAllowed(req('127.0.0.1', { ...NAV, 'sec-fetch-site': 'same-origin' })), true);
  });

  test('everything else is refused', () => {
    assert.equal(directOpenAllowed(req('127.0.0.1', {})), false, 'no fetch metadata (old browser, curl)');
    assert.equal(directOpenAllowed(req('127.0.0.1', { ...NAV, 'sec-fetch-site': 'cross-site' })), false, 'link on another website');
    assert.equal(directOpenAllowed(req('127.0.0.1', { ...NAV, 'sec-fetch-site': 'same-site' })), false, 'another port on 127.0.0.1');
    assert.equal(directOpenAllowed(req('127.0.0.1', { ...NAV, 'sec-fetch-dest': 'iframe' })), false, 'framed');
    assert.equal(directOpenAllowed(req('127.0.0.1', { ...NAV, 'sec-fetch-dest': 'empty' })), false, 'fetch()');
    assert.equal(directOpenAllowed(req('127.0.0.1', { 'sec-fetch-site': 'none' })), false, 'no Sec-Fetch-Dest');
    assert.equal(directOpenAllowed(req('127.0.0.1', NAV, 'POST')), false, 'not GET');
    assert.equal(directOpenAllowed(req('127.0.0.1', NAV, 'HEAD')), false, 'not GET');
    assert.equal(directOpenAllowed(req('192.168.0.10', NAV)), false, 'another machine');
    assert.equal(directOpenAllowed(req('127.0.0.1', { ...NAV, origin: 'http://evil.example' })), false, 'foreign Origin');
    // The transport guard runs first and already refuses rebinding names and other machines.
    assert.equal(authorizeConsole(req('127.0.0.1', { ...NAV, host: 'evil.example:8787' }), 8787).ok, false);
    assert.equal(authorizeConsole(req('10.0.0.2', NAV), 8787).ok, false);
  });
});

describe('opening /console by address (server)', () => {
  let t: TestServer;
  before(async () => {
    t = await startServer({ hostname: () => 'mac-mini' });
  });
  after(() => t.close());

  const host = () => `127.0.0.1:${t.port}`;

  test('a typed address opens the page with a strict session cookie, and the API then works', async () => {
    for (const path of ['/console', '/console/pair']) {
      const r = await http(t.port, 'GET', path, { headers: { host: host(), ...NAV } });
      assert.equal(r.status, 200, path);
      assert.match(r.body, /<script nonce=/);
      assert.match(String(r.headers['content-security-policy']), /frame-ancestors 'none'/);
      assert.equal(r.headers['x-frame-options'], 'DENY');
      const set = String((r.headers['set-cookie'] as string[])[0]);
      assert.match(set, /^rz_console=[A-Za-z0-9_-]{40,}; Path=\/console; HttpOnly; SameSite=Strict$/);
      const cookie = set.split(';')[0]!;
      const st = await http(t.port, 'GET', '/console/api/state', { headers: { host: host(), cookie, 'x-resurrection-console': '1' } });
      assert.equal(st.status, 200);
      assert.equal(st.json().ok, true);
    }
  });

  test('localhost and [::1] names work too; a link on our own page (same-origin) works', async () => {
    assert.equal((await http(t.port, 'GET', '/console', { headers: { host: `localhost:${t.port}`, ...NAV } })).status, 200);
    assert.equal((await http(t.port, 'GET', '/console', { headers: { host: `[::1]:${t.port}`, ...NAV } })).status, 200);
    assert.equal((await http(t.port, 'GET', '/console', { headers: { host: host(), ...NAV, 'sec-fetch-site': 'same-origin', referer: `http://${host()}/` } })).status, 200);
  });

  const refusedNoCookie = (r: { status: number; headers: Record<string, unknown>; body: string }, why: string) => {
    assert.ok(r.status >= 400 && r.status < 500, `${why}: status ${r.status}`);
    assert.equal(r.headers['set-cookie'], undefined, `${why}: no session`);
    assert.doesNotMatch(r.body, /<script/i, `${why}: no page script`);
    assert.doesNotMatch(r.body, /console\/api/, `${why}: nothing to scrape`);
  };

  test('another website cannot open, frame or read it', async () => {
    refusedNoCookie(await http(t.port, 'GET', '/console', { headers: { host: host(), ...NAV, 'sec-fetch-site': 'cross-site' } }), 'link from another site');
    refusedNoCookie(await http(t.port, 'GET', '/console', { headers: { host: host(), ...NAV, 'sec-fetch-site': 'same-site' } }), 'page on another port of this Mac');
    refusedNoCookie(await http(t.port, 'GET', '/console', { headers: { host: host(), ...NAV, 'sec-fetch-dest': 'iframe' } }), 'iframe');
    refusedNoCookie(await http(t.port, 'GET', '/console', { headers: { host: host(), 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'iframe' } }), 'cross-site iframe');
    refusedNoCookie(await http(t.port, 'GET', '/console', { headers: { host: host(), 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'no-cors' } }), 'cross-site fetch');
    refusedNoCookie(await http(t.port, 'GET', '/console', { headers: { host: `evil.example:${t.port}`, ...NAV } }), 'DNS rebinding');
    refusedNoCookie(await http(t.port, 'GET', '/console', { headers: { host: host(), ...NAV, origin: 'http://evil.example' } }), 'foreign Origin');
    refusedNoCookie(await http(t.port, 'POST', '/console', { headers: { host: host(), ...NAV } }), 'POST');
    // And the API never answers without the session (and the header).
    assert.equal((await http(t.port, 'GET', '/console/api/state', { headers: { host: host(), 'x-resurrection-console': '1', ...NAV } })).status, 401);
    assert.equal((await http(t.port, 'POST', '/console/api/new-code', { headers: { host: host(), 'x-resurrection-console': '1', 'sec-fetch-site': 'cross-site' } })).status, 403);
  });

  test('without fetch metadata (old browser) the page says how to open it', async () => {
    const r = await http(t.port, 'GET', '/console', { headers: { host: host() } });
    refusedNoCookie(r, 'no metadata');
    assert.equal(r.status, 401);
    assert.match(r.body, new RegExp(`주소창에 <code>localhost:${t.port}</code> 를 직접 입력하면 열립니다`));
    assert.match(r.body, /링크를 눌러서는 열리지 않습니다/);
    assert.match(r.body, /npm run pair/);
    assert.doesNotMatch(r.body, /보안을 위해/);
  });

  test('`/` on this Mac offers the management page; tablets and paired browsers do not see it', async () => {
    const r = await http(t.port, 'GET', '/', { headers: { host: host() } });
    assert.equal(r.status, 401);
    assert.match(r.body, /이 맥에서 여셨나요\?/);
    assert.match(r.body, /<a class="big" href="\/console">맥 관리 화면 열기<\/a>/);
    assert.match(r.body, /아직 연결되지 않은 태블릿입니다/);
    assert.doesNotMatch(r.body, /<script/i, 'still JS-free');
    // Opened by the Mac's name: a link would fail the console Host check, so say what to type.
    const named = await http(t.port, 'GET', '/', { headers: { host: `mac-mini.local:${t.port}` } });
    assert.match(named.body, /이 맥에서 여셨나요\?/);
    assert.doesNotMatch(named.body, /href="\/console"/);
    assert.match(named.body, new RegExp(`<code>localhost:${t.port}</code>`));
    // A browser used as a tablet keeps getting the app.
    const { cookie } = await pair(t);
    const app = await http(t.port, 'GET', '/', { headers: { host: host(), cookie } });
    assert.equal(app.status, 200);
    assert.doesNotMatch(app.body, /맥 관리 화면 열기/);
  });

  test('the tablet version of the page (not loopback) has no Mac box', () => {
    const html = notPairedPage();
    assert.doesNotMatch(html, /이 맥에서 여셨나요/);
    assert.match(notPairedPage({ link: '/console', address: 'localhost:8787' }), /맥 관리 화면 열기/);
  });

  test('an unknown Host gets a plain Korean page, not an English line', async () => {
    const r = await http(t.port, 'GET', '/', { headers: { host: `old-name.example:${t.port}` } });
    assert.equal(r.status, 403);
    assert.match(String(r.headers['content-type']), /text\/html/);
    assert.match(r.body, /이 주소 이름으로는 열 수 없습니다/);
    assert.match(r.body, /http:\/\/192\.168\.0\.10:8787/);
    assert.doesNotMatch(unknownHostPage(), /<script/i);
  });
});
