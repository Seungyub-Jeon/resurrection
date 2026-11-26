/*
 * The log lines about the Chrome extension's socket (so a gap can be explained from the
 * log alone): opens and closes with versions, close codes and the extension's own account
 * (the diag frame, 0.3.2+), refused handshakes collapsed when they repeat, and the "last
 * connection" line doctor and `npm run status -- media` show. Also the extension hub's
 * side: the diag record it keeps and the connect timeout.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { connLabel, durationKo, handshakeMeaning, lastLinkText, RepeatGate } from '../src/host/core/ext-log.js';
import type { LogSink } from '../src/host/core/log.js';
import { extensionLastLine } from '../src/host/doctor-logic.js';
import media from '../src/host/modules/media/index.js';
import { closeMeaning, describeDiag, LinkLog } from '../src/host/modules/media/linklog.js';
import { sanitizeDiag } from '../src/host/modules/media/wire.js';
import { local, sleep, startServer, type TestServer } from './helpers.js';
import { closed, connectMedia, expectedProof, HandshakeError } from './media-client.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const RZHub = require(join(root, 'extension', 'lib', 'hub.js')) as { create(deps: any): any };
/** The version the server waits for: the manifest's. A hub that reports it is up to date. */
const CURRENT = (require(join(root, 'extension', 'manifest.json')) as { version: string }).version;

const NOW = new Date(2026, 10, 24, 22, 0, 0).getTime();
const FAKE_TOKEN = '0123abcd.' + 'Q'.repeat(43);

async function until(fn: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(15);
  }
  throw new Error('timeout');
}

describe('ext-log helpers', () => {
  test('durations and connection labels read plainly', () => {
    assert.equal(durationKo(4_000), '4초');
    assert.equal(durationKo(125_000), '2분 5초');
    assert.equal(durationKo(3_720_000), '1시간 2분');
    assert.equal(durationKo(2 * 86_400_000 + 3_600_000), '2일 1시간');
    assert.equal(connLabel('1a2b3c4d'), '연결 #1a2b3c4d');
    assert.equal(connLabel('../../x'), '');
  });

  test('RepeatGate writes the first of a burst, counts the rest, reports them on the next write', () => {
    let now = 0;
    const g = new RepeatGate(10 * 60_000, () => now);
    assert.deepEqual(g.pass('a'), { write: true, skipped: 0, since: 0 });
    now = 1000;
    assert.equal(g.pass('a').write, false);
    now = 2000;
    assert.equal(g.pass('a').write, false);
    assert.equal(g.pass('b').write, true, 'another refusal is its own line');
    now = 11 * 60_000;
    const w = g.pass('a');
    assert.equal(w.write, true);
    assert.equal(w.skipped, 2);
    assert.equal(w.since, 1000);
    assert.equal(g.take(), 0);
    g.pass('a');
    g.pass('a');
    assert.equal(g.take(), 1);
  });

  test('handshake failures and closes are named by code', () => {
    assert.match(handshakeMeaning(4401, 'unknown token', false), /모르는 연결 정보/);
    assert.match(handshakeMeaning(4401, 'bad token', false), /맞지 않습니다\(4401\)/);
    assert.match(handshakeMeaning(4408, 'handshake timeout', false), /5초/);
    assert.match(handshakeMeaning(4426, 'want=0.3.2', false), /옛 버전/);
    assert.match(handshakeMeaning(4000, 'bad proof', true), /증명/);
    assert.match(handshakeMeaning(1006, '', true), /도중에 끊겼습니다\(1006\)/);
    assert.match(closeMeaning({ by: 'server', code: 1001, reason: 'shutdown', cause: 'shutdown' }), /Resurrection이 종료/);
    assert.match(closeMeaning({ by: 'server', code: 1006, reason: '', cause: 'no-response' }), /60초/);
    assert.match(closeMeaning({ by: 'peer', code: 1001, reason: '' }), /Chrome이 확장 프로그램을 멈췄습니다/);
    assert.match(closeMeaning({ by: 'peer', code: 1006, reason: '' }), /닫힘 신호 없이/);
    assert.match(closeMeaning({ by: 'peer', code: 4000, reason: 'no heartbeat' }), /50초/);
    assert.match(closeMeaning({ by: 'peer', code: 4403, reason: 'revoked' }), /해제/);
    // an unknown reason from the extension is never printed
    assert.doesNotMatch(closeMeaning({ by: 'peer', code: 4000, reason: 'https://evil.example/' }), /evil/);
  });

  test('lastLinkText: one line for doctor and status, nothing for junk', () => {
    const s = lastLinkText({ version: '0.3.1', openedAt: NOW - 3_600_000, closedAt: NOW - 180_000, code: 1001, why: 'Resurrection이 종료되거나 영상 기능을 멈춰 닫았습니다(1001)' }, NOW);
    assert.match(s, /^마지막으로 붙어 있던 때: 21:57:00까지\(3분 전, 0\.3\.1, 57분 동안\) · 끊긴 이유: Resurrection이 종료/);
    assert.equal(lastLinkText(null, NOW), '');
    assert.equal(lastLinkText({ closedAt: 'x' } as any, NOW), '');
    assert.equal(extensionLastLine({ state: 'connected', last: { closedAt: NOW } }, NOW), '', 'nothing while connected');
    assert.match(extensionLastLine({ state: 'none', last: { closedAt: NOW - 5000, why: 'x' } }, NOW), /5초 전/);
    assert.equal(extensionLastLine({ state: 'none' }, NOW), '');
  });
});

