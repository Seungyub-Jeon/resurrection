import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { WebSocket } from 'ws';
import media from '../src/host/modules/media/index.js';
import { http, local, pair, sleep, startServer, tempDir, waitUntil, WsClient, type TestServer } from './helpers.js';
import { closed, connectMedia, EXT_ORIGIN, HandshakeError } from './media-client.js';

let mediaToken = '';

/** Stands in for the extension's service worker: a real, authenticated WebSocket to /local/media/ext. */
class FakeExt {
  msgs: any[] = [];
  cmds: any[] = [];
  ws!: WebSocket;
  /** Reply to commands (default: ok). Return null to stay silent. */
  reply: (cmd: any) => { ok: boolean; error?: string } | null = () => ({ ok: true });
  onMessage(m: any) {
    this.msgs.push(m);
    if (m.t === 'cmd') {
      this.cmds.push(m);
      const r = this.reply(m);
      if (r) this.send({ t: 'result', id: m.id, ...r });
    }
  }
  static async connect(t: TestServer, opts: { token?: string; origin?: string } = {}): Promise<FakeExt> {
    const ext = new FakeExt();
    ext.ws = await connectMedia(t.port, opts.token ?? mediaToken, { origin: opts.origin, onMessage: (m) => ext.onMessage(m) });
    return ext;
  }
  send(m: unknown) {
    this.ws.send(JSON.stringify(m));
  }
  async waitFor(pred: (m: any) => boolean, ms = 3000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = this.msgs.find(pred);
      if (hit) return hit;
      await sleep(15);
    }
    throw new Error('no such message: ' + JSON.stringify(this.msgs));
  }
  close() {
    this.ws.close();
  }
}

const CAPS = { seek: true, rate: true, volume: true, captions: true, chapters: true, next: true, prev: true, loop: true };
const metaMsg = (tab: number, over: Record<string, unknown> = {}) => ({
  t: 'meta',
  tab,
  meta: { videoId: `vid${tab}_abcdefg`, url: 'https://www.youtube.com/watch?v=x', title: `Video ${tab}`, channel: 'Chan', duration: 600, live: false, chapters: [{ t: 0, title: 'Start' }, { t: 120, title: 'Part two' }], chaptersFrom: 'description', can: CAPS, ...over },
});
const tickMsg = (tab: number, over: Record<string, unknown> = {}) => ({ t: 'tick', tab, s: { pos: 42, playing: true, rate: 1, volume: 0.8, muted: false, ad: false, ended: false, ...over } });
const manyLines = (n: number) => Array.from({ length: n }, (_, i) => [i * 3, i * 3 + 2.5, `caption line number ${i}`]);

let t: TestServer;
let tablet: WsClient;

async function ack(name: string, args: unknown = {}): Promise<any> {
  const id = 'a' + Math.random().toString(36).slice(2);
  tablet.send({ t: 'act', id, module: 'media', name, args });
  const a = await tablet.waitFor((m) => m.t === 'ack' && m.id === id);
  assert.equal(a.ok, true, JSON.stringify(a));
  return a.result;
}

before(async () => {
  const home = tempDir();
  writeFileSync(join(home, 'config.json'), JSON.stringify({ modules: { media: { hintLingerMs: 250, commandTimeoutMs: 300 } } }));
  t = await startServer({ home, modules: [media] });
  mediaToken = t.server.mintMediaToken().token;
  const { cookie } = await pair(t);
  tablet = new WsClient(`ws://127.0.0.1:${t.port}/ws`, { cookie });
  await tablet.waitFor((m) => m.t === 'state');
});
after(async () => {
  tablet.close();
  await t.close();
});

const slice = (name: string) => t.server.store.get(name) as any;

