import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { HostModule, ModuleContext } from '../src/host/core/types.js';
import { http, pair, startServer, waitUntil, WsClient, type TestServer } from './helpers.js';
import { WebSocket } from 'ws';
import { DEFAULT_TIMING } from '../src/host/core/hub.js';
import { MAX_BUFFERED_BYTES, WsConn } from '../src/host/core/ws.js';

let ctxRef: ModuleContext | null = null;
const probe: HostModule = {
  id: 'probe',
  start(ctx) {
    ctxRef = ctx;
    ctx.setState({ n: 0 });
  },
  actions: {
    echo: (args, who) => ({ args, device: who.name }),
  },
};

describe('WebSocket and long-poll speak the same envelope', () => {
  let t: TestServer;
  let cookie = '';
  before(async () => {
    t = await startServer({ modules: [probe, 'system'], timing: { pingMs: 300, deadMs: 5000, pollWaitMs: 400, sliceMinMs: 50 } });
    cookie = (await pair(t)).cookie;
  });
  after(() => t.close());

  test('WebSocket: hello, full state, patches, ack, ping', async () => {
    const ws = new WsClient(`ws://127.0.0.1:${t.port}/ws`, { cookie });
    const hello = await ws.waitFor((m) => m.t === 'hello');
    assert.equal(hello.build, t.server.build());
    assert.equal(typeof hello.deviceId, 'string');
    assert.equal(typeof hello.serverTime, 'number');
    assert.equal(hello.pollMs, 400);
    const state = await ws.waitFor((m) => m.t === 'state');
    assert.equal(ws.msgs[0].t, 'hello', 'hello comes first');
    for (const s of ['director', 'core', 'system', 'system.clock', 'probe']) assert.ok(s in state.slices, `slice ${s} present`);
    assert.equal(state.slices.director.surface, 'ambient');
    assert.equal(state.slices.system.frontmost.name, 'Example');

    ctxRef!.setState({ n: 1 });
    const patch = await ws.waitFor((m) => m.t === 'patch' && m.slice === 'probe');
    assert.deepEqual(patch.value, { n: 1 });
    assert.ok(patch.rev > state.rev);

    ws.send({ t: 'act', id: 'a1', module: 'director', name: 'pin', args: { surface: 'agents' } });
    const pinPatch = await ws.waitFor((m) => m.t === 'patch' && m.slice === 'director' && m.value.pinned === 'agents');
    assert.equal(pinPatch.value.surface, 'agents');
    const ack = await ws.waitFor((m) => m.t === 'ack' && m.id === 'a1');
    assert.equal(ack.ok, true);
    assert.equal(ack.result.pinned, 'agents');

    ws.send({ t: 'act', id: 'a2', module: 'probe', name: 'echo', args: { x: 1 } });
    const ack2 = await ws.waitFor((m) => m.t === 'ack' && m.id === 'a2');
    assert.deepEqual(ack2.result, { args: { x: 1 }, device: 'iPad (iOS 12.5)' });

    ws.send({ t: 'act', id: 'a3', module: 'director', name: 'pin', args: { surface: null } });
    await ws.waitFor((m) => m.t === 'ack' && m.id === 'a3');

    const ping = await ws.waitFor((m) => m.t === 'ping', 2000);
    assert.equal(typeof ping.ts, 'number');

    ws.send({ t: 'view', surface: 'ambient', visible: true });
    await waitUntil(() => t.server.listDevices().some((d) => d.connected));
    ws.close();
  });

  test('WebSocket: the device cookie logs in; a token in the query string no longer does', async () => {
    const token = cookie.split('=')[1]!;
    const status = await new Promise<number>((resolve) => {
      const raw = new WebSocket(`ws://127.0.0.1:${t.port}/ws?token=${token}`);
      raw.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      raw.on('open', () => {
        raw.close();
        resolve(101);
      });
      raw.on('error', () => undefined);
    });
    assert.equal(status, 401);
    const ws = new WsClient(`ws://127.0.0.1:${t.port}/ws`, { cookie });
    await ws.waitFor((m) => m.t === 'state');
    ws.close();
  });

  test('long-poll: hello + state, patch, ack, resync on lost response', async () => {
    const first = await http(t.port, 'GET', '/api/poll', { headers: { cookie } });
    assert.equal(first.status, 200);
    const b1 = first.json();
    assert.equal(typeof b1.sid, 'string');
    assert.deepEqual(
      b1.msgs.map((m: any) => m.t),
      ['hello', 'state'],
    );
    const state = b1.msgs[1];
    assert.ok('director' in state.slices && 'system' in state.slices);
    let rev = state.rev;

    // A held poll is released by a change.
    const held = http(t.port, 'GET', `/api/poll?sid=${b1.sid}&rev=${rev}`, { headers: { cookie } });
    setTimeout(() => ctxRef!.setState({ n: 42 }), 50);
    const b2 = (await held).json();
    const patch = b2.msgs.find((m: any) => m.t === 'patch' && m.slice === 'probe');
    assert.deepEqual(patch.value, { n: 42 });
    rev = Math.max(rev, ...b2.msgs.filter((m: any) => m.rev).map((m: any) => m.rev));

    // Action via POST /api/send; patch + ack arrive on the poll.
    const send = await http(t.port, 'POST', '/api/send', {
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ sid: b1.sid, msgs: [{ t: 'act', id: 'p1', module: 'director', name: 'pin', args: { surface: 'watch' } }] }),
    });
    assert.equal(send.status, 200);
    const got: any[] = [];
    for (let i = 0; i < 5 && !(got.some((m) => m.t === 'ack') && got.some((m) => m.t === 'patch' && m.slice === 'director')); i++) {
      const r = (await http(t.port, 'GET', `/api/poll?sid=${b1.sid}&rev=${rev}`, { headers: { cookie } })).json();
      got.push(...r.msgs);
      rev = Math.max(rev, ...r.msgs.filter((m: any) => m.rev).map((m: any) => m.rev));
    }
    const ack = got.find((m) => m.t === 'ack' && m.id === 'p1');
    assert.equal(ack.ok, true);
    assert.equal(got.find((m) => m.t === 'patch' && m.slice === 'director').value.pinned, 'watch');

    // Pretend the last response was lost: an old rev triggers a full state.
    const r = (await http(t.port, 'GET', `/api/poll?sid=${b1.sid}&rev=0`, { headers: { cookie } })).json();
    assert.equal(r.msgs[0].t, 'state');
    assert.equal(r.msgs[0].slices.director.pinned, 'watch');

    // Empty poll returns after pollWaitMs (here with a ping or nothing).
    const started = Date.now();
    const idle = (await http(t.port, 'GET', `/api/poll?sid=${b1.sid}&rev=${r.msgs[0].rev}`, { headers: { cookie } })).json();
    assert.ok(Date.now() - started < 2000);
    assert.ok(idle.msgs.every((m: any) => m.t === 'ping' || m.t === 'patch'));

    // Unknown session on send → 409; unknown sid on poll → new session.
    assert.equal((await http(t.port, 'POST', '/api/send', { headers: { cookie }, body: JSON.stringify({ sid: 'nope', msgs: [] }) })).status, 409);
    const fresh = (await http(t.port, 'GET', `/api/poll?sid=nope&rev=5`, { headers: { cookie } })).json();
    assert.notEqual(fresh.sid, 'nope');
    assert.equal(fresh.msgs[0].t, 'hello');

    await http(t.port, 'POST', '/api/send', {
      headers: { cookie },
      body: JSON.stringify({ sid: b1.sid, msgs: [{ t: 'act', id: 'p2', module: 'director', name: 'pin', args: { surface: null } }] }),
    });
  });

  test('slice broadcasts are throttled but the latest value always arrives', async () => {
    const ws = new WsClient(`ws://127.0.0.1:${t.port}/ws`, { cookie });
    await ws.waitFor((m) => m.t === 'state');
    for (let i = 100; i < 120; i++) ctxRef!.setState({ n: i });
    await ws.waitFor((m) => m.t === 'patch' && m.slice === 'probe' && m.value.n === 119);
    const count = ws.msgs.filter((m) => m.t === 'patch' && m.slice === 'probe').length;
    assert.ok(count <= 3, `expected coalescing, got ${count} patches`);
    ws.close();
  });
});

