#!/usr/bin/env node
/*
 * Screenshots for the user guide (README.md, docs/GUIDE.md). Dev tool, not part of the product.
 *
 *   npm run build && node scripts/shoot-guide.mjs [--only name,name]
 *
 * Writes PNGs to docs/images/ with fixed names, so re-running refreshes them in place.
 * Uses the fixture server from scripts/ui-fixtures.mjs (temporary home, loopback, random
 * port, fake agent sessions and a fake Watch extension) and a throwaway headless Chrome
 * profile. Nothing outside the temp folders is touched.
 *
 * Mac-side pages show this Mac's real addresses and project path; the script swaps them for
 * placeholders (192.168.0.10:8787, ~/resurrection/extension) before each shot.
 * Device screens of iOS itself ("홈 화면에 추가" etc.) cannot be captured here.
 *
 * The Chrome extension shots (ext-options, ext-popup, chrome-extensions) load a copy of
 * extension/ (pointed at the fixture port) into a second throwaway Chrome profile through
 * CDP Extensions.loadUnpacked, with developer mode on, in Korean.
 */
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { CHROME, ROOT, attachFakeVideo, launchChrome, openTablet, sleep, startFixtureServer } from './ui-fixtures.mjs';

const OUT = join(ROOT, 'docs', 'images');
mkdirSync(OUT, { recursive: true });
const onlyArg = process.argv.indexOf('--only');
const only = onlyArg >= 0 ? new Set(process.argv[onlyArg + 1].split(',')) : null;
const want = (name) => !only || only.has(name);

const W = 1024;
const H = 768;
const FAKE_BASE = 'http://192.168.0.10:8787/';
const EXT_VERSION = JSON.parse(readFileSync(join(ROOT, 'extension', 'manifest.json'), 'utf8')).version;

/**
 * The tablet's Watch "what to do on the Mac" screens need the Chrome extension to be in a given state. The shot
 * overlays the host's `media.ext` from localStorage ('rz.testext'), the same page hook scripts/check-layout.mjs uses.
 */
const TESTEXT_HOOK = `(function(){var P=JSON.parse,E=null;try{E=P(localStorage.getItem('rz.testext')||'null');}catch(e){}if(!E)return;JSON.parse=function(){var v=P.apply(this,arguments);try{if(v&&v.t==='state'&&v.slices&&v.slices.media)v.slices.media.ext=E;else if(v&&v.t==='patch'&&v.slice==='media'&&v.value)v.value.ext=E;}catch(e){}return v;};})();`;

async function shot(chrome, name) {
  if (!want(name)) return;
  const file = join(OUT, `${name}.png`);
  await chrome.shot(file);
  console.log(file);
}

async function go(chrome, url, wait = 700) {
  await chrome.send('Page.navigate', { url });
  await sleep(wait);
}

