/*
 * What can be checked without a browser: the manifest, lint-level sanity of the
 * scripts, the page agent against a fake YouTube page (fake DOM, player, fetch,
 * timers), and the relay hub driving the real host over a real WebSocket.
 * None of this talks to youtube.com; checking against the real site is a manual step.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';
import { WebSocket } from 'ws';
import media from '../src/host/modules/media/index.js';
import { http, local, pair, sleep, startServer, WsClient, type TestServer } from './helpers.js';
import { expectedProof } from './media-client.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ext = join(root, 'extension');
const require = createRequire(import.meta.url);
const RZAgent = require(join(ext, 'lib/agent.js')) as { create(env: any): any; chaptersFromDescription(s: string): Array<{ t: number; title: string }>; parseTimeLabel(s: string): number | null };
const RZCaptions = require(join(ext, 'lib/captions.js'));
const RZHub = require(join(ext, 'lib/hub.js')) as { create(deps: any): any; parseCode(s: string): { port: number; token: string } | null; verifyProof(subtle: any, token: string, nonce: string, proof: string): Promise<boolean> };

/** A syntactically valid token for hubs that never reach a real server. */
const FAKE_TOKEN = '0123abcd.' + 'Q'.repeat(43);

/** What background.js hands the hub, with Node's WebCrypto and fetch. */
const realDeps = () => ({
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
  version: '0.2.0',
  extId: 'testid',
});