test('dead WebSocket connections are reaped', async () => {
  const t = await startServer({ timing: { pingMs: 100, deadMs: 300 } });
  try {
    const { cookie } = await pair(t);
    const ws = new WsClient(`ws://127.0.0.1:${t.port}/ws`, { cookie });
    await ws.waitFor((m) => m.t === 'state');
    // Never answer pings: the server must drop us.
    await ws.waitFor(() => ws.closed !== null, 3000);
    assert.equal(t.server.listDevices().filter((d) => d.connected).length, 0);
  } finally {
    await t.close();
  }
});

test('WebSocket back-pressure: patches are skipped while >1 MB is queued, then one full state resyncs', () => {
  const sent: any[] = [];
  const sock = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (s: string) => sent.push(JSON.parse(s)) };
  let snap = 0;
  const conn = new WsConn(sock as any, 'd1', 'iPad', DEFAULT_TIMING, () => ({ t: 'state', rev: 100 + ++snap, slices: { a: snap } }) as any);
  conn.send({ t: 'patch', rev: 1, slice: 'a', value: 1 });
  assert.deepEqual(sent.map((m) => m.t), ['patch'], 'normal: patches flow');
  sock.bufferedAmount = MAX_BUFFERED_BYTES + 1;
  conn.send({ t: 'patch', rev: 2, slice: 'a', value: 2 });
  conn.send({ t: 'patch', rev: 3, slice: 'b', value: 3 });
  assert.equal(sent.length, 1, 'congested: patches skipped, not queued');
  assert.equal(conn.stale, true);
  conn.send({ t: 'ping', ts: 1 });
  assert.equal(sent.at(-1).t, 'ping', 'pings still go (they are tiny) but no resync while congested');
  sock.bufferedAmount = 0;
  conn.send({ t: 'patch', rev: 4, slice: 'a', value: 4 });
  assert.deepEqual(sent.slice(2).map((m) => m.t), ['state'], 'drained: the next patch becomes one full snapshot');
  assert.equal(conn.stale, false);
  conn.send({ t: 'patch', rev: 5, slice: 'a', value: 5 });
  assert.equal(sent.at(-1).t, 'patch');
  // a stale connection that only gets pings is resynced before the ping once it drains
  sock.bufferedAmount = MAX_BUFFERED_BYTES + 1;
  conn.send({ t: 'patch', rev: 6, slice: 'a', value: 6 });
  sock.bufferedAmount = 0;
  conn.send({ t: 'ping', ts: 2 });
  assert.deepEqual(sent.slice(-2).map((m) => m.t), ['state', 'ping']);
});
