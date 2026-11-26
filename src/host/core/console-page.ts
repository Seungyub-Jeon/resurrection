/*
 * The Mac's management page (/console, /console/pair): connect tablets and the
 * Chrome extension. Unlike pages.ts this runs in the Mac's current browser, so
 * modern JS/CSS is fine. Everything is inline (no
 * external resources); the CSP allows only this page's nonce'd script and
 * same-origin fetches.
 *
 * Pairing window: the page asks for a new code by itself (`new-code?auto=1`) only
 * while it is visible and only until `autoCodeUntil` (10 minutes after it was
 * opened or after the last "새 코드 받기" click; the server enforces the same
 * window). After that a used or expired code is not replaced until someone clicks.
 *
 * Top of the page, above the QR: an orange bar while an older extension build is
 * knocking (ext.state 'stale', with the three reload steps in the extension card),
 * and a blue bar plus the request card while an extension waits for [허용].
 */
import { escapeHtml } from './pages.js';

const CSS = `
:root{color-scheme:light dark;--bg:#f4f5f7;--card:#ffffff;--fg:#14171a;--muted:#5b6570;--line:#dde1e6;--accent:#2563eb;--accentfg:#ffffff;--ok:#15803d;--okbg:#dcfce7;--warn:#b45309;--warnbg:#fef3c7;--bad:#b91c1c;--badbg:#fee2e2;--bar:#e5e7eb}
@media (prefers-color-scheme:dark){:root{--bg:#0b0d10;--card:#14181d;--fg:#eef1f4;--muted:#9aa4ae;--line:#2a313a;--accent:#60a5fa;--accentfg:#0b0d10;--ok:#4ade80;--okbg:#0f2a19;--warn:#fbbf24;--warnbg:#2d2208;--bad:#f87171;--badbg:#2c1214;--bar:#262d35}}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--fg);font-family:-apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Noto Sans KR","Helvetica Neue",sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:1080px;margin:0 auto;padding:40px 28px 64px}
header{display:flex;align-items:baseline;justify-content:space-between;gap:16px;margin-bottom:24px}
h1{font-size:28px;font-weight:700;margin:0;letter-spacing:-.01em}
.status{font-size:15px;color:var(--muted)}
.status.bad{color:var(--warn)}
.card{background:var(--card);border:1px solid var(--line);border-radius:20px;padding:32px}
.pair{display:grid;grid-template-columns:minmax(260px,400px) 1fr;gap:40px;align-items:center}
@media (max-width:780px){.pair{grid-template-columns:1fr}}
.qr{background:#fff;border-radius:16px;padding:14px;aspect-ratio:1/1;display:flex;align-items:center;justify-content:center}
.qr svg{width:100%;height:100%;display:block}
.qr.off{background:var(--bar);color:var(--muted);font-size:17px;text-align:center;padding:32px;line-height:1.5}
.label{font-size:15px;font-weight:600;color:var(--muted);margin:0 0 8px;text-transform:none}
.code{font-family:ui-monospace,"SF Mono",Menlo,monospace;font-size:clamp(56px,9vw,96px);font-weight:700;letter-spacing:.12em;line-height:1;margin:0 0 14px;white-space:nowrap}
.code .gap{display:inline-block;width:.35em}
.code.off{color:var(--muted);opacity:.45}
.timer{display:flex;align-items:center;gap:12px;font-size:16px;color:var(--muted);margin-bottom:28px}
.bar{flex:1;height:8px;background:var(--bar);border-radius:999px;overflow:hidden}
.bar i{display:block;width:100%;height:100%;background:var(--accent);border-radius:999px;transition:width .25s linear}
.paused{margin:0 0 28px;padding:16px 18px;border-radius:14px;background:var(--bar);font-size:16px;line-height:1.5}
.paused p{margin:0 0 12px;color:var(--muted)}
.url{font-family:ui-monospace,"SF Mono",Menlo,monospace;font-size:clamp(20px,2.6vw,28px);font-weight:600;word-break:break-all;margin:0 0 6px}
.others{font-size:14px;color:var(--muted);margin:0 0 24px}
.others span{font-family:ui-monospace,"SF Mono",Menlo,monospace}
ol{margin:0;padding:0;list-style:none;display:grid;gap:12px}
ol li{font-size:18px;line-height:1.5}
ol b.n{display:inline-block;min-width:1.6em}
.hint{font-size:14px;color:var(--muted);margin-top:4px;line-height:1.5}
button{font:inherit;font-size:15px;padding:8px 14px;border-radius:10px;border:1px solid var(--line);background:transparent;color:var(--fg);cursor:pointer;white-space:nowrap}
button:hover{border-color:var(--accent)}
button:disabled{opacity:.5;cursor:default}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accentfg);font-weight:600}
button.big{font-size:17px;padding:10px 18px}
button.danger{color:var(--bad)}
button.confirm{background:var(--bad);border-color:var(--bad);color:#fff}
button.small{font-size:13px;padding:4px 10px;border-radius:8px}
h2{font-size:20px;margin:36px 0 12px}
.devices{list-style:none;margin:0;padding:0;border:1px solid var(--line);border-radius:16px;background:var(--card);overflow:hidden}
.devices li{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:16px 20px;border-top:1px solid var(--line);font-size:17px}
.devices li:first-child{border-top:0}
.devices li.fresh{background:var(--okbg)}
.devices li.now{box-shadow:inset 4px 0 0 var(--ok)}
.devices .meta{font-size:14px;color:var(--muted);margin-top:2px}
.devices .num{display:inline-block;min-width:2.2em;font-weight:700;color:var(--muted);font-variant-numeric:tabular-nums}
.pill.old{color:var(--warn);border-color:var(--warn)}
.devices .right{display:flex;align-items:center;gap:10px}
.pill{font-size:14px;font-weight:600;padding:4px 10px;border-radius:999px;white-space:nowrap;color:var(--muted);border:1px solid var(--line)}
.pill.on{color:var(--ok);background:var(--okbg);border-color:transparent}
.pill.wait{color:var(--warn);background:var(--warnbg);border-color:transparent}
.pill.stale{color:#fff;background:#c2410c;border-color:transparent}
.pill.on.big{font-size:15px}
.empty{padding:18px 20px;color:var(--muted);font-size:16px}
.tops{position:sticky;top:0;z-index:10}
.topbar{display:block;width:100%;border:0;border-radius:0;text-align:left;font-size:18px;font-weight:600;line-height:1.45;padding:14px 28px;white-space:normal;cursor:pointer}
.topbar:hover{filter:brightness(1.05)}
.topbar .more{font-weight:500;opacity:.85;margin-left:8px;white-space:nowrap}
.topbar.stale{background:#c2410c;color:#fff}
.topbar.req{background:var(--accent);color:var(--accentfg)}
.topbar b.num{font-family:ui-monospace,"SF Mono",Menlo,monospace;letter-spacing:.12em;font-size:1.15em}
.banner{display:flex;align-items:center;justify-content:space-between;gap:16px;background:var(--card);border-bottom:1px solid var(--line);padding:12px 28px;box-shadow:0 6px 20px rgba(0,0,0,.18)}
.banner button{font-weight:600;flex:none}
#bannerlist{display:flex;flex-direction:column;gap:8px;flex:1;min-width:0}
.bline{font-size:19px;font-weight:600;padding:10px 16px;border-radius:12px;background:var(--ok);color:#fff}
.bline.blue{background:var(--accent);color:var(--accentfg)}
@media (prefers-color-scheme:dark){.bline{color:#0b0d10}}
@media (max-width:600px){main{padding:24px 16px 48px}.card{padding:20px;border-radius:16px}.banner{padding:10px 16px}.topbar{padding:12px 16px;font-size:16px}.bline{font-size:16px}.devices li{padding:14px 16px}}
.toast{position:fixed;left:50%;bottom:24px;transform:translate(-50%,calc(100% + 48px));visibility:hidden;background:var(--fg);color:var(--bg);font-size:16px;font-weight:600;padding:12px 20px;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.25);transition:transform .3s ease,visibility .3s;z-index:11;max-width:90vw}
.toast.show{transform:translate(-50%,0);visibility:visible}
.toast.bad{background:var(--bad);color:#fff}
.gone{text-align:center;padding:80px 20px}
.gone p{font-size:19px;color:var(--muted);line-height:1.6}
code{font-family:ui-monospace,"SF Mono",Menlo,monospace;font-size:.92em;background:var(--bar);padding:2px 6px;border-radius:6px;word-break:break-all}
.card.ext{margin-top:36px}
.ext-head{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:6px}
.ext-head h2{margin:0}
.ext .lead{font-size:16px;color:var(--muted);margin:0 0 22px;line-height:1.5}
.ext ol li{font-size:17px}
.ext ol li .line{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:6px}
#reqs .req{background:var(--card);margin:0 0 24px;scroll-margin-top:96px}
.req{border:2px solid var(--accent);border-radius:16px;padding:18px 20px;margin:0 0 22px;display:flex;align-items:center;justify-content:space-between;gap:20px;flex-wrap:wrap}
.req .rcode{font-family:ui-monospace,"SF Mono",Menlo,monospace;font-size:40px;font-weight:700;letter-spacing:.2em;line-height:1.1}
.req .rtext{font-size:16px;line-height:1.5}
.req .warn{color:var(--warn);font-size:14px}
.req .actions{display:flex;gap:10px}
.tokens{list-style:none;margin:22px 0 0;padding:0;border-top:1px solid var(--line)}
.tokens li{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:12px 0;border-bottom:1px solid var(--line);font-size:15px}
.tokens .meta{font-size:13px;color:var(--muted)}
.tokens .right{display:flex;align-items:center;gap:10px}
.extfoot{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:18px}
.extfoot .hint{margin:0;flex:1;min-width:240px}
details.how summary{cursor:pointer;color:var(--muted);font-size:15px;margin-bottom:12px}
.stalebox{border:2px solid #c2410c;border-radius:16px;padding:18px 20px;margin:0 0 22px}
.stalebox .ttl{font-size:17px;font-weight:700;margin:0 0 12px;color:var(--warn)}
.waitline{font-size:16px;margin:0 0 18px;padding:12px 16px;border-radius:12px;background:var(--bar)}
.waitline.bad{background:var(--warnbg);color:var(--warn)}
#extcard{scroll-margin-top:96px}
.copyfield{width:100%;margin-top:10px;font:13px ui-monospace,Menlo,monospace;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit}
[hidden]{display:none!important}
`;