/** A console-page session cookie (what `npm run pair` opens). */
async function consoleSession(t: TestServer): Promise<string> {
  const { url } = t.server.mintConsoleTicket();
  const r = await http(t.port, 'GET', new URL(url).pathname + new URL(url).search);
  return String((r.headers['set-cookie'] as string[])[0]).split(';')[0]!;
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const files = walk(ext);
const jsFiles = files.filter((f) => f.endsWith('.js'));
const read = (f: string) => readFileSync(join(ext, f), 'utf8');

describe('extension: manifest and sources', () => {
  const manifest = JSON.parse(read('manifest.json'));

  test('Manifest V3 with minimal permissions and only youtube.com + loopback hosts', () => {
    assert.equal(manifest.manifest_version, 3);
    // storage: port + token; alarms: wake the worker; scripting: put the content scripts back
    // into open YouTube tabs after a reload. No `tabs` (chrome.tabs.create/query by URL work without it).
    assert.deepEqual([...manifest.permissions].sort(), ['alarms', 'scripting', 'storage']);
    assert.ok(!('optional_permissions' in manifest));
    assert.deepEqual(manifest.host_permissions, ['https://www.youtube.com/*', 'http://127.0.0.1/*']);
    assert.equal(manifest.background.service_worker, 'background.js');
    assert.ok(!manifest.background.type, 'classic service worker (importScripts)');
    assert.match(manifest.content_security_policy.extension_pages, /script-src 'self'/);
    assert.ok(!/unsafe-eval|https?:/.test(manifest.content_security_policy.extension_pages), 'no remote code');
    assert.ok(manifest.key && manifest.key.length > 300, 'pinned key => stable extension id');
    assert.equal(manifest.options_ui.page, 'options.html');
    assert.equal(manifest.action.default_popup, 'popup.html');
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  });

  test('toolbar icons are real PNGs of the declared sizes', () => {
    const icons = { ...manifest.icons, ...manifest.action.default_icon };
    assert.deepEqual(Object.keys(manifest.icons).sort(), ['128', '16', '32', '48']);
    for (const [size, f] of Object.entries(icons) as Array<[string, string]>) {
      const b = readFileSync(join(ext, f));
      assert.equal(b.subarray(1, 4).toString('latin1'), 'PNG', f);
      assert.equal(b.readUInt32BE(16), Number(size), `${f} width`);
      assert.equal(b.readUInt32BE(20), Number(size), `${f} height`);
    }
  });

  test('content scripts: page script in MAIN, relay in ISOLATED, youtube only, early', () => {
    const [page, bridge] = manifest.content_scripts;
    assert.equal(page.world, 'MAIN');
    assert.deepEqual(page.js, ['lib/captions.js', 'lib/agent.js', 'page.js']);
    assert.equal(bridge.world, 'ISOLATED');
    assert.deepEqual(bridge.js, ['bridge.js']);
    for (const c of manifest.content_scripts) {
      assert.deepEqual(c.matches, ['https://www.youtube.com/*']);
      assert.equal(c.run_at, 'document_start');
      assert.ok(!c.all_frames);
    }
  });

  test('every referenced file exists', () => {
    const refs = [manifest.background.service_worker, manifest.options_ui.page, manifest.action.default_popup, ...manifest.content_scripts.flatMap((c: any) => c.js)];
    for (const r of refs) assert.ok(files.includes(join(ext, r)), r);
    assert.match(read('options.html'), /src="lib\/view\.js"[\s\S]*src="options\.js"/);
    assert.match(read('popup.html'), /src="lib\/view\.js"[\s\S]*src="popup\.js"/);
    assert.match(read('background.js'), /importScripts\('lib\/hub\.js', 'lib\/reload\.js', 'lib\/view\.js', 'lib\/sweep\.js'\)/);
    // What the self-reload reads from disk is exactly what Chrome would load.
    const RZReload = require(join(ext, 'lib/reload.js'));
    const m = RZReload.readManifest(read('manifest.json'));
    assert.equal(m.version, manifest.version);
    for (const f of m.files) assert.ok(files.includes(join(ext, f)), f);
  });

  test('the token stays in the service worker: content scripts never touch storage, the options page never reads it, nothing puts it in a URL', () => {
    for (const f of ['bridge.js', 'page.js', 'lib/agent.js', 'lib/captions.js']) {
      const code = read(f);
      const bare = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      assert.ok(!/chrome\.storage|\btoken\b/.test(bare), `${f} must not see the token`);
    }
    for (const f of ['options.js', 'popup.js', 'lib/view.js']) {
      const code = read(f).replace(/\/\*[\s\S]*?\*\//g, '');
      assert.ok(!/chrome\.storage/.test(code), `${f} talks to the worker, not to storage`);
    }
    const bg = read('background.js');
    assert.match(bg, /setAccessLevel\(\{ accessLevel: 'TRUSTED_CONTEXTS' \}\)/);
    assert.match(bg, /remove\(\['secret'\]\)/, 'the old master secret is dropped on update');
    // The options page opens in a tab, so `sender.tab` must not be the gate (it locked the page out).
    assert.doesNotMatch(bg, /if \(sender\.tab/);
    assert.match(bg, /sender\.url\.indexOf\(OWN_PAGES\) !== 0/);
    const hub = read('lib/hub.js').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/[?&](secret|token)=/.test(hub), 'no credential in a URL');
    assert.doesNotMatch(read('options.html'), /local-secret|cat ~/, 'no terminal step on the options page');
  });

  test('proof check and connection code parsing (the same WebCrypto calls the service worker makes)', async () => {
    const nonce = 'n'.repeat(43);
    const good = expectedProof(FAKE_TOKEN, nonce);
    assert.equal(await RZHub.verifyProof(globalThis.crypto.subtle, FAKE_TOKEN, nonce, good), true);
    assert.equal(await RZHub.verifyProof(globalThis.crypto.subtle, FAKE_TOKEN, nonce + 'x', good), false, 'other nonce');
    assert.equal(await RZHub.verifyProof(globalThis.crypto.subtle, '0123abcd.' + 'R'.repeat(43), nonce, good), false, 'other token');
    assert.equal(await RZHub.verifyProof(globalThis.crypto.subtle, FAKE_TOKEN, nonce, '***'), false, 'garbage');
    assert.deepEqual(RZHub.parseCode(`rzx1:8787:${FAKE_TOKEN}`), { port: 8787, token: FAKE_TOKEN });
    assert.equal(RZHub.parseCode(`rzx1:0:${FAKE_TOKEN}`), null);
    assert.equal(RZHub.parseCode(`rzx1:8787:${FAKE_TOKEN}x`), null);
    assert.equal(RZHub.parseCode('cat ~/.resurrection/local-secret'), null);
  });

  test('the pinned key yields the extension id used in the default host config', async () => {
    const { createHash } = await import('node:crypto');
    const der = Buffer.from(manifest.key, 'base64');
    const id = createHash('sha256').update(der).digest('hex').slice(0, 32).replace(/[0-9a-f]/g, (c) => String.fromCharCode('a'.charCodeAt(0) + parseInt(c, 16)));
    const { DEFAULT_CONFIG } = await import('../src/host/core/config.js');
    assert.ok(DEFAULT_CONFIG.allowedOrigins.includes(`chrome-extension://${id}`), id);
    assert.ok('media' in DEFAULT_CONFIG.modules);
  });

  test('all scripts parse (ES2022 script)', () => {
    for (const f of jsFiles) {
      assert.doesNotThrow(() => parse(readFileSync(f, 'utf8'), { ecmaVersion: 2022, sourceType: 'script' }), relative(ext, f));
    }
  });

  test('only the service worker may open a WebSocket or name the loopback server; no eval, no remote scripts, no analytics', () => {
    for (const f of jsFiles) {
      const rel = relative(ext, f);
      const src = readFileSync(f, 'utf8');
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      assert.ok(!/\beval\s*\(|new Function\s*\(|importScripts\s*\(\s*['"]https?:/.test(code), `${rel}: dynamic code`);
      assert.ok(!/sendBeacon|google-analytics|gtag\(/.test(code), `${rel}: analytics`);
      const urls = code.match(/(?:https?|wss?):\/\/[^\s'"`)]+/g) ?? [];
      for (const u of urls) {
        const ok = /^(https:\/\/www\.youtube\.com|http:\/\/127\.0\.0\.1|ws:\/\/127\.0\.0\.1)/.test(u);
        assert.ok(ok, `${rel}: unexpected URL ${u}`);
      }
      if (rel !== 'background.js' && rel !== join('lib', 'hub.js')) {
        assert.ok(!/new\s+WebSocket|new\s+WS\b|127\.0\.0\.1|localhost/.test(code), `${rel}: must not reach the local server`);
      }
      if (rel === 'bridge.js' || rel === 'page.js' || rel === join('lib', 'agent.js') || rel === join('lib', 'captions.js')) {
        assert.ok(!/\bXMLHttpRequest\s*\(|sendMessage\s*\(/.test(code.replace(/win\.XMLHttpRequest/g, '')), `${rel}: no direct extension messaging/XHR`);
      }
    }
  });
});

// ------------------------------------------------------------------ fake YouTube page

class Emitter {
  private l: Record<string, Array<(e?: any) => void>> = {};
  addEventListener(n: string, f: (e?: any) => void) {
    (this.l[n] ??= []).push(f);
  }
  removeEventListener(n: string, f: (e?: any) => void) {
    this.l[n] = (this.l[n] ?? []).filter((x) => x !== f);
  }
  emit(n: string) {
    for (const f of this.l[n] ?? []) f({});
  }
}

class FakeVideo extends Emitter {
  paused = true;
  ended = false;
  currentTime = 0;
  duration = 600;
  playbackRate = 1;
  volume = 1;
  muted = false;
  seekable = { length: 1, end: () => 600 };
  play() {
    this.paused = false;
    this.emit('play');
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
    this.emit('pause');
  }
}

class FakeClock {
  t = 5_000_000;
  timers: Array<{ id: number; at: number; every?: number; fn: () => void }> = [];
  n = 1;
  setTimeout = (fn: () => void, ms: number) => {
    const id = this.n++;
    this.timers.push({ id, at: this.t + ms, fn });
    return id;
  };
  setInterval = (fn: () => void, ms: number) => {
    const id = this.n++;
    this.timers.push({ id, at: this.t + ms, every: ms, fn });
    return id;
  };
  clear = (id: number) => {
    this.timers = this.timers.filter((x) => x.id !== id);
  };
  now = () => this.t;
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at);
      const n = this.timers[0];
      if (!n || n.at > end) break;
      this.t = n.at;
      if (n.every) n.at += n.every;
      else this.timers.shift();
      n.fn();
      await flush();
    }
    this.t = end;
    await flush();
  }
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
};

const j3 = (events: unknown[]) => JSON.stringify({ events });
const MANUAL = j3([
  { tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: 'Hello there' }] },
  { tStartMs: 4000, dDurationMs: 2000, segs: [{ utf8: 'General Kenobi' }] },
]);
const DESC = 'Great talk\n0:00 Intro\n1:30 The problem\n4:00 The fix\n9:59 Wrap up';

function page(opts: { description?: string } = {}) {
  const clock = new FakeClock();
  const video = new FakeVideo();
  const player: any = {
    classList: { cls: new Set<string>(), contains(c: string) { return this.cls.has(c); } },
    vd: { video_id: 'dQw4w9WgXcQ', title: 'Never Gonna', author: 'Rick', isLive: false },
    captionsOn: false,
    toggles: 0,
    tracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&name=&fmt=srv3', languageCode: 'en' }] as any[],
    getVideoData() { return this.vd; },
    getPlayerResponse() {
      return { videoDetails: { shortDescription: opts.description ?? DESC }, captions: this.tracks ? { playerCaptionsTracklistRenderer: { captionTracks: this.tracks } } : undefined };
    },
    isSubtitlesOn() { return this.captionsOn; },
    toggleSubtitles() { this.toggles++; this.captionsOn = !this.captionsOn; },
    getOption() { return null; },
    querySelector: (sel: string) => (sel.includes('video') ? video : null),
  };
  const location = { href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', pathname: '/watch' };
  const fetched: string[] = [];
  const responses: Record<string, string | null> = {};
  const respond = (url: string) => {
    fetched.push(url);
    const key = Object.keys(responses).find((k) => url.includes(k));
    const body = key ? responses[key] : null;
    return Promise.resolve({ ok: body !== null, text: () => Promise.resolve(body ?? ''), clone() { return this; }, url });
  };
  class XHR extends Emitter {
    static proto: any;
    open(_m: string, url: string) { (this as any).openedWith = url; }
  }
  const win: any = {
    location,
    fetch: (u: string) => respond(String(u)),
    XMLHttpRequest: XHR,
    performance: { getEntriesByType: () => [] },
    addEventListener() {},
  };
  const doc: any = {
    documentElement: { lang: 'en' },
    title: 'Never Gonna - YouTube',
    getElementById: (id: string) => (id === 'movie_player' ? player : null),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const out: any[] = [];
  const agent = RZAgent.create({
    window: win,
    document: doc,
    captions: RZCaptions,
    fetch: win.fetch,
    emit: (m: any) => out.push(JSON.parse(JSON.stringify(m))),
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clear,
    setInterval: clock.setInterval,
    clearInterval: clock.clear,
  });
  const last = (type: string) => [...out].reverse().find((m) => m.type === type);
  const all = (type: string) => out.filter((m) => m.type === type);
  return { clock, video, player, win, doc, location, agent, out, fetched, responses, last, all };
}

const TT = 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&fmt=srv3&pot=TOKEN';

describe('page agent against a fake YouTube page', () => {
  test('identity, duration, transport state and chapters (from the description, once they are due)', async () => {
    const p = page();
    p.video.currentTime = 33.3;
    p.video.paused = false;
    p.video.volume = 0.5;
    p.agent.start();
    await flush();
    const meta = p.last('meta').meta;
    assert.equal(meta.videoId, 'dQw4w9WgXcQ');
    assert.equal(meta.title, 'Never Gonna');
    assert.equal(meta.channel, 'Rick');
    assert.equal(meta.duration, 600);
    assert.equal(meta.live, false);
    assert.deepEqual(meta.chapters, [], 'not yet: the DOM may still be loading');
    assert.equal(meta.can.loop, true);
    const tick = p.last('tick').s;
    assert.deepEqual({ pos: tick.pos, playing: tick.playing, volume: tick.volume, ad: tick.ad, rate: tick.rate }, { pos: 33.3, playing: true, volume: 0.5, ad: false, rate: 1 });
    await p.clock.advance(2000);
    const m2 = p.last('meta').meta;
    assert.equal(m2.chaptersFrom, 'description');
    assert.deepEqual(m2.chapters.map((c: any) => c.t), [0, 90, 240, 599]);
    assert.equal(m2.chapters[1].title, 'The problem');
  });

  test('chapter description rules (YouTube: start at 0:00, at least three, >= 10 s apart)', () => {
    const f = RZAgent.chaptersFromDescription;
    assert.equal(f('0:00 a\n0:30 b').length, 0, 'fewer than three');
    assert.equal(f('0:10 a\n0:30 b\n1:00 c').length, 0, 'must start at 0:00');
    assert.equal(f('0:00 a\n0:05 b\n1:00 c').length, 0, 'too close');
    assert.deepEqual(f('intro\n(0:00) One\n[1:00] Two - extra\n1:02:03 – Three').map((c) => [c.t, c.title]), [[0, 'One'], [60, 'Two - extra'], [3723, 'Three']]);
    assert.equal(RZAgent.parseTimeLabel('12:34'), 754);
    assert.equal(RZAgent.parseTimeLabel('nope'), null);
  });

  test('captions: the player asks for its track → re-fetched as json3 → normalised lines, path "intercept"', async () => {
    const p = page();
    p.responses['fmt=json3'] = MANUAL;
    p.agent.start();
    await flush();
    assert.equal(p.last('captions').c.state, 'loading');
    p.win.fetch(TT); // the player's own request, through the hooked fetch
    await p.clock.advance(100);
    assert.ok(p.fetched.some((u) => u.includes('fmt=json3') && u.includes('pot=TOKEN')), 'refetched with the same token as json3');
    const c = p.last('captions');
    assert.equal(c.c.state, 'ok');
    assert.equal(c.c.path, 'intercept');
    assert.equal(c.c.lang, 'en');
    assert.deepEqual(c.lines, [[1, 3, 'Hello there'], [4, 6, 'General Kenobi']]);
    // the same track asked for again is not fetched twice
    const n = p.fetched.length;
    p.win.fetch(TT);
    await p.clock.advance(100);
    assert.equal(p.fetched.length, n + 1 - 0, 'only the page’s own request');
    // and the direct fallback never fires once captions arrived
    await p.clock.advance(5000);
    assert.ok(!p.fetched.some((u) => u.includes('fmt=json3') && !u.includes('pot=')));
  });

  test('captions: auto-generated rolling cues are normalised into sentences', async () => {
    const p = page();
    const w = (s: string, o: number) => ({ utf8: s, tOffsetMs: o });
    p.responses['fmt=json3'] = j3([
      { tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'hello' }, w(' my', 400), w(' friends', 800)] },
      { tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: 'hello' }, w(' my', 400), w(' friends', 800), w(' welcome', 1300)] },
      { tStartMs: 6000, dDurationMs: 3000, segs: [{ utf8: 'second' }, w(' part', 500)] },
    ]);
    p.agent.start();
    await flush();
    p.win.fetch(TT + '&kind=asr&lang=en');
    await p.clock.advance(100);
    const c = p.last('captions');
    assert.equal(c.c.auto, true);
    assert.deepEqual(c.lines.map((l: any) => l[2]), ['hello my friends welcome', 'second part']);
  });

  test('captions: when the re-fetch is empty the player’s own response body is used ("intercept-body")', async () => {
    const p = page();
    p.responses['fmt=json3'] = null; // gated
    p.win.fetch = (u: string) => {
      p.fetched.push(String(u));
      const isOwn = String(u).includes('fmt=json3');
      return Promise.resolve({ ok: !isOwn, text: () => Promise.resolve(isOwn ? '' : '<timedtext><body><p t="1000" d="2000">From the body</p></body></timedtext>'), clone() { return this; } });
    };
    // re-install hooks on the replaced fetch: build a new agent around it
    const agent = RZAgent.create({ window: p.win, document: p.doc, captions: RZCaptions, fetch: p.win.fetch, emit: (m: any) => p.out.push(JSON.parse(JSON.stringify(m))), now: p.clock.now, setTimeout: p.clock.setTimeout, clearTimeout: p.clock.clear, setInterval: p.clock.setInterval, clearInterval: p.clock.clear });
    agent.start();
    await flush();
    p.win.fetch(TT);
    await p.clock.advance(300);
    const c = p.last('captions');
    assert.equal(c.c.state, 'ok');
    assert.equal(c.c.path, 'intercept-body');
    assert.deepEqual(c.lines, [[1, 3, 'From the body']]);
  });

  test('captions: nothing intercepted → direct track URL → else "off" (tracks exist) / "none" (no tracks)', async () => {
    const direct = page();
    direct.responses['name=&fmt=json3'] = MANUAL;
    direct.agent.start();
    await flush();
    await direct.clock.advance(2600);
    assert.equal(direct.last('captions').c.state, 'ok');
    assert.equal(direct.last('captions').c.path, 'direct');

    const gated = page(); // direct URL returns nothing (token-gated)
    gated.agent.start();
    await flush();
    await gated.clock.advance(2600);
    assert.equal(gated.last('captions').c.state, 'off');
    // the user turns captions on in the player → the player's request arrives → it works
    gated.responses['pot=TOKEN'] = MANUAL;
    gated.win.fetch(TT);
    await gated.clock.advance(200);
    assert.equal(gated.last('captions').c.state, 'ok');
    assert.equal(gated.last('captions').c.path, 'intercept');

    const none = page();
    none.player.tracks = undefined;
    none.agent.start();
    await flush();
    await none.clock.advance(2600);
    assert.equal(none.last('captions').c.state, 'none');
    assert.equal(none.fetched.length, 0);
  });

  test('ads: reported, nothing is sought or looped, captions requests during an ad are ignored', async () => {
    const p = page();
    p.responses['fmt=json3'] = MANUAL;
    p.video.currentTime = 50;
    p.agent.start();
    await flush();
    p.player.classList.cls.add('ad-showing');
    p.video.currentTime = 3; // the ad's own clock
    p.video.duration = 15;
    await p.clock.advance(1000);
    const t = p.last('tick').s;
    assert.equal(t.ad, true);
    assert.equal(t.pos, 50, 'content position is held, not the ad’s');
    assert.equal(p.last('meta').meta.duration, 600, 'content duration is held');
    assert.deepEqual(await p.agent.handle('seek', { to: 100 }), { ok: false, error: 'ad' });
    assert.deepEqual(await p.agent.handle('loop', { a: 1, b: 3 }), { ok: false, error: 'ad' });
    assert.equal(p.video.currentTime, 3);
    p.win.fetch(TT);
    await p.clock.advance(300);
    assert.equal(p.fetched.filter((u) => u.includes('fmt=json3')).length, 0, 'no caption work during an ad');
    assert.equal((await p.agent.handle('pause', {})).ok, true, 'pause is still allowed');
    p.player.classList.cls.delete('ad-showing');
    p.video.currentTime = 50;
    p.video.duration = 600;
    await p.clock.advance(1000);
    assert.equal(p.last('tick').s.ad, false);
  });

  test('single-page navigation: old state is dropped, captions are re-captured, stale results are discarded', async () => {
    const p = page();
    p.responses['fmt=json3'] = MANUAL;
    p.agent.start();
    await flush();
    p.win.fetch(TT);
    await p.clock.advance(200);
    assert.equal(p.last('captions').c.state, 'ok');
    const old = p.out.length;
    // navigate: URL moves first (mid-navigation), then the player's data follows
    p.location.href = 'https://www.youtube.com/watch?v=NEWVIDEO001';
    await p.clock.advance(1000);
    assert.equal(p.all('meta').filter((m, i) => p.out.indexOf(m) >= old).length, 0, 'inconsistent state emits nothing');
    p.player.vd = { video_id: 'NEWVIDEO001', title: 'Second video', author: 'Someone', isLive: false };
    p.player.tracks = undefined;
    await p.clock.advance(1000);
    const meta = p.last('meta').meta;
    assert.equal(meta.videoId, 'NEWVIDEO001');
    assert.equal(meta.title, 'Second video');
    assert.equal(p.last('captions').c.state, 'loading');
    assert.equal(p.last('captions').lines, undefined);
    await p.clock.advance(2600);
    assert.equal(p.last('captions').c.state, 'none');
    // a late response for the first video must not land on the second
    p.win.fetch('https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&pot=OLD');
    await p.clock.advance(300);
    assert.equal(p.last('captions').c.state, 'none');
    // a request for the new video that arrived before we noticed the navigation is picked up
    const q = page();
    q.responses['fmt=json3'] = MANUAL;
    q.agent.start();
    await flush();
    q.win.fetch('https://www.youtube.com/api/timedtext?v=EARLYVID001&lang=en&pot=E');
    q.location.href = 'https://www.youtube.com/watch?v=EARLYVID001';
    q.player.vd = { video_id: 'EARLYVID001', title: 'Early', author: 'X', isLive: false };
    await q.clock.advance(1100);
    await q.clock.advance(300);
    assert.equal(q.last('captions').c.state, 'ok');
  });

  test('leaving the video page emits gone', async () => {
    const p = page();
    p.agent.start();
    await flush();
    p.doc.getElementById = () => null;
    await p.clock.advance(1000);
    assert.equal(p.last('gone').type, 'gone');
  });

  test('commands use the <video> element, clamp, and never throw', async () => {
    const p = page();
    p.agent.start();
    await flush();
    assert.deepEqual(await p.agent.handle('play', {}), { ok: true });
    assert.equal(p.video.paused, false);
    await p.agent.handle('seek', { to: 9999 });
    assert.equal(p.video.currentTime, 599.75);
    await p.agent.handle('seek', { to: -4 });
    assert.equal(p.video.currentTime, 0);
    await p.agent.handle('rate', { value: 5 });
    assert.equal(p.video.playbackRate, 2);
    p.video.muted = true;
    await p.agent.handle('volume', { value: 0.3 });
    assert.equal(p.video.volume, 0.3);
    assert.equal(p.video.muted, false, 'raising the volume unmutes');
    await p.agent.handle('mute', { on: true });
    assert.equal(p.video.muted, true);
    await p.agent.handle('captions', { on: true });
    assert.equal(p.player.toggles, 1);
    await p.agent.handle('captions', { on: true });
    assert.equal(p.player.toggles, 1, 'already on');
    assert.equal((await p.agent.handle('seek', { to: 'x' })).ok, false);
    assert.equal((await p.agent.handle('nonsense', {})).error, 'unknown-command');
    assert.equal((await p.agent.handle('next', {})).error, 'unsupported', 'no next button or method on this fake');
    p.video.play = () => { throw new Error('boom'); };
    assert.equal((await p.agent.handle('play', {})).ok, false);
    p.player.getVideoData = () => { throw new Error('player changed'); };
    await p.clock.advance(2000); // polling survives a throwing player API
  });

  /**
   * YouTube's player keeps its own volume and mute flag and writes them back onto the <video> whenever it
   * re-applies its state (on youtube.com: an ad starting, a volume key on the Mac...). A change made only
   * on the element is not adopted. `reapply()` is that moment; `norm` is loudness normalisation.
   */
  function withYouTubeVolume(p: ReturnType<typeof page>, start: { volume: number; muted: boolean }, norm = 1) {
    const yt = { ...start, calls: [] as string[] };
    const reapply = () => {
      p.video.volume = (yt.volume / 100) * norm;
      p.video.muted = yt.muted;
      p.video.emit('volumechange');
    };
    Object.assign(p.player, {
      getVolume: () => yt.volume,
      isMuted: () => yt.muted,
      setVolume: (v: number) => { yt.calls.push('setVolume ' + v); yt.volume = Math.min(Math.max(Math.round(v), 0), 100); reapply(); },
      mute: () => { yt.calls.push('mute'); yt.muted = true; reapply(); },
      unMute: () => { yt.calls.push('unMute'); yt.muted = false; reapply(); },
    });
    reapply();
    return { yt, reapply };
  }

  test('volume and mute go through YouTube\'s player, so its next re-apply keeps them (sound dropped to 0 / muted)', async () => {
    const p = page();
    // YouTube itself is muted (M on the Mac, or a muted autoplay): the case that kept going silent.
    const { yt, reapply } = withYouTubeVolume(p, { volume: 100, muted: true });
    p.agent.start();
    await flush();
    assert.deepEqual(await p.agent.handle('volume', { value: 0.5 }), { ok: true });
    assert.deepEqual(yt.calls, ['unMute', 'setVolume 50']);
    reapply(); // the Mac user touches the player / an ad starts
    assert.equal(p.video.volume, 0.5, 'still 50 % after YouTube re-applies its state');
    assert.equal(p.video.muted, false, 'not muted again');
    await p.clock.advance(1000);
    assert.deepEqual([p.last('tick').s.volume, p.last('tick').s.muted], [0.5, false]);

    await p.agent.handle('mute', { on: true });
    reapply();
    assert.equal(p.video.muted, true);
    await p.agent.handle('mute', { on: false });
    reapply();
    assert.equal(p.video.muted, false);
    await p.agent.handle('volume', { value: 0 });
    assert.equal(yt.volume, 0, 'zero is volume 0, not mute (as before)');
    assert.equal(yt.muted, false);
    await p.agent.handle('volume', { value: 0.73 });
    reapply();
    assert.equal(yt.volume, 73);
    assert.equal(p.video.volume, 0.73);
  });

  test('the old path, for the record: writing only the <video> is undone by YouTube\'s re-apply', async () => {
    const p = page();
    const { reapply } = withYouTubeVolume(p, { volume: 100, muted: true });
    p.video.volume = 0.5; // what 0.3.0 did
    p.video.muted = false;
    reapply();
    assert.equal(p.video.muted, true, 'back to muted: the bug the fake reproduces');
  });

  test('the tablet sees the player\'s volume (its bar), not the element scaled by loudness normalisation', async () => {
    const p = page();
    withYouTubeVolume(p, { volume: 80, muted: false }, 0.5625);
    p.agent.start();
    await flush();
    assert.equal(p.video.volume, 0.45);
    assert.deepEqual([p.last('tick').s.volume, p.last('tick').s.muted], [0.8, false]);
  });

  test('falls back to the <video> when the player API throws or does not take the value', async () => {
    const p = page();
    const { yt } = withYouTubeVolume(p, { volume: 100, muted: false });
    p.player.setVolume = () => { throw new Error('player changed'); };
    p.agent.start();
    await flush();
    assert.deepEqual(await p.agent.handle('volume', { value: 0.3 }), { ok: true });
    assert.equal(p.video.volume, 0.3);
    p.player.mute = () => {}; // ignored
    await p.agent.handle('mute', { on: true });
    assert.equal(p.video.muted, true);
    assert.equal(yt.muted, false);
    p.player.getVolume = () => { throw new Error('gone'); };
    p.video.volume = 0.6;
    p.video.emit('volumechange');
    await p.clock.advance(1000);
    assert.equal(p.last('tick').s.volume, 0.6, 'state falls back to the element too');
  });

  /** Web Storage as youtube.com has it: a string map. */
  function fakeStorage(init: Record<string, string> = {}) {
    const m = new Map(Object.entries(init));
    return { getItem: (k: string) => (m.has(k) ? m.get(k)! : null), setItem: (k: string, v: string) => void m.set(k, String(v)), map: m };
  }
  const saved = (store: ReturnType<typeof fakeStorage>) => {
    const t = store.getItem('yt-player-volume');
    return t === null ? null : JSON.parse(JSON.parse(t).data);
  };
  /** What YouTube's own controls leave behind (seen on youtube.com: M on the Mac). */
  const MUTED_RECORD = JSON.stringify({ data: JSON.stringify({ volume: 100, muted: true }), expiration: 1, creation: 0 });

  test('Shorts after a long video: the new Shorts player starts from YouTube\'s saved record, which tablet commands now keep current', async () => {
    const p = page();
    const ls = fakeStorage({ 'yt-player-volume': MUTED_RECORD });
    const ss = fakeStorage({ 'yt-player-volume': MUTED_RECORD });
    p.win.localStorage = ls;
    p.win.sessionStorage = ss;
    // The watch player was muted from YouTube's own controls earlier, which also saved {muted: true}.
    const { yt } = withYouTubeVolume(p, { volume: 100, muted: true });
    p.agent.start();
    await flush();
    await p.clock.advance(3000);
    assert.deepEqual(saved(ls), { volume: 100, muted: true }, 'polling never writes the record');

    await p.agent.handle('mute', { on: false });
    await p.agent.handle('volume', { value: 0.4 });
    assert.deepEqual([yt.volume, yt.muted], [40, false]);
    assert.deepEqual(saved(ls), { volume: 40, muted: false }, 'saved the way YouTube saves it');
    assert.deepEqual(saved(ss), { volume: 40, muted: false });
    const rec = JSON.parse(ls.getItem('yt-player-volume')!);
    assert.equal(rec.creation, p.clock.now());
    assert.equal(rec.expiration, p.clock.now() + 30 * 24 * 3600 * 1000, 'the 30-day expiry YouTube uses');
    assert.equal(JSON.parse(ss.getItem('yt-player-volume')!).expiration, undefined, 'the session copy has none, as YouTube writes it');

    // In-page navigation to /shorts/: YouTube builds a separate Shorts player from the saved record
    // (sessionStorage first, then localStorage); the watch player stays behind in the DOM.
    const rec2 = saved(ss) ?? saved(ls) ?? { volume: 100, muted: false };
    const sv = new FakeVideo();
    const sh = { volume: rec2.volume as number, muted: rec2.muted as boolean };
    const shortsPlayer: any = {
      ...p.player,
      vd: { video_id: 'SHORTVID001', title: 'A Short', author: 'S', isLive: false },
      querySelector: (sel: string) => (sel.includes('video') ? sv : null),
      getVolume: () => sh.volume,
      isMuted: () => sh.muted,
      setVolume: (v: number) => { sh.volume = v; sv.volume = v / 100; },
      mute: () => { sh.muted = true; sv.muted = true; },
      unMute: () => { sh.muted = false; sv.muted = false; },
    };
    sv.volume = sh.volume / 100;
    sv.muted = sh.muted;
    sv.paused = false;
    p.location.href = 'https://www.youtube.com/shorts/SHORTVID001';
    p.location.pathname = '/shorts/SHORTVID001';
    p.doc.querySelector = (sel: string) => (sel === '#shorts-player' ? shortsPlayer : null);
    await p.clock.advance(1000);
    assert.equal(p.last('meta').meta.videoId, 'SHORTVID001');
    assert.deepEqual([p.last('tick').s.volume, p.last('tick').s.muted], [0.4, false], 'the Short plays at the tablet\'s 40 %, not muted; the tablet shows the same');

    // The user mutes the Short on purpose from the tablet: that is saved too, and nothing undoes it.
    await p.agent.handle('mute', { on: true });
    assert.equal(sh.muted, true);
    assert.deepEqual(saved(ls), { volume: 40, muted: true });
    await p.clock.advance(5000);
    assert.equal(sh.muted, true);
    assert.equal(p.last('tick').s.muted, true);
  });

  test('the saved record: before 0.3.3 an unmute from the tablet left it muted (the bug); an unknown shape is left alone; no API, no write', async () => {
    // The bug, for the record: the player API alone does not touch the record.
    {
      const p = page();
      const ls = fakeStorage({ 'yt-player-volume': MUTED_RECORD });
      withYouTubeVolume(p, { volume: 100, muted: true });
      p.player.unMute(); // what 0.3.1-0.3.2 did, and nothing more
      assert.deepEqual(saved(ls), { volume: 100, muted: true }, 'the next player would start muted');
    }
    // A record YouTube has since reshaped is not overwritten with our guess.
    {
      const p = page();
      const odd = JSON.stringify({ data: JSON.stringify({ level: 0.7 }), creation: 0 });
      const ls = fakeStorage({ 'yt-player-volume': odd });
      const ss = fakeStorage();
      p.win.localStorage = ls;
      p.win.sessionStorage = ss;
      withYouTubeVolume(p, { volume: 100, muted: true });
      p.agent.start();
      await flush();
      assert.deepEqual(await p.agent.handle('mute', { on: false }), { ok: true });
      assert.equal(ls.getItem('yt-player-volume'), odd);
      assert.deepEqual(saved(ss), { volume: 100, muted: false }, 'an empty slot is written');
    }
    // Storage that throws (blocked site data) does not fail the command.
    {
      const p = page();
      p.win.localStorage = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
      Object.defineProperty(p.win, 'sessionStorage', { get() { throw new Error('denied'); } });
      withYouTubeVolume(p, { volume: 100, muted: false });
      p.agent.start();
      await flush();
      assert.deepEqual(await p.agent.handle('volume', { value: 0.2 }), { ok: true });
    }
    // Without the player API the element is used and the record is not touched.
    {
      const p = page();
      const ls = fakeStorage({ 'yt-player-volume': MUTED_RECORD });
      p.win.localStorage = ls;
      p.agent.start();
      await flush();
      await p.agent.handle('mute', { on: false });
      await p.agent.handle('volume', { value: 0.5 });
      assert.equal(p.video.volume, 0.5);
      assert.deepEqual(saved(ls), { volume: 100, muted: true });
    }
  });

  test('Shorts: the Shorts player wins on a /shorts/ page, next = down and prev = up (button, else arrow key)', async () => {
    const p = page();
    const shortsPlayer: any = { ...p.player, vd: { video_id: 'SHORTVID001', title: 'A Short', author: 'S', isLive: false } };
    const clicks: string[] = [];
    const btn = (name: string, disabled = false) => ({ disabled, click: () => clicks.push(name) });
    let buttons: Record<string, any> = { '#navigation-button-down button': btn('down'), '#navigation-button-up button': btn('up', true) };
    const keys: string[] = [];
    p.location.href = 'https://www.youtube.com/shorts/SHORTVID001';
    p.location.pathname = '/shorts/SHORTVID001';
    p.doc.body = { dispatchEvent: (e: any) => keys.push(e.key + ':' + e.keyCode) };
    p.doc.querySelector = (sel: string) => (sel === '#shorts-player' ? shortsPlayer : buttons[sel] || null);
    p.win.KeyboardEvent = class { type: string; key: string; keyCode: number; constructor(type: string, init: any) { this.type = type; this.key = init.key; this.keyCode = init.keyCode; } };
    p.agent.start();
    await flush();
    const meta = p.last('meta').meta;
    assert.equal(meta.videoId, 'SHORTVID001', 'the watch player left in the DOM is ignored');
    assert.equal(meta.can.next, true);
    assert.equal(meta.can.prev, true);
    assert.deepEqual(await p.agent.handle('next', {}), { ok: true });
    assert.deepEqual(clicks, ['down']);
    assert.deepEqual(await p.agent.handle('prev', {}), { ok: true });
    assert.deepEqual(clicks, ['down'], 'a disabled arrow is not clicked');
    assert.deepEqual(keys, [], 'and no key is sent when the button exists');
    buttons = {};
    await p.agent.handle('next', {});
    await p.agent.handle('prev', {});
    assert.deepEqual(keys, ['ArrowDown:40', 'ArrowUp:38']);
  });

  test('loop: the page jumps back at the end of the interval and gives up when the user seeks away', async () => {
    const p = page();
    p.agent.start();
    await flush();
    p.video.paused = false;
    assert.equal((await p.agent.handle('loop', { a: 10, b: 13 })).ok, true);
    p.video.currentTime = 12.9;
    await p.clock.advance(60);
    assert.equal(p.video.currentTime, 12.9);
    p.video.currentTime = 13.0;
    await p.clock.advance(60);
    assert.equal(p.video.currentTime, 10);
    assert.equal(p.last('tick').s.loop, true);
    p.video.currentTime = 200; // user seeked away on the Mac
    await p.clock.advance(200);
    assert.equal(p.video.currentTime, 200);
    assert.equal(p.last('tick').s.loop, false);
    assert.equal((await p.agent.handle('loop', { a: 5, b: 4 })).ok, false);
    await p.agent.handle('loop', { a: 10, b: 13 });
    await p.agent.handle('loop', { clear: true });
    p.video.currentTime = 13.1;
    await p.clock.advance(100);
    assert.equal(p.video.currentTime, 13.1);
  });

  test('video events produce prompt ticks; a paused tab stays quiet', async () => {
    const p = page();
    p.agent.start();
    await flush();
    const n0 = p.all('tick').length;
    await p.clock.advance(3000);
    assert.equal(p.all('tick').length, n0, 'paused and unchanged: no chatter');
    p.video.paused = false;
    p.video.emit('play');
    await p.clock.advance(100);
    assert.equal(p.last('tick').s.playing, true);
    const n1 = p.all('tick').length;
    await p.clock.advance(3000);
    assert.ok(p.all('tick').length >= n1 + 2, 'playing: one tick a second keeps the tablet honest');
  });

  test('stop takes the agent out of the page: no timers, no listeners, wrappers pass through, nothing emitted, commands refused', async () => {
    const p = page();
    const listeners = new Map<string, number>();
    p.win.addEventListener = (n: string) => listeners.set(n, (listeners.get(n) ?? 0) + 1);
    p.win.removeEventListener = (n: string) => listeners.set(n, (listeners.get(n) ?? 0) - 1);
    let observers = 0;
    p.win.PerformanceObserver = class {
      constructor(_f: unknown) {}
      observe() { observers++; }
      disconnect() { observers--; }
    };
    const origXhrOpen = p.win.XMLHttpRequest.prototype.open;
    p.responses['fmt=json3'] = MANUAL;
    p.agent.start();
    await flush();
    assert.ok(p.last('meta'), 'running');
    assert.equal(listeners.get('yt-navigate-finish'), 1);
    assert.equal(observers, 1);
    p.agent.handle('loop', { a: 1, b: 3 });
    const timersBefore = p.clock.timers.length;
    assert.ok(timersBefore >= 2, 'poll and loop timers');
    p.agent.stop();
    assert.equal(p.agent.stopped(), true);
    assert.equal(p.clock.timers.filter((x) => x.every).length, 0, 'poll and loop intervals cleared');
    for (const n of ['yt-navigate-start', 'yt-navigate-finish', 'yt-page-data-updated', 'popstate']) assert.equal(listeners.get(n), 0, n);
    assert.equal(observers, 0);
    // the wrappers stay (the page may have wrapped them again) but do nothing of ours
    const n = p.out.length;
    const fetchedBefore = p.fetched.length;
    await p.win.fetch(TT);
    assert.equal(p.fetched.length, fetchedBefore + 1, 'the page’s own request still goes out, once');
    assert.notEqual(p.win.XMLHttpRequest.prototype.open, origXhrOpen);
    const x = new p.win.XMLHttpRequest();
    x.open('GET', TT);
    assert.equal(x.openedWith, TT);
    p.video.currentTime = 3;
    await p.clock.advance(5000);
    p.agent.poll();
    p.agent.resync();
    assert.equal(p.out.length, n, 'nothing emitted after stop');
    assert.equal(p.video.currentTime, 3, 'the loop no longer seeks');
    assert.deepEqual(await p.agent.handle('pause', {}), { ok: false, error: 'stopped' });
    assert.equal(p.video.paused, true);
    p.agent.start();
    await flush();
    assert.equal(p.out.length, n, 'a stopped agent does not start again');
  });

  test('resync repeats everything the relay may have lost', async () => {
    const p = page();
    p.responses['fmt=json3'] = MANUAL;
    p.agent.start();
    await flush();
    p.win.fetch(TT);
    await p.clock.advance(200);
    const before = p.out.length;
    p.agent.resync();
    await flush();
    const types = p.out.slice(before).map((m) => m.type);
    assert.ok(types.includes('meta') && types.includes('tick') && types.includes('captions'));
    assert.ok(p.out.slice(before).find((m) => m.type === 'captions').lines, 'lines are sent again');
  });
});

// ------------------------------------------------------------------ relay hub

class FakePort {
  sent: any[] = [];
  listeners: Array<(m: any) => void> = [];
  disc: Array<() => void> = [];
  name = 'rz-tab';
  constructor(public sender: any) {}
  onMessage = { addListener: (f: (m: any) => void) => this.listeners.push(f) };
  onDisconnect = { addListener: (f: () => void) => this.disc.push(f) };
  postMessage(m: any) {
    this.sent.push(m);
  }
  disconnect() {
    this.disc.forEach((f) => f());
  }
  fromPage(m: any) {
    this.listeners.forEach((f) => f(m));
  }
}
const ytPort = (tabId: number) => new FakePort({ tab: { id: tabId, url: 'https://www.youtube.com/watch?v=x' }, url: 'https://www.youtube.com/watch?v=x' });

describe('relay hub', () => {
  let t: TestServer;
  let tablet: WsClient;
  const hubs: any[] = [];
  before(async () => {
    t = await startServer({ modules: [media] });
    const { cookie } = await pair(t);
    tablet = new WsClient(`ws://127.0.0.1:${t.port}/ws`, { cookie });
    await tablet.waitFor((m) => m.t === 'state');
  });
  after(async () => {
    hubs.forEach((h) => h.close());
    tablet.close();
    await t.close();
  });

  const saved: any[] = [];
  const mkHub = () => {
    const hub = RZHub.create({ ...realDeps(), save: (v: any) => saved.push(v) });
    hubs.push(hub);
    return hub;
  };
  let token = '';
  before(() => {
    token = t.server.mintMediaToken('hub test').token;
  });
  const until = async (fn: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fn()) return;
      await sleep(15);
    }
    throw new Error('timeout');
  };
  const slice = (n: string) => t.server.store.get(n) as any;
  const act = async (name: string, args: unknown) => {
    const id = 'x' + Math.random();
    tablet.send({ t: 'act', id, module: 'media', name, args });
    return (await tablet.waitFor((m) => m.t === 'ack' && m.id === id)).result;
  };

  test('unconfigured → proves the server, sends the token in-band → relays state, routes commands to the right tab, reports results', async () => {
    const hub = mkHub();
    hub.configure({ port: t.port, token: '', enabled: true });
    assert.equal(hub.status().state, 'unconfigured');
    hub.configure({ port: t.port, token, enabled: true });
    await until(() => hub.status().state === 'connected');
    assert.equal(hub.status().tokenId, token.slice(0, 8));
    assert.ok(!JSON.stringify(hub.status()).includes(token.slice(9)), 'status never carries the token');
    await until(() => slice('media') && slice('media').connected === true);

    const port = ytPort(5);
    hub.onPort(port);
    port.fromPage({ type: 'meta', meta: { videoId: 'hubvideo001', url: 'https://www.youtube.com/watch?v=hubvideo001', title: 'Via hub', channel: 'C', duration: 300, live: false, chapters: [], chaptersFrom: null, can: { loop: true } } });
    port.fromPage({ type: 'captions', c: { state: 'ok', path: 'intercept', lang: 'en', auto: false, translated: false, on: true }, lines: [[0, 2, 'one'], [2, 4, 'two']] });
    port.fromPage({ type: 'tick', s: { pos: 7, playing: true, rate: 1, volume: 1, muted: false, ad: false, ended: false } });
    await until(() => slice('media').tab && slice('media').tab.title === 'Via hub' && slice('media').tab.caption.total === 2);
    assert.equal(hub.status().tabs[0].title, 'Via hub');

    // command: tablet → host → hub → port (page) → result back
    const pending = act('seek', { to: 99 });
    await until(() => port.sent.length > 0);
    assert.equal(port.sent[0].type, 'cmd');
    assert.equal(port.sent[0].cmd, 'seek');
    assert.deepEqual(port.sent[0].args, { to: 99 });
    port.fromPage({ type: 'result', id: port.sent[0].id, ok: true });
    assert.equal((await pending).ok, true);

    // unknown commands and messages are refused / ignored
    port.fromPage({ type: 'bogus', x: 1 });
    port.fromPage(null);

    // an error from the page comes back as the reason
    const bad = act('seek', { to: 5 });
    await until(() => port.sent.length > 1);
    port.fromPage({ type: 'result', id: port.sent[1].id, ok: false, error: 'ad' });
    assert.equal((await bad).reason, 'ad');

    // content script refuses foreign pages
    const evil = new FakePort({ tab: { id: 6, url: 'https://evil.example/' }, url: 'https://evil.example/' });
    hub.onPort(evil);
    evil.fromPage({ type: 'meta', meta: { title: 'Evil', videoId: 'evilvideo01' } });
    await sleep(80);
    assert.equal(hub.status().tabs.length, 1);

    // closing the page's port removes the tab on the host
    port.disconnect();
    await until(() => slice('media').tab === null);
    assert.equal(hub.status().tabs.length, 0);
    hub.close();
    await until(() => slice('media').connected === false);
  });

  test('a refused token ends up "unauthorized" and is not retried on its own', async () => {
    const hub = mkHub();
    const unknown = 'abcdef01.' + 'A'.repeat(43);
    hub.configure({ port: t.port, token: unknown, enabled: true });
    await until(() => hub.status().state === 'unauthorized');
    assert.match(hub.status().error, /다시 연결/);
    hub.ensure(); // the keep-alive alarm
    await sleep(100);
    assert.equal(hub.status().state, 'unauthorized');
    // a revoked token: the open connection is cut with 4403 and the state says so
    const own = t.server.mintMediaToken('revoked').token;
    hub.configure({ port: t.port, token: own, enabled: true });
    await until(() => hub.status().state === 'connected');
    t.server.revokeMediaTokens(own.slice(0, 8));
    await until(() => hub.status().state === 'unauthorized');
    assert.match(hub.status().error, /해제/);
    hub.close();
  });

  test('a stranger on the port cannot prove itself and never receives the token', async () => {
    const { WebSocketServer } = await import('ws');
    const got: any[] = [];
    const fake = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((r) => fake.once('listening', r));
    fake.on('connection', (ws) => {
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString());
        got.push(m);
        if (m.t === 'auth') ws.send(JSON.stringify({ t: 'proof', v: 1, proof: 'A'.repeat(43) }));
        else ws.send(JSON.stringify({ t: 'ready', v: 1 }));
      });
    });
    const hub = mkHub();
    hub.configure({ port: (fake.address() as any).port, token, enabled: true });
    await until(() => hub.status().state === 'impostor');
    assert.match(hub.status().error, /연결 정보는 보내지 않았습니다/);
    assert.deepEqual(got.map((m) => m.t), ['auth']);
    assert.equal(got[0].id, token.slice(0, 8));
    assert.ok(!JSON.stringify(got).includes(token.slice(9)), 'the secret part never left the hub');
    hub.close();
    fake.close();
  });

  test('link request: four-digit code, "허용" on the console page, token saved and used', async () => {
    const consoleCookie = await consoleSession(t);
    const hub = mkHub();
    saved.length = 0;
    hub.configure({ port: t.port, token: '', enabled: true });
    hub.requestLink(t.port);
    await until(() => hub.status().link.state === 'pending');
    const code = hub.status().link.code;
    assert.match(code, /^\d{4}$/);
    const st = (await http(t.port, 'GET', '/console/api/state', { headers: { cookie: consoleCookie, 'x-resurrection-console': '1' } })).json();
    const req = st.ext.requests.find((r: any) => r.code === code);
    assert.ok(req, 'the console page lists the request with the same code');
    const ok = await http(t.port, 'POST', `/console/api/ext/requests/${req.ref}/approve`, { headers: { cookie: consoleCookie, 'x-resurrection-console': '1' } });
    assert.equal(ok.status, 200);
    await until(() => hub.status().state === 'connected', 5000);
    assert.equal(hub.status().link.state, 'approved');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].port, t.port);
    assert.match(saved[0].token, /^[0-9a-f]{8}\.[A-Za-z0-9_-]{43}$/);
    hub.close();
  });

  test('link request against a closed port or a denied request says why', async () => {
    const hub = mkHub();
    hub.requestLink(1);
    await until(() => hub.status().link.state === 'error');
    assert.match(hub.status().link.error, /맥의 Resurrection에 닿지 않습니다/);
    hub.requestLink(0);
    assert.match(hub.status().link.error, /주소 끝 숫자/);
    const consoleCookie = await consoleSession(t);
    hub.requestLink(t.port);
    await until(() => hub.status().link.state === 'pending');
    const st = (await http(t.port, 'GET', '/console/api/state', { headers: { cookie: consoleCookie, 'x-resurrection-console': '1' } })).json();
    const req = st.ext.requests.find((r: any) => r.code === hub.status().link.code);
    await http(t.port, 'POST', `/console/api/ext/requests/${req.ref}/deny`, { headers: { cookie: consoleCookie, 'x-resurrection-console': '1' } });
    await until(() => hub.status().link.state === 'gone', 5000);
    assert.match(hub.status().link.error, /거절/);
    hub.close();
  });

  test('connection code copied from the console page connects', async () => {
    const consoleCookie = await consoleSession(t);
    const r = (await http(t.port, 'POST', '/console/api/ext/code', { headers: { cookie: consoleCookie, 'x-resurrection-console': '1' } })).json();
    assert.match(r.connectionCode, new RegExp(`^rzx1:${t.port}:[0-9a-f]{8}\\.[A-Za-z0-9_-]{43}$`));
    const hub = mkHub();
    assert.equal(hub.applyCode('garbage').ok, false);
    assert.equal(hub.applyCode('  ' + r.connectionCode + '\n').ok, true, 'whitespace from copy/paste is tolerated');
    await until(() => hub.status().state === 'connected');
    hub.close();
  });

  test('replays its tabs after a reconnect', async () => {
    const hub = mkHub();
    hub.configure({ port: t.port, token, enabled: true });
    await until(() => hub.status().state === 'connected');
    const port = ytPort(8);
    hub.onPort(port);
    port.fromPage({ type: 'meta', meta: { videoId: 'replay00001', url: 'https://www.youtube.com/watch?v=replay00001', title: 'Replay me', channel: '', duration: 60, can: {} } });
    port.fromPage({ type: 'tick', s: { pos: 1, playing: false, rate: 1, volume: 1, muted: false, ad: false, ended: false } });
    await until(() => slice('media').tab && slice('media').tab.title === 'Replay me');
    // the connection is re-made (what a settings change or a service-worker restart does): tabs are replayed
    hub.close();
    await until(() => slice('media').connected === false);
    hub.configure({ port: t.port, token, enabled: true });
    await until(() => slice('media').tab && slice('media').tab.title === 'Replay me');
    hub.close();
  });

  test('a bridge says when its page script answered; tabs the worker could not reach go to the host and back to 0, also after a reconnect', async () => {
    const hub = mkHub();
    hub.configure({ port: t.port, token, enabled: true });
    await until(() => hub.status().state === 'connected');
    const port = ytPort(11);
    hub.onPort(port);
    assert.deepEqual(Object.keys(hub.liveTabs()), ['11']);
    assert.equal(hub.liveTabs()[11].page, false, 'connected bridge, no page script yet');
    port.fromPage({ type: 'page', legacy: true });
    assert.equal(hub.liveTabs()[11].page, true);
    assert.equal(hub.liveTabs()[11].legacy, true);
    // the sweep counted a video tab it could not get into
    hub.setUnreached(2);
    await until(() => slice('media').ext && slice('media').ext.unreached === 2);
    assert.equal(hub.status().unreached, 2);
    // a reconnect (worker restart) tells the host again
    hub.close();
    await until(() => slice('media').connected === false);
    assert.equal(slice('media').ext.unreached, undefined, 'not connected: nothing to reload');
    hub.configure({ port: t.port, token, enabled: true });
    await until(() => slice('media').ext && slice('media').ext.unreached === 2);
    hub.setUnreached(0);
    await until(() => slice('media').ext && slice('media').ext.state === 'connected' && slice('media').ext.unreached === undefined);
    hub.setUnreached(500);
    await until(() => slice('media').ext.unreached === 99);
    hub.setUnreached(0);
    port.disconnect();
    assert.deepEqual(hub.liveTabs(), {});
    hub.close();
  });

  test('a caption frame the host refuses as too big (1009) is dropped, not resent on every reconnect', async () => {
    const timers: Array<{ fn: () => void; ms: number }> = [];
    class MemWS {
      readyState = 0;
      onclose: any;
      onopen: any;
      onerror: any;
      onmessage: any;
      sent: any[] = [];
      constructor(public url: string) {
        socks.push(this);
      }
      send(s: string) {
        this.sent.push(JSON.parse(s));
      }
      close() {
        this.readyState = 3;
      }
      open() {
        this.readyState = 1;
        this.onopen();
      }
    }
    const socks: MemWS[] = [];
    const hub = RZHub.create({ ...realDeps(), WebSocket: MemWS, now: () => 1000, setTimeout: (fn: () => void, ms: number) => (timers.push({ fn, ms }), timers.length), clearTimeout() {}, setInterval: () => 1, clearInterval() {} });
    hub.configure({ port: 8787, token: FAKE_TOKEN, enabled: true });
    /** Open the fake socket and play the genuine server's side of the handshake. */
    const auth = async (s: MemWS) => {
      s.open();
      const a = s.sent.find((m) => m.t === 'auth');
      s.onmessage({ data: JSON.stringify({ t: 'proof', v: 1, proof: expectedProof(FAKE_TOKEN, a.nonce) }) });
      await until(() => s.sent.some((m) => m.t === 'token'));
      s.onmessage({ data: JSON.stringify({ t: 'ready', v: 1 }) });
    };
    await auth(socks[0]!);
    const port = ytPort(3);
    hub.onPort(port);
    port.fromPage({ type: 'meta', meta: { videoId: 'bigcaption1', title: 'Long lecture', can: {} } });
    const c = { state: 'ok', path: 'intercept', lang: 'ko', auto: false, translated: false, on: true };
    const lines = Array.from({ length: 12000 }, (_, i) => [i, i + 1, '아주 긴 강의 자막 줄입니다 '.repeat(3) + i]); // ~1.3 MB of JSON
    port.fromPage({ type: 'captions', c, lines });
    const first = socks[0]!.sent.filter((m) => m.t === 'captions');
    assert.equal(first.length, 1);
    assert.equal(first[0].lines.length, 12000, 'sent once (a host that allows 8 MiB takes it)');

    // an older host (1 MiB cap) closes with 1009 → reconnect → the replay carries no lines
    socks[0]!.onclose({ code: 1009 });
    assert.match(hub.status().error, /자막이 너무 큽니다/);
    timers.pop()!.fn();
    await auth(socks[1]!);
    const replayed = socks[1]!.sent.filter((m) => m.t === 'captions');
    assert.equal(replayed.length, 1);
    assert.equal(replayed[0].lines, undefined, 'the oversized lines are not resent');
    assert.equal(replayed[0].c.state, 'failed');
    assert.equal(hub.status().tabs[0].captionError, '자막이 너무 큽니다');
    assert.ok(socks[1]!.sent.some((m) => m.t === 'meta'), 'the rest is still replayed');

    // the page resyncs the same track: refused up front, no new 1009 loop
    port.fromPage({ type: 'captions', c, lines });
    const again = socks[1]!.sent.filter((m) => m.t === 'captions').at(-1);
    assert.equal(again.lines, undefined);
    assert.equal(again.c.state, 'failed');
    // a small track (another video) goes through again
    port.fromPage({ type: 'captions', c, lines: [[0, 1, 'short']] });
    assert.deepEqual(socks[1]!.sent.filter((m) => m.t === 'captions').at(-1).lines, [[0, 1, 'short']]);
    assert.equal(hub.status().tabs[0].captionError, null);

    // over the wire limit (8 MiB): never sent with lines in the first place
    const huge = Array.from({ length: 20000 }, (_, i) => [i, i + 1, 'x'.repeat(420) + i]);
    port.fromPage({ type: 'captions', c, lines: huge });
    const last = socks[1]!.sent.filter((m) => m.t === 'captions').at(-1);
    assert.equal(last.lines, undefined);
    assert.equal(last.c.state, 'failed');
    assert.equal(socks[1]!.readyState, 1);
    hub.close();
  });

  test('backoff doubles up to 30 s with jitter; heartbeat pings; dead sockets are dropped', async () => {
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const intervals: Array<{ fn: () => void; ms: number }> = [];
    let now = 1000;
    class FailWS {
      static made = 0;
      readyState = 0;
      onclose: any;
      onopen: any;
      onerror: any;
      onmessage: any;
      sent: string[] = [];
      closedWith: any = null;
      constructor(public url: string) {
        FailWS.made++;
        socks.push(this);
      }
      send(s: string) { this.sent.push(s); }
      close(code: number) { this.closedWith = code; this.readyState = 3; }
    }
    const socks: FailWS[] = [];
    const hub = RZHub.create({ ...realDeps(), WebSocket: FailWS, now: () => now, setTimeout: (fn: () => void, ms: number) => (timers.push({ fn, ms }), timers.length), clearTimeout() {}, setInterval: (fn: () => void, ms: number) => (intervals.push({ fn, ms }), intervals.length), clearInterval() {} });
    hub.configure({ port: 8787, token: FAKE_TOKEN, enabled: true });
    assert.equal(socks[0]!.url, 'ws://127.0.0.1:8787/local/media/ext', 'no credential in the URL');
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      socks.at(-1)!.onclose({ code: 1006 });
      const next = timers.pop()!;
      waits.push(next.ms);
      next.fn();
    }
    assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    // connect: heartbeat runs every 20 s and a silent peer is dropped after 50 s
    const s = socks.at(-1)!;
    s.readyState = 1;
    s.onopen();
    const a = JSON.parse(s.sent[0]!);
    assert.equal(a.t, 'auth');
    assert.equal(a.id, FAKE_TOKEN.slice(0, 8));
    assert.match(a.nonce, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(intervals.length, 0, 'no heartbeat before the handshake');
    s.onmessage({ data: JSON.stringify({ t: 'proof', v: 1, proof: expectedProof(FAKE_TOKEN, a.nonce) }) });
    await until(() => s.sent.length === 2);
    assert.deepEqual(JSON.parse(s.sent[1]!), { t: 'token', token: FAKE_TOKEN });
    s.onmessage({ data: JSON.stringify({ t: 'ready', v: 1 }) });
    assert.equal(hub.status().state, 'connected');
    assert.equal(JSON.parse(s.sent[2]!).t, 'hello');
    assert.equal(JSON.parse(s.sent[2]!).proto, 2);
    assert.equal(intervals.at(-1)!.ms, 20000);
    now += 20000;
    intervals.at(-1)!.fn();
    assert.equal(JSON.parse(s.sent.at(-1)!).t, 'ping');
    now += 31000;
    intervals.at(-1)!.fn();
    assert.equal(s.closedWith, 4000);
    // an unusable config schedules nothing
    hub.configure({ port: 0, token: '', enabled: true });
    assert.equal(hub.status().state, 'unconfigured');
  });
});
