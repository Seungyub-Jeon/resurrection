/*
 * The Watch extension's own credential: a media token that opens /local/media/*
 * and nothing else, stored as a hash, handed over only after "허용" on the
 * console page (or as a connection code copied from it).
 */
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { browserLabel, LinkRequests, MediaTokens, mediaServerProof } from '../src/host/core/auth.js';
import media from '../src/host/modules/media/index.js';
import { signedHeaders } from '../src/host/core/local-proof.js';
import { http, local, startServer, tempDir, type TestServer } from './helpers.js';
import { connectMedia, EXT_ORIGIN, expectedProof } from './media-client.js';

const MT = 'x-resurrection-media-token';

describe('MediaTokens (unit)', () => {
  test('mint → verify; only the SHA-256 hash is stored, mode 600', () => {
    const file = join(tempDir(), 'media-tokens.json');
    const a = new MediaTokens(file);
    const { token, record } = a.mint('Chrome 131 · Mac');
    assert.match(token, /^[0-9a-f]{8}\.[A-Za-z0-9_-]{43}$/);
    assert.equal(record.id, token.slice(0, 8));
    assert.equal(a.verify(token)?.id, record.id);
    const raw = readFileSync(file, 'utf8');
    assert.ok(!raw.includes(token.slice(9)), 'no clear token on disk');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    // survives a restart
    const b = new MediaTokens(file);
    assert.equal(b.verify(token)?.label, 'Chrome 131 · Mac');
  });

  test('wrong secret, wrong id, junk and the hash itself are refused', () => {
    const a = new MediaTokens(join(tempDir(), 'm.json'));
    const { token } = a.mint('x');
    const hash = a.hashFor(token.slice(0, 8))!;
    assert.match(hash, /^[0-9a-f]{64}$/);
    for (const v of [token.slice(0, 9) + 'B'.repeat(43), 'ffffffff' + token.slice(8), hash, token + 'x', '', null, 42, 'y'.repeat(500)]) {
      assert.equal(a.verify(v as any), null, String(v).slice(0, 20));
    }
    assert.equal(a.hashFor('../etc'), null);
  });

  test('the server proof is HMAC(sha256(token), context + nonce) — what the extension computes', () => {
    const a = new MediaTokens(join(tempDir(), 'm.json'));
    const { token } = a.mint('x');
    const nonce = 'abc'.repeat(10);
    assert.equal(mediaServerProof(a.hashFor(token.slice(0, 8))!, nonce), expectedProof(token, nonce));
  });

  test('revoke one, revoke all, and a cap of eight (oldest dropped)', () => {
    const a = new MediaTokens(join(tempDir(), 'm.json'));
    const toks = Array.from({ length: 9 }, (_, i) => a.mint('t' + i).token);
    assert.equal(a.list().length, 8);
    assert.equal(a.verify(toks[0]!), null, 'oldest went first');
    assert.ok(a.verify(toks[8]!));
    assert.equal(a.revoke(toks[8]!.slice(0, 8)), true);
    assert.equal(a.revoke(toks[8]!.slice(0, 8)), false);
    assert.equal(a.verify(toks[8]!), null);
    assert.equal(a.revokeAll().length, 7);
    assert.equal(a.list().length, 0);
  });
});