describe('extension socket: access', () => {
  test('refuses a foreign Origin, unknown or wrong tokens, and the old ?secret= login', async () => {
    await assert.rejects(FakeExt.connect(t, { origin: 'https://evil.example' }), { status: 403 });
    const otherId = (mediaToken.startsWith('0') ? '1' : '0') + mediaToken.slice(1);
    await assert.rejects(connectMedia(t.port, otherId), (e: HandshakeError) => e.code === 4401, 'unknown token id');
    await assert.rejects(connectMedia(t.port, mediaToken, { sendToken: mediaToken.slice(0, 9) + 'A'.repeat(43) }), (e: HandshakeError) => e.code === 4401, 'right id, wrong secret');
    await assert.rejects(connectMedia(t.port, mediaToken, { sendToken: t.server.localSecret }), (e: HandshakeError) => e.code === 4401, 'the core secret is not a media token');

    // The old way: core secret in the query, then media frames. The query is ignored and
    // the first frame is not a handshake, so the socket is closed before the module sees it.
    const old = new WebSocket(`ws://127.0.0.1:${t.port}/local/media/ext?secret=${t.server.localSecret}`, { headers: { origin: EXT_ORIGIN } });
    old.on('error', () => undefined);
    await new Promise((r) => old.once('open', r));
    old.send(JSON.stringify({ t: 'hello', proto: 1, ext: { version: '0.1.0' } }));
    assert.equal(await closed(old), 4400);
    assert.equal(slice('media')?.extensions ?? 0, 0);
  });

  test('a silent client is dropped after the handshake timeout', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${t.port}/local/media/ext`);
    ws.on('error', () => undefined);
    await new Promise((r) => ws.once('open', r));
    assert.equal(await closed(ws, 7000), 4408);
  });

  test('accepts a media token after the handshake, with or without the pinned extension origin', async () => {
    const a = await FakeExt.connect(t);
    const hello = await a.waitFor((m) => m.t === 'hello');
    assert.equal(hello.proto, 2);
    a.close();
    const b = await FakeExt.connect(t, { origin: EXT_ORIGIN });
    await b.waitFor((m) => m.t === 'hello');
    b.send({ t: 'ping' });
    await b.waitFor((m) => m.t === 'pong');
    b.close();
  });

  test('revoking a token closes its sockets with 4403 and stops new handshakes', async () => {
    const own = t.server.mintMediaToken('revoke me').token;
    const ext = await FakeExt.connect(t, { token: own });
    await ext.waitFor((m) => m.t === 'hello');
    assert.equal(t.server.revokeMediaTokens(own.slice(0, 8)), 1);
    assert.equal(await closed(ext.ws), 4403);
    await assert.rejects(connectMedia(t.port, own), (e: HandshakeError) => e.code === 4401);
  });

  test('status route: local secret header or media token header; nothing else', async () => {
    assert.equal((await http(t.port, 'GET', '/local/media/status')).status, 401);
    assert.equal((await local(t, 'GET', '/local/media/status')).status, 200);
    assert.equal((await http(t.port, 'GET', '/local/media/status', { headers: { 'x-resurrection-media-token': mediaToken } })).status, 200);
    assert.equal((await http(t.port, 'GET', '/local/media/status', { headers: { 'x-resurrection-media-token': mediaToken, origin: EXT_ORIGIN } })).status, 200);
    assert.equal((await http(t.port, 'GET', '/local/media/status', { headers: { 'x-resurrection-media-token': 'x'.repeat(52) } })).status, 403);
    assert.equal((await http(t.port, 'GET', '/local/media/status', { headers: { 'x-resurrection-media-token': mediaToken, origin: 'https://evil.example' } })).status, 403);
    assert.equal((await http(t.port, 'GET', `/local/media/status?secret=${t.server.localSecret}`)).status, 401, 'no secrets in URLs');
  });
});

describe('no extension connected', () => {
  test('the slice says so and every action answers with a reason instead of failing', async () => {
    await waitUntil(() => slice('media') && slice('media').connected === false);
    assert.equal(slice('media').tab, null);
    for (const name of ['play', 'toggle', 'seekBy', 'rate', 'back']) {
      const r = await ack(name, { by: 5, value: 1 });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'no-extension', name);
    }
    assert.equal((await ack('save')).reason, 'no-extension');
    assert.equal((await ack('loop', { mode: 'auto' })).reason, 'no-extension');
  });
});

describe('frame size limits: local media socket vs tablet socket', () => {
  test('a 1.5 MiB caption frame is accepted on /local/media/ext', async () => {
    const ext = await FakeExt.connect(t, { origin: EXT_ORIGIN });
    try {
      ext.send({ t: 'hello', proto: 2, ext: { version: '0.2.0' } });
      ext.send(metaMsg(77));
      const text = 'x'.repeat(90);
      const lines = Array.from({ length: 15000 }, (_, i) => [i * 3, i * 3 + 2.5, `${i} ${text}`]);
      const frame = JSON.stringify({ t: 'captions', tab: 77, c: { state: 'ok', path: 'intercept', lang: 'en', auto: false, translated: false, on: true }, lines });
      assert.ok(frame.length > 1.5 * 1024 * 1024, `frame ${frame.length} bytes`);
      ext.ws.send(frame);
      ext.send(tickMsg(77, { pos: 10 }));
      await waitUntil(() => slice('media')?.tab?.title === 'Video 77' && slice('media').tab.caption.total === 15000, 3000);
      assert.equal(ext.ws.readyState, WebSocket.OPEN, 'not closed with 1009');
    } finally {
      ext.close();
    }
  });

  test('a 1.5 MiB frame on the tablet /ws is refused (close 1009)', async () => {
    const { cookie } = await pair(t);
    const c = new WsClient(`ws://127.0.0.1:${t.port}/ws`, { cookie });
    await c.waitFor((m) => m.t === 'state');
    c.ws.send(JSON.stringify({ t: 'log', level: 'warn', msg: 'y'.repeat(1.5 * 1024 * 1024) }));
    await waitUntil(() => c.closed !== null, 3000);
    assert.equal(c.closed!.code, 1009);
  });
});

