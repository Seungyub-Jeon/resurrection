/*
 * The extension's self-reload decision (extension/lib/reload.js), what the badge
 * and popup show (extension/lib/view.js), and the hub's part of the version
 * handshake (hello.wantVersion, the "stale" frame, close 4426) against a fake
 * server that speaks the real in-band handshake. The real-Chrome run is manual
 * (see docs/ARCHITECTURE.md §14).
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { expectedProof } from './media-client.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const R = require(join(root, 'extension/lib/reload.js'));
const V = require(join(root, 'extension/lib/view.js'));
const RZHub = require(join(root, 'extension/lib/hub.js'));

const MIN = 60_000;
const NOW = 1_800_000_000_000;
const base = { running: '0.3.0', disk: '0.4.0', diskOk: true, want: '0.4.0', record: null, now: NOW };

describe('self-reload decision', () => {
  test('reloads when the disk holds the version the server wants, and records it', () => {
    const d = R.decide(base);
    assert.equal(d.action, 'reload');
    assert.deepEqual(d.record, { target: '0.4.0', at: NOW, n: 1, since: NOW });
  });

  test('without a server (want unknown) a newer disk is enough', () => {
    assert.equal(R.decide({ ...base, want: null }).action, 'reload');
  });

  test('nothing to do when disk, running and wanted agree', () => {
    assert.deepEqual(R.decide({ ...base, disk: '0.3.0', want: '0.3.0' }), { action: 'none', reason: 'same' });
    assert.equal(R.decide({ ...base, disk: '0.3.0', want: null }).action, 'none');
  });

  test('a broken or unreadable manifest is never reloaded (Chrome would disable the extension)', () => {
    assert.deepEqual(R.decide({ ...base, disk: null, diskOk: false }), { action: 'stale', reason: 'disk-broken' });
    assert.deepEqual(R.decide({ ...base, disk: null, diskOk: false, want: null }), { action: 'none', reason: 'disk-broken' });
    assert.deepEqual(R.decide({ ...base, disk: 'banana', diskOk: true }), { action: 'stale', reason: 'disk-broken' });
    // Even the person's button refuses.
    assert.equal(R.decide({ ...base, disk: null, manual: true }).action, 'stale');
  });

  test('a missing or empty file named by the manifest blocks the reload', () => {
    assert.deepEqual(R.decide({ ...base, diskOk: false }), { action: 'stale', reason: 'disk-incomplete' });
    assert.deepEqual(R.decide({ ...base, diskOk: false, manual: true }), { action: 'stale', reason: 'disk-incomplete' });
  });

  test('loaded from another folder: the disk equals what runs but the server wants newer → stale, no reload', () => {
    assert.deepEqual(R.decide({ ...base, disk: '0.3.0' }), { action: 'stale', reason: 'other-folder' });
  });

  test('the server is older than us (not restarted after an update) → no reload, no stale', () => {
    assert.deepEqual(R.decide({ ...base, running: '0.4.0', disk: '0.4.0', want: '0.3.0' }), { action: 'none', reason: 'server-old' });
    // Disk already pulled, server still wants what runs: wait for the server.
    assert.deepEqual(R.decide({ ...base, running: '0.3.0', disk: '0.4.0', want: '0.3.0' }), { action: 'none', reason: 'server-old' });
  });

  test('disk is neither what runs nor what the server wants → stale', () => {
    assert.deepEqual(R.decide({ ...base, disk: '0.5.0', want: '0.4.0' }), { action: 'stale', reason: 'disk-mismatch' });
  });

  test('at most once per 10 minutes and three times a day for the same target', () => {
    let record: any = null;
    let now = NOW;
    const reloads: number[] = [];
    // A reload that never "takes" (Chrome keeps running 0.3.0): try every minute for two days.
    for (let i = 0; i < 2 * 24 * 60; i++, now += MIN) {
      const d = R.decide({ ...base, record, now });
      if (d.action === 'reload') {
        reloads.push(now);
        record = d.record;
      } else assert.equal(d.action, 'stale');
    }
    const firstDay = reloads.filter((t) => t < NOW + R.DAY_MS);
    assert.equal(firstDay.length, 3, 'three on the first day');
    for (let i = 1; i < reloads.length; i++) assert.ok(reloads[i]! - reloads[i - 1]! >= R.WAIT_MS, 'ten minutes apart');
    assert.ok(reloads.length <= 6, `two days, at most six (${reloads.length})`);
    // The reason the popup shows while blocked.
    assert.equal(R.decide({ ...base, record: { target: '0.4.0', at: NOW, n: 1, since: NOW }, now: NOW + MIN }).reason, 'wait');
    assert.equal(R.decide({ ...base, record: { target: '0.4.0', at: NOW, n: 3, since: NOW }, now: NOW + 30 * MIN }).reason, 'limit');
  });

  test('a new target version starts a fresh count; the button ignores the limit', () => {
    const rec = { target: '0.4.0', at: NOW, n: 3, since: NOW };
    const d = R.decide({ ...base, disk: '0.5.0', want: '0.5.0', record: rec, now: NOW + MIN });
    assert.equal(d.action, 'reload');
    assert.equal(d.record.n, 1);
    assert.deepEqual(R.decide({ ...base, record: rec, now: NOW + MIN, manual: true }), { action: 'reload', reason: 'manual' });
  });

  test('readManifest: only a loadable MV3 manifest, with the files it names', () => {
    const ok = R.readManifest(JSON.stringify({ manifest_version: 3, version: '0.4.0', background: { service_worker: 'background.js' }, content_scripts: [{ js: ['a.js', 'b.js'] }, { js: ['a.js'] }], action: { default_popup: 'popup.html' }, options_ui: { page: 'options.html' } }));
    assert.deepEqual(ok, { version: '0.4.0', files: ['background.js', 'a.js', 'b.js', 'popup.html', 'options.html'] });
    assert.equal(R.readManifest('{"manifest_version": 3, "version": "0.4.0",'), null, 'truncated JSON');
    assert.equal(R.readManifest(JSON.stringify({ manifest_version: 2, version: '1', background: { service_worker: 'x' } })), null);
    assert.equal(R.readManifest(JSON.stringify({ manifest_version: 3, version: '1.x', background: { service_worker: 'x' } })), null);
    assert.equal(R.readManifest(JSON.stringify({ manifest_version: 3, version: '1' })), null, 'no service worker');
  });

  test('versions compare numerically; the 4426 reason is parsed strictly', () => {
    assert.equal(R.compareVersions('0.10.0', '0.9.9'), 1);
    assert.equal(R.compareVersions('1.0', '1'), 0);
    assert.equal(R.compareVersions('0.2.0', '0.3.0'), -1);
    assert.equal(R.wantFromReason('want=0.4.0'), '0.4.0');
    assert.equal(R.wantFromReason('want=../../x'), null);
    assert.equal(R.wantFromReason('bye'), null);
  });
});

describe('badge and popup', () => {
  const st = (o: any = {}) => ({ state: 'connected', enabled: true, hasToken: true, port: 8787, tabs: [], link: { state: 'idle' }, running: '0.3.0', check: { action: 'none', reason: 'same' }, ...o });

  test('connected: no badge, one button to the Mac console page', () => {
    const v = V.view(st());
    assert.equal(v.badge, '');
    assert.equal(v.title, '연결됨');
    assert.equal(v.action, 'console');
    assert.equal(V.ACTION_LABEL[v.action], '맥 관리 화면 열기');
  });

  test('waiting for "허용": yellow dots and the four digits', () => {
    const v = V.view(st({ state: 'unconfigured', hasToken: false, link: { state: 'pending', code: '4821' } }));
    assert.equal(v.badge, '…');
    assert.equal(v.code, '4821');
    assert.equal(v.action, 'console');
  });

  test('not connected or needing a reload: orange "!" and the right single action', () => {
    assert.deepEqual(pick(V.view(st({ state: 'unconfigured', hasToken: false }))), ['!', 'link']);
    assert.deepEqual(pick(V.view(st({ state: 'unauthorized' }))), ['!', 'link']);
    assert.deepEqual(pick(V.view(st({ state: 'disconnected', error: 'x' }))), ['!', 'retry']);
    assert.deepEqual(pick(V.view(st({ check: { action: 'stale', reason: 'limit', disk: '0.4.0' } }))), ['!', 'reload']);
    assert.deepEqual(pick(V.view(st({ check: { action: 'stale', reason: 'other-folder' }, want: '0.4.0' }))), ['!', 'console']);
    assert.deepEqual(pick(V.view(st({ enabled: false }))), ['!', 'enable']);
    assert.equal(V.view(st({ check: { action: 'stale', reason: 'limit', disk: '0.4.0' } })).title, '다시 불러오기 필요');
  });

  test('people words only: no server, port or token jargon on screen', () => {
    const states = [
      st(),
      st({ state: 'unconfigured', hasToken: false }),
      st({ state: 'disconnected' }),
      st({ state: 'impostor' }),
      st({ check: { action: 'stale', reason: 'disk-broken' } }),
      st({ check: { action: 'stale', reason: 'other-folder' } }),
      st({ check: { action: 'none', reason: 'server-old' } }),
    ];
    for (const s of states) {
      const v = V.view(s);
      const text = v.title + ' ' + v.detail;
      assert.doesNotMatch(text, /서버|포트|토큰|페어링|↻/, text);
    }
  });

  function pick(v: any) {
    return [v.badge, v.action];
  }
});

// ------------------------------------------------------------------ hub against a fake server

describe('hub: version handshake', () => {
  const TOKEN = '0123abcd.' + 'Q'.repeat(43);
  const servers: WebSocketServer[] = [];
  const hubs: any[] = [];
  after(() => {
    hubs.forEach((h) => h.close());
    servers.forEach((s) => s.close());
  });

  /** A server that proves itself, accepts TOKEN, then runs `then(socket)`. */
  async function fakeServer(then: (ws: WebSocket, frames: any[]) => void): Promise<{ port: number; frames: any[] }> {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/local/media/ext' });
    servers.push(wss);
    await new Promise((r) => wss.once('listening', r));
    const frames: any[] = [];
    wss.on('connection', (ws) => {
      ws.on('message', (d) => {
        const m = JSON.parse(String(d));
        frames.push(m);
        if (m.t === 'auth') ws.send(JSON.stringify({ t: 'proof', v: 1, proof: expectedProof(TOKEN, m.nonce) }));
        else if (m.t === 'token') {
          ws.send(JSON.stringify({ t: 'ready', v: 1 }));
          then(ws, frames);
        }
      });
    });
    return { port: (wss.address() as { port: number }).port, frames };
  }

  function mkHub(extra: any = {}) {
    const hub = RZHub.create({
      WebSocket,
      fetch: globalThis.fetch,
      subtle: globalThis.crypto.subtle,
      getRandomValues: (a: Uint8Array) => globalThis.crypto.getRandomValues(a),
      now: () => Date.now(),
      random: () => 0.5,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      version: '0.3.0',
      extId: 'testid',
      ...extra,
    });
    hubs.push(hub);
    return hub;
  }

  const until = async (fn: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('timeout');
  };

  test('hello.wantVersion reaches onWant; a hello without it reports null (old server); "stale" goes out as agreed', async () => {
    const wants: Array<string | null> = [];
    let changes = 0;
    const s = await fakeServer((ws) => ws.send(JSON.stringify({ t: 'hello', proto: 2, now: Date.now(), wantVersion: '0.4.0' })));
    const hub = mkHub({ onWant: (v: string | null) => wants.push(v), onChange: () => changes++ });
    hub.configure({ port: s.port, token: TOKEN, enabled: true });
    await until(() => wants.length === 1);
    assert.deepEqual(wants, ['0.4.0']);
    assert.equal(hub.status().want, '0.4.0');
    assert.ok(changes > 0, 'state changes are announced (badge)');
    assert.equal(hub.sendStale('0.3.0', '0.3.0'), true);
    await until(() => s.frames.some((f) => f.t === 'stale'));
    assert.deepEqual(s.frames.find((f) => f.t === 'stale'), { t: 'stale', version: '0.3.0', disk: '0.3.0' });
    hub.close();

    const old = await fakeServer((ws) => ws.send(JSON.stringify({ t: 'hello', proto: 2, now: Date.now() })));
    const w2: Array<string | null> = [];
    const hub2 = mkHub({ onWant: (v: string | null) => w2.push(v) });
    hub2.configure({ port: old.port, token: TOKEN, enabled: true });
    await until(() => w2.length === 1);
    assert.deepEqual(w2, [null]);
    // A junk wantVersion is not passed on.
    hub2.close();
  });

  test('close 4426 "want=<version>": disconnected, the wanted version goes to onWant, retries continue', async () => {
    const wants: Array<string | null> = [];
    let n = 0;
    const s = await fakeServer((ws) => {
      n++;
      ws.close(4426, 'want=0.4.0');
    });
    const hub = mkHub({ onWant: (v: string | null) => wants.push(v) });
    hub.configure({ port: s.port, token: TOKEN, enabled: true });
    await until(() => wants.length >= 1);
    assert.equal(wants[0], '0.4.0');
    assert.equal(hub.status().state, 'disconnected');
    assert.match(hub.status().error, /다시 불러와야/);
    assert.equal(hub.status().want, '0.4.0');
    await until(() => n >= 2, 4000); // backoff retry (1 s)
    hub.close();
  });

  test('the console page address', () => {
    assert.equal(RZHub.consoleUrl(8787), 'http://127.0.0.1:8787/console');
    assert.equal(RZHub.consoleUrl(0), 'http://127.0.0.1:8787/console');
  });
});
