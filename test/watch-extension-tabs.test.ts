/*
 * Open YouTube tabs after the extension was updated, reloaded or turned off and on:
 *   - which tabs the service worker injects into, and what (extension/lib/sweep.js);
 *   - the real page.js and bridge.js in two separate script worlds sharing one window
 *     message bus (node:vm), the way Chrome runs them: a newer page script stops the
 *     older one and the bridge follows it; a 0.3.3 page script is ignored; a second
 *     bridge in the same world does nothing; an orphaned bridge stops;
 *   - what the tablet says when a tab could not be reached (guide-text).
 * The same paths in a real Chrome: scripts/watch-chrome-check.mjs.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { extGuide, extGuideForSettings, runs } from '../src/client/core/guide-text.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ext = join(root, 'extension');
const require = createRequire(import.meta.url);
const S = require(join(ext, 'lib/sweep.js'));
const manifest = JSON.parse(readFileSync(join(ext, 'manifest.json'), 'utf8'));
const read = (f: string) => readFileSync(join(ext, f), 'utf8');

const NOW = 1_800_000_000_000;
const watch = (id: number, extra: Record<string, unknown> = {}) => ({ id, url: `https://www.youtube.com/watch?v=v${id}`, ...extra });

describe('sweep: which open tabs get the content scripts again', () => {
  test('a tab whose bridge and page script answer is left alone and its count reset', () => {
    const p = S.plan({ tabs: [watch(1)], live: { 1: { page: true, since: NOW - 60_000 } }, attempts: { 1: 2 }, now: NOW });
    assert.deepEqual(p.fix, []);
    assert.deepEqual(p.attempts, { 1: 0 });
    assert.equal(p.unreached, 0);
  });

  test('no bridge → full fix; a bridge without a page script → page script only; a bridge that just connected and a discarded tab wait', () => {
    const p = S.plan({
      tabs: [watch(1), watch(2), watch(3), watch(4, { discarded: true })],
      live: { 2: { page: false, since: NOW - 10_000 }, 3: { page: false, since: NOW - 500 } },
      attempts: {},
      now: NOW,
    });
    assert.deepEqual(p.fix, [{ tabId: 1, bridge: false }, { tabId: 2, bridge: true }]);
    assert.deepEqual(p.attempts, { 1: 1, 2: 1, 3: 0, 4: 0 });
  });

  test('a video tab still unreached after the allowed tries counts; other YouTube pages do not; closed tabs are forgotten', () => {
    const tabs = [watch(1), { id: 2, url: 'https://www.youtube.com/shorts/abc' }, { id: 3, url: 'https://www.youtube.com/' }];
    let attempts: Record<string, number> = { 9: 5 };
    let last: any = null;
    for (let i = 0; i <= S.GIVE_UP_AFTER; i++) {
      last = S.plan({ tabs, live: {}, attempts, now: NOW });
      attempts = last.attempts;
      assert.equal(last.unreached, i < S.GIVE_UP_AFTER ? 0 : 2, `pass ${i + 1}`);
    }
    assert.equal(last.fix.length, 3, 'still trying every pass');
    assert.equal(attempts[9], undefined);
    // the tab works again: no longer counted
    const ok = S.plan({ tabs, live: { 1: { page: true, since: 0 }, 2: { page: true, since: 0 } }, attempts, now: NOW });
    assert.equal(ok.unreached, 0);
  });

  test('what to inject: the page script unless the page already runs this build, the bridge unless one is connected', () => {
    assert.deepEqual(S.steps(true, '', '0.3.4'), ['main']);
    assert.deepEqual(S.steps(false, '0.3.4', '0.3.4'), ['iso'], 'same build (turned off and on): keep the running page script');
    assert.deepEqual(S.steps(false, '0.3.3.9', '0.3.4'), ['main', 'iso'], 'older build: replaced');
    assert.deepEqual(S.steps(false, 'legacy', '0.3.4'), ['main', 'iso']);
    assert.deepEqual(S.steps(false, '', '0.3.4'), ['main', 'iso']);
    assert.ok(S.isVideoUrl('https://www.youtube.com/live/x') && !S.isVideoUrl('https://www.youtube.com/feed/subscriptions'));
  });

  test('the groups come from the manifest, and page.js names the manifest version as its build', () => {
    assert.deepEqual(S.scriptGroups(manifest.content_scripts), { main: ['lib/captions.js', 'lib/agent.js', 'page.js'], iso: ['bridge.js'] });
    const m = /var BUILD = '([^']+)';/.exec(read('page.js'));
    assert.equal(m && m[1], manifest.version, 'page.js BUILD must equal manifest.json version');
  });

  test('the worker sweeps on every start, after onInstalled and on the keep-alive alarm (off/on fires no onInstalled)', () => {
    const bg = read('background.js');
    assert.match(bg, /sweep\('installed'\)/);
    assert.match(bg, /sweep\('alarm'\)/);
    assert.match(bg, /setTimeout\(function \(\) \{ sweep\('start'\); \}, SWEEP_FIRST_MS\)/);
    assert.doesNotMatch(bg, /reason === 'install' \|\| details\.reason === 'update'\) reinject/);
  });
});

// ------------------------------------------------------------------ page.js + bridge.js in two worlds

const ORIGIN = 'https://www.youtube.com';

class Bus {
  listeners: Array<{ win: any; fn: (e: any) => void }> = [];
  posted: any[] = [];
  post(data: any) {
    const copy = JSON.parse(JSON.stringify(data));
    this.posted.push(copy);
    setImmediate(() => {
      for (const l of [...this.listeners]) l.fn({ source: l.win, origin: ORIGIN, data: JSON.parse(JSON.stringify(copy)) });
    });
  }
}

const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};

/** The page's MAIN world: a window with no player (the agent idles), counting its timers and listeners. */
function mainWorld(bus: Bus) {
  const intervals = new Set<any>();
  const listeners = new Map<string, number>();
  const sandbox: any = {
    location: { origin: ORIGIN, href: ORIGIN + '/watch?v=abc', pathname: '/watch' },
    crypto: globalThis.crypto,
    document: { title: 'x', documentElement: { lang: 'en' }, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    performance: { getEntriesByType: () => [] },
    fetch: () => Promise.resolve({ ok: false, text: () => Promise.resolve('') }),
    XMLHttpRequest: class { open() {} },
    Date,
    JSON,
    Object,
    Promise,
    Uint8Array,
    URL,
    setTimeout: (f: () => void, ms: number) => setTimeout(f, ms).unref(),
    clearTimeout: (h: any) => clearTimeout(h),
    setInterval: (f: () => void, ms: number) => {
      const h = setInterval(f, ms).unref();
      intervals.add(h);
      return h;
    },
    clearInterval: (h: any) => {
      intervals.delete(h);
      clearInterval(h);
    },
  };
  vm.createContext(sandbox);
  vm.runInContext('this.window = this; this.self = this;', sandbox);
  sandbox.addEventListener = (n: string, fn: (e: any) => void) => {
    if (n === 'message') bus.listeners.push({ win: sandbox.window, fn });
    else listeners.set(n, (listeners.get(n) ?? 0) + 1);
  };
  sandbox.removeEventListener = (n: string, fn: (e: any) => void) => {
    if (n === 'message') bus.listeners = bus.listeners.filter((l) => l.fn !== fn);
    else listeners.set(n, (listeners.get(n) ?? 0) - 1);
  };
  sandbox.postMessage = (d: any) => bus.post(d);
  const inject = () => {
    for (const f of ['lib/captions.js', 'lib/agent.js', 'page.js']) vm.runInContext(read(f), sandbox, { filename: f });
  };
  return { sandbox, intervals, listeners, inject, stopAll: () => intervals.forEach((h) => clearInterval(h)) };
}

/** One extension run's ISOLATED world: its own globals, a runtime port to the worker. */
function isolatedWorld(bus: Bus) {
  const ports: any[] = [];
  const chrome: any = {
    runtime: {
      id: 'gnpkoffmpfkoegcpniiekcanadjpimlm',
      connect() {
        if (!chrome.runtime.id) throw new Error('Extension context invalidated.');
        const port: any = {
          sent: [] as any[],
          onMsg: [] as Array<(m: any) => void>,
          onDisc: [] as Array<() => void>,
          onMessage: { addListener: (f: (m: any) => void) => port.onMsg.push(f) },
          onDisconnect: { addListener: (f: () => void) => port.onDisc.push(f) },
          postMessage: (m: any) => port.sent.push(JSON.parse(JSON.stringify(m))),
          cmd: (m: any) => port.onMsg.forEach((f: (m: any) => void) => f(m)),
          drop: () => port.onDisc.forEach((f: () => void) => f()),
        };
        ports.push(port);
        return port;
      },
    },
  };
  const sandbox: any = { chrome, location: { origin: ORIGIN }, JSON, setTimeout: (f: () => void, ms: number) => setTimeout(f, ms).unref() };
  vm.createContext(sandbox);
  vm.runInContext('this.window = this;', sandbox);
  sandbox.addEventListener = (n: string, fn: (e: any) => void) => {
    if (n === 'message') bus.listeners.push({ win: sandbox.window, fn });
  };
  sandbox.postMessage = (d: any) => bus.post(d);
  const inject = () => vm.runInContext(read('bridge.js'), sandbox, { filename: 'bridge.js' });
  return { sandbox, chrome, ports, inject };
}

const readies = (bus: Bus) => bus.posted.filter((m) => m.src === 'rz-page' && m.type === 'ready');

describe('page script and bridge after an update, in separate worlds', () => {
  test('first load: the bridge connects at once and reports its page script; commands reach the page and results come back', async () => {
    const bus = new Bus();
    const main = mainWorld(bus);
    const iso = isolatedWorld(bus);
    main.inject();
    iso.inject();
    await flush();
    assert.equal(iso.ports.length, 1);
    const port = iso.ports[0];
    assert.deepEqual(port.sent.filter((m: any) => m.type === 'page'), [{ type: 'page', legacy: false }]);
    port.cmd({ type: 'cmd', id: 7, cmd: 'pause', args: {} });
    await flush();
    assert.deepEqual(port.sent.find((m: any) => m.type === 'result'), { type: 'result', id: 7, ok: false, error: 'no-video' });
    main.stopAll();
  });

  test('a newer page script stops the old one (timers, listeners) and the bridge of the new run follows it', async () => {
    const bus = new Bus();
    const main = mainWorld(bus);
    const run1 = isolatedWorld(bus);
    main.inject();
    run1.inject();
    await flush();
    const firstNonce = readies(bus)[0].nonce;
    assert.equal(main.intervals.size, 1, 'one agent polling');
    assert.equal(main.listeners.get('yt-navigate-finish'), 1);
    // the update: the old run's bridge is cut off, the new run injects page script and bridge again
    run1.chrome.runtime.id = undefined;
    run1.ports[0].drop();
    const run2 = isolatedWorld(bus);
    main.inject();
    run2.inject();
    await flush();
    assert.equal(main.intervals.size, 1, 'the old agent’s poll was cleared, the new one polls');
    assert.equal(main.listeners.get('yt-navigate-finish'), 1, 'the old agent’s listeners are gone');
    assert.equal(main.sandbox.__rzPage.build, manifest.version);
    const nonces = new Set(readies(bus).map((m) => m.nonce));
    assert.equal(nonces.size, 2);
    const port = run2.ports[0];
    assert.equal(port.sent.filter((m: any) => m.type === 'page').length, 1);
    bus.posted.length = 0;
    port.cmd({ type: 'cmd', id: 9, cmd: 'play', args: {} });
    await flush();
    const results = bus.posted.filter((m) => m.src === 'rz-page' && m.type === 'result');
    assert.equal(results.length, 1, 'only one page script answers');
    assert.notEqual(results[0].nonce, firstNonce, 'and it is the new one');
    // the orphaned bridge did not try again
    await new Promise((r) => setTimeout(r, 650));
    assert.equal(run1.ports.length, 1);
    main.stopAll();
  });

  test('a 0.3.3 page script (no gen, cannot be stopped) is ignored; the bridge pairs with the injected current one and says legacy', async () => {
    const bus = new Bus();
    const main = mainWorld(bus);
    // what 0.3.3 left in the page: the marker and a listener answering hello without gen
    vm.runInContext("Object.defineProperty(window, '__rzPageLoaded', { value: true });", main.sandbox);
    main.sandbox.addEventListener('message', (e: any) => {
      if (e.data && e.data.src === 'rz-bridge' && e.data.type === 'hello') bus.post({ src: 'rz-page', type: 'ready', nonce: 'f'.repeat(32) });
    });
    const iso = isolatedWorld(bus);
    iso.inject();
    await flush();
    assert.deepEqual(iso.ports[0].sent, [], 'the old page script is not paired with');
    main.inject();
    await flush();
    assert.deepEqual(iso.ports[0].sent.filter((m: any) => m.type === 'page'), [{ type: 'page', legacy: true }]);
    main.stopAll();
  });

  test('a second bridge in the same run does nothing', async () => {
    const bus = new Bus();
    const main = mainWorld(bus);
    const iso = isolatedWorld(bus);
    main.inject();
    iso.inject();
    iso.inject();
    await flush();
    assert.equal(iso.ports.length, 1);
    main.stopAll();
  });
});

describe('tablet: a YouTube tab the extension could not reach', () => {
  const connected = (unreached?: number) => ({ connected: true, tab: null, ext: { state: 'connected', wantVersion: '0.3.4', port: 8787, ...(unreached !== undefined ? { unreached } : {}) } });

  test('connected, no video, tabs unreached: reload that tab, on the Mac, in steps', () => {
    const g = extGuide(connected(2), '8787');
    assert.equal(g.mode, 'reload');
    assert.equal(g.title, '맥에서 유튜브 탭을 새로고침해 주세요');
    assert.match(g.lead, /닿지 못한 탭 2개/);
    assert.deepEqual(g.steps, ['맥 Chrome에서 유튜브 영상이 열린 탭을 누릅니다', '새로고침(⌘R)을 한 번 누릅니다']);
    for (const s of [g.title, g.lead, ...g.steps, ...g.notes]) {
      assert.equal(runs(s).length % 2, 1);
      assert.doesNotMatch(s, /토큰|비밀값|포트|페어링|세션|서버/);
    }
    assert.equal(extGuideForSettings(connected(2), '8787').mode, 'reload', 'the Settings panel says the same');
  });

  test('connected before and gone (Chrome stopped the extension, or Chrome was quit): turn it on and press [업데이트], no install steps', () => {
    const last = { version: '0.3.4', openedAt: NOW - 60_000, closedAt: NOW, code: 1001, why: 'x' };
    const g = extGuide({ connected: false, tab: null, ext: { state: 'none', wantVersion: '0.3.4', port: 8787, last } }, '8787');
    assert.equal(g.mode, 'none');
    assert.equal(g.title, '맥의 Chrome 확장 프로그램과 끊겼습니다');
    assert.match(g.lead, /^Chrome을 껐다면 다시 켜세요/);
    assert.deepEqual(g.steps, ['맥 Chrome 주소창에 이 주소를 입력합니다: `chrome://extensions`', 'Resurrection Watch가 꺼져 있으면 켭니다', '화면 맨 위의 [업데이트] 버튼을 한 번 누릅니다']);
    // never connected since Resurrection started: the first-time steps as before
    assert.equal(extGuide({ connected: false, ext: { state: 'none', wantVersion: '0.3.4', port: 8787 } }, '8787').title, '맥의 Chrome이 연결되어 있지 않습니다');
  });

  test('nothing unreached, or a video playing: as before', () => {
    assert.equal(extGuide(connected(), '8787').mode, 'novideo');
    assert.equal(extGuide(connected(0), '8787').mode, 'novideo');
    assert.equal(extGuide({ ...connected(3), tab: { key: 'a' } }, '8787').mode, 'ok');
    assert.equal(extGuide(connected(1e9), '8787').lead, '맥에서 하세요 · 닿지 못한 탭 99개');
  });
});