const SCRIPT = `
'use strict';
const $ = (id) => document.getElementById(id);
const H = { 'X-Resurrection-Console': '1' };
let s = null;
let offset = 0;
let ttlMs = 0;
let ttlFor = 0;
let lastQrFor = '';
let known = null;
let connected = new Map();
let fresh = new Set();
let stopped = false;
let pollTimer = 0;
let toastTimer = 0;
let bannerTimer = 0;
let asking = false;
let confirmId = '';
let confirmTimer = 0;
let connectingSince = 0;
const CONNECT_WAIT_MS = 30000;
const OLD_DEVICE_MS = 30 * 86400000;
const baseTitle = document.title;

const now = () => Date.now() + offset;
const visible = () => document.visibilityState === 'visible';

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function toast(text, bad) {
  const t = $('toast');
  t.textContent = text;
  t.className = 'toast show' + (bad ? ' bad' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 5000);
}

// Events that must not be missed (a new device, an extension asking) stack up in the
// banner until "확인" or 30 s after the last one.
function banner(text, kind) {
  const list = $('bannerlist');
  const line = el('div', 'bline' + (kind ? ' ' + kind : ''), text);
  list.append(line);
  while (list.children.length > 3) list.firstChild.remove();
  $('banner').hidden = false;
  document.title = '● ' + baseTitle;
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(closeBanner, 30000);
}

function closeBanner() {
  $('banner').hidden = true;
  $('bannerlist').replaceChildren();
  document.title = baseTitle;
}

function rel(ms) {
  if (!ms) return '아직 없음';
  const d = now() - ms;
  if (d < 45000) return '방금';
  const m = Math.round(d / 60000);
  if (m < 60) return m + '분 전';
  const h = Math.round(m / 60);
  if (h < 48) return h + '시간 전';
  return Math.round(h / 24) + '일 전';
}

function day(ms) {
  const d = new Date(ms);
  return (d.getMonth() + 1) + '월 ' + d.getDate() + '일';
}

function dayTime(ms) {
  const d = new Date(ms);
  return day(ms) + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

async function call(path, method) {
  try {
    const r = await fetch(path, { method: method || 'POST', headers: H, cache: 'no-store', credentials: 'same-origin' });
    if (r.status === 401 || r.status === 403) {
      gone();
      return null;
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { failed: r.status, body: j };
    return j;
  } catch (e) {
    return { failed: 0 };
  }
}

// Two-step buttons: the first click arms for 5 s, the second acts.
function armed(id, btn, label, armedLabel) {
  if (confirmId === id) {
    confirmId = '';
    clearTimeout(confirmTimer);
    return true;
  }
  confirmId = id;
  clearTimeout(confirmTimer);
  confirmTimer = setTimeout(() => {
    confirmId = '';
    if (s) render(s);
  }, 5000);
  btn.textContent = armedLabel;
  btn.className = btn.className.replace(/\\bdanger\\b/, '') + ' confirm';
  return false;
}

// Same names ("iPad (iOS 12.5)") are common: each keeps a fixed #n (pairing order) to tell
// them apart. Show the ones online now first, then the most recently seen; lead each line
// with when it was connected, and suggest removing long-unused ones. The list order and
// the #n therefore differ on purpose.
function compareDevices(a, b) {
  if (!!a.connected !== !!b.connected) return a.connected ? -1 : 1;
  const sa = a.lastSeen || 0;
  const sb = b.lastSeen || 0;
  if (sa !== sb) return sb - sa;
  return (a.n || 0) - (b.n || 0);
}

function renderDevices(list) {
  const ul = $('devices');
  ul.replaceChildren();
  if (!list.length) {
    ul.append(el('li', 'empty', '아직 연결된 태블릿이 없습니다.'));
    return;
  }
  const sorted = [...list].sort(compareDevices);
  for (const d of sorted) {
    const old = !d.connected && d.lastSeen && now() - d.lastSeen > OLD_DEVICE_MS;
    const li = el('li', (fresh.has(d.id) ? 'fresh ' : '') + (d.connected ? 'now' : ''));
    const left = el('div');
    const name = el('div');
    name.append(el('span', 'num', '#' + (d.n || '?')), d.name);
    left.append(name, el('div', 'meta', dayTime(d.createdAt) + '에 연결 · ' + (d.connected ? '지금 접속 중' : '마지막 접속 ' + rel(d.lastSeen))));
    const right = el('div', 'right');
    if (d.connected) right.append(el('span', 'pill on big', '● 지금 연결됨'));
    else if (old) right.append(el('span', 'pill old', '오래 안 씀 — 해제해도 됩니다'));
    else right.append(el('span', 'pill', '연결 안 됨'));
    const key = 'dev:' + d.id;
    const btn = el('button', 'small ' + (confirmId === key ? 'confirm' : 'danger'), confirmId === key ? '해제 확인' : '해제');
    btn.type = 'button';
    btn.title = '이 태블릿의 연결을 끊습니다. 다시 쓰려면 코드를 입력해야 합니다.';
    btn.addEventListener('click', async () => {
      if (!armed(key, btn, '해제', '해제 확인')) return;
      btn.disabled = true;
      const r = await call('/console/api/devices/' + encodeURIComponent(d.id) + '/revoke');
      if (r && !r.failed) {
        toast('#' + (d.n || '?') + ' ' + d.name + ' 연결을 해제했습니다');
        render(r);
      } else if (r) toast('해제하지 못했습니다', true);
    });
    right.append(btn);
    li.append(left, right);
    ul.append(li);
  }
}

function extStateNow(x) {
  const on = x.connections > 0 || x.state === 'connected';
  if (x.state === 'stale') return 'stale';
  if (on) return 'connected';
  if (x.requests.length) return 'pending';
  if (connectingSince) return now() - connectingSince < CONNECT_WAIT_MS ? 'connecting' : 'late';
  return 'none';
}

function renderTopBars(x) {
  const st = x.available && x.state === 'stale';
  $('stalebar').hidden = !st;
  if (st) {
    const v = x.staleVersion && x.staleVersion !== '?' ? '(' + x.staleVersion + ')' : '';
    $('staletext').textContent = '옛 버전 Chrome 확장 프로그램' + v + '이 연결을 시도했습니다. Chrome 확장 프로그램 화면 맨 위의 [업데이트]를 누르세요.';
  }
  const r = x.available && x.requests.length ? x.requests[x.requests.length - 1] : null;
  $('reqbar').hidden = !r;
  if (r) {
    const t = $('reqtext');
    t.replaceChildren('Chrome 확장 프로그램이 연결을 요청합니다. 숫자 ', el('b', 'num', r.code), ' 이 Chrome 화면의 숫자와 같으면 [허용]을 누르세요.');
  }
}

function renderExt(x) {
  $('extcard').hidden = false;
  $('extoff').hidden = x.available;
  $('extbody').hidden = !x.available;
  const pill = $('extpill');
  const st = extStateNow(x);
  if (st === 'connected' || st === 'stale' || st === 'late') connectingSince = st === 'late' ? connectingSince : 0;
  const PILL = {
    stale: ['pill stale', '옛 버전 — 다시 불러오기 필요'],
    connected: ['pill on', '연결됨'],
    pending: ['pill wait', '허용 기다림'],
    connecting: ['pill wait', '연결하는 중…'],
    late: ['pill', '연결 안 됨'],
    none: ['pill', '연결 안 됨'],
  };
  pill.className = PILL[st][0];
  pill.textContent = PILL[st][1];
  renderTopBars(x);
  const reqs = $('reqs');
  reqs.replaceChildren();
  if (!x.available) return;

  const wait = $('extwait');
  // Connected, but some YouTube tab got no working page script (0.3.4+ count them): only a reload of that tab helps.
  const unreached = st === 'connected' && typeof x.unreached === 'number' && x.unreached > 0 ? x.unreached : 0;
  wait.hidden = st !== 'connecting' && st !== 'late' && !unreached;
  wait.className = 'waitline' + (st === 'late' || unreached ? ' bad' : '');
  wait.textContent = unreached
    ? '이 맥의 Chrome에서 유튜브 탭 ' + unreached + '개에 닿지 못했습니다. 그 탭을 새로고침(⌘R)하세요.'
    : st === 'late' ? '아직 연결되지 않았습니다. Chrome 확장 프로그램 화면을 확인하세요.' : '허용했습니다. Chrome 확장 프로그램이 연결하는 중…';

  $('extstale').hidden = st !== 'stale';
  if (st === 'stale') {
    const v = x.staleVersion && x.staleVersion !== '?' ? x.staleVersion : '옛 버전';
    $('stalettl').textContent = '이 맥의 Chrome에 옛 버전(' + v + ')이 남아 있습니다' + (x.wantVersion ? '. 새 버전(' + x.wantVersion + ')으로 다시 불러오세요.' : '. 다시 불러오세요.');
  }

  for (const r of x.requests) {
    const box = el('div', 'req');
    box.id = 'req-' + r.ref;
    const left = el('div');
    left.append(el('div', 'rtext', 'Chrome 확장 프로그램이 연결을 요청합니다 · ' + r.label));
    left.append(el('div', 'rcode', r.code));
    left.append(el('div', 'hint', 'Chrome 화면에 보이는 숫자와 같을 때만 허용하세요.'));
    if (!r.fromExtension) left.append(el('div', 'warn', '이 요청은 Chrome 확장 프로그램이 아닌 프로그램에서 왔을 수 있습니다. 직접 요청하지 않았다면 거절하세요.'));
    const act = el('div', 'actions');
    const ok = el('button', 'primary big', '허용');
    ok.type = 'button';
    ok.addEventListener('click', async () => {
      ok.disabled = true;
      const res = await call('/console/api/ext/requests/' + r.ref + '/approve');
      if (res && !res.failed) {
        connectingSince = now();
        toast('허용했습니다. Chrome 확장 프로그램이 곧 연결됩니다');
        render(res);
      } else if (res) toast('요청이 이미 끝났습니다. Chrome 확장 프로그램에서 다시 요청하세요', true);
    });
    const no = el('button', 'big', '거절');
    no.type = 'button';
    no.addEventListener('click', async () => {
      const res = await call('/console/api/ext/requests/' + r.ref + '/deny');
      if (res && !res.failed) render(res);
    });
    act.append(ok, no);
    box.append(left, act);
    reqs.append(box);
  }

  $('extfolder').textContent = x.folder || '(프로젝트 폴더의 extension 폴더)';
  $('copyfolder').hidden = !x.folder;
  // Once connected (or while the reload steps show), the install steps fold away.
  const how = $('how');
  if ((st === 'connected' || st === 'stale') && !how.dataset.touched) how.open = false;
  if (st === 'none' && !x.tokens.length && !how.dataset.touched) how.open = true;

  const ul = $('tokens');
  ul.replaceChildren();
  ul.hidden = !x.tokens.length;
  for (const t of x.tokens) {
    const li = el('li');
    const left = el('div');
    left.append(el('div', '', '연결 #' + t.id + ' · ' + (t.label || 'Chrome 확장 프로그램')), el('div', 'meta', day(t.createdAt) + ' 연결 · 마지막 사용 ' + (t.connected ? '지금' : rel(t.lastUsed))));
    const right = el('div', 'right');
    right.append(el('span', 'pill' + (t.connected ? ' on' : ''), t.connected ? '연결됨' : '연결 안 됨'));
    const key = 'tok:' + t.id;
    const btn = el('button', 'small ' + (confirmId === key ? 'confirm' : 'danger'), confirmId === key ? '해제 확인' : '해제');
    btn.type = 'button';
    btn.addEventListener('click', async () => {
      if (!armed(key, btn, '해제', '해제 확인')) return;
      const res = await call('/console/api/ext/tokens/' + t.id + '/revoke');
      if (res && !res.failed) {
        toast('Chrome 확장 프로그램 연결 #' + t.id + '을 해제했습니다');
        render(res);
      }
    });
    right.append(btn);
    li.append(left, right);
    ul.append(li);
  }
  $('revokeall').hidden = x.tokens.length < 2;
}

function render(next) {
  const prev = s;
  s = next;
  offset = s.serverNow - Date.now();
  if (s.code && s.expiresAt !== ttlFor) {
    ttlMs = Math.max(1, s.expiresAt - s.serverNow);
    ttlFor = s.expiresAt;
  }
  renderCode();
  $('url').textContent = s.primary.url;
  $('nolan').hidden = !s.noLan;
  const others = $('others');
  others.replaceChildren();
  if (s.others.length) {
    others.append('다른 주소: ');
    s.others.forEach((a, i) => {
      if (i) others.append(', ');
      const sp = el('span', '', a.url);
      sp.title = a.iface;
      others.append(sp);
    });
  }
  others.hidden = !s.others.length;

  if (known) {
    for (const d of s.devices) {
      if (!known.has(d.id)) {
        fresh.add(d.id);
        setTimeout(() => fresh.delete(d.id), 60000);
        banner('새 태블릿이 연결되었습니다: ' + d.name);
      } else if (d.connected && connected.get(d.id) === false) toast(d.name + ' 연결됨');
    }
  }
  known = new Set(s.devices.map((d) => d.id));
  connected = new Map(s.devices.map((d) => [d.id, d.connected]));
  renderDevices(s.devices);

  // A new link request: the blue bar stays while it waits; the tab title flags it too.
  const hadReq = prev && prev.ext ? new Set(prev.ext.requests.map((r) => r.ref)) : null;
  if (hadReq && s.ext.requests.some((r) => !hadReq.has(r.ref))) {
    document.title = '● ' + baseTitle;
    setTimeout(() => $('reqs').firstChild && $('reqs').firstChild.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  }
  if (!s.ext.requests.length && $('banner').hidden) document.title = baseTitle;
  if (prev && prev.ext && prev.ext.connections === 0 && s.ext.connections > 0) toast('Chrome 확장 프로그램이 연결되었습니다');
  renderExt(s.ext);
  tick();
}

function codeLeft() {
  return s && s.code ? Math.max(0, s.expiresAt - now()) : 0;
}

function renderCode() {
  const live = codeLeft() > 0;
  const autoOn = s.autoCodeUntil > now();
  const code = $('code');
  if (live) {
    code.className = 'code';
    code.replaceChildren(s.code.slice(0, 3), el('span', 'gap'), s.code.slice(3));
    code.setAttribute('aria-label', '연결 코드 ' + s.code.split('').join(' '));
    if (s.primary.pairUrl !== lastQrFor) {
      // The SVG is generated by this server from its own URL (no user input).
      $('qr').innerHTML = s.qrSvg;
      lastQrFor = s.primary.pairUrl;
    }
    $('qr').className = 'qr';
  } else {
    code.className = 'code off';
    code.replaceChildren();
    code.setAttribute('aria-label', '연결 코드 없음');
    $('qr').className = 'qr off';
    $('qr').textContent = autoOn && visible() ? '새 코드를 받는 중…' : '새 코드를 받으면 QR 코드가 나타납니다.';
    lastQrFor = '';
  }
  // Paused: past the automatic window, a used or expired code stays gone until a click.
  const paused = !live && !(autoOn && visible());
  code.hidden = !live;
  $('timer').hidden = !live;
  $('paused').hidden = !paused;
}

function tick() {
  if (!s) return;
  const left = codeLeft();
  if (left > 0) {
    const sec = Math.ceil(left / 1000);
    $('left').textContent = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0') + ' 남음';
    $('barfill').style.width = Math.min(100, (left / ttlMs) * 100).toFixed(1) + '%';
  } else {
    if (s.code) renderCode();
    autoCode();
  }
}

/** Replace a missing code by itself, only while visible and inside the window. */
async function autoCode() {
  if (asking || stopped || !s || codeLeft() > 0) return;
  if (!visible() || s.autoCodeUntil <= now()) {
    renderCode();
    return;
  }
  asking = true;
  const r = await call('/console/api/new-code?auto=1');
  asking = false;
  if (r && !r.failed) render(r);
  else if (r && r.failed === 409) {
    s.autoCodeUntil = 0;
    renderCode();
  }
}

function setStatus(text, bad) {
  const st = $('status');
  st.textContent = text;
  st.classList.toggle('bad', !!bad);
}

function gone() {
  stopped = true;
  clearTimeout(pollTimer);
  $('app').hidden = true;
  $('stalebar').hidden = true;
  $('reqbar').hidden = true;
  $('goneaddr').textContent = 'localhost:' + (location.port || '80');
  $('gone').hidden = false;
}

function schedule(ms) {
  if (stopped) return;
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, ms);
}

async function poll() {
  if (stopped) return;
  try {
    const r = await fetch('/console/api/state', { headers: H, cache: 'no-store', credentials: 'same-origin' });
    if (r.status === 401 || r.status === 403) return gone();
    if (!r.ok) throw new Error('HTTP ' + r.status);
    render(await r.json());
    setStatus('Resurrection 연결됨', false);
  } catch (e) {
    setStatus('Resurrection에 연결할 수 없습니다 — 다시 시도하는 중', true);
  }
  // Hidden tabs only keep the lists roughly fresh; they never mint codes.
  schedule(visible() ? 1500 : 15000);
}

async function copy(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg);
    return true;
  } catch (e) {
    return false;
  }
}

async function newCode() {
  const r = await call('/console/api/new-code');
  if (r && !r.failed) render(r);
}
$('newcode').addEventListener('click', newCode);
$('getcode').addEventListener('click', newCode);
$('bannerclose').addEventListener('click', closeBanner);
const copyExtUrl = () => copy('chrome://extensions', 'chrome://extensions 를 복사했습니다. Chrome 주소창에 붙여 넣으세요');
$('copyurl').addEventListener('click', copyExtUrl);
$('copyurl2').addEventListener('click', copyExtUrl);
$('stalebar').addEventListener('click', () => $('extcard').scrollIntoView({ behavior: 'smooth', block: 'start' }));
$('reqbar').addEventListener('click', () => {
  const r = $('reqs').firstChild;
  if (r) r.scrollIntoView({ behavior: 'smooth', block: 'start' });
});
$('reload').addEventListener('click', () => location.reload());
$('copyfolder').addEventListener('click', () => s && s.ext.folder && copy(s.ext.folder, '폴더 경로를 복사했습니다'));
// Only a person's click pins the steps open/closed ('toggle' also fires on load and on our own changes).
$('how').querySelector('summary').addEventListener('click', () => { $('how').dataset.touched = '1'; });
$('extcode').addEventListener('click', async () => {
  const r = await call('/console/api/ext/code');
  if (!r || r.failed) return toast('연결 코드를 만들지 못했습니다', true);
  render(r);
  const f = $('codefield');
  if (await copy(r.connectionCode, '연결 코드를 복사했습니다. Chrome 확장 프로그램 화면의 ‘연결 코드로 연결’ 칸에 붙여 넣으세요')) {
    f.hidden = true;
    f.value = '';
  } else {
    f.hidden = false;
    f.value = r.connectionCode;
    f.select();
    toast('복사하지 못했습니다. 아래 칸의 글자를 직접 복사하세요', true);
  }
});
$('revokeall').addEventListener('click', async (e) => {
  if (!armed('all', e.currentTarget, '모두 해제', '모두 해제 확인')) return;
  const r = await call('/console/api/ext/revoke-all');
  if (r && !r.failed) {
    toast('Chrome 확장 프로그램 연결을 모두 해제했습니다');
    render(r);
  }
});
document.addEventListener('visibilitychange', () => {
  if (visible()) schedule(0);
  else if (s) renderCode();
});

setInterval(tick, 250);
poll();
`;

