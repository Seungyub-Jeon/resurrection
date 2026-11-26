import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { WebSocket } from 'ws';
import type { HostModule } from '../src/host/core/types.js';
import { http, local, pair, signedFor, startServer, WsClient, type TestServer } from './helpers.js';

let lateSet: (() => void) | null = null;
const crashOnStart: HostModule = {
  id: 'crashy',
  start(ctx) {
    lateSet = () => ctx.setState({ zombie: true });
    throw new Error('boom at start');
  },
};
const asyncCrash: HostModule = {
  id: 'async-crashy',
  async start() {
    await new Promise((r) => setTimeout(r, 5));
    throw new Error('async boom');
  },
};
let held: { res: import('node:http').ServerResponse } | null = null;
const good: HostModule = {
  id: 'good',
  start(ctx) {
    ctx.setState({ ok: true });
    ctx.setSlice('extra', { a: 1 });
    ctx.hint({ surface: 'goodsurface', priority: 5, reason: 'test' });
    ctx.attention('k1', { title: '확인 필요', surface: 'goodsurface', level: 'urgent' });
    assert.ok(existsSync(ctx.dataDir));
    ctx.local.http('GET', '/throw', () => {
      throw new Error('route boom');
    });
    ctx.local.http('POST', '/echo/:name', async (_req, _res, info) => {
      const body = await info.readJson<{ v: number }>();
      info.sendJson(200, { name: info.params.name, v: body.v });
    });
    // Held-open request: answered later via /release.
    ctx.local.http('GET', '/wait', (_req, res) => {
      held = { res };
    });
    ctx.local.http('POST', '/release', (_req, _res, info) => {
      held?.res.end(JSON.stringify({ decision: 'allow' }));
      held = null;
      info.sendJson(200, { ok: true });
    });
    ctx.local.ws('/socket', (socket) => {
      socket.on('message', (d) => socket.send('echo:' + d.toString()));
    });
  },
  actions: {
    fail() {
      throw new Error('sync action failure');
    },
    async failAsync() {
      throw new Error('async action failure');
    },
    ok: (args) => ({ got: args }),
  },
};

