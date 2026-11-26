#!/usr/bin/env node
/*
 * The Watch extension in a REAL Chrome, end to end, without touching the real Resurrection:
 * a temporary home, another port (8797 unless --port), a temporary Chrome profile, and a copy
 * of extension/ whose built-in port is rewritten to that port before Chrome ever loads it (the
 * copy is checked for "8787" and the run stops if one is left). Nothing here reads or writes
 * ~/.resurrection or the person's Chrome profile.
 *
 * What it does, printing one line per check:
 *   1. starts Resurrection from dist/ (RESURRECTION_HOME=<tmp>, --port, --host 127.0.0.1, no browser)
 *   2. starts Chrome for Testing headless with the copy loaded and developer mode on (branded Chrome
 *      ignores --load-extension since 137; Chrome turns an unpacked extension off on its next reload
 *      when developer mode is off), approves the link on the Mac console page and pairs a fake tablet
 *   3. opens a YouTube video and checks: the tab is registered, pause / volume / play from the tablet
 *      reach the <video> and the player, which page script runs (window.__rzPage.build) and how many
 *      page scripts still post (an old copy that could not be stopped shows up as a second nonce)
 *   4. scenarios, each followed by the same checks:
 *        update   new version on disk + Resurrection restarted → the extension reloads itself
 *        toggle   extension off and on (chrome.management) — no onInstalled fires
 *        reload   reload from chrome://extensions (developerPrivate.reload)
 *        swstop   the service worker is terminated (Target.closeTarget): time until connected again,
 *                 with the tab open, then with no YouTube tab at all
 *        idle     (only with --idle-min N) N minutes without touching anything
 *        refresh  the tab is reloaded
 *        unreach  a YouTube address showing Chrome's error page (opened offline) cannot take the scripts:
 *                 the tablet must be told (media.ext.unreached) and the notice must go once it is reloaded
 *
 *   npm run build && node scripts/watch-chrome-check.mjs [--port 8797] [--from <git ref>] [--idle-min 6]
 *        [--video <id>] [--headed] [--keep]
 *
 *   --from <ref>   load extension/ as it was at <ref> first (e.g. the release before), then "update" to
 *                  the working tree's copy: the path a real update takes. Without it both are this copy
 *                  (the first one with its version and page build lowered so the update has somewhere to go).
 *   --to <ref>     update to extension/ as it was at <ref> instead of the working tree (with the version
 *                  Resurrection waits for), e.g. --from <ref> --to <ref> to see how an older build behaves.
 *   CHROME_FOR_TESTING=<path to the binary> when it is not in the Playwright cache.
 *
 * YouTube may show a consent or bot page to a fresh profile: the run says so and stops.
 */
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REAL_PORT = 8787;
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const PORT = Number(opt('--port', '8797'));
const FROM = opt('--from', '');
const TO = opt('--to', '');
const IDLE_MIN = Number(opt('--idle-min', '0'));
const VIDEO = opt('--video', 'aqz-KE-bpKQ');
const HEADED = args.includes('--headed');
const KEEP = args.includes('--keep');
const EXT_ID = 'gnpkoffmpfkoegcpniiekcanadjpimlm';

if (!Number.isInteger(PORT) || PORT <= 0 || PORT > 65535 || PORT === REAL_PORT) {
  console.error(`포트 ${PORT}은(는) 쓸 수 없습니다. 실제 Resurrection의 ${REAL_PORT}이 아닌 숫자를 쓰세요.`);
  process.exit(2);
}
if (!existsSync(join(ROOT, 'dist/src/host/main.js'))) {
  console.error('dist/가 없습니다. 먼저 npm run build (또는 node scripts/build.mjs --host).');
  process.exit(2);
}
const { localCall } = await import(join(ROOT, 'dist/src/host/local-client.js'));
const { WebSocket: NodeWS } = await import('ws');

