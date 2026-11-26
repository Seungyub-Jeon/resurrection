/*
 * Dev tool (not part of the product): a throwaway Resurrection server with fake
 * `system` / `agents` slices plus a headless-Chrome (CDP) driver. Used by
 * scripts/check-layout.mjs and for taking screenshots of every surface.
 * Needs a built tree (npm run build) and Google Chrome on macOS.
 */
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let QUERY = '';
/** Extra query string for every page load, e.g. '?facetest=1' or '?face=flip&at=10:42:55'. */
export function setQuery(q) {
  QUERY = q || '';
}

// ---------------------------------------------------------------- fake data

const now = () => Date.now();
let seq = 0;
function session(key, over) {
  seq++;
  return {
    key, agent: 'claude', project: key, name: null, cwd: '/Users/me/Project/' + key, status: 'working', waitingFor: null, waitingText: null,
    tool: null, toolDetail: null, message: null, prompt: null, error: null, startedAt: 1700000000000 + seq * 1000, statusSince: now() - 300e3, updatedAt: now(),
    subagents: 0, limited: false, contextPct: 42, terminal: { tty: '/dev/ttys004', program: 'iTerm.app', tmux: false },
    can: { focus: true, interrupt: true, send: true, approve: false, photo: true }, why: {}, requests: 0, photos: 0, lastPhotoAt: null, ...over,
  };
}

export function fakeSessions() {
  seq = 0;
  return [
    session('data-pipeline', { project: 'data-pipeline', tool: 'Bash', toolDetail: 'npm run build && node scripts/check-es5.mjs', prompt: '빌드하고 es5 검사까지 돌려줘', statusSince: now() - 4 * 60e3 }),
    session('mobile-app', { project: 'mobile-app', agent: 'codex', tool: 'Edit', toolDetail: 'src/client/core/shell.ts', prompt: '레일을 세로 화면에서는 아래로', contextPct: 71, statusSince: now() - 63 * 60e3 }),
    session('web-shop', { project: 'web-shop-with-a-very-long-folder-name-that-must-ellipsize', agent: 'agy', status: 'working', limited: true, contextPct: null, statusSince: now() - (23 * 60 + 59) * 60e3 }),
    session('docs', { project: 'docs-site', status: 'waiting', waitingFor: 'input', waitingText: '어떤 방식으로 진행할까요? 1) 전체 2) 일부', statusSince: now() - 12 * 60e3 }),
    session('perm', { project: 'api-gateway', status: 'waiting', waitingFor: 'permission', tool: 'Bash', toolDetail: 'rm -rf ./dist && npm run build', requests: 1, can: { focus: true, interrupt: true, send: false, approve: true }, statusSince: now() - 90e3 }),
    session('codexperm', { project: 'batch-jobs', agent: 'codex', status: 'waiting', waitingFor: 'permission', tool: 'apply_patch', toolDetail: 'src/app.ts', requests: 1, can: { focus: true, interrupt: true, send: false, approve: false }, statusSince: now() - 30e3 }),
    session('done1', { project: 'ui-kit', status: 'done', message: '테스트 238개 통과, 커밋은 하지 않았습니다.', prompt: '테스트 돌려', can: { focus: true, interrupt: false, send: true, approve: false, photo: true }, statusSince: now() - 50 * 60e3, photos: 2, lastPhotoAt: now() - 600e3 }),
    session('err1', { project: 'bridge', status: 'error', error: '컨텍스트 한도를 넘어 멈췄습니다 (rate limit)', can: { focus: true, interrupt: false, send: true, approve: false } }),
  ];
}

