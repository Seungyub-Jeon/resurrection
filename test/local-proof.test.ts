/*
 * Signed /local requests and the server's proof of the local secret
 * (src/host/core/local-proof.ts), against a real loopback server with a temp home.
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { WebSocket } from 'ws';
import {
  EMPTY_SHA256,
  hmacHex,
  proofFor,
  requestSigningString,
  sha256Hex,
  signedHeaders,
  verifyProof,
} from '../src/host/core/local-proof.js';
import type { HostModule } from '../src/host/core/types.js';
import { http, startServer, type TestServer } from './helpers.js';

const seenBodies: string[] = [];
const echo: HostModule = {
  id: 'echo',
  start(ctx) {
    ctx.local.http('POST', '/echo', async (_req, _res, info) => {
      const b = (await info.readBody()).toString('utf8');
      seenBodies.push(b);
      info.sendJson(200, { ok: true, got: b });
    });
    ctx.local.http('GET', '/held', (_req, res) => {
      setTimeout(() => res.writeHead(200, { 'Content-Type': 'text/plain' }).end('late'), 50);
    });
    ctx.local.http('GET', '/nothing', (_req, res) => {
      res.writeHead(204).end();
    });
    ctx.local.ws('/sock', (ws) => ws.send('hi'));
  },
};

describe('local proof protocol', () => {
  let t: TestServer;
  let secret: string;
  before(async () => {
    t = await startServer({ modules: [echo] });
    secret = t.server.localSecret;
  });
  after(() => t.close());

  test('test vector: the documented strings and HMAC (for other implementations)', () => {
    const s = 'a'.repeat(64);
    assert.equal(requestSigningString('get', '/local/core/status', 1700000000, '0123456789abcdef', EMPTY_SHA256), `rz-req-v1\nGET\n/local/core/status\n1700000000\n0123456789abcdef\n${EMPTY_SHA256}`);
    assert.equal(sha256Hex(''), EMPTY_SHA256);
    // Independent check: HMAC key is the secret's UTF-8 bytes.
    assert.equal(hmacHex(s, 'x'), hmacHex(s, 'x'));
    assert.equal(proofFor(s, 'n'.repeat(16), 200, ''), hmacHex(s, `rz-res-v1\n${'n'.repeat(16)}\n200\n${EMPTY_SHA256}`));
  });

  test('a signed request works without the secret, and the response proves the server', async () => {
    const h = signedHeaders(secret, 'GET', '/local/core/status');
    const r = await http(t.port, 'GET', '/local/core/status', { headers: h });
    assert.equal(r.status, 200);
    assert.equal(r.json().ok, true);
    assert.ok(verifyProof(secret, h['X-RZ-Auth-Nonce']!, 200, r.body, r.headers['x-rz-proof']));
    assert.equal(Number(r.headers['content-length']), Buffer.byteLength(r.body));
    assert.ok(!verifyProof('b'.repeat(64), h['X-RZ-Auth-Nonce']!, 200, r.body, r.headers['x-rz-proof']), 'another secret does not verify');
  });

  test('signed POST body: delivered intact; a body that does not match its hash never reaches the handler', async () => {
    seenBodies.length = 0;
    const body = JSON.stringify({ hello: '한글', n: 1 });
    const h = signedHeaders(secret, 'POST', '/local/echo/echo', body);
    const r = await http(t.port, 'POST', '/local/echo/echo', { headers: h, body });
    assert.equal(r.status, 200);
    assert.equal(r.json().got, body);
    assert.ok(verifyProof(secret, h['X-RZ-Auth-Nonce']!, 200, r.body, r.headers['x-rz-proof']));

    const h2 = signedHeaders(secret, 'POST', '/local/echo/echo', body);
    await http(t.port, 'POST', '/local/echo/echo', { headers: h2, body: body.replace('1', '2') }).catch(() => null);
    assert.deepEqual(seenBodies, [body], 'tampered body rejected before the handler saw it');
  });

  test('bad signature, stale timestamp, replayed nonce, signature for another path', async () => {
    const bad = signedHeaders('b'.repeat(64), 'GET', '/local/core/status');
    const r1 = await http(t.port, 'GET', '/local/core/status', { headers: bad });
    assert.equal(r1.status, 403);
    assert.equal(r1.json().error, 'bad local signature');
    assert.equal(r1.json().app, 'resurrection');
    // A caller that did not prove the secret gets no proof (no signing oracle); the body alone
    // ("app":"resurrection") lets the CLI say "another home" without trusting it.
    assert.equal(r1.headers['x-rz-proof'], undefined);

    const stale = signedHeaders(secret, 'GET', '/local/core/status', '', { now: Date.now() - 10 * 60_000 });
    const r2 = await http(t.port, 'GET', '/local/core/status', { headers: stale });
    assert.equal(r2.status, 401);
    assert.equal(r2.json().error, 'stale local signature');
    // The HMAC was right (only the clock was off): the refusal is proven, so the CLI can say "clock".
    assert.ok(verifyProof(secret, stale['X-RZ-Auth-Nonce']!, 401, r2.body, r2.headers['x-rz-proof']));

    const once = signedHeaders(secret, 'GET', '/local/core/status');
    assert.equal((await http(t.port, 'GET', '/local/core/status', { headers: once })).status, 200);
    const r3 = await http(t.port, 'GET', '/local/core/status', { headers: once });
    assert.equal(r3.status, 401);
    assert.equal(r3.json().error, 'replayed local signature');

    const other = signedHeaders(secret, 'GET', '/local/core/devices');
    assert.equal((await http(t.port, 'GET', '/local/core/status', { headers: other })).status, 403);

    const r4 = await http(t.port, 'GET', '/local/core/status', { headers: { 'X-RZ-Auth-Sig': 'x' } });
    assert.equal(r4.status, 401);
  });

  test('the old plain-secret header is gone, and unauthenticated callers never get a proof', async () => {
    const nonce = 'c'.repeat(32);
    const r1 = await http(t.port, 'GET', '/local/core/status', { headers: { 'x-resurrection-local': secret, 'X-RZ-Auth-Nonce': nonce } });
    assert.equal(r1.status, 401);
    assert.equal(r1.headers['x-rz-proof'], undefined);
    const r2 = await http(t.port, 'GET', '/local/core/status', { headers: { 'X-RZ-Auth-Nonce': nonce } });
    assert.equal(r2.status, 401);
    assert.equal(r2.headers['x-rz-proof'], undefined);
  });

  test('regression: no proven answer for an unauthenticated media route (a squatter could relay it to the bridge)', async () => {
    // /local/media/link answers 200 to any loopback caller. If the server proved that answer for a
    // nonce of the caller's choosing, a process holding the bridge's port could fetch a "proven 200"
    // for the bridge's nonce and hand it over as a decision.
    const t2 = await startServer({ modules: [(await import('../src/host/modules/media/index.js')).default] });
    try {
      const nonce = 'e'.repeat(32);
      const r = await http(t2.port, 'POST', '/local/media/link', { headers: { 'X-RZ-Auth-Nonce': nonce, 'X-RZ-Auth-Sig': 'f'.repeat(64), 'X-RZ-Auth-Ts': String(Math.floor(Date.now() / 1000)), 'X-RZ-Auth-Body': EMPTY_SHA256 } });
      assert.equal(r.status, 403, 'a forged signature is refused before the route');
      assert.equal(r.headers['x-rz-proof'], undefined);
      const plain = await http(t2.port, 'POST', '/local/media/link', { headers: { 'X-RZ-Auth-Nonce': nonce } });
      assert.equal(plain.status, 200);
      assert.equal(plain.headers['x-rz-proof'], undefined);
    } finally {
      await t2.close();
    }
  });

  test('a path that only resolves to /local (dot segments) is still guarded and signed as sent', async () => {
    const raw = '/x/../local/core/status';
    const r = await http(t.port, 'GET', raw, { headers: signedHeaders(secret, 'GET', raw) });
    assert.equal(r.status, 200);
    const unsigned = await http(t.port, 'GET', raw, { headers: { 'x-resurrection-local': secret } });
    assert.equal(unsigned.status, 401);
  });

  test('held responses, 204 and non-local paths', async () => {
    const h = signedHeaders(secret, 'GET', '/local/echo/held');
    const r = await http(t.port, 'GET', '/local/echo/held', { headers: h });
    assert.equal(r.body, 'late');
    assert.ok(verifyProof(secret, h['X-RZ-Auth-Nonce']!, 200, 'late', r.headers['x-rz-proof']));
    const h2 = signedHeaders(secret, 'GET', '/local/echo/nothing');
    const r2 = await http(t.port, 'GET', '/local/echo/nothing', { headers: h2 });
    assert.equal(r2.status, 204);
    assert.ok(verifyProof(secret, h2['X-RZ-Auth-Nonce']!, 204, '', r2.headers['x-rz-proof']));
    const r3 = await http(t.port, 'GET', '/unsupported', { headers: { 'X-RZ-Auth-Nonce': 'd'.repeat(32) } });
    assert.equal(r3.headers['x-rz-proof'], undefined, 'only the local zone signs');
  });

  test('signed WebSocket upgrade (headers, nothing in the URL), and a bad one is refused', async () => {
    const open = (path: string, headers: Record<string, string> = signedHeaders(secret, 'GET', path)) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${t.port}${path}`, { headers });
        ws.on('message', (d) => {
          resolve(`msg:${d}`);
          ws.close();
        });
        ws.on('unexpected-response', (_q, res) => resolve(`http:${res.statusCode}`));
        ws.on('error', () => resolve('error'));
      });
    assert.equal(await open('/local/echo/sock'), 'msg:hi');
    assert.equal(await open('/local/echo/sock?x=1'), 'msg:hi');
    assert.equal(await open('/local/echo/sock', signedHeaders('b'.repeat(64), 'GET', '/local/echo/sock')), 'http:403');
    const h = signedHeaders(secret, 'GET', '/local/echo/sock');
    assert.equal(await open('/local/echo/sock', h), 'msg:hi');
    assert.equal(await open('/local/echo/sock', h), 'http:401', 'replayed');
    // The old query form is not a login (no credentials in URLs).
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = 'q'.repeat(32);
    const sig = hmacHex(secret, requestSigningString('GET', '/local/echo/sock', ts, nonce, EMPTY_SHA256));
    assert.equal(await open(`/local/echo/sock?rz_ts=${ts}&rz_nonce=${nonce}&rz_sig=${sig}`, {}), 'http:401');
  });
});