function findChrome() {
  if (process.env.CHROME_FOR_TESTING) return process.env.CHROME_FOR_TESTING;
  const cache = join(homedir(), 'Library/Caches/ms-playwright');
  if (!existsSync(cache)) return null;
  const dirs = readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  for (const d of dirs) {
    for (const arch of ['chrome-mac-arm64', 'chrome-mac-x64', 'chrome-mac']) {
      const p = join(cache, d, arch, 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
      if (existsSync(p)) return p;
    }
  }
  return null;
}
const CHROME = findChrome();
if (!CHROME) {
  console.error('Chrome for Testing을 찾지 못했습니다 (npx playwright install chromium, 또는 CHROME_FOR_TESTING=<경로>).');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const stamp = () => new Date().toTimeString().slice(0, 8);
let failures = 0;
function line(ok, label, detail = '') {
  if (ok === false) failures++;
  console.log(`${ok === true ? ' ok ' : ok === false ? 'FAIL' : ' -- '} ${stamp()} ${label}${detail ? ' — ' + detail : ''}`);
}

// ------------------------------------------------------------------ temporary places

const TMP = mkdtempSync(join(tmpdir(), 'rz-chrome-check-'));
const HOME = join(TMP, 'home');
const PROFILE = join(TMP, 'profile');
const EXT = join(TMP, 'ext');
mkdirSync(HOME);
mkdirSync(PROFILE);
let server = null;
let chrome = null;

function walk(dir) {
  const out = [];
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

/** Copy an extension folder into EXT (in place, like a git pull), retargeted to PORT, with this version. */
function writeExt(src, version) {
  rmSync(join(TMP, 'next'), { recursive: true, force: true });
  cpSync(src, join(TMP, 'next'), { recursive: true });
  for (const f of walk(join(TMP, 'next'))) {
    if (!/\.(js|html|json)$/.test(f)) continue;
    let s = readFileSync(f, 'utf8');
    s = s.split(String(REAL_PORT)).join(String(PORT));
    if (f.endsWith('manifest.json')) s = s.replace(/"version":\s*"[^"]*"/, `"version": "${version}"`);
    if (f.endsWith('page.js')) s = s.replace(/var BUILD = '[^']*';/, `var BUILD = '${version}';`);
    writeFileSync(f, s);
  }
  for (const f of walk(join(TMP, 'next'))) {
    if (/\.(js|html|json)$/.test(f) && readFileSync(f, 'utf8').includes(String(REAL_PORT))) throw new Error(`복사본에 ${REAL_PORT}이 남았습니다: ${f}`);
  }
  mkdirSync(EXT, { recursive: true });
  cpSync(join(TMP, 'next'), EXT, { recursive: true });
  rmSync(join(TMP, 'next'), { recursive: true, force: true });
}

const WANT = JSON.parse(readFileSync(join(ROOT, 'extension/manifest.json'), 'utf8')).version;
function lower(v) {
  const p = v.split('.').map(Number);
  for (let i = p.length - 1; i >= 0; i--) {
    if (p[i] > 0) {
      p[i]--;
      return p.join('.') + '.9';
    }
  }
  return '0.0.1';
}
const START_VERSION = FROM ? null : lower(WANT);

/** extension/ as it was at a git ref, unpacked under TMP. */
function fromGit(ref, name) {
  const dir = join(TMP, name);
  mkdirSync(dir);
  execFileSync('sh', ['-c', `git -C "${ROOT}" archive "${ref}" extension | tar -x -C "${dir}"`]);
  return join(dir, 'extension');
}

// ------------------------------------------------------------------ Resurrection (temporary)

async function call(method, path, body) {
  const secret = readFileSync(join(HOME, 'local-secret'), 'utf8').trim();
  const r = await localCall({ port: PORT, secret, method, path, body: body ? JSON.stringify(body) : undefined });
  return r.kind === 'ok' ? r.body : null;
}

async function startServer() {
  server = spawn(process.execPath, [join(ROOT, 'dist/src/host/main.js'), '--port', String(PORT), '--host', '127.0.0.1'], {
    env: { ...process.env, RESURRECTION_HOME: HOME, RESURRECTION_NO_OPEN: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const proc = server;
  proc.log = '';
  proc.stdout.on('data', (d) => (proc.log += d));
  proc.stderr.on('data', (d) => (proc.log += d));
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    if (existsSync(join(HOME, 'local-secret')) && (await call('GET', '/local/media/status'))) return;
  }
  throw new Error('임시 Resurrection이 켜지지 않았습니다:\n' + proc.log);
}

async function stopServer() {
  if (!server) return;
  const s = server;
  server = null;
  s.kill('SIGTERM');
  await new Promise((r) => (s.exitCode !== null ? r() : s.once('exit', r)));
}

const media = () => call('GET', '/local/media/status');

// ------------------------------------------------------------------ Chrome for Testing + CDP

class Cdp {
  constructor(url) {
    this.ws = new NodeWS(url);
    this.id = 0;
    this.pending = new Map();
    this.ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p.rej(new Error(JSON.stringify(m.error)));
        else p.res(m.result);
      }
    });
  }
  open() {
    return new Promise((r, j) => {
      this.ws.once('open', r);
      this.ws.once('error', j);
    });
  }
  send(method, params = {}, sessionId) {
    return new Promise((res, rej) => {
      const id = ++this.id;
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  async targets() {
    return (await this.send('Target.getTargets')).targetInfos;
  }
  async evalIn(pred, expression) {
    const t = (await this.targets()).find(pred);
    if (!t) throw new Error('no such target');
    const { sessionId } = await this.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
    try {
      const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    } finally {
      await this.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  }
  page(part, expr) {
    return this.evalIn((t) => t.type === 'page' && t.url.includes(part), expr);
  }
}
let cdp = null;

async function startChrome() {
  rmSync(join(PROFILE, 'DevToolsActivePort'), { force: true });
  const flags = [
    `--user-data-dir=${PROFILE}`,
    `--load-extension=${EXT}`,
    `--disable-extensions-except=${EXT}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--window-size=1000,700',
  ];
  if (HEADED) flags.push('--window-position=-2400,-2400');
  else flags.push('--headless=new', '--user-agent=Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36');
  chrome = spawn(CHROME, [...flags, 'about:blank'], { stdio: 'ignore' });
  for (let i = 0; i < 60 && !existsSync(join(PROFILE, 'DevToolsActivePort')); i++) await sleep(250);
  const [port, path] = readFileSync(join(PROFILE, 'DevToolsActivePort'), 'utf8').trim().split('\n');
  cdp = new Cdp(`ws://127.0.0.1:${port}${path}`);
  await cdp.open();
}

async function stopChrome() {
  if (!chrome) return;
  const c = chrome;
  chrome = null;
  c.kill('SIGTERM');
  await new Promise((r) => (c.exitCode !== null ? r() : c.once('exit', r)));
}

async function extensionsPage(expr) {
  if (!(await cdp.targets()).some((t) => t.type === 'page' && t.url.startsWith('chrome://extensions'))) {
    await cdp.send('Target.createTarget', { url: 'chrome://extensions' });
    await sleep(1500);
  }
  return cdp.page('chrome://extensions', expr);
}

// ------------------------------------------------------------------ fake tablet

function pairTablet(code) {
  return new Promise((res, rej) => {
    request({ host: '127.0.0.1', port: PORT, path: '/pair?c=' + code, headers: { 'user-agent': 'Mozilla/5.0 (iPad; CPU OS 12_5_8 like Mac OS X)' } }, (r) => {
      r.resume();
      const c = r.headers['set-cookie'];
      if (!c) return rej(new Error('pairing failed: ' + r.statusCode));
      res(String(c[0]).split(';')[0]);
    })
      .on('error', rej)
      .end();
  });
}

let cookie = '';
async function act(name, a = {}) {
  const ws = new NodeWS(`ws://127.0.0.1:${PORT}/ws`, { headers: { cookie } });
  const msgs = [];
  ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
  ws.on('error', () => {});
  await new Promise((r, j) => {
    ws.once('open', r);
    ws.once('error', j);
  });
  const id = 'c' + Date.now() + Math.random().toString(36).slice(2, 6);
  ws.send(JSON.stringify({ t: 'act', id, module: 'media', name, args: a }));
  let ack = null;
  for (let i = 0; i < 120 && !ack; i++) {
    await sleep(50);
    ack = msgs.find((m) => m.t === 'ack' && m.id === id);
  }
  ws.close();
  return ack && ack.result ? ack.result : { ok: false, error: 'no ack' };
}

// ------------------------------------------------------------------ checks

const YT = 'youtube.com/watch';
async function waitFor(fn, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(500);
  }
}

/** Which page scripts are in the tab: the build, and how many distinct page scripts post (zombies included). */
const PAGE_PROBE = `new Promise(function (res) {
  var seen = {}, legacy = 0;
  function on(e) { var d = e.data; if (d && d.src === 'rz-page' && typeof d.nonce === 'string') { seen[d.nonce] = 1; if (!d.gen) legacy++; } }
  window.addEventListener('message', on);
  window.postMessage({ src: 'rz-bridge', type: 'hello' }, location.origin);
  setTimeout(function () {
    window.removeEventListener('message', on);
    var p = window.__rzPage;
    res({ build: p && p.gen === 2 ? p.build : window.__rzPageLoaded ? 'legacy only' : 'none', posting: Object.keys(seen).length, legacyMsgs: legacy });
  }, 2500);
})`;

async function checkTab(label) {
  const tabs = await waitFor(async () => {
    const m = await media();
    return m && m.engine.tabs.length ? m.engine.tabs : null;
  }, 15000);
  line(!!tabs, `${label}: 유튜브 탭이 등록됨`, tabs ? tabs.join(',') : 'engine.tabs 비어 있음');
  if (!tabs) {
    const m = await media();
    line(null, `${label}: media.ext`, JSON.stringify(m && m.connections));
    return false;
  }
  // the player may still be starting (autoplay, an ad): wait until it plays before pausing it
  await waitFor(() => cdp.page(YT, '(function(){var v=document.querySelector("video");return !!v&&!v.paused&&v.currentTime>1;})()'), 15000);
  const r1 = await act('pause');
  await sleep(600);
  const paused = await cdp.page(YT, 'document.querySelector("video") && document.querySelector("video").paused');
  line(r1.ok && paused === true, `${label}: 일시정지`, JSON.stringify(r1));
  const r2 = await act('volume', { value: 0.37 });
  await sleep(600);
  const vol = await cdp.page(YT, '(function(){var p=document.getElementById("movie_player");return p&&p.getVolume?p.getVolume():null;})()');
  line(r2.ok && vol === 37, `${label}: 음량 37%`, `player.getVolume()=${vol}`);
  const r3 = await act('play');
  await sleep(600);
  const playing = await cdp.page(YT, '!document.querySelector("video").paused');
  line(r3.ok && playing === true, `${label}: 재생`);
  const p = await cdp.page(YT, PAGE_PROBE);
  const cur = p.build === WANT || (START_VERSION && p.build === START_VERSION);
  line(null, `${label}: 페이지 스크립트`, `build=${p.build} · 메시지를 보내는 페이지 스크립트 ${p.posting}개${p.legacyMsgs ? ' (그중 0.3.3 이하의 옛 복사본 포함)' : ''}`);
  return cur;
}

async function waitConnected(version, ms) {
  return waitFor(async () => {
    const m = await media();
    return m && m.connections.some((c) => c.ext && c.ext.version === version) ? m : null;
  }, ms);
}

async function stopWorker() {
  const sw = (await cdp.targets()).find((t) => t.type === 'service_worker' && t.url.includes(EXT_ID));
  if (!sw) return false;
  await cdp.send('Target.closeTarget', { targetId: sw.targetId });
  return true;
}

async function reconnectAfter(label, ms) {
  const before = (await media())?.connections.length ?? 0;
  const t0 = Date.now();
  const stopped = await stopWorker();
  if (!stopped) {
    line(null, `${label}: 서비스 워커가 이미 멈춰 있음`);
  }
  // first see it gone (or a new connection id), then back
  await waitFor(async () => {
    const m = await media();
    return m && (m.connections.length === 0 || (m.last && m.last.closedAt >= t0 - 1)) ? 1 : null;
  }, 5000);
  const back = await waitFor(async () => {
    const m = await media();
    return m && m.connections.length && m.last && m.last.closedAt >= t0 - 1 ? Date.now() : null;
  }, ms);
  line(back !== null && back - t0 <= 35000, `${label}: 서비스 워커를 멈춘 뒤 다시 붙음`, back !== null ? `${((back - t0) / 1000).toFixed(1)}초` : `${ms / 1000}초 안에 안 붙음 (전: 연결 ${before}개)`);
}

// ------------------------------------------------------------------ run

async function main() {
  console.log(`임시 폴더 ${TMP} · 포트 ${PORT} · Chrome ${execFileSync(CHROME, ['--version']).toString().trim()}`);
  const toSrc = TO ? fromGit(TO, 'to') : join(ROOT, 'extension');
  if (FROM) {
    const src = fromGit(FROM, 'from');
    let v = JSON.parse(readFileSync(join(src, 'manifest.json'), 'utf8')).version;
    if (v === WANT) v = lower(WANT);
    writeExt(src, v);
    line(null, `처음 불러올 확장 프로그램: ${FROM}의 extension/ (${v})`);
  } else {
    writeExt(join(ROOT, 'extension'), START_VERSION);
    line(null, `처음 불러올 확장 프로그램: 이 작업본의 extension/ (버전을 ${START_VERSION}(으)로 낮춤)`);
  }
  const first = JSON.parse(readFileSync(join(EXT, 'manifest.json'), 'utf8')).version;

  await startServer();
  line(true, '임시 Resurrection 켜짐', `127.0.0.1:${PORT}, 기다리는 확장 프로그램 ${WANT}`);
  await startChrome();
  const dev = await extensionsPage('chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true}).then(function(){return chrome.developerPrivate.getProfileConfiguration();}).then(function(c){return c.inDeveloperMode;})');
  line(dev === true, '임시 Chrome 켜짐, 개발자 모드 켬');

  // link: the options page opened on install asks the temporary Resurrection; approve it on the console page
  const ticket = await call('POST', '/local/core/console-ticket');
  await cdp.send('Target.createTarget', { url: ticket.url });
  await sleep(1500);
  const ref = await waitFor(() => cdp.page(`127.0.0.1:${PORT}/console`, 'fetch("/console/api/state",{headers:H}).then(function(r){return r.json();}).then(function(j){var q=j.ext&&j.ext.requests;return q&&q.length?q[q.length-1].ref:null;})'), 20000);
  if (!ref) throw new Error('확장 프로그램의 연결 요청이 오지 않았습니다');
  await cdp.page(`127.0.0.1:${PORT}/console`, `call("/console/api/ext/requests/${ref}/approve").then(function(){return 1;})`);
  line(!!(await waitConnected(first, 15000)), `확장 프로그램 연결됨 (${first})`);

  const pc = await call('POST', '/local/core/pair');
  cookie = await pairTablet(pc.code);
  line(true, '가짜 태블릿 연결됨');

  await cdp.send('Target.createTarget', { url: `https://www.youtube.com/watch?v=${VIDEO}` });
  const hasVideo = await waitFor(() => cdp.page(YT, '!!document.querySelector("video.html5-main-video") && document.querySelector("video").readyState > 0'), 30000);
  if (!hasVideo) {
    const title = await cdp.page('youtube.com', 'document.title + " | " + location.href').catch(() => '?');
    line(false, '유튜브 영상이 열리지 않음 (동의·봇 확인 화면일 수 있음)', title);
    return;
  }
  await checkTab('(a) 처음');

  // (b) update on disk + restart → self-reload, no tab refresh
  writeExt(toSrc, WANT);
  line(null, `폴더를 ${TO ? TO + '의 extension/' : '이 작업본의 extension/'} (${WANT})(으)로 바꾸고 Resurrection을 다시 시작`);
  await stopServer();
  await startServer();
  const up = await waitConnected(WANT, 30000);
  line(!!up, `(b) 스스로 다시 불러옴 ${first} → ${WANT}`);
  if (up) await checkTab('(b) 업데이트 뒤, 새로고침 없이');

  const t1 = await extensionsPage(`chrome.management.setEnabled("${EXT_ID}", false).then(function(){return new Promise(function(r){setTimeout(r,1500);});}).then(function(){return chrome.management.setEnabled("${EXT_ID}", true);}).then(function(){return 1;})`);
  line(t1 === 1, '(b2) 확장 프로그램 끄고 다시 켬');
  await waitConnected(WANT, 20000);
  await checkTab('(b2) 끄고 켠 뒤');

  await extensionsPage(`chrome.developerPrivate.reload("${EXT_ID}", {failQuietly: true}).then(function(){return 1;})`);
  line(null, '(b3) chrome://extensions에서 다시 불러오기');
  await sleep(1500);
  await waitConnected(WANT, 20000);
  await checkTab('(b3) 다시 불러온 뒤');

  // (c) worker lifetime
  await reconnectAfter('(c) 탭 있음', 60000);
  await checkTab('(c) 워커가 다시 시작한 뒤');
  if (IDLE_MIN > 0) {
    line(null, `(c) ${IDLE_MIN}분 그대로 둠`);
    const t = Date.now();
    let drops = 0;
    while (Date.now() - t < IDLE_MIN * 60000) {
      await sleep(15000);
      const m = await media();
      if (!m || !m.connections.length) drops++;
    }
    line(drops === 0, `(c) ${IDLE_MIN}분 동안 연결 유지`, drops ? `15초 간격 확인 중 ${drops}번 끊김` : '');
    await checkTab(`(c) ${IDLE_MIN}분 뒤`);
  }

  // (d) refresh
  await cdp.page(YT, 'location.reload(), 1');
  await sleep(4000);
  await checkTab('(d) 탭 새로고침 뒤');

  // (c) no YouTube tab at all
  const yt = (await cdp.targets()).find((t) => t.type === 'page' && t.url.includes('youtube.com'));
  if (yt) await cdp.send('Target.closeTarget', { targetId: yt.targetId });
  await sleep(2000);
  await reconnectAfter('(c) 유튜브 탭 없음', 70000);
  if (IDLE_MIN > 0) {
    const t = Date.now();
    let drops = 0;
    while (Date.now() - t < IDLE_MIN * 60000) {
      await sleep(15000);
      const m = await media();
      if (!m || !m.connections.length) drops++;
    }
    line(drops === 0, `(c) 탭 없이 ${IDLE_MIN}분 동안 연결 유지`, drops ? `${drops}번 끊김` : '');
  }

  await unreachable();
}

/** media.ext as the tablet gets it. */
async function tabletExt() {
  const ws = new NodeWS(`ws://127.0.0.1:${PORT}/ws`, { headers: { cookie } });
  ws.on('error', () => {});
  const state = await new Promise((res) => {
    const t = setTimeout(() => res(null), 4000);
    ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      if (m.t === 'state') {
        clearTimeout(t);
        res(m);
      }
    });
  });
  ws.close();
  return state && state.slices && state.slices.media ? state.slices.media.ext : null;
}

/**
 * (e) A video tab the extension cannot get into: a YouTube address showing Chrome's error page (opened
 * offline), then the extension turned off and on. The tablet must get media.ext.unreached; after the
 * tab is reloaded online it must go back to nothing.
 */
async function unreachable() {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Network.enable', {}, sessionId);
  // youtube.com's own service worker would serve the page from its cache: go around it to get Chrome's error page
  await cdp.send('Network.setBypassServiceWorker', { bypass: true }, sessionId);
  await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, sessionId);
  await cdp.send('Page.navigate', { url: `https://www.youtube.com/watch?v=${VIDEO}&rz=offline` }, sessionId);
  await sleep(2000);
  await extensionsPage(`chrome.management.setEnabled("${EXT_ID}", false).then(function(){return new Promise(function(r){setTimeout(r,1500);});}).then(function(){return chrome.management.setEnabled("${EXT_ID}", true);}).then(function(){return 1;})`);
  await waitConnected(WANT, 20000);
  const t0 = Date.now();
  const lost = await waitFor(async () => {
    const e = await tabletExt();
    return e && e.unreached ? e : null;
  }, 40000);
  line(!!lost, '(e) 닿지 못한 영상 탭을 태블릿에 알림', lost ? `media.ext.unreached=${lost.unreached}, ${((Date.now() - t0) / 1000).toFixed(1)}초` : '40초 안에 알리지 않음');
  if (lost) {
    // the console session died with the restart in (b): open the page again
    for (const t of await cdp.targets()) if (t.type === 'page' && t.url.includes(`127.0.0.1:${PORT}/console`)) await cdp.send('Target.closeTarget', { targetId: t.targetId });
    const ticket = await call('POST', '/local/core/console-ticket');
    await cdp.send('Target.createTarget', { url: ticket.url });
    await sleep(1500);
    const text = await cdp
      .page(`127.0.0.1:${PORT}/console`,'new Promise(function (r) { setTimeout(function () { var w = document.getElementById("extwait"); r(w && !w.hidden ? w.textContent : ""); }, 6000); })')
      .catch(() => '');
    line(/새로고침/.test(text), '(e) 맥 관리 화면에도 나옴', text);
  } else {
    // what the worker sees (attaching keeps it awake, so only after the check)
    const seen = await cdp
      .evalIn(
        (t) => t.type === 'service_worker' && t.url.includes(EXT_ID),
        `chrome.tabs.query({ url: 'https://www.youtube.com/*' }).then(function (l) { return Promise.all(l.map(function (t) { return chrome.scripting.executeScript({ target: { tabId: t.id }, world: 'MAIN', func: function () { return location.href; } }).then(function (r) { return t.id + ' ' + t.url + ' ' + t.status + ' → ' + JSON.stringify(r[0] && r[0].result); }, function (e) { return t.id + ' ' + t.url + ' → ' + e.message; }); })); })`,
      )
      .catch((e) => 'eval failed: ' + e.message);
    line(null, '(e) 서비스 워커가 보는 유튜브 탭', JSON.stringify(seen));
  }
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, sessionId);
  await cdp.send('Page.reload', {}, sessionId);
  const t1 = Date.now();
  const cleared = await waitFor(async () => {
    const e = await tabletExt();
    return e && e.state === 'connected' && !e.unreached ? 1 : null;
  }, 45000);
  line(!!cleared, '(e) 그 탭을 새로고침하면 알림이 사라짐', cleared ? `${((Date.now() - t1) / 1000).toFixed(1)}초` : '45초 안에 사라지지 않음');
  await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
}

let crashed = null;
try {
  await main();
} catch (e) {
  crashed = e;
  line(false, '실행 중 오류', e && e.message ? e.message : String(e));
} finally {
  await stopChrome().catch(() => {});
  await stopServer().catch(() => {});
  if (KEEP) console.log(`임시 폴더를 남겨 둠: ${TMP}`);
  else rmSync(TMP, { recursive: true, force: true });
}
console.log(failures ? `\n실패 ${failures}건 (${Math.round((Date.now() - T0) / 1000)}초)` : `\n모두 통과 (${Math.round((Date.now() - T0) / 1000)}초)`);
process.exit(failures || crashed ? 1 : 0);