export function fakeRequest() {
  return {
    id: 'r1', sessionKey: 'perm', agent: 'claude', project: 'api-gateway', tool: 'Bash', toolDetail: 'rm -rf ./dist && npm run build',
    fields: [
      { key: 'command', text: 'rm -rf ./dist && npm run build &&\n  node scripts/check-es5.mjs && node --test "dist/test/**/*.test.js"' },
      { key: 'description', text: '빌드 산출물을 지우고 다시 만든 뒤 ES5 검사와 테스트를 실행합니다.' },
    ],
    truncated: false, subagent: false, agentType: null, createdAt: now() - 60e3, actionable: true, expiresAt: now() + 240e3, note: '',
  };
}

const LONG = (n, w = 'abc') => w.repeat(n);
const KO = '이것은 아주 긴 한국어 문장으로, 공백이 있는 곳에서만 줄이 바뀌어야 하며 어떤 경우에도 칸을 밀어내거나 화면 밖으로 나가서는 안 됩니다. ';

function adversarialSessions() {
  const names = [
    LONG(12, 'aVeryLongProjectNameWithoutAnySpaces_') + '0123456789',
    KO.repeat(2),
    '\uD83D\uDE80\uD83D\uDD25 launch-pad \uD83E\uDDEA\uD83E\uDDEA\uD83E\uDDEA',
    '\u0645\u0634\u0631\u0648\u0639-\u0627\u062E\u062A\u0628\u0627\u0631 \u65E5\u672C\u8A9E\u30D7\u30ED\u30B8\u30A7\u30AF\u30C8 \uD55C\uAD6D\uC5B4',
    'model-eval-0cdqhupf',
    'x',
    'tab\tand\nnewline\nname',
    LONG(40, '가나다라마바사'),
    'p9', 'p10', 'p11', 'p12',
  ];
  const status = ['working', 'waiting', 'waiting', 'error', 'done', 'working', 'working', 'idle', 'working', 'waiting', 'done', 'error'];
  return names.map((n, i) => session('adv' + i, {
    project: n, agent: ['claude', 'codex', 'agy'][i % 3], status: status[i],
    waitingFor: status[i] === 'waiting' ? (i === 1 ? 'permission' : 'input') : null,
    waitingText: KO.repeat(4), tool: 'mcp__very_long_tool_name_that_never_ends__another_segment__and_another_one', toolDetail: '/private/tmp/' + LONG(60, 'segment/') + '<task-notification><task-id>a4d64f566d04ffc3a</task-id>',
    prompt: ('프롬프트 ' + KO).repeat(40) + '\n'.repeat(5) + LONG(500, 'tokenwithoutspaces'), message: Array.from({ length: 40 }, (_, k) => 'line ' + k + ' ' + KO).join('\n'),
    error: KO.repeat(5), cwd: '/Users/me/' + LONG(80, 'deep/'), contextPct: i % 2 ? 100 : 0, subagents: i === 0 ? 12 : 0,
    statusSince: i === 0 ? now() - 100 * 86400e3 : i === 1 ? now() - 5 * 3600e3 : now() - i * 60e3, requests: i === 1 ? 3 : 0,
    terminal: i % 4 === 0 ? null : { tty: '/dev/ttys' + 100 + i, program: 'iTerm.app', tmux: i % 3 === 0 },
    can: { focus: i % 2 === 0, interrupt: i % 3 === 0, send: i % 2 === 1, approve: i === 1, photo: i % 4 !== 2 },
    why: { focus: KO, interrupt: KO, send: KO, approve: KO, photo: KO },
    photos: i % 2 ? 0 : 123456789, lastPhotoAt: i % 2 ? null : now() - 99 * 86400e3,
  }));
}

function adversarialRequests() {
  const mk = (id, n) => ({
    id, sessionKey: 'adv1', agent: 'codex', project: KO.repeat(2), tool: LONG(30, 'mcp__tool_'), toolDetail: LONG(100, 'detail/'),
    fields: [
      { key: LONG(60, 'key_'), text: Array.from({ length: 40 }, (_, k) => 'line ' + k + ' ' + LONG(60, 'unbroken') + ' ' + KO).join('\n') },
      { key: 'second', text: '\uD83D\uDE80'.repeat(300) },
    ],
    truncated: true, subagent: true, agentType: LONG(30, 'agent-type-'), createdAt: now() - 100 * 86400e3 + n, actionable: n === 0, expiresAt: now() + 3 * 3600e3, note: KO.repeat(3),
  });
  return [mk('ra0', 0), mk('ra1', 1), mk('ra2', 2)];
}