/** Full-page shot at width W (Mac-side pages are taller than one screen). */
async function fullShot(chrome, name, minH = 640) {
  if (!want(name)) return;
  const m = await chrome.send('Page.getLayoutMetrics');
  const h = Math.max(minH, Math.ceil((m.cssContentSize || m.contentSize).height));
  await chrome.send('Emulation.setDeviceMetricsOverride', { width: W, height: h, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  await shot(chrome, name);
}

async function longPress(chrome, sel, ms = 1000) {
  const c = await chrome.eval(`(function(){var b=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return [b.left+b.width/2,b.top+b.height/2]})()`);
  await chrome.touch('touchStart', c[0], c[1]);
  await sleep(ms);
  await chrome.touch('touchEnd', 0, 0);
  await sleep(500);
}

/** POST /local/media/link the way the extension's service worker does (Origin = the extension). */
function linkRequest(port) {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path: '/local/media/link', method: 'POST', headers: { origin: 'chrome-extension://gnpkoffmpfkoegcpniiekcanadjpimlm', 'content-length': 0, 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' } },
      (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve(JSON.parse(body)));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** Injected into the console page: replace real addresses and paths in /console/api/* answers. */
const CONSOLE_MASK = `(function(){
  var of = window.fetch;
  window.fetch = function (u) {
    return of.apply(this, arguments).then(function (r) {
      if (String(u).indexOf('/console/api/') < 0) return r;
      return r.clone().json().then(function (j) {
        if (j && j.primary) {
          var code = j.code || '';
          j.primary = { url: ${JSON.stringify(FAKE_BASE)}, pairUrl: ${JSON.stringify(FAKE_BASE)} + 'pair?c=' + code, address: '192.168.0.10', iface: 'en0', kind: 'wifi' };
          j.others = []; j.noLan = false;
        }
        if (j && j.ext) { j.ext.folder = '~/resurrection/extension'; j.ext.port = 8787; }
        if (j && j.ext && localStorage.getItem('rz.maskstale')) { j.ext.state = 'stale'; j.ext.staleVersion = '0.1.0'; j.ext.wantVersion = ${JSON.stringify(EXT_VERSION)}; j.ext.connections = 0; j.ext.requests = []; }
        return new Response(JSON.stringify(j), { status: r.status, headers: { 'Content-Type': 'application/json' } });
      }).catch(function () { return r; });
    });
  };
})();`;

/** A second throwaway Chrome driven at browser level (Extensions.loadUnpacked needs it), in Korean. */
async function launchBrowser() {
  const dir = mkdtempSync(join(tmpdir(), 'rz-chrome-ext-'));
  const port = 9900 + Math.floor(Math.random() * 90);
  const proc = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', '--enable-unsafe-extension-debugging', '--lang=ko-KR', '--accept-lang=ko-KR,ko', 'about:blank'], { stdio: 'ignore', env: { ...process.env, LANG: 'ko_KR.UTF-8' } });
  let ver;
  for (let i = 0; i < 80 && !ver; i++) {
    try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await sleep(150); }
  }
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r) => ws.once('open', r));
  let id = 0;
  const pend = new Map();
  ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++id; pend.set(i, (m) => (m.error ? rej(new Error(method + ': ' + JSON.stringify(m.error))) : res(m.result))); ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) })); });
  const attach = async (targetId) => {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const s = {
      send: (m, p) => send(m, p, sessionId),
      async eval(expr) { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300)); return r.result.value; },
      async size(w, h, scale = 1) { await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: scale, mobile: false }, sessionId); },
      async shot(file) { const r = await send('Page.captureScreenshot', { format: 'png' }, sessionId); writeFileSync(file, Buffer.from(r.data, 'base64')); console.log(file); },
    };
    await s.send('Page.enable');
    await s.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    return s;
  };
  return {
    send,
    attach,
    async page(url) { const { targetId } = await send('Target.createTarget', { url }); await sleep(1200); return attach(targetId); },
    async find(part) { for (let i = 0; i < 60; i++) { const t = (await send('Target.getTargets')).targetInfos.find((x) => x.type === 'page' && x.url.includes(part)); if (t) return attach(t.targetId); await sleep(250); } throw new Error('no page ' + part); },
    close() { try { ws.close(); } catch { /* */ } proc.kill('SIGKILL'); setTimeout(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* */ } }, 800); },
  };
}

/** The real extension against the fixture server: settings page and popup waiting for "허용", and chrome://extensions. */
async function extensionShots(port) {
  const extDir = mkdtempSync(join(tmpdir(), 'rz-ext-copy-'));
  cpSync(join(ROOT, 'extension'), extDir, { recursive: true });
  const bg = join(extDir, 'background.js');
  writeFileSync(bg, readFileSync(bg, 'utf8').replace('var DEFAULT_PORT = 8787;', `var DEFAULT_PORT = ${port};`));
  const b = await launchBrowser();
  try {
    const list = await b.page('chrome://extensions');
    await list.eval(`chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode: true}); 1`);
    const { id } = await b.send('Extensions.loadUnpacked', { path: extDir });
    // A fresh install opens the settings page, which asks for a connection at once.
    const opt = await b.find('/options.html');
    for (let i = 0; i < 40; i++) { if (/^\d{4}$/.test(await opt.eval(`document.getElementById('code').textContent`))) break; await sleep(250); }
    await opt.size(760, 600);
    await sleep(400);
    if (want('ext-options')) await opt.shot(join(OUT, 'ext-options.png'));

    const pop = await b.page(`chrome-extension://${id}/popup.html`);
    await pop.size(300, 400, 2);
    await sleep(900);
    const h = await pop.eval(`Math.ceil(document.documentElement.getBoundingClientRect().height)`);
    await pop.size(300, h, 2);
    await sleep(300);
    if (want('ext-popup')) await pop.shot(join(OUT, 'ext-popup.png'));

    await list.send('Page.reload');
    await sleep(1500);
    await list.size(W, 430);
    await sleep(500);
    if (want('chrome-extensions')) await list.shot(join(OUT, 'chrome-extensions.png'));
  } finally {
    b.close();
    rmSync(extDir, { recursive: true, force: true });
  }
}

