/*
 * Telling an out-of-date Chrome extension apart (UAT 2): an older build (0.1.x)
 * that knocks with the old handshake, a current build that says its folder holds
 * a newer version, a handshake version we do not speak, and the `media.ext`
 * status the tablet, the console page and doctor share.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { WebSocket } from 'ws';
import { readManifestVersion, cleanVersion } from '../src/host/core/extension-info.js';
import media from '../src/host/modules/media/index.js';
import { http, local, sleep, startServer, waitUntil, type TestServer } from './helpers.js';
import { closed, connectMedia, EXT_ORIGIN } from './media-client.js';

const REPO_EXT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'extension');
const WANT = JSON.parse(readFileSync(join(REPO_EXT, 'manifest.json'), 'utf8')).version as string;

/** Open the extension socket like an older build would and send `frames`; resolves with the close code and reason. */
function oldExtension(port: number, query: string, frames: unknown[]): Promise<{ code: number; reason: string }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/local/media/ext${query}`, { headers: { origin: EXT_ORIGIN } });
  ws.on('error', () => undefined);
  return new Promise((resolve) => {
    ws.once('open', () => {
      for (const f of frames) ws.send(JSON.stringify(f));
      if (!frames.length) setTimeout(() => ws.close(), 50);
    });
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
}

/** Capture what the server logs at warn level while `fn` runs (console sink → console.error). */
async function logged(fn: () => Promise<void>): Promise<string> {
  const orig = console.error;
  let out = '';
  console.error = (...a: unknown[]) => {
    out += a.map(String).join(' ') + '\n';
  };
  try {
    await fn();
  } finally {
    console.error = orig;
  }
  return out;
}

const ext = (t: TestServer) => (t.server.store.get('media') as any)?.ext;

describe('extension-info', () => {
  test('reads the repository manifest version; junk is not a version', () => {
    assert.equal(readManifestVersion(REPO_EXT), WANT);
    assert.equal(readManifestVersion('/nonexistent'), '');
    assert.equal(cleanVersion('0.1.0'), '0.1.0');
    for (const v of ['', ' 0.1', '<b>', 'a'.repeat(40), 3, null]) assert.equal(cleanVersion(v), '');
  });
});

describe('older build knocking with the old handshake', () => {
  let t: TestServer;
  before(async () => {
    t = await startServer({ modules: [media], logLevel: 'warn' });
  });
  after(() => t.close());

  test('starts as none, with the wanted version and the port in media.ext', async () => {
    await waitUntil(() => !!ext(t));
    assert.deepEqual(ext(t), { state: 'none', wantVersion: WANT, port: t.port });
    assert.equal((t.server.store.get('media') as any).connected, false, 'old fields stay');
  });

  test('a 0.1.0 hello over ?secret= is refused (4400) but remembered, logged once, without the secret', async () => {
    const SECRET = 'f00dfacecafebabe1234567890abcdef';
    const out = await logged(async () => {
      for (let i = 0; i < 3; i++) {
        const r = await oldExtension(t.port, `?secret=${SECRET}`, [{ t: 'hello', proto: 1, ext: { version: '0.1.0' } }]);
        assert.equal(r.code, 4400);
      }
      await sleep(30);
    });
    assert.deepEqual(ext(t), { state: 'stale', staleVersion: '0.1.0', wantVersion: WANT, port: t.port });
    assert.equal(t.server.extensionStatus().state, 'stale');
    const lines = out.split('\n').filter((l) => l.includes('옛 버전 Chrome 확장 프로그램'));
    assert.equal(lines.length, 1, out);
    assert.match(lines[0]!, /옛 버전 Chrome 확장 프로그램\(0\.1\.0\)이 연결을 시도했습니다\. Chrome 확장 프로그램 화면\(chrome:\/\/extensions\) 맨 위의 \[업데이트\]를 누르세요\./);
    assert.ok(!out.includes(SECRET), 'the secret never reaches the log');
  });

  test('the console page shows it', async () => {
    const ticket = t.server.mintConsoleTicket();
    const r = await http(t.port, 'GET', new URL(ticket.url).pathname + new URL(ticket.url).search);
    const cookie = String((r.headers['set-cookie'] as string[])[0]).split(';')[0]!;
    const st = (await http(t.port, 'GET', '/console/api/state', { headers: { cookie, 'x-resurrection-console': '1' } })).json();
    assert.equal(st.ext.state, 'stale');
    assert.equal(st.ext.staleVersion, '0.1.0');
    assert.equal(st.ext.wantVersion, WANT);
    assert.ok(st.ext.staleAt > 0);
    // doctor reads the same through the core status
    const s = (await local(t, 'GET', '/local/core/status')).json();
    assert.equal(s.ext.state, 'stale');
    assert.equal(s.ext.available, true);
  });

  test('a current build connecting clears it at once', async () => {
    const token = t.server.mintMediaToken().token;
    const ws = await connectMedia(t.port, token, { origin: EXT_ORIGIN });
    await waitUntil(() => ext(t)?.state === 'connected');
    assert.equal(ext(t).staleVersion, undefined);
    ws.close();
    await waitUntil(() => ext(t)?.state === 'none');
  });
});

describe('knock variants', () => {
  let t: TestServer;
  before(async () => {
    t = await startServer({ modules: [media] });
  });
  after(() => t.close());

  test('a ?secret= socket that says nothing still counts (version unknown); a plain bad handshake does not', async () => {
    const r = await oldExtension(t.port, '?other=1', [{ t: 'nonsense' }]);
    assert.equal(r.code, 4400);
    await sleep(20);
    assert.equal(ext(t).state, 'none', 'junk is not an older build');
    await oldExtension(t.port, '?secret=x', []);
    await waitUntil(() => ext(t)?.state === 'stale');
    assert.equal(ext(t).staleVersion, '0.1.x');
  });

  test('a link request from a current build wins over the knock (pending, with its number)', async () => {
    const r = await http(t.port, 'POST', '/local/media/link', { headers: { origin: EXT_ORIGIN }, body: '{}' });
    assert.equal(r.status, 200);
    await waitUntil(() => ext(t)?.state === 'pending');
    assert.equal(ext(t).pendingCode, r.json().code);
    assert.equal(ext(t).staleVersion, undefined);
  });
});

describe('handshake version and in-band stale report', () => {
  let t: TestServer;
  before(async () => {
    t = await startServer({ modules: [media] });
  });
  after(() => t.close());

  test('an auth frame with an unknown handshake version closes with 4426 and names the wanted version', async () => {
    const token = t.server.mintMediaToken().token;
    const r = await oldExtension(t.port, '', [{ t: 'auth', v: 2, id: token.slice(0, 8), nonce: 'n'.repeat(32) }]);
    assert.equal(r.code, 4426);
    assert.equal(r.reason, `want=${WANT}`);
    assert.equal(ext(t).state, 'none', 'a newer build is not an older one');
  });

  test('the module hello carries wantVersion; a connected build that reports {t:stale} shows as stale', async () => {
    const token = t.server.mintMediaToken().token;
    const msgs: any[] = [];
    const ws = await connectMedia(t.port, token, { origin: EXT_ORIGIN, onMessage: (m) => msgs.push(m) });
    await waitUntil(() => msgs.some((m) => m.t === 'hello'));
    assert.equal(msgs.find((m) => m.t === 'hello').wantVersion, WANT);
    ws.send(JSON.stringify({ t: 'hello', proto: 2, ext: { version: '0.2.0' } }));
    await waitUntil(() => ext(t)?.state === 'connected' && ext(t).version === '0.2.0');
    ws.send(JSON.stringify({ t: 'stale', version: '0.2.0', disk: '0.2.1' }));
    await waitUntil(() => ext(t)?.state === 'stale');
    assert.equal(ext(t).staleVersion, '0.2.0');
    assert.equal((t.server.store.get('media') as any).connected, true, 'still connected underneath');
    ws.close();
    assert.ok([1000, 1005].includes(await closed(ws)));
    await waitUntil(() => ext(t)?.state === 'none');
  });
});