export function fakeModules(handle) {
  let sysCtx = null;
  let agCtx = null;
  const system = { id: 'system', start(ctx) { sysCtx = ctx; ctx.setState({ hostName: 'Mac-mini', devices: [], frontmost: null, frontmostError: null, startedAt: now(), tzOffsetMin: 540 }); } };
  const agents = {
    id: 'agents',
    start(ctx) {
      agCtx = ctx;
      handle.apply('normal');
      handle.setAttention = (on) =>
        ctx.attention('perm', on ? { title: '승인 대기 · api-gateway', detail: 'Bash · rm -rf ./dist && npm run build', surface: 'agents', level: 'urgent' } : null);
      // 사진 보내기: the real tablet route shape, held open until releasePhoto() so the
      // "uploading" state can be measured; release answers like the host and counts the photo.
      ctx.tablet.http('POST', '/photo', async (_req, _res, info) => {
        let body;
        try {
          body = await info.readBody(12 * 1024 * 1024);
        } catch {
          return;
        }
        handle.photoBytes = body.length;
        handle.photoKey = info.query.get('session');
        await new Promise((r) => (handle.releasePhoto = r));
        handle.releasePhoto = null;
        const st = handle.cur;
        if (st && st.sessions) {
          const sessions = st.sessions.map((x) => (x.key === handle.photoKey ? { ...x, photos: (x.photos || 0) + 1, lastPhotoAt: now() } : x));
          handle.cur = { ...st, sessions };
          ctx.setState(handle.cur);
        }
        info.sendJson(200, { ok: true, file: '20261122-104200-a1b2c3.jpg', bytes: body.length, delivered: 'typed' });
      });
    },
  };
  /** Replace only the prompt list of the current agents state. */
  handle.setPrompts = (list) => {
    handle.cur = { ...handle.cur, prompts: list };
    agCtx.setState(handle.cur);
  };
  /** Swap the fake slices: 'normal', 'adversarial' (hostile strings, 12 sessions, 9 prompts) or 'zero'.
   *  The away-mode line follows `tabletApprove`: normal = 'off' (the default), adversarial = 'away-only', zero = 'on'. */
  handle.apply = (name) => {
    const stamp = name + Date.now();
    if (name === 'zero') {
      sysCtx.setState({ hostName: 'Mac-mini', devices: [], frontmost: null, frontmostError: null, startedAt: now(), tzOffsetMin: 540 });
      agCtx.setState((handle.cur = { sessions: [], headless: 0, away: false, tablets: 1, prompts: [], denyPresets: [], reconcile: { enabled: false, ok: true }, tabletApprove: 'on' }));
      agCtx.setSlice('requests', []);
      agCtx.setSlice('usage', { claude: null, codex: null, agy: null });
      return;
    }
    if (name === 'adversarial') {
      sysCtx.setState({ hostName: LONG(20, 'very-long-host-name-'), devices: [], frontmost: null, frontmostError: null, startedAt: now(), tzOffsetMin: 540 });
      agCtx.setState((handle.cur = {
        sessions: adversarialSessions(), headless: 123456, away: true, tablets: 1,
        prompts: ['계속 진행해줘', LONG(30, '아주긴프롬프트'), 'x', KO, 'p5', 'p6', 'p7', 'p8', 'p9'],
        denyPresets: [LONG(30, '아주긴거부문구'), KO],
        reconcile: { enabled: true, ok: false, error: KO.repeat(4) },
        tabletApprove: 'away-only',
      }));
      agCtx.setSlice('requests', adversarialRequests().map((r) => ({ ...r, id: r.id + stamp })));
      agCtx.setSlice('usage', {
        claude: { updatedAt: now(), contextPct: 100, costUsd: 1e6, reason: LONG(30, '사유'), limits: [{ key: '5h', label: LONG(5, '아주긴라벨'), pct: 100, resetsAt: now() - 1000 }, { key: '7d', label: '7일', pct: 0, resetsAt: now() + 400 * 86400e3 }] },
        codex: { updatedAt: now(), contextPct: 0, costUsd: null, limits: [] , reason: KO},
        agy: { reason: LONG(40, '지원 안 됨 ') },
      });
      return;
    }
    sysCtx && sysCtx.setState({ hostName: 'Mac-mini', devices: [], frontmost: null, frontmostError: null, startedAt: now(), tzOffsetMin: 540 });
    agCtx.setState((handle.cur = { sessions: fakeSessions(), headless: 1, away: false, tablets: 1, prompts: ['계속 진행해줘', '테스트를 돌려줘', '변경 사항을 커밋해줘'], denyPresets: ['다른 방법으로', '멈추고 기다려'], reconcile: { enabled: false, ok: true }, tabletApprove: 'off' }));
    agCtx.setSlice('requests', [{ ...fakeRequest(), id: 'r' + stamp }, { ...fakeRequest(), id: 'rn' + stamp, sessionKey: 'codexperm', agent: 'codex', project: 'batch-jobs', tool: 'apply_patch', actionable: false, expiresAt: null, note: 'Codex 요청은 훅이 터미널을 붙잡고 있어 태블릿에서 답할 수 없습니다.', subagent: false }]);
    agCtx.setSlice('usage', {
      claude: { updatedAt: now(), contextPct: 42, costUsd: 1.2, limits: [{ key: '5h', label: '5시간', pct: 62, resetsAt: now() + 3 * 3600e3 }, { key: '7d', label: '7일', pct: 84, resetsAt: now() + 3 * 86400e3 }] },
      codex: { updatedAt: now(), contextPct: 10, costUsd: null, limits: [{ key: '5h', label: '5시간', pct: 20, resetsAt: now() + 2 * 3600e3 }, { key: '7d', label: '7일', pct: 96, resetsAt: now() + 5 * 86400e3 }] },
      agy: null,
    });
  };
  return [system, agents];
}