describe('fake extension over the real local WebSocket', () => {
  test('state in → slices out (to the tablet), commands out → received, results back as acks', async () => {
    const ext = await FakeExt.connect(t, { origin: EXT_ORIGIN });
    ext.send({ t: 'hello', proto: 2, ext: { version: '0.2.0' } });
    ext.send(metaMsg(11));
    ext.send({ t: 'captions', tab: 11, c: { state: 'ok', path: 'intercept', lang: 'ko', auto: true, translated: false, on: true }, lines: manyLines(3600) });
    ext.send(tickMsg(11, { pos: 100 }));
    const slow = await waitSlice('media', (v) => v.tab && v.tab.title === 'Video 11' && v.tab.caption.total === 3600);
    assert.equal(slow.connected, true);
    assert.equal(slow.tab.chapters.length, 2);
    assert.equal(slow.tab.caption.lang, 'ko');
    assert.ok(JSON.stringify(slow).length < 3000);
    const pos = await waitSlice('media.pos', (v) => v && v.pos === 100);
    assert.equal(pos.playing, true);
    assert.equal(pos.volume, 0.8);
    const lines = await waitSlice('media.lines', (v) => v && v.total === 3600);
    assert.ok(lines.lines.length <= 120);
    assert.ok(JSON.stringify(lines).length < 16 * 1024, `window ${JSON.stringify(lines).length} bytes`);

    // the tablet received it too, as patches over its own socket
    await tablet.waitFor((m) => m.t === 'patch' && m.slice === 'media' && m.value.tab && m.value.tab.title === 'Video 11');
    await tablet.waitFor((m) => m.t === 'patch' && m.slice === 'media.lines' && m.value && m.value.total === 3600);

    // command out
    const r = await ack('seek', { to: 321 });
    assert.equal(r.ok, true);
    const got = ext.cmds.at(-1);
    assert.equal(got.cmd, 'seek');
    assert.equal(got.tab, 11);
    assert.deepEqual(got.args, { to: 321 });
    await ack('rate', { value: 1.5 });
    assert.deepEqual(ext.cmds.at(-1).args, { value: 1.5 });

    // paging action over the real socket
    const p = await ack('lines', { from: 2000, count: 50 });
    assert.equal(p.lines.length, 50);
    assert.equal(p.lines[0][2], 'caption line number 2000');

    // a failing source: the reason reaches the tablet
    ext.reply = () => ({ ok: false, error: 'ad' });
    assert.equal((await ack('seek', { to: 5 })).reason, 'ad');
    // a silent source: timeout, not a hang
    ext.reply = () => null;
    const t0 = Date.now();
    assert.equal((await ack('play')).reason, 'timeout');
    assert.ok(Date.now() - t0 < 2500);
    ext.reply = () => ({ ok: true });

    // malformed frames are ignored, the connection survives
    ext.ws.send('not json');
    ext.send({ t: 'tick', tab: 11, s: { pos: -5 } });
    ext.send({ t: 'meta', tab: 'x', meta: {} });
    ext.send({ t: 'tick', tab: 11, s: { pos: 150, playing: true, rate: 1, volume: 0.8, muted: false, ad: false, ended: false } });
    await waitSlice('media.pos', (v) => v && v.pos === 150);

    ext.close();
    await waitSlice('media', (v) => v.connected === false && v.tab === null);
    assert.equal(slice('media.pos'), null);
  });

  test('save this moment writes the file in the module data dir', async () => {
    const ext = await FakeExt.connect(t);
    ext.send(metaMsg(12, { videoId: 'saveVideo01', title: 'Lecture' }));
    ext.send({ t: 'captions', tab: 12, c: { state: 'ok', path: 'direct', lang: 'en', auto: false, translated: false, on: false }, lines: [[0, 3, 'Welcome'], [3, 6, 'Today: entropy'], [6, 9, 'Let us start']] });
    ext.send(tickMsg(12, { pos: 4, playing: false }));
    await waitSlice('media.pos', (v) => v && v.pos === 4);
    const r = await ack('save', { note: 'remember' });
    assert.equal(r.ok, true);
    assert.equal(r.label, '0:04');
    const { readFileSync } = await import('node:fs');
    const txt = readFileSync(join(t.home, 'data', 'media', 'moments.md'), 'utf8');
    assert.match(txt, /\*\*0:04\*\* · \[Lecture\]\(https:\/\/www\.youtube\.com\/watch\?v=saveVideo01&t=4s\) · Chan/);
    assert.match(txt, /> Welcome\n  > \*\*Today: entropy\*\*\n  > Let us start/);
    assert.match(txt, /- 메모: remember/);
    ext.close();
    await waitSlice('media', (v) => v.connected === false);
  });

  test('no director hint from playback: the director stays calm while a video plays, pauses and the extension goes', async () => {
    const dir = () => t.server.store.get('director') as any;
    const calm = () => {
      assert.equal(dir().hints.filter((h: any) => h.module === 'media').length, 0);
      assert.equal(dir().surface, 'ambient');
      assert.equal(dir().urgent, false);
    };
    calm();
    const ext = await FakeExt.connect(t);
    ext.send(metaMsg(13));
    ext.send(tickMsg(13, { playing: true }));
    await waitSlice('media.pos', (v) => v && v.playing === true);
    calm();
    ext.send(tickMsg(13, { playing: false }));
    await waitSlice('media.pos', (v) => v && v.playing === false);
    await sleep(400); // longer than the old linger setting in this test's config
    calm();
    ext.close();
    await waitSlice('media', (v) => v.connected === false);
    calm();
  });

  test('two connections and several tabs: both listed, active one gets the commands, closing one keeps the other', async () => {
    const a = await FakeExt.connect(t);
    const b = await FakeExt.connect(t);
    a.send(metaMsg(1, { title: 'Tab one' }));
    b.send(metaMsg(1, { title: 'Tab two (other browser)' }));
    a.send(metaMsg(2, { title: 'Tab three' }));
    a.send(tickMsg(1, { playing: true }));
    await waitSlice('media', (v) => v.extensions === 2 && v.tabs.length === 3);
    await sleep(30);
    b.send(tickMsg(1, { playing: true }));
    await waitSlice('media', (v) => v.tab && v.tab.title === 'Tab two (other browser)');
    await ack('pause');
    assert.equal(b.cmds.at(-1).cmd, 'pause');
    assert.equal(a.cmds.length, 0, 'the other browser got nothing');
    // pick tab three by hand
    const tabs = slice('media').tabs as Array<{ key: string; title: string }>;
    const three = tabs.find((x) => x.title === 'Tab three')!;
    assert.equal((await ack('tab', { key: three.key })).ok, true);
    await ack('toggle');
    assert.equal(a.cmds.at(-1).tab, 2);
    // close one connection: its tab goes, the rest stay
    b.close();
    await waitSlice('media', (v) => v.extensions === 1 && v.tabs.length === 2);
    assert.equal(slice('media').tab.title, 'Tab three');
    a.close();
    await waitSlice('media', (v) => v.extensions === 0 && v.tab === null);
  });

  test('YouTube tabs the extension could not reach ({t:"reach"}, 0.3.4+): media.ext.unreached while connected, clamped, gone at 0 and with the connection', async () => {
    const ext = await FakeExt.connect(t);
    await waitSlice('media', (v) => v.ext && v.ext.state === 'connected');
    assert.equal(slice('media').ext.unreached, undefined);
    ext.send({ t: 'reach', n: 3 });
    await waitSlice('media', (v) => v.ext.unreached === 3);
    ext.send({ t: 'reach', n: 1e9 });
    await waitSlice('media', (v) => v.ext.unreached === 99);
    ext.send({ t: 'reach', n: 'many' });
    await waitSlice('media', (v) => v.ext.state === 'connected' && v.ext.unreached === undefined);
    ext.send({ t: 'reach', n: 2 });
    await waitSlice('media', (v) => v.ext.unreached === 2);
    ext.send({ t: 'reach', n: -4 });
    await waitSlice('media', (v) => v.ext.unreached === undefined);
    ext.send({ t: 'reach', n: 2 });
    await waitSlice('media', (v) => v.ext.unreached === 2);
    ext.close();
    await waitSlice('media', (v) => v.connected === false && v.ext.unreached === undefined);
  });

  test('a tab that goes away is dropped', async () => {
    const ext = await FakeExt.connect(t);
    ext.send(metaMsg(21));
    await waitSlice('media', (v) => v.tab && v.tab.title === 'Video 21');
    ext.send({ t: 'gone', tab: 21 });
    await waitSlice('media', (v) => v.tab === null && v.connected === true);
    ext.close();
  });
});

async function waitSlice(name: string, pred: (v: any) => boolean, ms = 3000): Promise<any> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = slice(name);
    if (pred(v === undefined ? null : v)) return v;
    await sleep(15);
  }
  throw new Error(`slice ${name} never matched; last: ${JSON.stringify(slice(name))?.slice(0, 300)}`);
}