describe('LinkRequests (unit)', () => {
  test('pending → approve → claimed exactly once', () => {
    const l = new LinkRequests();
    const r = l.create('Chrome 131 · Mac', true);
    assert.match(r.code, /^\d{4}$/);
    assert.deepEqual(l.claim(r.claim), { state: 'pending', expiresAt: r.expiresAt });
    const [view] = l.pending();
    assert.equal(view!.code, r.code);
    assert.ok(!JSON.stringify(view).includes(r.claim), 'the console never sees the claim secret');
    let label = '';
    assert.equal(
      l.approve(view!.ref, (lb) => {
        label = lb;
        return 'TOKEN';
      }),
      true,
    );
    assert.equal(label, 'Chrome 131 · Mac');
    assert.equal(l.pending().length, 0);
    assert.deepEqual(l.claim(r.claim), { state: 'approved', token: 'TOKEN' });
    assert.deepEqual(l.claim(r.claim), { state: 'gone' }, 'once');
    assert.equal(l.approve(view!.ref, () => 'AGAIN'), false);
  });

  test('deny, expiry, garbage claims, and a flood keeps only three', () => {
    let now = 0;
    const l = new LinkRequests(() => now);
    const a = l.create('a', true);
    assert.equal(l.deny(l.pending()[0]!.ref), true);
    assert.deepEqual(l.claim(a.claim), { state: 'gone' });
    const b = l.create('b', true);
    now += 3 * 60_000 + 1;
    assert.deepEqual(l.claim(b.claim), { state: 'gone' }, 'expired');
    assert.deepEqual(l.claim('nope'), { state: 'gone' });
    assert.deepEqual(l.claim({} as any), { state: 'gone' });
    const many = Array.from({ length: 5 }, (_, i) => l.create('f' + i, false));
    assert.equal(l.pending().length, 3);
    assert.deepEqual(l.claim(many[0]!.claim), { state: 'gone' }, 'oldest dropped');
    assert.equal(l.claim(many[4]!.claim).state, 'pending');
    assert.equal(l.pending()[0]!.fromExtension, false);
  });

  test('labels from the User-Agent', () => {
    assert.equal(browserLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'), 'Chrome 131 · Mac');
    assert.equal(browserLabel('Mozilla/5.0 (Macintosh) Chrome/130.0 Safari/537.36 Edg/130.0'), 'Edge 130 · Mac');
    assert.equal(browserLabel('curl/8.0'), '알 수 없는 프로그램');
  });
});

describe('media token scope (server)', () => {
  let t: TestServer;
  let token = '';
  before(async () => {
    t = await startServer({ modules: [media] });
    token = t.server.mintMediaToken().token;
  });
  after(() => t.close());

  test('opens /local/media/* only; every other local path refuses it, in either header', async () => {
    assert.equal((await http(t.port, 'GET', '/local/media/status', { headers: { [MT]: token } })).status, 200);
    const others: Array<[string, string]> = [
      ['GET', '/local/core/status'],
      ['GET', '/local/core/devices'],
      ['POST', '/local/core/pair'],
      ['POST', '/local/core/console-ticket'],
      ['POST', '/local/core/devices/abc/revoke'],
      ['POST', '/local/agents/hook?agent=claude&event=PreToolUse'],
      ['GET', '/local/agents/wait?token=x'],
      ['GET', '/local'],
    ];
    for (const [method, path] of others) {
      const asMedia = await http(t.port, method, path, { headers: { [MT]: token } });
      assert.equal(asMedia.status, 401, `${method} ${path} with the media header`);
      const asSecret = await http(t.port, method, path, { headers: { 'x-resurrection-local': token } });
      assert.equal(asSecret.status, 401, `${method} ${path} with the token as the (removed) secret header`);
      // ...nor as an HMAC key: a signature made with the media token is not one made with the secret.
      const asKey = await http(t.port, method, path, { headers: { ...signedHeaders(token, method, path), [MT]: token } });
      assert.equal(asKey.status, 403, `${method} ${path} signed with the media token`);
      assert.equal(asKey.headers['x-rz-proof'], undefined, 'no server proof for a media-token caller');
    }
  });

  test('the handshake works with the token and the pinned origin even if config.allowedOrigins forgot it', async () => {
    t.server.config.allowedOrigins = [];
    try {
      const ws = await connectMedia(t.port, token, { origin: EXT_ORIGIN });
      ws.close();
      const r = await http(t.port, 'GET', '/local/media/status', { headers: { [MT]: token, origin: EXT_ORIGIN } });
      assert.equal(r.status, 200);
      // ...but not on the rest of the local zone
      const core = await local(t, 'GET', '/local/core/status', undefined, { origin: EXT_ORIGIN });
      assert.equal(core.status, 403);
    } finally {
      t.server.config.allowedOrigins = [EXT_ORIGIN];
    }
  });
});

describe('link request endpoints (server)', () => {
  let t: TestServer;
  before(async () => {
    t = await startServer({ modules: [media] });
  });
  after(() => t.close());

  const ask = (headers: Record<string, string> = { origin: EXT_ORIGIN }) => http(t.port, 'POST', '/local/media/link', { headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) Chrome/131.0 Safari/537.36', ...headers }, body: '{}' });
  const claim = (c: string) => http(t.port, 'POST', '/local/media/link/claim', { headers: { origin: EXT_ORIGIN }, body: JSON.stringify({ claim: c }) });

  test('a web page cannot ask (foreign Origin), GET is refused', async () => {
    assert.equal((await ask({ origin: 'https://evil.example' })).status, 403);
    assert.equal((await ask({ origin: `http://127.0.0.1:${t.port}` })).status, 403, 'not even a page on this server');
    assert.equal((await http(t.port, 'GET', '/local/media/link', { headers: { origin: EXT_ORIGIN } })).status, 405);
  });

  test('ask → pending → (approve through the server) → token once → the token opens the socket', async () => {
    let fired = 0;
    t.server.onExtensionLinkRequest(() => fired++);
    const r = await ask();
    assert.equal(r.status, 200);
    assert.equal(fired, 1, 'main.ts hears about the request (it opens the page / notifies)');
    assert.equal(r.headers['x-rz-proof'], undefined, 'an unauthenticated answer is never proven');
    const { claim: c, code } = r.json();
    assert.match(code, /^\d{4}$/);
    assert.equal((await claim(c)).status, 202);
    assert.equal((await claim('x'.repeat(43))).status, 410);
    // approval happens only on the console page; drive it through its API
    const { url } = t.server.mintConsoleTicket();
    const redeem = await http(t.port, 'GET', new URL(url).pathname + new URL(url).search);
    const cookie = String((redeem.headers['set-cookie'] as string[])[0]).split(';')[0]!;
    const H = { cookie, 'x-resurrection-console': '1' };
    const st = (await http(t.port, 'GET', '/console/api/state', { headers: H })).json();
    const req = st.ext.requests.find((x: any) => x.code === code);
    assert.equal(req.label, 'Chrome 131 · Mac');
    assert.equal(req.fromExtension, true);
    assert.equal((await http(t.port, 'POST', `/console/api/ext/requests/${req.ref}/approve`, { headers: H })).status, 200);
    const got = await claim(c);
    assert.equal(got.status, 200);
    const token = got.json().token;
    assert.match(token, /^[0-9a-f]{8}\.[A-Za-z0-9_-]{43}$/);
    assert.equal((await claim(c)).status, 410, 'handed over once');
    const ws = await connectMedia(t.port, token, { origin: EXT_ORIGIN });
    const st2 = (await http(t.port, 'GET', '/console/api/state', { headers: H })).json();
    assert.equal(st2.ext.connections, 1);
    assert.equal(st2.ext.tokens.find((x: any) => x.id === token.slice(0, 8)).connected, true);
    ws.close();
  });

  test('a request without the extension Origin is flagged on the console page', async () => {
    const r = await ask({});
    assert.equal(r.status, 200);
    const flagged = r.json().code;
    const { url } = t.server.mintConsoleTicket();
    const redeem = await http(t.port, 'GET', new URL(url).pathname + new URL(url).search);
    const cookie = String((redeem.headers['set-cookie'] as string[])[0]).split(';')[0]!;
    const st = (await http(t.port, 'GET', '/console/api/state', { headers: { cookie, 'x-resurrection-console': '1' } })).json();
    assert.equal(st.ext.requests.find((x: any) => x.code === flagged).fromExtension, false);
  });

  test('rate limited (10 per minute) and refused while the media module is off', async () => {
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await ask()).status;
    assert.equal(last, 429);
    const off = await startServer({ modules: [] });
    try {
      const r = await http(off.port, 'POST', '/local/media/link', { headers: { origin: EXT_ORIGIN }, body: '{}' });
      assert.equal(r.status, 404);
    } finally {
      await off.close();
    }
  });
});