describe('diag frame (wire)', () => {
  test('sanitizeDiag keeps known values, drops the rest, bounds times and counts', () => {
    const d = sanitizeDiag(
      {
        start: 'self-reload',
        from: '0.3.1',
        closeAt: NOW - 60_000,
        closeCode: 1001,
        closeWhy: 'worker-ended',
        tries: 3.4,
        fail: 'refused',
        failAt: NOW - 5000,
        maxGap: 95_000,
        defer: { why: 'server-old', n: 4, first: NOW - 600_000, last: NOW - 30_000, want: '0.3.1', extra: 'x' },
        wantAt: NOW - 20_000,
        reloadAt: NOW - 15_000,
        title: 'A private video title',
      },
      NOW,
    )!;
    assert.equal(d.start, 'self-reload');
    assert.equal(d.tries, 3);
    assert.deepEqual(d.defer, { why: 'server-old', n: 4, first: NOW - 600_000, last: NOW - 30_000, want: '0.3.1' });
    assert.ok(!JSON.stringify(d).includes('private'));
    const bad = sanitizeDiag({ start: 'rm -rf', from: '<b>', closeAt: NOW + 3_600_000, closeCode: -1, tries: 'many', fail: 'x', defer: { why: 'nope' }, wantAt: 1 }, NOW)!;
    assert.deepEqual(
      { start: bad.start, from: bad.from, closeAt: bad.closeAt, closeCode: bad.closeCode, tries: bad.tries, fail: bad.fail, defer: bad.defer, wantAt: bad.wantAt },
      { start: '', from: '', closeAt: 0, closeCode: 0, tries: 0, fail: '', defer: null, wantAt: 0 },
    );
    assert.equal(sanitizeDiag('x', NOW), null);
  });

  test('describeDiag says how the run began, how the last connection ended, the failures and the waiting', () => {
    const d = sanitizeDiag({ start: 'self-reload', from: '0.3.1', closeWhy: 'worker-ended', tries: 2, fail: 'refused', failAt: NOW - 4000, maxGap: 120_000, defer: { why: 'server-old', n: 3, first: NOW - 90_000, last: NOW - 30_000, want: '0.3.1' }, wantAt: NOW - 10_000, reloadAt: NOW - 6000 }, NOW)!;
    const s = describeDiag(d, '0.3.2', NOW);
    assert.match(s, /이번 시작: 스스로 다시 불러옴\(0\.3\.1 → 0\.3\.2\), 새 버전 요청을 받고 4초 뒤/);
    assert.match(s, /지난 연결: 연결된 채로 서비스 워커가 끝남/);
    assert.match(s, /그 뒤 실패한 시도 2번\(마지막: 연결 안 됨\(Resurrection이 꺼져 있었거나 포트가 닫혀 있음\) 21:59:56\)/);
    assert.match(s, /시도 사이 가장 긴 간격 2분\(그동안 서비스 워커가 잠들었거나/);
    assert.match(s, /다시 불러오기를 미룬 이유: Resurrection이 옛 버전을 원함.*\(원한 버전 0\.3\.1\) 3번/);
    assert.equal(describeDiag(sanitizeDiag({ start: 'running' }, NOW)!, '0.3.2', NOW), '', 'a quiet reconnect says nothing extra');
    assert.match(describeDiag(sanitizeDiag({ start: 'update', from: '0.3.2' }, NOW)!, '0.3.2', NOW), /같은 버전으로 다시 불러옴/);
  });

  test('LinkLog cuts a burst of opens and closes down to a few lines a minute and says how many it skipped', () => {
    const lines: string[] = [];
    let now = NOW;
    const last: any[] = [];
    const ll = new LinkLog({ info: (m) => lines.push(m) }, '0.3.2', (l) => last.push(l), () => now, 4);
    for (let i = 0; i < 5; i++) {
      ll.opened({ version: '0.3.2', tokenId: '1a2b3c4d', diag: null, hasDiag: true });
      ll.closed({ version: '0.3.2', tokenId: '1a2b3c4d', openedAt: now, end: { by: 'peer', code: 1006, reason: '' } });
      now += 1000;
    }
    assert.equal(lines.length, 4);
    assert.equal(last.length, 5, 'the last close is always remembered');
    now += 60_000;
    ll.opened({ version: '0.3.2', tokenId: '1a2b3c4d', diag: null, hasDiag: true });
    assert.match(lines.at(-1)!, /그 사이 연결·끊김 줄 6개를 건너뜀/);
    assert.match(lines.at(-1)!, /끊긴 지 1분 1초 만에 다시 붙음/);
  });
});

describe('extension socket log lines (real server)', () => {
  let t: TestServer;
  let token = '';
  const lines: string[] = [];
  const sink: LogSink = (level, scope, msg) => {
    if (scope === 'core:media') lines.push(`${level} ${msg}`);
  };
  const hubs: any[] = [];

  before(async () => {
    t = await startServer({ modules: [media], logLevel: 'info', logSink: sink });
    token = t.server.mintMediaToken('log test').token;
  });
  after(async () => {
    for (const h of hubs) h.close();
    await t.close();
  });

  const realDeps = (over: Record<string, unknown> = {}) => ({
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
    version: CURRENT,
    extId: 'testid',
    ...over,
  });

  test('an extension without diag (0.3.1): open line says so and that the server waits for the new version; close line names the code and the time', async () => {
    lines.length = 0;
    const ws = await connectMedia(t.port, token);
    ws.send(JSON.stringify({ t: 'hello', proto: 2, ext: { version: '0.3.1', id: 'x' } }));
    await until(() => lines.some((l) => l.includes('Chrome 확장 프로그램 연결:')));
    const open = lines.find((l) => l.includes('연결:'))!;
    assert.match(open, new RegExp(`^info Chrome 확장 프로그램 연결: 0\\.3\\.1 \\(연결 #${token.slice(0, 8)}\\)`));
    assert.match(open, /사정을 알리지 않는 버전/);
    assert.ok(!open.includes(token.slice(9)), 'never the secret part');
    ws.close(1001);
    await until(() => lines.some((l) => l.includes('연결 끊김')));
    const gone = lines.find((l) => l.includes('연결 끊김'))!;
    assert.match(gone, /0\.3\.1 \(연결 #[0-9a-f]{8}\) — Chrome이 확장 프로그램을 멈췄습니다.*1001\) · 붙어 있던 시간 \d+초 · 옛 버전이었으니 스스로 다시 불러오는 중일 수 있음/);
    // doctor / status see it
    const st = await local(t, 'GET', '/local/core/status');
    assert.equal(st.json().ext.state, 'none');
    assert.equal(st.json().ext.last.version, '0.3.1');
    assert.match(extensionLastLine(st.json().ext), /마지막으로 붙어 있던 때: .*0\.3\.1.* · 끊긴 이유: Chrome이 확장 프로그램을 멈췄습니다/);
    const ms = await local(t, 'GET', '/local/media/status');
    assert.match(ms.json().lastText, /^마지막으로 붙어 있던 때/);
  });

  test('the real hub (0.3.2+, current version) reports why it was away; the line carries it, then a server-side close is named', async () => {
    lines.length = 0;
    const saved: any[] = [];
    const hub = RZHub.create(realDeps({ saveDiag: (d: any) => saved.push(d), boot: () => ({ start: 'browser', from: '' }), bootReady: (f: () => void) => setTimeout(f, 20) }));
    hubs.push(hub);
    hub.restoreDiag({ v: 1, openAt: Date.now() - 600_000, closeAt: Date.now() - 120_000, closeCode: 1006, closeWhy: 'peer', tries: 4, fail: 'refused', failAt: Date.now() - 2000, maxGap: 100_000, lastTryAt: Date.now() - 2000 });
    hub.configure({ port: t.port, token, enabled: true });
    await until(() => lines.some((l) => l.includes('연결:')));
    const open = lines.find((l) => l.includes('연결:'))!;
    assert.match(open, new RegExp('연결: ' + CURRENT.replace(/\./g, '\\.') + ' \\(연결 #[0-9a-f]{8}\\) — '));
    assert.match(open, /확장 프로그램이 알린 사정: 이번 시작: Chrome이 시작됨 · 지난 연결: \d\d:\d\d:\d\d에 Resurrection 쪽에서 닫혔거나 끊김\(1006\) · 그 뒤 실패한 시도 4번\(마지막: 연결 안 됨/);
    assert.match(open, /시도 사이 가장 긴 간격 \d분/);
    assert.doesNotMatch(open, /기다림/, 'up to date: no "waiting for" note');
    // after reporting, the record starts over
    assert.equal(hub.diag().tries, 0);
    assert.ok(hub.diag().openAt > 0);
    // the module stops (Resurrection quits): named as a server-side close
    lines.length = 0;
    media.stop!();
    await until(() => lines.some((l) => l.includes('연결 끊김')));
    assert.match(lines.find((l) => l.includes('연결 끊김'))!, /Resurrection이 종료되거나 영상 기능을 멈춰 닫았습니다\(1001\)/);
    await until(() => hub.diag().closeAt > 0);
    assert.equal(hub.diag().closeCode, 1001);
    assert.equal(hub.diag().closeWhy, 'peer');
    hub.close();
  });
});

describe('refused handshakes are logged, and a burst is collapsed', () => {
  let t: TestServer;
  const lines: string[] = [];
  before(async () => {
    t = await startServer({ modules: [media], logLevel: 'info', logSink: (level, scope, msg) => scope === 'core:media' && lines.push(msg) });
  });
  after(async () => t.close());

  test('an unknown token: one line, then repeats are only counted; a good connection says how many', async () => {
    const unknown = 'abcdef01.' + 'A'.repeat(43);
    for (let i = 0; i < 4; i++) {
      await assert.rejects(connectMedia(t.port, unknown), (e: HandshakeError) => e.code === 4401);
    }
    await until(() => lines.length >= 1);
    await sleep(50);
    const refused = lines.filter((l) => l.includes('연결 실패'));
    assert.equal(refused.length, 1);
    assert.match(refused[0]!, /^Chrome 확장 프로그램 연결 실패 \(연결 #abcdef01\): Resurrection이 모르는 연결 정보입니다/);
    const good = t.server.mintMediaToken('good').token;
    const ws = await connectMedia(t.port, good);
    await until(() => lines.some((l) => l.includes('연결 절차를 통과')));
    assert.match(lines.find((l) => l.includes('연결 절차를 통과'))!, /같은 실패가 3번/);
    ws.close();
    await closed(ws);
  });

  test('an extension that gives up mid-handshake (it could not verify the proof) is named', async () => {
    lines.length = 0;
    const tok = t.server.mintMediaToken('x').token;
    const ws = new WebSocket(`ws://127.0.0.1:${t.port}/local/media/ext`);
    ws.on('error', () => undefined);
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ t: 'auth', v: 1, id: tok.slice(0, 8), nonce: 'n'.repeat(43) }));
    await new Promise((r) => ws.once('message', r));
    ws.close(4000, 'bad proof');
    await until(() => lines.some((l) => l.includes('증명')));
    assert.match(lines.find((l) => l.includes('증명'))!, /연결 실패 \(연결 #[0-9a-f]{8}\): 확장 프로그램이 Resurrection의 증명을 받아들이지 않았습니다/);
  });
});

describe('extension hub: connect timeout and the diag record (fake sockets and timers)', () => {
  function rig(over: Record<string, unknown> = {}) {
    const timers: Array<{ fn: () => void; ms: number; dead?: boolean }> = [];
    let now = NOW;
    const socks: any[] = [];
    const saved: any[] = [];
    class FakeWS {
      readyState = 0;
      onclose: any;
      onopen: any;
      onerror: any;
      onmessage: any;
      sent: any[] = [];
      closedWith: any = null;
      constructor(public url: string) {
        socks.push(this);
      }
      send(s: string) {
        this.sent.push(JSON.parse(s));
      }
      close(code?: number) {
        this.closedWith = code ?? 1000;
        this.readyState = 3;
      }
    }
    const hub = RZHub.create({
      WebSocket: FakeWS,
      fetch: globalThis.fetch,
      subtle: globalThis.crypto.subtle,
      getRandomValues: (a: Uint8Array) => globalThis.crypto.getRandomValues(a),
      now: () => now,
      random: () => 0.5,
      setTimeout: (fn: () => void, ms: number) => (timers.push({ fn, ms }), timers.length),
      clearTimeout: (h: number) => {
        if (timers[h - 1]) timers[h - 1]!.dead = true;
      },
      setInterval: () => 0,
      clearInterval() {},
      version: '0.3.2',
      extId: 'x',
      saveDiag: (d: any) => saved.push(d),
      ...over,
    });
    const fire = (ms: number) => {
      const i = timers.findIndex((x) => !x.dead && x.ms === ms);
      assert.ok(i >= 0, `a live ${ms} ms timer`);
      const x = timers[i]!;
      x.dead = true;
      x.fn();
    };
    const open = async (s: any) => {
      s.readyState = 1;
      s.onopen();
      const a = s.sent[0];
      s.onmessage({ data: JSON.stringify({ t: 'proof', v: 1, proof: expectedProof(FAKE_TOKEN, a.nonce) }) });
      await until(() => s.sent.length === 2);
      s.onmessage({ data: JSON.stringify({ t: 'ready', v: 1 }) });
    };
    return { hub, socks, saved, fire, open, timers, tick: (ms: number) => (now += ms), get now() { return now; } };
  }

  test('a socket that never opens is given up after 15 s and retried (the keep-alive alarm alone would wait forever)', () => {
    const r = rig();
    r.hub.configure({ port: 8787, token: FAKE_TOKEN, enabled: true });
    assert.equal(r.socks.length, 1);
    r.hub.ensure(); // the alarm: a CONNECTING socket makes it do nothing
    assert.equal(r.socks.length, 1);
    r.tick(15_000);
    r.fire(15_000);
    assert.equal(r.socks[0].closedWith, 1000);
    assert.equal(r.hub.status().state, 'disconnected');
    assert.equal(r.hub.diag().fail, 'connect-timeout');
    assert.equal(r.hub.diag().tries, 1);
    // a late close of the abandoned socket changes nothing
    r.socks[0].onclose({ code: 1006 });
    assert.equal(r.hub.diag().tries, 1);
    r.tick(1000);
    r.fire(1000); // backoff retry
    assert.equal(r.socks.length, 2);
  });

  test('failures, pauses and the end of the last connection go into the diag frame sent right after hello', async () => {
    const r = rig({ boot: () => ({ start: 'wake', from: '' }) });
    r.hub.restoreDiag({ v: 1, openAt: NOW - 3_600_000, closeAt: 0 }); // the previous run ended while connected
    assert.equal(r.hub.diag().closeWhy, 'worker-ended');
    r.hub.configure({ port: 8787, token: FAKE_TOKEN, enabled: true });
    r.socks[0].onclose({ code: 1006 }); // refused
    r.tick(95_000); // the retry fired late (a sleeping worker loses its timers)
    r.fire(1000);
    r.socks[1].readyState = 1;
    r.socks[1].onopen();
    r.socks[1].onclose({ code: 4408 }); // the server gave up on the handshake
    assert.deepEqual([r.hub.diag().tries, r.hub.diag().fail], [2, 'dropped']);
    r.tick(2000);
    r.fire(2000);
    await r.open(r.socks[2]);
    const hello = r.socks[2].sent[2];
    assert.equal(hello.t, 'hello');
    assert.equal(hello.diag, 1);
    const d = r.socks[2].sent[3];
    assert.equal(d.t, 'diag');
    assert.deepEqual(
      { start: d.d.start, closeWhy: d.d.closeWhy, tries: d.d.tries, fail: d.d.fail, maxGap: d.d.maxGap },
      { start: 'wake', closeWhy: 'worker-ended', tries: 2, fail: 'dropped', maxGap: 95_000 },
    );
    assert.ok(!JSON.stringify(d).includes(FAKE_TOKEN.slice(9)), 'never the token');
    // the record starts over once reported; a later close is kept with its code
    assert.equal(r.hub.diag().tries, 0);
    r.tick(60_000);
    r.socks[2].onclose({ code: 1001 });
    assert.deepEqual([r.hub.diag().closeCode, r.hub.diag().closeWhy, r.hub.diag().closeAt], [1001, 'peer', r.now]);
    // and the next connection of the same worker run says it kept running
    r.tick(1000);
    r.fire(1000);
    await r.open(r.socks[3]);
    assert.equal(r.socks[3].sent[3].d.start, 'running');
    assert.equal(r.socks[3].sent[3].d.closeCode, 1001);
    assert.ok(r.saved.length > 3, 'saved as it goes');
  });

  test('a self-reload: the record saved before reloading makes the next run report "self-reload" with the wait', async () => {
    const before = rig({ version: '0.3.1' });
    before.hub.configure({ port: 8787, token: FAKE_TOKEN, enabled: true });
    await before.open(before.socks[0]);
    before.socks[0].onmessage({ data: JSON.stringify({ t: 'hello', proto: 2, wantVersion: '0.3.2' }) });
    before.hub.noteDefer('server-old', '0.3.1');
    before.hub.noteDefer('server-old', '0.3.1');
    before.tick(4000);
    const rec = before.hub.noteReload('auto');
    assert.equal(rec.reloadFrom, '0.3.1');
    assert.equal(rec.wantAt, NOW);
    assert.equal(rec.defer.n, 2);

    const after = rig({ version: '0.3.2', boot: () => ({ start: 'update', from: '0.3.1' }) });
    after.tick(4500);
    after.hub.restoreDiag(rec);
    after.hub.configure({ port: 8787, token: FAKE_TOKEN, enabled: true });
    await after.open(after.socks[0]);
    const d = after.socks[0].sent[3].d;
    assert.deepEqual({ start: d.start, from: d.from, closeWhy: d.closeWhy, wantAt: d.wantAt, reloadAt: d.reloadAt, defer: d.defer.why }, { start: 'self-reload', from: '0.3.1', closeWhy: 'worker-ended', wantAt: NOW, reloadAt: NOW + 4000, defer: 'server-old' });
    assert.equal(after.hub.diag().reloadAt, 0, 'reported once');
  });
});