const fx = await startFixtureServer();
const chrome = await launchChrome();
const base = `http://127.0.0.1:${fx.port}`;
try {
  await chrome.viewport(W, H);

  // ---- tablet before pairing (no cookie yet)
  await go(chrome, `${base}/`);
  await chrome.eval(`(function(){var i=document.getElementById('c');if(i)i.value='K7PX3M';})()`);
  await shot(chrome, 'tablet-unpaired');
  await go(chrome, `${base}/pair?c=ZZZZZZ`);
  await shot(chrome, 'tablet-wrong-code');

  // ---- tablet surfaces (paired). No pin for the standby screen, so Settings shows "자동 전환".
  const video = await attachFakeVideo(fx);
  await openTablet(chrome, fx, 'light');
  fx.server.director.pin(null);
  await sleep(1500);
  await shot(chrome, 'ambient');

  await longPress(chrome, '.amb-clock');
  await shot(chrome, 'ambient-picker');
  await chrome.tapSel('.amb-pk-no').catch(() => {});
  await sleep(400);

  await chrome.tapSel('.rz-set').catch(() => {});
  await sleep(700);
  await shot(chrome, 'settings');
  await chrome.tapSel('.rz-set').catch(() => {});
  await sleep(400);

  fx.server.director.pin('agents');
  await sleep(1200);
  await shot(chrome, 'agents-request');
  await chrome.tapSel('.ag-row.is-working').catch(() => {});
  await sleep(500);
  await shot(chrome, 'agents-session');

  video.load(false);
  fx.server.director.pin('watch');
  await sleep(1500);
  await shot(chrome, 'watch');

  // Watch when the Mac's Chrome is not connected / runs an old extension / waits for [허용]
  video.close();
  await chrome.send('Page.addScriptToEvaluateOnNewDocument', { source: TESTEXT_HOOK });
  for (const [st, name] of [['none', 'watch-none'], ['stale', 'watch-stale'], ['pending', 'watch-pending']]) {
    await chrome.eval(`localStorage.setItem('rz.testext', ${JSON.stringify(JSON.stringify({ state: st, staleVersion: '0.1.0', wantVersion: EXT_VERSION, pendingCode: '4821', port: 8787 }))})`);
    await go(chrome, `${base}/`, 2500);
    fx.server.director.pin('watch');
    await sleep(1500);
    await shot(chrome, name);
  }
  await chrome.eval(`localStorage.removeItem('rz.testext')`);

  await chrome.eval(`localStorage.setItem('rz.theme', 'dark')`);
  fx.server.director.pin(null);
  await go(chrome, `${base}/`, 2500);
  await shot(chrome, 'ambient-dark');

  // The pairing page as on first setup: no extension connected yet (install steps open).
  fx.server.revokeMediaTokens();
  await sleep(500);

  // ---- Mac-side pairing page (console zone), light and dark
  await chrome.send('Page.addScriptToEvaluateOnNewDocument', { source: CONSOLE_MASK });
  await chrome.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await go(chrome, fx.server.mintConsoleTicket().url, 2200);
  await fullShot(chrome, 'console-light');
  await chrome.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await sleep(400);
  await fullShot(chrome, 'console-dark');
  await chrome.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await chrome.viewport(W, H);

  // the orange "옛 버전" bar: an old extension knocked
  await chrome.eval(`localStorage.setItem('rz.maskstale', '1')`);
  await go(chrome, fx.server.mintConsoleTicket().url, 2200);
  await fullShot(chrome, 'console-stale');
  await chrome.eval(`localStorage.removeItem('rz.maskstale')`);
  await chrome.viewport(W, H);
  await go(chrome, fx.server.mintConsoleTicket().url, 2200);

  // ---- an extension link request waiting for "허용"
  const link = await linkRequest(fx.port);
  await sleep(2500);
  await chrome.eval(`(function(){var b=document.getElementById('bannerclose');if(b&&b.offsetParent)b.click();})()`);
  await sleep(300);
  await fullShot(chrome, 'console-ext-request');
  await chrome.viewport(W, H);

  void link;
  // ---- the real extension: settings page and popup waiting for "허용", and chrome://extensions
  if (want('ext-options') || want('ext-popup') || want('chrome-extensions')) await extensionShots(fx.port);
} finally {
  chrome.close();
  await fx.close();
}
process.exit(0);