describe('module isolation and ModuleContext', () => {
  let t: TestServer;
  let cookie = '';
  before(async () => {
    t = await startServer({ modules: [crashOnStart, asyncCrash, good, 'does-not-exist', 'Bad Id'] });
    cookie = (await pair(t)).cookie;
  });
  after(() => t.close());

  test('failing modules are reported in the core slice; others run', async () => {
    const core = t.server.store.get('core') as { modules: Array<{ id: string; ok: boolean; error?: string }> };
    const byId = Object.fromEntries(core.modules.map((m) => [m.id, m]));
    assert.equal(byId.crashy!.ok, false);
    assert.match(byId.crashy!.error!, /boom at start/);
    assert.equal(byId['async-crashy']!.ok, false);
    assert.equal(byId['does-not-exist']!.ok, false);
    assert.equal(byId['Bad Id']!.ok, false);
    assert.equal(byId.good!.ok, true);
    assert.deepEqual(t.server.store.get('good'), { ok: true });
    assert.deepEqual(t.server.store.get('good.extra'), { a: 1 });
    lateSet!();
    assert.equal(t.server.store.get('crashy'), undefined, 'a failed module cannot write state');
    const res = await http(t.port, 'GET', '/', { headers: { cookie } });
    assert.equal(res.status, 200, 'server still serving');
  });

  test('hints and attention flow into the director slice', () => {
    const d = t.server.store.get('director') as any;
    assert.equal(d.surface, 'goodsurface');
    assert.equal(d.attention[0].module, 'good');
    assert.equal(d.attention[0].key, 'k1');
  });

  test('action errors come back as ack.error', async () => {
    const ws = new WsClient(`ws://127.0.0.1:${t.port}/ws`, { cookie });
    await ws.waitFor((m) => m.t === 'state');
    const cases: Array<[string, string, RegExp | null]> = [
      ['good', 'fail', /sync action failure/],
      ['good', 'failAsync', /async action failure/],
      ['good', 'nope', /알 수 없는 액션/],
      ['good', 'toString', /알 수 없는 액션/],
      ['missing', 'x', /알 수 없는 모듈/],
      ['crashy', 'x', /알 수 없는 액션|실행 중이 아닙니다/],
      ['director', 'pin', /surface/],
      ['good', 'ok', null],
    ];
    let i = 0;
    for (const [module, name, err] of cases) {
      const id = 'x' + i++;
      ws.send({ t: 'act', id, module, name, args: module === 'director' ? { surface: 5 } : { q: 1 } });
      const ack = await ws.waitFor((m) => m.t === 'ack' && m.id === id);
      if (err) {
        assert.equal(ack.ok, false, `${module}.${name}`);
        assert.match(ack.error, err);
      } else {
        assert.equal(ack.ok, true);
        assert.deepEqual(ack.result, { got: { q: 1 } });
      }
    }
    ws.close();
  });

  test('local HTTP routes: params, JSON body, 500 on throw, 404/405', async () => {
    const r = await local(t, 'POST', '/local/good/echo/hi', { v: 7 });
    assert.deepEqual(r.json(), { name: 'hi', v: 7 });
    const boom = await local(t, 'GET', '/local/good/throw');
    assert.equal(boom.status, 500);
    assert.equal((await local(t, 'GET', '/local/good/missing')).status, 404);
    assert.equal((await local(t, 'GET', '/local/good/echo/hi')).status, 405);
    assert.equal((await local(t, 'GET', '/local/crashy/anything')).status, 404);
    assert.equal((await http(t.port, 'GET', '/local/good/echo/x')).status, 401, 'needs secret');
    // server still alive
    assert.equal((await local(t, 'GET', '/local/core/status')).status, 200);
  });

  test('local HTTP route can hold a request open and answer later', async () => {
    const waiting = local(t, 'GET', '/local/good/wait');
    for (let i = 0; i < 50 && !held; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(held, 'request is being held');
    await local(t, 'POST', '/local/good/release');
    const r = await waiting;
    assert.deepEqual(JSON.parse(r.body), { decision: 'allow' });
  });

  test('local WebSocket route: signed upgrade headers only (never the secret, never in the URL), rejected without', async () => {
    const viaHeader = new WebSocket(`ws://127.0.0.1:${t.port}/local/good/socket`, { headers: signedFor(t, 'GET', '/local/good/socket') });
    await new Promise((r) => viaHeader.once('open', r));
    viaHeader.send('hi');
    const reply = await new Promise<string>((r) => viaHeader.once('message', (d) => r(d.toString())));
    assert.equal(reply, 'echo:hi');
    viaHeader.close();

    // Secrets in URLs end up in logs and history: the query is not a login any more.
    const viaQuery = new WebSocket(`ws://127.0.0.1:${t.port}/local/good/socket?secret=${t.server.localSecret}`);
    const sq = await new Promise<number>((r) => viaQuery.once('unexpected-response', (_q, res) => r(res.statusCode ?? 0)));
    assert.equal(sq, 401);

    // A Watch extension media token does not open other modules' sockets either.
    const tok = t.server.mintMediaToken().token;
    const viaToken = new WebSocket(`ws://127.0.0.1:${t.port}/local/good/socket`, { headers: { 'x-resurrection-local': tok, 'x-resurrection-media-token': tok } });
    const st = await new Promise<number>((r) => viaToken.once('unexpected-response', (_q, res) => r(res.statusCode ?? 0)));
    assert.equal(st, 401);

    // ...nor the real secret sent in clear (the pre-signature header is gone).
    const viaOld = new WebSocket(`ws://127.0.0.1:${t.port}/local/good/socket`, { headers: { 'x-resurrection-local': t.server.localSecret } });
    const so = await new Promise<number>((r) => viaOld.once('unexpected-response', (_q, res) => r(res.statusCode ?? 0)));
    assert.equal(so, 401);

    // A signature is single-use and bound to the path.
    const once = signedFor(t, 'GET', '/local/good/socket');
    const first = new WebSocket(`ws://127.0.0.1:${t.port}/local/good/socket`, { headers: once });
    await new Promise((r) => first.once('open', r));
    first.close();
    const replay = new WebSocket(`ws://127.0.0.1:${t.port}/local/good/socket`, { headers: once });
    assert.equal(await new Promise<number>((r) => replay.once('unexpected-response', (_q, res) => r(res.statusCode ?? 0))), 401);
    const moved = new WebSocket(`ws://127.0.0.1:${t.port}/local/good/socket?x=1`, { headers: signedFor(t, 'GET', '/local/good/socket') });
    assert.equal(await new Promise<number>((r) => moved.once('unexpected-response', (_q, res) => r(res.statusCode ?? 0))), 403);

    const denied = new WebSocket(`ws://127.0.0.1:${t.port}/local/good/socket`);
    const status = await new Promise<number>((r) => denied.once('unexpected-response', (_q, res) => r(res.statusCode ?? 0)));
    assert.equal(status, 401);

    const tabletCookie = new WebSocket(`ws://127.0.0.1:${t.port}/local/good/socket`, { headers: { cookie } });
    const s2 = await new Promise<number>((r) => tabletCookie.once('unexpected-response', (_q, res) => r(res.statusCode ?? 0)));
    assert.equal(s2, 401, 'tablet cookie does not open local sockets');
  });
});

test('modules load by id from src/host/modules (system)', async () => {
  const t = await startServer({ modules: ['system'] });
  try {
    const sys = t.server.store.get('system') as any;
    assert.equal(typeof sys.hostName, 'string');
    assert.equal(sys.devices, 0);
    for (let i = 0; i < 50 && !(t.server.store.get('system') as any).frontmost; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual((t.server.store.get('system') as any).frontmost, { bundleId: 'com.example.app', name: 'Example' });
    assert.equal(typeof (t.server.store.get('system.clock') as any).serverTime, 'number');
  } finally {
    await t.close();
  }
});

test('system module tolerates platform failures', async () => {
  const failing = {
    name: 'fake',
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    frontmostApp: async () => {
      throw new Error('no permission');
    },
    terminals: {} as any,
  };
  const t = await startServer({ modules: ['system'], platform: failing });
  try {
    for (let i = 0; i < 50 && !(t.server.store.get('system') as any).frontmostError; i++) await new Promise((r) => setTimeout(r, 20));
    const sys = t.server.store.get('system') as any;
    assert.equal(sys.frontmost, null);
    assert.equal(sys.frontmostError, 'no permission');
  } finally {
    await t.close();
  }
});

test('a module that fails after writing state has its slices (<id>, <id>.*) cleared; neighbours keep theirs', async () => {
  const halfway: HostModule = {
    id: 'halfway',
    async start(ctx) {
      ctx.setState({ sessions: ['stale'] });
      ctx.setSlice('more', { n: 1 });
      await new Promise((r) => setTimeout(r, 5));
      throw new Error('died after publishing');
    },
  };
  const neighbour: HostModule = {
    id: 'halfway-b',
    start(ctx) {
      ctx.setState({ fine: true });
    },
  };
  const t = await startServer({ modules: [neighbour, halfway] });
  try {
    const { cookie } = await pair(t);
    assert.equal(t.server.store.get('halfway'), null);
    assert.equal(t.server.store.get('halfway.more'), null);
    assert.deepEqual(t.server.store.get('halfway-b'), { fine: true });
    const ws = new WsClient(`ws://127.0.0.1:${t.port}/ws`, { cookie });
    const st = await ws.waitFor((m) => m.t === 'state');
    assert.equal(st.slices.halfway, null, 'a tablet connecting later sees nothing stale');
    assert.equal(st.slices['halfway.more'], null);
    ws.close();
  } finally {
    await t.close();
  }
});