export async function startFixtureServer(extraModules = []) {
  const { createServer } = await import(join(ROOT, 'dist/src/host/core/server.js'));
  const media = (await import(join(ROOT, 'dist/src/host/modules/media/index.js'))).default;
  const handle = {};
  const home = mkdtempSync(join(tmpdir(), 'rz-ui-'));
  writeFileSync(join(home, 'config.json'), '{}');
  const server = await createServer({ home, host: '127.0.0.1', port: 0, modules: [...fakeModules(handle), media, ...extraModules], logLevel: 'silent', assetsDir: join(ROOT, process.env.ASSETS_DIR || 'dist/client') });
  const { port } = await server.start();
  return { server, port, handle, home, async close() { await server.close(); rmSync(home, { recursive: true, force: true }); } };
}

// ---------------------------------------------------------------- Chrome over CDP

export async function launchChrome() {
  const dir = mkdtempSync(join(tmpdir(), 'rz-chrome-'));
  const port = 9300 + Math.floor(Math.random() * 600);
  const proc = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' });
  let targets;
  for (let i = 0; i < 60; i++) {
    try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); if (targets.length) break; } catch { /* retry */ }
    await sleep(200);
  }
  const page = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.once('open', r));
  let id = 0;
  const pend = new Map();
  ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pend.set(i, (m) => (m.error ? rej(new Error(method + ': ' + JSON.stringify(m.error))) : res(m.result))); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
  const api = {
    send,
    async eval(expr) { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400)); return r.result.value; },
    async viewport(w, h) { await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }); await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }); },
    async shot(file) { const r = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(file, Buffer.from(r.data, 'base64')); },
    touch: (type, x, y) => send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }] }),
    async tap(x, y) { await api.touch('touchStart', x, y); await sleep(40); await api.touch('touchEnd', 0, 0); },
    /** Put a local file into the first <input type=file> matching `sel` (fires `change`, like a real pick). */
    async setFile(sel, path) {
      const doc = await send('DOM.getDocument', { depth: 0 });
      const q = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: sel });
      if (!q.nodeId) throw new Error('no element: ' + sel);
      await send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [path] });
    },
    /** Tap the centre of the first visible element matching a selector. */
    async tapSel(sel) {
      const r = await api.eval(`(function(){var a=document.querySelectorAll(${JSON.stringify(sel)});for(var i=0;i<a.length;i++){var b=a[i].getBoundingClientRect();if(b.width>0&&b.height>0){var cx=b.left+b.width/2,cy=b.top+b.height/2;var t=document.elementFromPoint(cx,cy);if(t&&(t===a[i]||a[i].contains(t)))return [cx,cy];}}return null;})()`);
      if (!r) throw new Error('no visible element: ' + sel);
      await api.tap(r[0], r[1]);
      await sleep(250);
    },
    close() { try { ws.close(); } catch { /* */ } proc.kill('SIGKILL'); setTimeout(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* */ } }, 800); },
  };
  return api;
}