function shell(nonce: string, title: string, body: string, script: boolean): string {
  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style nonce="${nonce}">${CSS}</style>
</head>
<body>
${body}
${script ? `<script nonce="${nonce}">${SCRIPT}</script>` : ''}
</body>
</html>`;
}

/** Content-Security-Policy for console pages (nonce-bound inline style/script, same-origin fetch only). */
export function consoleCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export function consolePairPage(nonce: string): string {
  return shell(
    nonce,
    'Resurrection 맥 관리 화면',
    `<div class="tops">
<button type="button" class="topbar stale" id="stalebar" role="alert" hidden><span id="staletext"></span><span class="more">방법 보기 ↓</span></button>
<button type="button" class="topbar req" id="reqbar" role="alert" hidden><span id="reqtext"></span><span class="more">요청 보기 ↓</span></button>
<div class="banner" id="banner" role="alert" hidden><div id="bannerlist"></div><button type="button" id="bannerclose">확인</button></div>
</div>
<div class="toast" id="toast" role="status" aria-live="polite"></div>
<main>
<header><h1>맥 관리 화면</h1><span class="status" id="status">불러오는 중…</span></header>
<div id="app">
<div id="reqs"></div>
<section class="card pair">
  <div class="qr off" id="qr" role="img" aria-label="태블릿 연결 QR 코드"></div>
  <div>
    <p class="label">태블릿 연결 코드</p>
    <p class="code off" id="code" hidden></p>
    <div class="timer" id="timer" hidden><div class="bar"><i id="barfill"></i></div><span id="left"></span><button type="button" id="newcode">새 코드</button></div>
    <div class="paused" id="paused" hidden>
      <p>보안을 위해, 이 화면을 열거나 새 코드를 받은 지 10분이 지나면 다 쓴 코드를 저절로 바꾸지 않습니다. 태블릿을 연결하려면 새 코드를 받으세요.</p>
      <button type="button" class="primary big" id="getcode">새 코드 받기</button>
    </div>
    <p class="label">태블릿에서 열 주소</p>
    <p class="url" id="url"></p>
    <p class="others" id="others" hidden></p>
    <p class="others" id="nolan" hidden>이 맥에서 Wi-Fi·이더넷 주소를 찾지 못했습니다. 태블릿과 같은 네트워크에 연결하세요.</p>
    <ol>
      <li><b class="n">①</b>Safari: 태블릿의 카메라로 QR을 찍으면 바로 연결됩니다.</li>
      <li><b class="n">②</b>홈 화면 앱: 앱을 열면 나오는 입력란에 위 코드를 입력하세요.
        <div class="hint">홈 화면 앱은 Safari와 로그인 정보를 따로 보관해서, 홈 화면에 추가한 뒤에는 코드를 한 번 더 입력해야 합니다.</div></li>
    </ol>
  </div>
</section>
<h2>연결된 태블릿</h2>
<ul class="devices" id="devices"></ul>

<section class="card ext" id="extcard" hidden>
  <div class="ext-head"><h2>Chrome 확장 프로그램 (이 맥의 Chrome)</h2><span class="pill" id="extpill">연결 안 됨</span></div>
  <p class="lead">맥의 Chrome에서 재생하는 유튜브를 태블릿으로 조작하려면 Chrome 확장 프로그램을 한 번 설치하고 연결합니다.</p>
  <p class="hint" id="extoff" hidden>Resurrection의 영상 기능(media 모듈)이 꺼져 있어 연결할 수 없습니다.</p>
  <div id="extbody">
    <div class="stalebox" id="extstale" hidden>
      <p class="ttl" id="stalettl">이 맥의 Chrome에 옛 버전이 남아 있습니다.</p>
      <ol>
        <li><b class="n">①</b>Chrome 주소창에 <b>chrome://extensions</b> 를 입력합니다.
          <div class="line"><code>chrome://extensions</code><button type="button" class="small" id="copyurl2">주소 복사</button></div></li>
        <li><b class="n">②</b>화면 맨 위의 <b>[업데이트]</b> 버튼을 누릅니다.
          <div class="hint">글자로 ‘업데이트’라고 적힌 버튼입니다. 압축해제로 불러온 확장 프로그램도 폴더에서 새로 읽습니다.</div></li>
        <li><b class="n">③</b>이 화면에 숫자가 뜨면 <b>[허용]</b>을 누릅니다.</li>
      </ol>
    </div>
    <p class="waitline" id="extwait" hidden></p>
    <details class="how" id="how" open>
      <summary>설치하고 연결하는 방법</summary>
      <ol>
        <li><b class="n">①</b>Chrome에서 확장 프로그램 화면을 열고 오른쪽 위의 <b>개발자 모드</b>를 켭니다.
          <div class="line"><code>chrome://extensions</code><button type="button" class="small" id="copyurl">주소 복사</button></div>
          <div class="hint">주소를 복사해 Chrome 주소창에 붙여 넣으세요.</div></li>
        <li><b class="n">②</b><b>압축해제된 확장 프로그램 로드</b>를 누르고 이 폴더를 고릅니다.
          <div class="line"><code id="extfolder"></code><button type="button" class="small" id="copyfolder">경로 복사</button></div>
          <div class="hint">폴더를 고르는 창에서 ⌘⇧G를 누르고 경로를 붙여 넣으면 바로 갑니다.</div></li>
        <li><b class="n">③</b>저절로 열리는 Chrome 확장 프로그램 화면의 4자리 숫자가 이 화면 맨 위에 나타나면 <b>허용</b>을 누릅니다.</li>
      </ol>
    </details>
    <ul class="tokens" id="tokens" hidden></ul>
    <div class="extfoot">
      <button type="button" id="extcode">연결 코드 복사</button>
      <button type="button" class="danger" id="revokeall" hidden>모두 해제</button>
      <p class="hint">허용 버튼 대신, 복사한 코드를 Chrome 확장 프로그램 화면의 ‘연결 코드로 연결’ 칸에 붙여 넣어도 됩니다. 누를 때마다 새 연결이 하나 생깁니다.</p>
    </div>
    <input class="copyfield" id="codefield" readonly hidden aria-label="연결 코드">
  </div>
</section>
</div>
<section class="card gone" id="gone" hidden>
  <p>이 화면의 연결이 끝났습니다(Resurrection이 다시 시작되었거나 오래 지났습니다).<br>새로고침하면 다시 열립니다. 안 되면 이 맥의 Chrome이나 Safari 주소창에 <code id="goneaddr">localhost</code> 를 직접 입력하세요.</p>
  <p><button type="button" class="primary big" id="reload">새로고침</button></p>
</section>
</main>`,
    true,
  );
}

/**
 * Shown when the page is opened without a valid ticket or session and the request
 * does not qualify for opening by address (a link from elsewhere, an old browser
 * without Sec-Fetch-* headers, …). No script.
 */
export function consoleDeniedPage(nonce: string, expired: boolean, port?: number): string {
  const addr = `localhost:${port ?? 8787}`;
  return shell(
    nonce,
    'Resurrection 맥 관리 화면',
    `<main><section class="card gone">
<h1>${expired ? '링크가 만료되었습니다' : '맥 관리 화면은 주소창에서 엽니다'}</h1>
<p>${expired ? '이 링크는 이미 쓰였거나 시간이 지났습니다.<br>' : ''}이 맥의 Chrome이나 Safari 주소창에 <code>${escapeHtml(addr)}</code> 를 직접 입력하면 열립니다. (링크를 눌러서는 열리지 않습니다.)<br>터미널에서는 <code>npm run pair</code>.</p>
</section></main>`,
    false,
  );
}
