/*
 * Server-rendered HTML pages. The pairing, not-paired, unknown-host and
 * unsupported pages are plain HTML forms with inline CSS so they work on the
 * oldest browsers without JavaScript.
 */

/** Bumped when the index template changes in a way that should reload tablets. */
export const INDEX_TEMPLATE_VERSION = '2';

/** Browser-chrome colours; must equal color-bg of theme-dark.json / theme-light.json (test/theme.test.mjs). */
export const THEME_COLOR_DARK = '#0b0b0c';
export const THEME_COLOR_LIGHT = '#ffffff';

export function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const HEAD = `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Resurrection">
<meta name="theme-color" content="${THEME_COLOR_DARK}">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="format-detection" content="telephone=no">`;

const PLAIN_CSS = `
html,body{margin:0;padding:0;background:#0b0d10;color:#d8dde3;font-family:-apple-system,"Helvetica Neue",Helvetica,"Apple SD Gothic Neo","Noto Sans KR",sans-serif;-webkit-text-size-adjust:100%}
.wrap{max-width:560px;margin:0 auto;padding:48px 24px}
h1{font-size:30px;font-weight:600;margin:0 0 16px}
p{font-size:19px;line-height:1.5;margin:0 0 14px;color:#aab3bd}
.err{color:#ff8f7a}
form{margin:28px 0 0}
label{display:block;font-size:17px;margin:0 0 8px;color:#aab3bd}
input[type=text]{display:block;width:100%;box-sizing:border-box;-webkit-box-sizing:border-box;font-size:34px;letter-spacing:6px;padding:14px 16px;border:2px solid #3a434d;border-radius:10px;background:#14181d;color:#fff;text-transform:uppercase;-webkit-appearance:none}
button{display:block;width:100%;margin:16px 0 0;font-size:22px;padding:16px;border:0;border-radius:10px;background:#3b82c4;color:#fff;-webkit-appearance:none}
a{color:#7fb8ee}
small{display:block;margin-top:32px;font-size:15px;color:#6b7580}
.mac{margin:0 0 36px;padding:20px 22px;border:2px solid #3b82c4;border-radius:14px;background:#111a24}
.mac p{margin:0 0 14px;color:#d8dde3}
a.big{display:block;text-align:center;font-size:22px;font-weight:600;padding:16px;border-radius:10px;background:#3b82c4;color:#fff;text-decoration:none}
code{font-family:Menlo,monospace;font-size:.95em;color:#fff}
`;