/** Pair this Chrome with the fixture server and load the app. */
export async function openTablet(chrome, fx, theme) {
  const code = fx.server.mintPairingCode().code;
  const res = await fetch(`http://127.0.0.1:${fx.port}/pair?c=${code}`, { redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 (iPad; CPU OS 12_5_8 like Mac OS X)' } });
  const [name, value] = res.headers.get('set-cookie').split(';')[0].split('=');
  await chrome.send('Network.setCookie', { name, value, domain: '127.0.0.1', path: '/' });
  await chrome.send('Page.navigate', { url: `http://127.0.0.1:${fx.port}/pair` });
  await sleep(300);
  if (theme) await chrome.eval(`localStorage.setItem('rz.theme', ${JSON.stringify(theme)})`);
  await chrome.send('Page.navigate', { url: `http://127.0.0.1:${fx.port}/${QUERY}` });
  for (let i = 0; i < 60; i++) { await sleep(200); if (await chrome.eval('!!window.__rzBooted').catch(() => false)) break; }
  await sleep(600);
}

export async function setTheme(chrome, fx, theme) {
  await chrome.eval(`localStorage.setItem('rz.theme', ${JSON.stringify(theme)})`);
  await chrome.send('Page.navigate', { url: `http://127.0.0.1:${fx.port}/${QUERY}` });
  for (let i = 0; i < 60; i++) { await sleep(200); if (await chrome.eval('!!window.__rzBooted').catch(() => false)) break; }
  await sleep(600);
}

/**
 * A small real JPEG for upload checks: the 2x1 probe embedded in the client (EXIF orientation 6),
 * so the client's rotate / re-encode path runs. Written to a temp file; returns its path.
 */
export function sampleJpegFile() {
  const src = readFileSync(join(ROOT, 'src/client/surfaces/agents/photo.ts'), 'utf8');
  const m = /var PROBE =\s*'data:image\/jpeg;base64,' \+\s*([\s\S]*?);\n/.exec(src);
  if (!m) throw new Error('probe JPEG not found in photo.ts');
  const dir = mkdtempSync(join(tmpdir(), 'rz-photo-'));
  const file = join(dir, 'sample.jpg');
  writeFileSync(file, Buffer.from(m[1].replace(/['+\s]/g, ''), 'base64'));
  return file;
}

// ---------------------------------------------------------------- fake media extension

const SENTENCES = [
  '안녕하세요, 오늘은 열역학 제2법칙에 대해 이야기해 보겠습니다.',
  'So the first thing to notice is that entropy never decreases in a closed system.',
  '이 말이 처음에는 조금 추상적으로 들릴 수 있습니다.',
  "Let's look at a simple example with two boxes of gas.",
  '상자 두 개를 연결하면 기체는 저절로 섞입니다.',
];

/**
 * Open the extension socket the way extension/lib/hub.js does: a media token from the
 * server, then the in-band handshake (check the server's proof, send the token, wait for ready).
 */
async function connectFakeExtension(fx) {
  const token = fx.server.mintMediaToken('ui fixture').token;
  const ws = new WebSocket(`ws://127.0.0.1:${fx.port}/local/media/ext`, { headers: { origin: 'chrome-extension://gnpkoffmpfkoegcpniiekcanadjpimlm' } });
  await new Promise((r) => ws.once('open', r));
  const nonce = randomBytes(32).toString('base64url');
  const want = createHmac('sha256', createHash('sha256').update(token).digest()).update('rz-media-server-v1:' + nonce).digest('base64url');
  await new Promise((resolve, reject) => {
    const onMsg = (d) => {
      const m = JSON.parse(d.toString());
      if (m.t === 'proof') {
        if (m.proof !== want) return reject(new Error('fake extension: bad server proof'));
        ws.send(JSON.stringify({ t: 'token', token }));
      } else if (m.t === 'ready') {
        ws.off('message', onMsg);
        resolve();
      }
    };
    ws.on('message', onMsg);
    ws.once('close', (code) => reject(new Error('fake extension: closed during handshake ' + code)));
    ws.send(JSON.stringify({ t: 'auth', v: 1, id: token.slice(0, 8), nonce }));
  });
  return ws;
}

/** Connect a fake browser extension that reports a paused video with captions and chapters. */
export async function attachFakeVideo(fx) {
  const ws = await connectFakeExtension(fx);
  const send = (m) => ws.send(JSON.stringify(m));
  ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.t === 'cmd') send({ t: 'result', id: m.id, ok: true }); });
  let pos = 612.4;
  const KOL = KO;
  return {
    load(adv = false) {
      const lines = [];
      let t = 2;
      for (let i = 0; i < 400; i++) { lines.push([t, t + 3, adv ? (i % 3 === 0 ? 'u'.repeat(400) : KO.repeat(6)) : SENTENCES[i % SENTENCES.length]]); t += 3.3; }
      send({ t: 'hello', proto: 2, ext: { version: '0.2.0' } });
      send({ t: 'meta', tab: 1, meta: { videoId: 'abc', url: 'https://www.youtube.com/watch?v=abc', title: adv ? 'T'.repeat(300) : '열역학 제2법칙 — 시간의 화살은 왜 한 방향인가', channel: adv ? 'C'.repeat(120) : 'MIT OpenCourseWare', duration: adv ? 100 * 3600 + 59 : 3 * 3600 + 124, live: false, chapters: adv ? [{ t: 0, title: 'ch'.repeat(200) }, { t: 95, title: KO.repeat(3) }, { t: 610, title: 'z'.repeat(300) }] : [{ t: 0, title: '시작' }, { t: 95, title: '열역학이란' }, { t: 610, title: '엔트로피의 정의' }], chaptersFrom: 'description', can: { seek: true, rate: true, volume: true, captions: true, chapters: true, next: true, prev: true, loop: true } } });
      send({ t: 'captions', tab: 1, c: { state: 'ok', path: 'intercept', lang: 'ko', auto: true, translated: false, on: true }, lines });
      send({ t: 'tick', tab: 1, s: { pos, playing: false, rate: 1, volume: 0.8, muted: false, ad: false, ended: false } });
    },
    close() { try { ws.close(); } catch { /* */ } },
  };
}