function page(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="ko">
<head>
${HEAD}
<title>${escapeHtml(title)}</title>
<style>${PLAIN_CSS}</style>
</head>
<body><div class="wrap">
${body}
</div></body>
</html>`;
}

function codeForm(error?: string): string {
  return `${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
<form method="get" action="/pair">
<label for="c">연결 코드</label>
<input type="text" id="c" name="c" maxlength="12" autocomplete="off" autocorrect="off" autocapitalize="characters" spellcheck="false">
<button type="submit">연결</button>
</form>`;
}

/** Every failure ends with the same next step, so the person always knows where to look. */
const NEW_CODE_HINT = '맥 화면에서 새 코드를 확인하세요.';

/** Error line for a failed pairing attempt (`PairingCodes.redeem` result). */
export function pairErrorMessage(why: 'wrong' | 'used' | 'expired'): string {
  if (why === 'used') return `이미 사용한 코드입니다. ${NEW_CODE_HINT}`;
  if (why === 'expired') return `시간이 지난 코드입니다. ${NEW_CODE_HINT}`;
  return `코드가 맞지 않습니다. 맥 화면의 6자리 코드를 다시 확인하세요.`;
}

export function pairPage(error?: string): string {
  return page(
    '태블릿 연결',
    `<h1>태블릿 연결</h1>
<p>맥 화면의 6자리 코드를 입력하세요. 맥 화면의 QR 코드를 찍으면 입력 없이 바로 연결됩니다.</p>
<p>코드가 보이지 않거나 시간이 지났으면 맥 화면에서 <b>새 코드</b>(또는 <b>새 코드 받기</b>) 버튼을 누르세요.</p>
${codeForm(error)}`,
  );
}

/**
 * How a browser on the Mac itself reached `/` without a device cookie. `link` is a
 * same-origin path to the Mac's management page (only when the Host is one the
 * console accepts, so the click passes its checks); otherwise `address` is what to
 * type instead (e.g. "localhost:8787").
 */
export interface MacVisit {
  link: string | null;
  address: string;
}

function macBox(mac: MacVisit): string {
  if (mac.link) {
    return `<div class="mac"><p>이 맥에서 여셨나요? 태블릿 연결, Chrome 확장 프로그램 연결은 맥 관리 화면에서 합니다.</p>
<a class="big" href="${escapeHtml(mac.link)}">맥 관리 화면 열기</a></div>`;
  }
  return `<div class="mac"><p>이 맥에서 여셨나요? 맥 관리 화면은 이 맥의 Chrome이나 Safari 주소창에 <code>${escapeHtml(mac.address)}</code> 를 직접 입력하면 열립니다.</p></div>`;
}

/** `mac` is set only when the request came from this Mac itself (loopback). */
export function notPairedPage(mac?: MacVisit): string {
  return page(
    '아직 연결되지 않은 태블릿',
    `${mac ? macBox(mac) : ''}<h1>아직 연결되지 않은 태블릿입니다</h1>
<p>이 태블릿은 아직 이 맥과 연결되지 않았거나, 연결이 해제되었습니다.</p>
<p>맥 화면의 QR 코드를 찍거나, 맥 화면의 6자리 코드를 아래에 입력하세요.</p>
<p><b>홈 화면에 추가한 앱</b>은 Safari와 로그인 정보를 따로 보관합니다. 홈 화면에 추가한 뒤에는 코드를 한 번 더 입력해야 합니다.</p>
${codeForm()}
<small>Safari의 방문 기록과 웹사이트 데이터를 지우거나 개인정보 보호 모드로 열면 다시 연결해야 합니다.</small>`,
  );
}

/**
 * The Host header named something other than this Mac (a stale bookmark with an old
 * name, a typo, or a DNS-rebinding page). Plain HTML, no script, nothing echoed back.
 */
export function unknownHostPage(): string {
  return page(
    '열 수 없는 주소',
    `<h1>이 주소 이름으로는 열 수 없습니다</h1>
<p>맥 화면에 보이는 숫자 주소(예: http://192.168.0.10:8787)로 여세요.</p>`,
  );
}

export function unsupportedPage(): string {
  return page(
    '지원하지 않는 브라우저',
    `<h1>지원하지 않는 브라우저</h1>
<p>이 브라우저에서는 화면을 시작할 수 없습니다.</p>
<p>공식 지원: iOS 10.3 이상 Safari, 안드로이드 5 이상 Chrome.<br>최선 지원: iOS 9.3 Safari, 안드로이드 4.4의 Chrome 81.</p>
<p>JavaScript가 꺼져 있다면 켜 주세요. 안드로이드 4.4 기본 브라우저 대신 Chrome을 써 보세요.</p>
<p><a href="/">다시 시도</a></p>`,
  );
}

export function rateLimitedPage(): string {
  return page('잠시 후 다시 시도', `<h1>잠시 후 다시 시도하세요</h1><p>연결 시도가 너무 많습니다. 1분 뒤에 다시 시도하세요.</p><p><a href="/pair">돌아가기</a></p>`);
}

export function notFoundPage(): string {
  return page('찾을 수 없음', `<h1>찾을 수 없습니다</h1><p><a href="/">처음으로</a></p>`);
}

/**
 * The app shell for paired tablets. The inline script is ES3-safe: it sends
 * browsers lacking the basics to /unsupported and shows a fallback message if
 * the bundle never boots (e.g. a syntax error on a browser below the floor).
 */
/** Chooses light/dark before first paint (same rules as src/client/core/theme.ts; ES3-safe, no flash). */
const THEME_SCRIPT = `(function(){try{var d=document.documentElement,m=null,r=null;try{m=localStorage.getItem('rz.theme');r=localStorage.getItem('rz.theme.r');}catch(e){}
if(m!=='auto'&&m!=='light'&&m!=='dark'){var x=/(?:^|;\\s*)rz_theme=(auto|light|dark)/.exec(document.cookie||'');m=x?x[1]:'auto';}
var l;if(m==='light'){l=1;}else if(m==='dark'){l=0;}else{var q=window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)');if(q&&q.media&&q.media!=='not all'){l=!q.matches;}else if(r==='light'||r==='dark'){l=r==='light';}else{var h=new Date().getHours();l=h>=7&&h<19;}}
if(l){d.className+=(d.className?' ':'')+'rz-light';var t=document.querySelector('meta[name=theme-color]');if(t){t.setAttribute('content','${THEME_COLOR_LIGHT}');}}}catch(e){}})();`;

/** `weightBytes` is the gzip size of app.js + app.css; shown honestly on the ambient screen. */
export function indexPage(build: string, idleReloadMinutes: number, weightBytes = 0): string {
  const b = escapeHtml(build);
  return `<!DOCTYPE html>
<html lang="ko" data-build="${b}" data-idle-reload="${Number(idleReloadMinutes) || 0}" data-weight="${Math.max(0, Math.round(Number(weightBytes) || 0))}">
<head>
${HEAD}
<title>Resurrection</title>
<link rel="stylesheet" href="/assets/app.css?v=${b}">
<script>${THEME_SCRIPT}</script>
</head>
<body>
<div id="app"></div>
<div id="boot" style="position:fixed;left:0;right:0;top:40%;text-align:center;color:#6b7580;font:18px -apple-system,Helvetica,sans-serif">불러오는 중…</div>
<noscript><p style="color:#d8dde3;font:20px sans-serif;padding:40px">JavaScript가 필요합니다. <a href="/unsupported" style="color:#7fb8ee">자세히</a></p></noscript>
<script>
window.onerror=function(m){window.__rzError=String(m);};
(function(){
var ok=!!(window.JSON&&window.XMLHttpRequest&&document.addEventListener&&Function.prototype.bind&&Array.prototype.forEach);
if(!ok){location.replace('/unsupported');return;}
setTimeout(function(){if(window.__rzBooted){return;}var b=document.getElementById('boot');if(!b){return;}
b.innerHTML='화면을 시작하지 못했습니다.<br><a style="color:#7fb8ee" href="/">다시 시도</a> · <a style="color:#7fb8ee" href="/unsupported">자세히</a>'+(window.__rzError?'<br><small>'+String(window.__rzError).replace(/</g,'&lt;')+'</small>':'');},15000);
})();
</script>
<script src="/assets/app.js?v=${b}"></script>
</body>
</html>`;
}

/** Web app manifest for "add to home screen" (public zone: browsers fetch it without cookies). */
export function manifestJson(): string {
  return JSON.stringify({
    name: 'Resurrection',
    short_name: 'Resurrection',
    description: '낡은 태블릿을 맥의 터치 화면으로',
    lang: 'ko',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: THEME_COLOR_DARK,
    theme_color: THEME_COLOR_DARK,
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    ],
  });
}
