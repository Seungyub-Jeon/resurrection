# Resurrection — 구조 계약

구현하는 모든 에이전트가 따르는 계약이다. 여기 적힌 인터페이스를 바꿔야 하면 이 문서를 먼저 고친다. 배경과 이유는 `STRATEGY.md`, 근거는 `RESEARCH.md`.

## 1. 구성

```
태블릿 브라우저 (ES5 화면)  ──WebSocket / 롱폴──▶  호스트 서버 (Node 22, TypeScript)
                                                   ├─ core: 인증, 상태 저장소, 디렉터, 모듈 로더
                                                   ├─ modules/agents ◀── bridge 훅 스크립트 (loopback)
                                                   ├─ modules/media  ◀── 브라우저 확장 (loopback WebSocket)
                                                   └─ modules/system
```

## 2. 디렉터리

```
src/shared/            호스트와 클라이언트가 함께 쓰는 프로토콜 타입과 상수
src/host/core/         http, ws, longpoll, auth, store, director, modules, config, platform
src/host/modules/<id>/ 호스트 모듈 (agents, media, system …)
src/client/core/       transport, store, dom, shell(마스트헤드), theme, input, watchdog, clock(호스트 시각 표시), toast(알림 표시), layout.css, tokens.json, theme-dark.json, theme-light.json
src/client/surfaces/<id>/  서피스 (agents, watch, ambient …)
bridge/                에이전트 훅 브리지 스크립트 (설치 도구는 src/host/hooks.ts, §13)
extension/             Chromium MV3 확장
scripts/               빌드, ES5 검사
test/                  node:test
docs/
```

단일 npm 패키지다. 런타임 의존성은 최소로 한다(`ws` 정도). 전역 설치를 요구하지 않는다.

빌드 산출물(1단계 구현 기준): 호스트는 `tsc`로 `dist/src/…`, 테스트는 `dist/test/…`, 클라이언트는 `dist/client/app.js`·`app.css`·`build.json`. 런타임 의존성은 `ws`와 QR용 `uqr`(터미널 출력과 맥 관리 화면의 SVG) 두 개다.

## 3. 클라이언트 제약 (가장 낡은 기기 기준)

- 산출물은 **ES5 문법**이어야 한다. `npm run check:es5`가 번들을 ES5로 파싱해 검증하고, 실패하면 빌드 실패다.
- 클라이언트 빌드: `tsc --target ES5`(ES 모듈 유지) → esbuild 번들(iife, target es5) → 검사. 검사는 ES5 파서(acorn `ecmaVersion: 5`)로 번들을 읽고, 블록 안의 함수 선언(구형 V8의 strict 모드에서 문법 오류)도 거부한다.
- 폴리필을 넣을 때는 `src/client/polyfills/<이름>.ts`에 두고 `main.ts`가 가장 먼저 가져오게 하며, 파일 첫 줄에 `/*! rz-polyfill: Object.assign */` 같은 표지를 단다. 검사 스크립트는 번들에 그 표지가 있을 때만 해당 이름을 허용한다. 1단계 코어는 폴리필이 필요 없다.
- 문법 변환만으로는 부족하다. 다음은 폴리필을 번들에 넣지 않았다면 쓰지 않는다: `Promise`, `fetch`, `Map`, `Set`, `Symbol`, `Proxy`, `Object.assign`, `Array.from`, `Array.prototype.find/includes`, `String.prototype.includes/startsWith/padStart`, `requestAnimationFrame` 외의 최신 타이밍 API. 검사 스크립트가 금지 식별자도 함께 잡는다. `Proxy`는 폴리필이 불가능하므로 무조건 금지다.
- 프레임워크를 쓰지 않는다. `src/client/core/dom`의 작은 헬퍼로 DOM을 만든다.
- CSS는 flexbox까지만 쓴다. Grid, 사용자 정의 속성(`var()`), `vh`, `env()`를 쓰지 않는다. 디자인 값은 빌드 시점에 풀어 넣는다.
- 셸은 `position: fixed; top/right/bottom/left: 0`으로 잡는다. 높이는 `window.innerHeight`를 측정해 보정한다.
- 입력은 Touch Events 기반의 자체 탭·길게 누르기 감지를 쓴다. 마우스도 받는다. 되돌릴 수 없는 동작은 길게 누르기다.
- 화면에서 바뀐 부분만 갱신한다. 애니메이션은 `transform`과 `opacity`만 쓴다.
- 번들은 gzip 100KB 이하를 목표로 한다.
- 워치독: 연결이 끊기면 "오래된 데이터" 표시를 띄운다. 서버의 빌드 ID가 바뀌면 새로고침한다. 구형 Safari의 메모리 누수에 대비해, 사용자가 조작하지 않을 때 주기적으로(기본 60분) 전체 새로고침한다. 앱이 스스로 하는 새로고침(`requestReload`를 거치는 모든 경우, 곧 워치독의 `beforeReload`가 불리는 경우) 뒤에는 새로고침 직전에 보던 화면에서 시작한다(§ 수동 선택 규칙).
- 번인 대비: 어두운 기본 테마, 몇 분마다 1~2px 이동, 유휴 감광.

## 4. 프로토콜

WebSocket과 롱폴이 같은 JSON 봉투를 쓴다.

서버 → 클라이언트

| `t` | 내용 |
| :--- | :--- |
| `hello` | `{build, deviceId, serverTime, pollMs}` |
| `state` | `{rev, slices: {<id>: value}}` 연결 직후 전체 상태 |
| `patch` | `{rev, slice, value}` 슬라이스 하나를 통째로 교체 |
| `ack` | `{id, ok, result?, error?}` 액션 응답 |
| `ping` | `{ts}` 20초마다 |

클라이언트 → 서버

| `t` | 내용 |
| :--- | :--- |
| `act` | `{id, module, name, args}` |
| `pong` | `{ts}` |
| `view` | `{surface, visible}` 지금 보고 있는 서피스 |

- 봉투는 평평하다: `{"t":"patch","rev":12,"slice":"system","value":{…}}`. 타입은 `src/shared/protocol.ts`.
- 클라이언트는 놓친 이벤트를 재생하지 않는다. 다시 붙으면 `state`를 새로 받는다.
- 롱폴: `GET /api/poll?sid=S&rev=N`(변경이 있을 때까지 최대 25초 대기) → `{sid, msgs:[…]}`. `sid`가 없거나 서버가 모르면 새 세션을 만들고 `hello`+`state`부터 준다. `rev`는 클라이언트가 적용한 가장 높은 리비전이며, 서버가 마지막으로 보낸 값과 다르면(응답 유실) `state`를 다시 보낸다. `POST /api/send` 본문은 `{sid, msgs:[…]}`, `ack`는 다음 폴 응답으로 온다. 모르는 `sid`면 409.
- `GET /api/alive`(태블릿 구역): 워치독이 새로고침 전에 서버가 살아 있는지 확인한다.
- 같은 슬라이스의 방송은 코어가 250ms에 한 번으로 묶는다(처음 것은 즉시, 마지막 값은 반드시 전달). 그래서 `patch.rev`는 그 슬라이스가 마지막으로 바뀐 리비전이고, 슬라이스끼리는 순서가 뒤바뀔 수 있다. 클라이언트는 슬라이스별 리비전으로 오래된 patch를 버린다.
- WebSocket 종료 코드: 4401 미페어링, 4403 해제됨, 1001 서버 종료, 1009 프레임이 너무 큼(태블릿 `/ws`는 받는 프레임 1 MiB까지, 로컬 모듈 소켓은 경로마다 §6).
- 보내기 역압: 한 WebSocket 연결에 1 MB 넘게 쌓여 있으면 그동안의 `patch`는 버리고 그 연결을 "오래됨"으로 표시한다. 쌓인 것이 빠지면 다음 메시지 앞에 전체 `state`를 한 번 보낸다(재접속과 같은 재동기화, `ws.ts`). 롱폴은 해당 없음.
- 코어 슬라이스: `director`(§7), `core`(`{modules:[{id, ok, error?}]}` 모듈 상태).
- 슬라이스는 작게 유지한다. 자주 바뀌는 값(재생 위치 등)은 별도 슬라이스로 분리하고 초당 4회 이하로 조절한다.

## 5. 접근 통제

리스너는 하나(기본 포트 8787)이고 경로로 구역을 나눈다.

| 구역 | 경로 | 조건 |
| :--- | :--- | :--- |
| 공개 | `/pair`, `/unsupported`, `/manifest.webmanifest`, 아이콘, `/favicon.ico` | 자격 증명 없음. `Host` 허용 목록(아래). 페어링 시도는 속도 제한 |
| 태블릿 | `/`, `/assets/*`, `/api/*`(모듈 경로 `/api/m/<id>/*` 포함), `/ws` | 페어링된 기기 쿠키 `rz_device`만(`?token=` 쿼리 로그인은 없다: URL의 토큰은 기록에 남는다). `Host` 허용 목록 |
| 로컬 | `/local/<id>/*` (media 제외) | 원격 주소가 loopback이고, 요청이 로컬 비밀값으로 서명됨(`X-RZ-Auth-Ts/Nonce/Body/Sig`, `local-proof.ts`). `Origin`이 있으면 `config.allowedOrigins`에 있어야 한다. 비밀값을 그대로 보내는 길은 없다 |
| 미디어 | `/local/media/*` | loopback, 그리고 서명된 요청 **또는** 헤더 `X-Resurrection-Media-Token`의 미디어 토큰. `Origin`은 `allowedOrigins`와 고정된 Watch 확장 출처. 사전 인증 경로 `/local/media/link`, `/local/media/link/claim`(아래). 확장 소켓 `/local/media/ext`는 URL에 자격 증명 없이 소켓 안에서 인증한다(§14) |
| 콘솔 | `/console/*` (맥 관리 화면) | loopback, `Host`가 `127.0.0.1`·`localhost`·`[::1]`과 서버 포트, `Origin`이 있으면 자기 출처와 정확히 같고 `Sec-Fetch-Site`가 있으면 `same-origin`·`none`, 그리고 세션 쿠키 `rz_console`(API는 `X-Resurrection-Console: 1` 헤더도). 쿠키는 일회용 티켓으로, 또는 `GET /console`·`/console/pair`의 티켓 없는 열기(§5.2)로 받는다. §5.1 |

경로 판정 순서(`http.ts`의 `onRequest`): `/local`로 시작하면 로컬·미디어 구역, `/console`로 시작하면 콘솔 구역(각자 자기 규칙), 그 밖은 먼저 `Host` 허용 목록, 다음 `Origin`, 그다음 공개·태블릿 경로다.

- **`Host` 허용 목록(태블릿·공개 구역과 `/ws` 업그레이드):** 이 맥의 인터페이스 주소, `localhost`·`127.0.0.1`·`[::1]`, 호스트 이름과 `<이름>.local`, 서버가 특정 주소에 묶였으면 그 주소, `config.allowedHosts`의 이름에 **서버 포트**가 붙은 것만 받는다. 그 밖은 403(`unknown host`). DNS 리바인딩 페이지는 자기 이름을 `Host`로 보내므로 `Origin` 검사(그 `Host`와 비교한다)보다 먼저 거절된다. 인터페이스 목록은 몇 초 캐시하고, 못 찾으면 다시 읽는다(Wi-Fi·VPN 변화).
- 페어링: 호스트가 5분짜리 일회용 코드(6자, 헷갈리는 글자를 뺀 대문자·숫자)를 만든다. 맥 브라우저의 맥 관리 화면(§5.1)이 QR과 코드를 보여 주고, 터미널에서 띄운 서버는 터미널에도 찍는다(launchd로 뜬 서버는 기록에 코드가 남지 않도록 찍지 않는다). 태블릿이 `/pair?c=<코드>`를 열면 기기 토큰을 발급해 쿠키로 심고 `/`로 보낸다. 쓰였거나 만료된 코드는 30분 동안 그 이유로 거절된다. 새 기기가 페어링되면 `main.ts`가 macOS 알림을 띄운다.
- 기기 쿠키는 `rz_device`(HttpOnly, SameSite=Lax, 10년). `devices.json`에는 토큰의 SHA-256만 저장한다. 페어링 시도는 주소당 분당 10회, 전체 분당 60회로 제한한다(넘으면 429).
- 로컬 비밀값은 홈 디렉터리의 `local-secret`(권한 600, 32바이트 난수의 16진수)에 둔다. 브리지와 보조 명령이 서명에 쓴다. 웹페이지가 loopback으로 요청을 위조하는 것과, 서버가 꺼진 사이 포트를 차지한 프로그램이 비밀값을 얻거나 승인을 흉내 내는 것을 막는다.
- **요청 서명(`local-proof.ts`):** `X-RZ-Auth-Ts`(유닉스 초), `X-RZ-Auth-Nonce`(요청마다 새 값, `[A-Za-z0-9_-]` 16–128자), `X-RZ-Auth-Body`(본문의 SHA-256 16진수), `X-RZ-Auth-Sig` = HMAC-SHA256(비밀값, `"rz-req-v1\n<METHOD>\n<path?query>\n<ts>\n<nonce>\n<본문 sha256>"`). 서버는 시각 ±120초와 nonce 1회 사용을 확인한다. 미디어가 아닌 `/local/*` WebSocket 업그레이드도 같은 네 헤더를 단다(메서드 GET, 빈 본문).
- **서버 증명:** 서명 HMAC이 맞은 `/local/*` HTTP 요청(뒤이어 시각·재사용으로 거절되더라도)의 응답에는 `X-RZ-Proof` = HMAC-SHA256(비밀값, `"rz-res-v1\n<nonce>\n<상태 코드>\n<응답 본문 sha256>"`)이 붙는다. 클라이언트(브리지, CLI, doctor)는 증명이 없거나 틀린 응답을 따르지 않는다. 서명이 없거나 틀린 요청, 미디어 토큰 요청에는 증명을 붙이지 않는다(아무 로컬 프로세스나 고른 nonce로 서버의 서명을 받아 내지 못하게).
- 옛 `X-Resurrection-Local` 헤더와 `?secret=` 쿼리는 없앴다. URL에는 어떤 자격 증명도 싣지 않는다.
- `Origin` 헤더가 있으면 허용 목록과 대조한다. 태블릿·공개 구역은 서버 자신의 출처(`http://<Host>`)와 `config.allowedOrigins`, 로컬 구역은 `config.allowedOrigins`만, 미디어 경로는 여기에 고정된 Watch 확장 출처(`chrome-extension://gnpkoffmpfkoegcpniiekcanadjpimlm`)를 더한다. 콘솔 구역에는 `allowedOrigins`를 적용하지 않는다.
- **미디어 토큰(`auth.ts`의 `MediaTokens`):** `<8자리 16진 id>.<base64url 43자>`. `/local/media/*`만 열고 다른 로컬 경로는 열지 않는다. `media-tokens.json`(권한 600)에 SHA-256만 저장하고 최대 8개를 둔다(넘으면 오래된 것부터 지운다). 해제하면 그 토큰의 소켓을 4403으로 닫는다.
- **확장 연결 요청(사전 인증):** `POST /local/media/link`(loopback, 미디어 `Origin` 규칙, 전체 분당 10회)는 `{claim, code, expiresAt}`를 돌려준다. `code`는 4자리 확인 숫자이고 요청은 3분 유효(대기 중인 요청은 최대 3개). 콘솔 페이지에 요청이 뜨고, 사람이 확장 화면의 숫자와 비교해 **허용**하면 새 미디어 토큰이 만들어진다. 확장은 `POST /local/media/link/claim {claim}`을 폴링해 202(대기), 200 `{token}`(허용, 받을 기한 60초), 410(거절·만료)을 받는다. 메모리에만 있다. 요청이 오면 `main.ts`(`pair-page-open.ts`)가 맥 관리 화면이 열려 있지 않으면 열고(30초에 한 번까지) macOS 알림을 띄운다.
- **코어의 로컬 API(`/local/core/*`):** `GET status`, `POST pair`(새 코드), `POST console-ticket`(§5.1), `GET devices`, `POST devices/:id/revoke`, `DELETE devices/:id`(revoke와 같다). `npm run pair|devices|revoke|status`가 이것을 쓴다. 모듈 id로 `core`, `director`는 쓸 수 없다.
- 공개 터널을 지원하지 않는다.

### 5.1 콘솔 구역: 맥 관리 화면 (`src/host/core/console.ts`, `console-page.ts`)

서버가 로그인 항목으로 뜨면 터미널이 없어 QR을 볼 곳이 없다. 그래서 맥의 브라우저로 여는 맥 관리 화면(태블릿 연결 코드·QR, 연결된 태블릿, Chrome 확장 프로그램 칸)을 둔다. 이 화면은 페어링 코드를 보여 주므로 **이 맥에서만** 열려야 하고, 주소창으로 여는 페이지라 로컬 비밀값 헤더를 보낼 수 없다. 열리는 길은 둘이다. (가) 비밀값을 가진 쪽(`npm run pair`, `main.ts`)이 일회용 티켓을 발급하고 브라우저가 티켓을 세션 쿠키로 바꾼다(아래 1~3). (나) 사람이 맥 Chrome 주소창에 `localhost:<포트>`를 쳐서 `/`의 "맥 관리 화면 열기"로, 또는 확장이 `/console`을 새 탭으로 열어 티켓 없이 연다(§5.2).

1. 티켓 발급: `POST /local/core/console-ticket`(로컬 구역 규칙 그대로: loopback + 서명된 요청 + Origin 없음/허용 목록) 또는 `main.ts`가 프로세스 안에서 `server.mintConsoleTicket()`. 티켓은 32바이트 난수(base64url), **3분, 한 번만**. 메모리에 SHA-256만 둔다(최대 32개). 응답 `{ticket, url, expiresAt}`의 `url`은 `http://127.0.0.1:<port>/console/pair?t=<티켓>`.
2. `GET /console/pair?t=…`: 티켓을 소비하고 `302 → /console/pair`와 `Set-Cookie: rz_console=<세션>; Path=/console; HttpOnly; SameSite=Strict`. 틀리거나 쓰였거나 만료된 티켓은 403(쿠키 없음). 리다이렉트로 주소창·기록에서 티켓이 빠지고, 남아도 이미 쓴 값이다.
3. `GET /console/pair`(쿠키 있음): 페이지. 쿠키 없거나 모르는 세션은 401("`npm run pair`로 여세요"). 세션은 메모리에만 있고(서버 재시작이면 사라짐, 최대 32개) 마지막 요청부터 20분 동안 유효하며(요청마다 연장) 만든 지 8시간이 지나면 폴링 중이어도 끝난다.
4. `GET /console/api/state`: `{code, expiresAt, serverNow, autoCodeUntil, primary, others, noLan, qrSvg, devices[{id,name,connected,createdAt,lastSeen}], ext{available, state, staleVersion?, wantVersion, pendingCode?, port, version?, staleAt, folder, connections, tokens[], requests[]}}`(`state` 등은 §14의 `media.ext`와 같은 값). **상태 조회는 페어링 코드를 만들지 않는다.** 유효한 코드가 없으면 `code: null`이고, 페이지가 `POST /console/api/new-code?auto=1`로 새 코드를 청한다. 자동 청구는 페이지를 연 뒤(또는 마지막으로 "새 코드 받기"를 누른 뒤) 10분 안에만 받아들이고, 그 뒤에는 409로 거절해 사람이 다시 누를 때까지 페어링 창을 닫아 둔다. 페이지는 화면이 보일 때 1.5초마다 폴링한다. 그 밖의 API(모두 POST): `new-code`(지금 코드를 버리고 새로, 자동 창도 다시 연다), `devices/:id/revoke`, `ext/requests/:ref/approve|deny`(확장 연결 요청), `ext/code`(새 미디어 토큰을 만들고 한 덩어리 연결 코드 `rzx1:<포트>:<토큰>`을 돌려준다: 확장 화면에 붙여 넣는 예비 수단), `ext/tokens/:id/revoke`, `ext/revoke-all`. 모두 세션 쿠키와 `X-Resurrection-Console: 1` 헤더가 필요하다(헤더가 없으면 403, 세션이 없으면 401).
5. 주소: 서버가 `0.0.0.0`이면 `doctor-logic`의 순위(`collectLanAddresses`/`primaryAddress`, `qr.ts`의 `rankedLanAddresses`)로 첫 주소를 크게, 나머지를 작게. 169.254.x.x는 뺀다. LAN 주소가 없으면 `127.0.0.1`과 `noLan: true`. 터미널 URL(`server.urls()`)도 같은 순위를 쓴다.

모든 `/console/*` 요청은 경로 처리 전에 `authorizeConsole`을 통과해야 한다:

- **loopback 검사**: 같은 Wi-Fi의 다른 기기는 403. 서버가 `0.0.0.0`에 묶여 있어도 마찬가지다.
- **Host 검사**: DNS 리바인딩(evil.example을 127.0.0.1로 바꿔 같은 출처로 읽기)을 막는다. 리바인딩된 요청의 `Host`는 `evil.example:8787`이라 거부된다.
- **Origin / Sec-Fetch-Site 검사**: 다른 사이트나 같은 IP의 다른 포트(127.0.0.1:3000의 개발 서버 등, 브라우저 기준으로는 same-site)에서 온 fetch를 거부한다. `config.allowedOrigins`(확장)는 이 구역에 적용하지 않는다.
- **SameSite=Strict 쿠키**: 다른 사이트에서 시작한 요청에는 쿠키가 실리지 않는다. 쿠키는 `Path=/console`이라 태블릿 구역에 가지 않고, 태블릿 쿠키나 로컬 비밀값으로는 콘솔 API를 쓸 수 없다(반대도 같다).
- **사용자 헤더**: API는 `X-Resurrection-Console: 1`이 있어야 한다. 다른 출처의 페이지는 이 헤더를 붙이려면 CORS 사전 요청이 필요한데 서버는 허락하지 않는다.
- 페이지는 외부 리소스가 없고 `Content-Security-Policy: default-src 'none'; script-src 'nonce-…'; style-src 'nonce-…'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`과 `X-Frame-Options: DENY`를 보낸다. 기기 이름(UA에서 나옴)은 `textContent`로만 넣는다.

남는 위험: 같은 맥의 같은 사용자로 도는 프로그램은 로컬 비밀값 파일을 읽을 수 있으므로 티켓도 받을 수 있다(로컬 구역과 같은 신뢰 경계). 페어링 코드는 화면에 보이므로 화면을 보는 사람은 페어링할 수 있다(터미널 QR과 같다). 티켓 없는 열기(§5.2)의 남는 위험은 그 절에 적었다.

브라우저를 여는 것은 `main.ts`(서버 시작, `config.openPairPageOnStart`)와 `npm run pair`(`cli.ts`)뿐이다. `createServer()`와 `core/`는 브라우저를 열지 않는다(테스트가 `core/*.js`에 열기 모듈 import가 없는지 검사). 확장 연결 요청이 왔을 때도 연다(§5의 확장 연결 요청). 시작 때의 판단은 순수 함수 `decideOpenOnStart`(`src/host/pair-page-open.ts`): `RESURRECTION_NO_OPEN`이 참이면 안 열고, `never`면 안 열고, `unpaired`면 페어링된 기기가 없을 때만, 그리고 같은 부팅(가동 시간으로 추정한 부팅 시각) 안에서 10분 안에 이미 열었으면 안 연다(`data/pair-page-opened.json`, launchd KeepAlive 재시작마다 탭이 쌓이지 않게). 여는 명령은 `open <url>`(macOS) / `xdg-open`(Linux)이고 loopback `http://` URL만 받으며, 실행기는 주입할 수 있다.

### 5.2 주소창으로 여는 맥 관리 화면 (2차 UAT, `console.ts`의 `directOpenAllowed`와 `http.ts`로 구현·확인)

사람에게는 "맥 Chrome 주소창에 `localhost:8787`"만 안내하고, Chrome 확장 프로그램은 `chrome.tabs.create({url: 'http://127.0.0.1:<포트>/console'})`로 연다. 그래서 고정 주소 두 개는 티켓 없이 열린다.

- `GET /console`과 `GET /console/pair`는 아래가 **모두** 맞을 때만 티켓 없이 새 콘솔 세션 쿠키를 심고 페이지를 준다(이미 유효한 세션 쿠키가 있으면 그대로 페이지). 아니면 401 안내 페이지("이 맥의 Chrome이나 Safari 주소창에 `localhost:<포트>`를 입력하세요")이고, 예전처럼 티켓이 있으면 티켓 길이 열린다.
  1. 원격 주소가 loopback(`authorizeConsole`),
  2. `Host`가 `127.0.0.1`·`localhost`·`[::1]`과 서버 포트(`authorizeConsole`),
  3. 메서드가 GET,
  4. `Sec-Fetch-Site`가 `none`(주소창 입력, 북마크, 확장의 새 탭) 또는 `same-origin`(우리 `/` 페이지의 링크),
  5. `Sec-Fetch-Dest`가 `document`(최상위 이동. iframe·fetch·img는 아님),
  6. `Origin`이 없거나 자기 출처와 같음.

  `Sec-Fetch-*`를 보내지 않는 브라우저는 이 길을 쓰지 못한다. 다른 사이트가 이 주소로 이동시키면(`cross-site`·`same-site`) `authorizeConsole`이 403으로 거절하고, 다른 사이트의 fetch·iframe은 `Sec-Fetch-Dest`가 `document`가 아니라서 세션을 얻지 못하며 응답도 읽지 못한다. 그 밖의 콘솔 API 규칙(쿠키 + `X-Resurrection-Console: 1`)은 그대로다.
- 남는 위험: 이 맥의 프로그램은 `Sec-Fetch-*` 헤더를 위조해 세션을 얻을 수 있다. 그런 프로그램은 같은 사용자 계정이라 로컬 비밀값 파일도 읽을 수 있으므로 신뢰 경계는 바뀌지 않는다(이 맥의 브라우저를 직접 조작할 수 있는 사람은 원래도 `npm run pair`로 열 수 있었다).
- loopback에서 연 태블릿 루트 `/`(쿠키 없음, 맥 Chrome에서 `localhost:8787`)의 "연결되지 않은 태블릿" 페이지(`pages.ts`의 `notPairedPage`)에는 "맥 관리 화면 열기" 버튼(같은 출처의 `/console` 링크)이 맨 위에 붙는다. `Host`가 콘솔이 받는 이름이 아니면(예: 맥의 LAN IP로 연 경우) 버튼 대신 "`localhost:<포트>`를 직접 입력하세요" 안내만 나온다. 다른 기기에서 연 `/`에는 이 상자가 없다.

## 6. 호스트 모듈 인터페이스

```ts
export interface HostModule {
  id: string;                                   // 슬라이스 이름과 같다
  start(ctx: ModuleContext): void | Promise<void>;
  stop?(): void | Promise<void>;
  actions?: { [name: string]: (args: unknown, who: DeviceInfo) => unknown | Promise<unknown> };
}

export interface ModuleContext {
  setState(value: unknown): void;               // 기본 슬라이스(<id>) 교체
  setSlice(name: string, value: unknown): void; // 보조 슬라이스 <id>.<name>
  getState(): unknown;
  hint(h: SurfaceHint | null): void;            // 사용자가 이 서피스에 와야 함(답을 기다림, §7)
  attention(key: string, a: Attention | null): void; // 주의 배너 올리기/내리기
  local: LocalRouter;                           // /local/<id>/* 경로 등록 (HTTP와 WebSocket)
  tablet: TabletRouter;                         // /api/m/<id>/* 경로 등록 (페어링된 태블릿, HTTP만)
  platform: Platform;                           // OS 조작 어댑터
  config: unknown;                              // config.json의 modules.<id>
  dataDir: string;                              // 모듈 전용 데이터 폴더
  log: Logger;
  clients(): DeviceInfo[];                      // 지금 연결된 태블릿
}

export interface SurfaceHint { surface: string; priority: number; reason: string }
export interface Attention { title: string; detail?: string; surface: string; level: 'info' | 'urgent' }
```

- 모듈은 `src/host/modules/<id>/index.ts`에서 기본 내보내기로 `HostModule`을 준다. 로더가 설정의 `modules` 목록 순서대로 띄운다.
- `config.json`의 `modules`는 **객체**다: `{"system": {}, "agents": {"…": "…"}}`. 키 순서가 시작 순서이고 값이 그 모듈의 `config`다. 값이 `false`면 끈다. (목록과 `modules.<id>`가 둘 다 `modules`라 충돌하던 것을 이렇게 정했다.)
- 타입은 `src/host/core/types.ts`에서 가져온다. `LocalRouter`는 `http(method, pattern, handler)`와 `ws(pattern, handler, opts?)`이고 패턴은 `/local/<id>` 아래 경로(`/hook`, `/session/:sid`, `/files/*`)다. HTTP 핸들러는 `(req, res, info)`를 받고 응답을 나중에 보내도 된다(요청을 붙잡아 둘 수 있다, `res.on('close')`로 호출자 이탈을 안다). `info`에는 `path, query, params, readBody(), readJson(), sendJson()`가 있다. `ws`의 `opts.maxPayload`는 그 경로가 받는 프레임 상한(기본 1 MiB, 최대 64 MiB)이고 넘으면 1009로 닫힌다. `ws` 라이브러리는 상한을 서버 단위로 정하므로 코어가 상한마다 `WebSocketServer`를 따로 두고, 태블릿 `/ws`는 별도의 1 MiB 서버를 쓴다(`server.ts`).
- `TabletRouter`는 `http(method, pattern, handler)` 하나이고 패턴 문법은 `LocalRouter`와 같다. 경로는 `/api/m/<id><pattern>`(예: agents의 `/photo` → `POST /api/m/agents/photo`). 코어가 먼저 기기 쿠키(없으면 401)와 태블릿 구역 `Origin` 규칙(다르면 403)을 `POST /api/send`와 똑같이 검사한다. 핸들러는 `(req, res, info)`를 받고 `info`는 `path, query, params, device{id,name}, readBody(maxBytes), sendJson(status, body)`다. 코어는 본문을 미리 읽지 않는다. `readBody(maxBytes)`는 `Content-Length`와 스트리밍 중 누적 크기로 상한을 지키고, 넘으면 곧바로 `HttpError(413)`로 거부하며 응답 `413 {ok:false, reason:'too-large', message}`는 코어가 직접 보낸다. 이때 남은 본문을 버리며 끝까지 받은 뒤(최대 10초·64MB. 클라이언트가 연결 리셋 대신 응답을 읽을 수 있게) `Connection: close`로 답하고, 그 한도를 넘으면 답한 뒤 소켓을 닫는다. 본문을 읽기 전에 `sendJson`으로 답해도 같은 방식으로 정리한다. 모듈이 실패·정지하면 그 모듈의 태블릿 경로도 사라진다(`src/host/core/tablet.ts`).
- `setState` 값은 JSON으로 직렬화할 수 있어야 하고, 같은 값을 다시 넣으면 무시된다(리비전이 오르지 않는다). 실패한 모듈의 `setState`·`hint`·`attention`은 무시되고, 그 모듈의 슬라이스(`<id>`, `<id>.*`)는 `null`로 지워진다(죽은 모듈의 마지막 상태가 태블릿에 남지 않게). 액션은 30초 안에 끝나야 한다.
- 모듈 하나가 죽어도 서버는 계속 돈다. 액션 예외는 `ack.error`로 돌려준다.

## 7. 디렉터

- 슬라이스 `director`: `{surface, pinned, urgent, hints, attention: [{key, module, ...Attention}]}`.
- `surface = pinned ?? 우선순위가 가장 높은 힌트의 서피스 ?? 'ambient'`(같은 우선순위는 나중에 올린 힌트). `urgent = 고정 없음 && 힌트가 하나라도 있음`.
- **힌트는 "사용자가 이 서피스에 와서 답해야 한다"는 뜻으로만 올린다.** 태블릿은 `urgent`일 때만 저절로 화면을 바꾸기 때문이다(§8의 셸 규칙). 지금 힌트를 올리는 것은 agents 하나다: 승인·입력을 기다리는 세션이 있으면(주의 항목이 있으면) `{surface:'agents', priority:90}`, 없으면 거둔다. 에이전트가 일하는 중이거나 끝난 것, 영상 재생은 힌트를 올리지 않는다(2026-11-24 사용자 결정 "급할 때만 바꾸기": 일하는 중 priority 30 힌트와 media의 재생 중 priority 40 힌트를 없앴다).
- 액션: `director.pin {surface | null}`.
- 주의 배너는 서피스 선택과 독립이다. 어떤 서피스 위에도 뜬다.

## 8. 클라이언트 서피스 인터페이스

```ts
registerSurface({
  id: 'agents',
  title: 'Agents',
  slices: ['agents', 'agents.limits'],      // 구독할 슬라이스
  mount: function (root, api) { ... },      // api.act(module, name, args, cb), api.store, api.dom
  update: function (slices, changed) { ... },
  unmount: function () { ... }
});
```

- 셸이 하나의 선 틀 안에 마스트헤드(RZ 홈 버튼 | 서피스 전환 | 시계 | 연결 | 설정)와 주의 막대를 그린다. 테마·화면 고정(자동 전환)·시계 모양·자리 비움·연결 도구·정보는 **설정 서피스**(`system: true`)에 있다. 설정은 nav 칸이 아니고 디렉터가 고르지 않으며, 설정에 있는 동안 디렉터가 사용자를 빼내지 못한다(클라이언트에서만 막고 호스트 고정은 건드리지 않는다). 서피스 정의에 `home: true`를 주면(ambient) 그 서피스는 nav 칸이 아니라 RZ 칸이 여는 홈 화면이 된다(하나만, 없으면 RZ 칸은 버튼이 아니다). 서피스는 그 아래 영역만 책임진다. 마스트헤드는 가로·세로 모두 위쪽에 같은 순서로 있다(왼쪽 레일과 아래쪽 바는 없어졌다).
- 시각 언어와 토큰·테마·넘침 방지 규칙은 `docs/DESIGN.md`. 색은 `theme-dark.json`/`theme-light.json`(같은 키 집합, 모든 값이 서로 다름), 비색 값은 `tokens.json`. 빌드가 밝은 값을 `html.rz-light` 아래 오버라이드로 생성한다. **루트 클래스 계약:** `html.rz-light`(테마), `html.rz-standalone`(홈 화면 앱), `.rz-root`에 `rz-landscape`/`rz-portrait`, 너비 버킷 `rz-w0`(≤599)…`rz-w3`(≥1200), `rz-short`(높이<500). 셸이 `window.innerWidth/innerHeight`(iOS는 `window.orientation`)로 측정해 정하고 회전 뒤 350ms·1s에 다시 잰다.
- `SurfaceApi.core`(설정과 오버레이용 셸 서비스): `theme()/setTheme()`, `pinned()/previous()/setPin()`, `reconnect()/reload()`, `hold(token)`/`release(token)`(이름 붙은 잡기: 하나라도 있는 동안 디렉터가 이 기기의 화면을 바꾸지 못하고, 처음 잡을 때 보던 화면이 그대로 남는다. 잡기는 사용자의 수동 선택(override)과 고정을 **절대 건드리지 않는다**. 풀면 사용자의 상태가 그대로이고, 잡기 동안 시작된 기다림이 아직 이어지면 그때 Agents로 넘어간다. 서피스를 바꾸면 모든 잡기가 풀리고, 해제는 멱등), `notify(msg, kind)`(셸 아래쪽 띠에 6초, 오류는 8초. 서피스가 바뀌어도 남아야 하는 결과용), `pauseBurnIn(on)`, `build()`. 서피스마다 자기 자리의 알림(Agents 위쪽 띠, Watch 자막 칸의 알약, 설정 아래쪽 띠)은 모양·위치·시간이 달라 각자 요소와 CSS를 두되, 보이고 숨기는 로직은 셸의 `notify`와 같은 `core/toast.ts`의 `createToast(el, base, ms, errorMs)` 하나를 쓴다(unmount에서 `stop()`). 코어는 서피스를 import하지 않는다(의존 방향은 서피스 → 코어). 서피스 정의의 선택 항목 `reset()`은 오류 복구용으로 오버레이·타이머·잡기를 다시 만들지 않고 비운다.
- 구현된 `api`(`src/client/core/surfaces.ts`의 `SurfaceApi`): `act(module, name, args, cb(err, result))`, `store`, `dom`에 더해 `input`(탭·길게 누르기), `ui.get/set`(서피스별 localStorage), `serverNow()`, `connection()`(`{state, stale, mode}`). 정의에 마스트헤드 표시용 `short`(한글)와 `label`(라틴, 예 `AGENTS`)을 선택적으로 줄 수 있다. 서피스의 글자는 `rz-1line`/`rz-2line`/`rz-scroll` 중 하나를 써야 하고(`core/layout.css`, 문자열은 `core/text.ts`로 정리), `npm run check:layout`이 이를 검사한다.
- 보이는 서피스 하나만 마운트한다. `mount` 직후 구독한 모든 슬라이스를 `changed`로 담아 `update`를 한 번 부른다.
- 서피스 등록은 `src/client/surfaces/index.ts`에서 가져오는 순서가 마스트헤드 순서다. CSS는 같은 폴더의 `*.css`를 빌드가 모은다(`$토큰` 문법, `src/client/core/tokens.json`).
- 마스트헤드에서 서피스를 누르면 그 기기에서만 바꾼다. 그 선택은 기다림(`urgent`)으로 Agents에 넘어갔다가 돌아올 때 잠시 가려지고, 호스트의 고정이 바뀔 때만 풀린다(아래 셸의 규칙). "고정"은 `director.pin`을 보내 호스트 전체에 적용한다(기기가 여럿이면 모두에 적용된다). 디렉터가 등록되지 않은 서피스를 고르면 `ambient`를 보여준다.

## 9. 플랫폼 어댑터

`src/host/core/platform`이 OS별 구현을 고른다. 1단계는 macOS만 구현하고 나머지는 "지원하지 않음" 오류를 낸다.

```ts
export interface Platform {
  readonly name: string;                         // 'darwin' 등
  frontmostApp(): Promise<{ bundleId: string; name: string } | null>;
  runAppleScript?(source: string, timeoutMs?: number, args?: string[]): Promise<string>;  // args는 `on run argv`로 전달
  exec(cmd: string, args: string[], opts?: { timeoutMs?: number; input?: string }): Promise<{ code: number; stdout: string; stderr: string }>;
  terminals: TerminalControl;   // focus / sendText / sendKey: tty 기준. iTerm2, Terminal.app, Ghostty, tmux
}
```

- 셸 문자열을 조합해 실행하지 않는다. 항상 인자 배열로 실행한다.
- 자동화 권한이 거부되면(오류 -1743 등) 사용자가 알아볼 수 있는 오류로 바꿔 돌려준다.
- 모든 실패는 `PlatformError{code}`다: `unsupported`, `automation-denied`, `accessibility-denied`, `app-not-running`, `not-found`, `timeout`, `spawn-failed`, `script-error`, `invalid-argument`.
- `TerminalControl`: `locate({tty})`, `focus({tty})`, `sendText({tty}, text, {newline?, background?})`, `sendKey({tty}, 'ctrl-c'|'escape'|'enter'|'tab'|'up'|'down')`. tmux 판에 있는 TTY면 tmux로 다루고, 바깥 터미널을 찾을 수 있으면 함께 앞으로 가져온다. Terminal.app에서 줄바꿈 없는 글자와 키는 System Events 키 입력이라 손쉬운 사용 권한이 필요하다. `background: true`는 "어떤 창도 앞으로 가져오지 않는다"는 뜻이다: tmux(`send-keys -l`)와 iTerm2(`write text … newline false`)는 그대로 넣고, 앞 창에만 입력할 수 있는 Terminal.app의 줄바꿈 없는 글자는 `unsupported`를 던진다.
- Ghostty(번들 ID `com.mitchellh.ghostty`)는 Ghostty 1.4.0의 AppleScript 사전을 쓴다: 창·탭·분할마다 `tty`를 가진 `terminal`을 찾아 `focus`, 글자는 `input text`, 키는 `send key`(`arrowUp`·`arrowDown`·`enter`·`escape`·`tab`, ctrl-c는 `send key "c" modifiers "control"`). 키 이름이 Ghostty 고유라 버전이 바뀌면 깨질 수 있다. `background: true`의 글자 입력도 받는다.
- 세션 찾기(`locate`)는 터미널 앱을 차례로 묻되, 한 앱이 멈추거나 자동화를 거부해도 다른 앱에서 계속 찾는다.
- `frontmostApp`은 `/usr/bin/lsappinfo`를 써서 자동화 권한이 필요 없다.

### 8.1 시계 모양(clock face)

대기 화면의 시계는 `src/client/surfaces/ambient/faces/`의 **얼굴** 하나다. 계약은 `faces/types.ts`: `id`, `title`(한글), `description`(한글, 24자 이하), `mount(root, box, t, env)`, `tick(t, animate)`(호스트 시각의 매 초), `resize(box, t)`, `unmount()`, 선택적 `frame(t)`(공유 rAF 루프, 30fps 상한, 숨김일 때 멈춤). `root`는 이미 크기가 잡힌 절대 위치 상자(overflow hidden)이고 `box`는 정수 px다. 얼굴은 타이머·aria를 만지지 않는다(CSS 애니메이션과 `animationend`는 가능). 대기 화면이 상자 측정, 1초 티커, 숨김 중 정지, 테마 변경 시 다시 마운트, 접근성 라벨, 선택 저장(`core/pref.ts`의 `rz.face.v2`, 저장된 선택이 없으면 목록의 첫 번째인 DK의 시계(`redraw`)가 기본)을 맡는다.
- **얼굴 추가:** `faces/<이름>.ts`에 `createXFace(): ClockFace`(평범한 객체, ES5), DOM 없는 계산(배치·시각→상태)은 `faces/<이름>-model.ts`에 두어 호스트 테스트(`test/ambient-<이름>.test.ts`)가 직접 가져오게 하고(모델 파일이 다른 순수 모듈을 가져올 때는 호스트의 NodeNext 해석을 위해 `.js` 확장자를 붙인다. 예: `core/text.js`의 `pad2`·`digitsOf`), DOM 도우미는 `core/dom`의 `div`·`place`·`clear`, 두 자리 숫자는 `core/text`의 `pad2`를 쓴다. 필요하면 `faces/<이름>.css`(선택자는 모두 `.cf-<id>-`로 시작, 토큰만 사용, 새 색은 두 테마 파일 모두에), 그리고 `faces/index.ts`에 import 한 줄 + `DEV_FACES` 항목 한 줄. **새 얼굴은 DEV_FACES에만 넣는다.** `?facetest=1` 또는 `?face=<id>`로만 열린다. 검토 뒤 오케스트레이터가 LIVE_FACES로 올린다.
- **격리:** 호스트는 얼굴의 모든 호출을 try/catch로 감싼다. 예외 → 호스트 터미널에 기록, 얼굴을 치우고 첫 번째 정식 얼굴로 대체, 한 세션에 두 번 던진 얼굴은 새로고침 전까지 비활성. 마운트가 500ms를 넘으면 경고를 기록한다.
- **확인:** `npm run check:layout`은 `?facetest=1`로 모든 얼굴을 화면 밖에서 여러 상자 크기 × 두 테마로 돌린다(예외, `tick()`이 상자를 바꾸지 않음, 자식이 상자 밖으로 안 나감, 인라인 리터럴 색 없음, 가짜 시계 61틱, resize). 스크린샷: `node scripts/shoot-face.mjs --face <id> [--at HH:MM:SS] [--advance S] [--delay MS] [--burst N --every MS]`.
- **고르기:** 설정의 "시계 모양" 라디오, 또는 대기 화면의 시계를 700ms 길게 누르면 시계 칸 위에 고르기 층이 열린다(좌우 밀기·‹ ›·키보드 화살표, "이 모양으로"/"취소", 30초 무입력 시 취소, 열려 있는 동안 디렉터 전환과 번인 이동 중지). 시계 칸의 상태는 하나의 상태기계(idle | hinting | holding | pickerOpen | switching)이고 상태에 맞지 않는 입력은 무시한다. 모든 타이머 콜백은 세대 번호(gen)를 잡아 두었다가 낡았으면 아무것도 하지 않는다. 고르기 층에서 나가는 길(확인·취소·Esc·30초·서피스 떠남·오류)은 모두 `resetCell()` 하나로 끝나고, mount/unmount는 멱등이다.
- **화면이 저절로 바뀌는 때(셸의 규칙, 2026-11-24 "급할 때만 바꾸기"):** 사용자가 마스트헤드·주의 막대로 고른 서피스(override)는 그대로 남는다. 저절로 바뀌는 경우는 하나뿐이다. 디렉터가 `urgent`가 되면(에이전트가 답을 기다림) 그 기기는 디렉터 서피스(Agents)로 **넘어간다(jump)**. 넘어가도 override는 건드리지 않으므로, `urgent`가 끝나면(답했거나 요청이 사라짐) 넘어가기 전 화면이 저절로 돌아온다. 기다림이 연달아 생겨도 돌아갈 화면은 처음 넘어가기 전 화면이다. 넘어간 동안 사용자가 **다른** 서피스를 고르면 넘어감이 끝나고 그 서피스에 남는다(넘어간 화면에서 주의 막대나 같은 칸을 다시 누르는 것은 새 선택이 아니다. 기다리는 동안 다른 데 갔다가 Agents를 다시 고르면 Agents에 남는다). `urgent`가 아닌 디렉터 변화(일하는 중·끝남, 추천이 대기 화면으로 돌아감)로는 바뀌지 않고, 호스트의 고정(`pinned`)이 바뀔 때만 override가 풀려 디렉터를 따른다(고정은 무엇보다 우선하고, 고정 중에는 디렉터가 `urgent`가 되지 않는다). 돌아갈 화면은 각 기기의 셸 상태라 태블릿마다 따로다. 설정에 있는 동안은 새 기다림과 고정 변화를 기억만 한다(설정에서 나가는 것은 로컬 선택이다). 잡기가 있는 동안은 넘어감이 기록되지만 `frozen`이 이기므로, 마지막 잡기가 풀릴 때 기다림이 아직 이어질 때만 Agents가 보인다(시계 모양을 "이 모양으로" 확정하면 `keepShown`이 넘어감을 지운다). 시작 화면은 로컬 선택으로 잡히며, 두 가지다. (1) 앱이 스스로 페이지를 다시 불러올 때(연결 칸 길게 누르기, 설정의 새로고침, 새 빌드 감지, 유휴 새로고침, 인증 만료 등 모두 워치독의 `reloadWhenServerUp` → `beforeReload`)는 셸이 `saveStay()`로 직전에 보던 화면을 `rz.shell`에 한 번 쓰는 표식(`stay`, 시각)으로 남기고, 다음 로드가 30초 안에 그것을 읽어 즉시 지운 뒤 그 화면에서 시작한다. 설정은 복원하지 않으므로 설정에서 새로고침했다면 설정에 들어오기 전 화면(없으면 대기 화면)이 남는다. (2) 그 외의 로드(홈 화면 바로가기를 새로 열기, 브라우저에서 직접 열기, 표식이 없거나 오래됨, 저장소 실패)는 대기 화면(`ambient`)에서 시작한다(`standbyStart`). 첫 디렉터 상태는 기록만 하므로 로드할 때 이미 기다림이 있어도 넘어가지 않는다(주의 막대만 뜬다). 첫 상태에 서버의 화면 고정(`pinned`)이 있으면 **기본 대기 화면 시작**일 때만 그 화면이 우선한다(새로고침 뒤 복원한 화면은 고정으로 튀지 않는다). 화면 전환 때 선택을 저장하지 않는다. `OVERRIDE_TTL`은 삭제되었다. 이 규칙들(시작 화면, `stay` 표식, 넘어감과 돌아옴, 고정 따라가기, 잡기, 우선순위 `frozen` > 넘어감(`jumped` && `urgent`) > `override` > 디렉터 > 기본)은 DOM 없는 순수 함수로 `src/client/core/screen.ts`에 있고, 셸(`core/shell.ts`)은 생성자·`saveStay()`·`go()`·`onDirector()`·`hold/release/stay`에서 그 함수를 부르기만 한다. `test/client-screen.test.ts`가 시나리오(일하는 중·끝남으로는 안 바뀜, 기다림에 넘어가고 끝나면 돌아옴, 그 사이 직접 고름, 연달아, 고정, 설정·잡기, 새로 열기, 스스로 새로고침, "얼굴 선택 후 Agents로 튕김" 회귀)를 검사한다.

### 8.2 클라이언트 오류 보고

태블릿에서만 나는 오류(Chrome이 보여 주지 않는 Safari 12 차이)를 볼 수 있도록 클라이언트는 `{t:'log', level, msg, stack?}`를 호스트에 보낸다(`core/report.ts`). 호스트(`hub.ts`)는 연결마다 분당 30건·글자 수 제한으로 받아 서버 터미널에 `[태블릿 <기기>] …`로 찍는다. 기기 이름·`msg`·`stack`은 찍기 전에 `logSafe`(`core/log.ts`)로 C0/C1 제어 문자, DEL, U+2028/2029, 양방향 제어 문자(U+202A–202E, U+2066–2069)를 지운다(ESC/OSC 시퀀스, 특히 iTerm2에서 맥 클립보드를 쓰는 OSC 52를 막는다). 훅·확장·태블릿이 준 글을 끼워 넣는 다른 기록 줄도 같은 함수를 쓰고, 콘솔 출력 단계에서 줄바꿈·탭 외의 제어 문자를 한 번 더 지운다. 터치 핸들러, 서피스의 mount/update/unmount, 얼굴 수명주기, 전역 `error` 이벤트가 모두 여기로 모이고, 전역 오류는 현재 서피스를 다시 만든다(10초에 한 번까지). 오버레이(`rz-overlay`)가 보이는데 잡고 있는 주체가 없거나 임시 안내(`rz-transient`, `data-until`)가 기한을 넘기면 셸 감시자(2초마다)가 숨기고(서피스 밖의 것은 제거) 서피스를 다시 만든다. 오류 복구(`Shell.recover`)는 잡기와 오버레이를 먼저 비우고 서피스 `reset()`을 부른 뒤, 10초에 한 번 현재 서피스를 애니메이션 없이 다시 마운트한다. 터치 디스패치(`input.press`의 모든 리스너), 서피스 tick, 서피스 전환(`go`/`render`)은 try/catch로 감싸 오류를 `{t:'log'}`로 보내고 복구한다. DOM 메서드 중 구형 브라우저에 없는 것(`remove/append/prepend/closest/replaceWith/matches`, NodeList·TouchList `.forEach`, `Array.from`, `Object.assign`, `includes/find/findIndex/padStart`, `Number.isFinite`, `Math.sign/trunc`, `new Event/CustomEvent`, `scrollTo({…})` 등)은 빌드된 번들(얼굴 코드 포함)을 훑는 `check:es5`가 금지한다(`dom.detach` 등 헬퍼를 쓴다).

## 10. 저장 위치

- 홈: `~/.resurrection/`(폴더 권한 700). 환경 변수 `RESURRECTION_HOME`으로 바꿀 수 있다. **테스트는 반드시 임시 폴더를 쓴다.**

| 파일 | 내용 |
| :--- | :--- |
| `config.json` | 설정(권한 600). 없으면 기본값으로 만든다 |
| `local-secret` | 로컬 비밀값(권한 600). 권한이 느슨해져 있으면 서버가 600으로 되돌린다 |
| `devices.json` | 페어링된 기기. 토큰은 SHA-256만 |
| `media-tokens.json` | Watch 확장의 미디어 토큰. SHA-256만, 최대 8개 |
| `runtime.json` | 실행 중인 서버의 `{pid, port, host, home, startedAt}`(권한 600). 듣기 시작하면 쓰고 종료할 때 지운다. pid가 죽은 파일은 무시한다 |
| `logs/launchd.out.log`, `logs/launchd.err.log` | launchd로 뜬 서버의 출력. 서버가 시작할 때 5MB를 넘었으면 뒤쪽 1MB만 남긴다 |
| `data/<module>/` | 모듈 데이터. 코어는 `data/director.json`(화면 고정), `data/pair-page-opened.json`(맥 관리 화면을 연 시각) |

- `config.json`(없는 키는 기본값): `port`(8787), `host`(`"0.0.0.0"`), `modules`(§6, 기본값 `{"system": {}, "agents": {}, "media": {}}`), `allowedOrigins`(기본값 `["chrome-extension://gnpkoffmpfkoegcpniiekcanadjpimlm"]`, §14), `allowedHosts`(`[]`, §5의 `Host` 허용 목록에 더할 이름), `idleReloadMinutes`(60, 0이면 끔), `pairingCodeMinutes`(5), `openPairPageOnStart`(`"always"` | `"unpaired"` | `"never"`, 기본 `"always"`, §5.1).
- `npm start`의 `--port`, `--host`가 설정보다 우선한다. 보조 명령(`pair`, `devices`, `revoke`, `status`, `doctor`)과 훅 브리지가 서버를 찾는 순서: `--port`(브리지는 `RESURRECTION_PORT`) > 살아 있는 서버의 `runtime.json` > `config.json`의 `port` > 8787.
- 환경 변수: `RESURRECTION_HOME`, `RESURRECTION_NO_OPEN=1`(맥 관리 화면도 알림도 띄우지 않음), `RESURRECTION_LOG`(`debug`·`info`·`warn`·`error`), `RESURRECTION_PORT`(브리지), `RESURRECTION_HOOK_DEBUG=1`(브리지 오류를 stderr로).

## 11. 명령

| 명령 | 역할 |
| :--- | :--- |
| `npm run build` | 호스트와 클라이언트 빌드, ES5 검사 포함 |
| `npm run check:es5` | 클라이언트 번들 검사 |
| `npm test` | node:test |
| `npm start [-- --port <n>] [-- --host <주소>]` | 서버 실행. 터미널이면 태블릿 주소와(페어링된 기기가 없으면) 코드·QR을 찍는다. 터미널에서 Enter는 새 코드, `Ctrl+C`는 종료 |
| `npm run dev` | 변경 감시 |
| `npm run pair [-- --no-open]` | 맥 브라우저에 맥 관리 화면을 연다. 터미널에서 실행하면 새 코드·주소·QR도 터미널에 찍는다(`--no-open`·`RESURRECTION_NO_OPEN=1`이면 터미널만) |
| `npm run devices` / `npm run revoke -- <id>` | 기기 목록, 해제 |
| `npm run status [-- <모듈>]` | `GET /local/<모듈>/status`(기본 `core`)를 JSON으로. 서명된 요청, 증명된 응답만 |
| `npm run doctor` | 연결 진단(읽기 전용): LAN 주소, 서버 응답과 그 서버가 이 홈의 비밀값을 증명하는지, 자동 시작 상태(`launchctl print`만), 방화벽, 기기 목록, 다음 단계. 서버가 꺼져 있어도 동작 |
| `npm run autostart -- <install\|uninstall\|status> [--dry-run] [--verbose]` | macOS launchd 자동 시작(§15). 기본 출력은 사람 말 요약("켜져 있음 / 등록만 됨 / 등록 안 됨"과 다음 행동, dry-run은 "파일 1개를 씁니다"). 라벨·plist 전문·pid·종료 코드·launchctl 명령은 `--verbose` |
| `npm run typecheck` | 호스트·클라이언트 타입 검사만 |
| `npm run hooks -- <status\|print\|install\|uninstall> [--agent …] [--apply] [--verbose]` | 에이전트 훅 설치 도구 (§13, 화면 이름은 "코딩 에이전트 연결"). `--apply` 없이는 쓰지 않는다. 기본 출력은 에이전트마다 한 줄 요약("Claude Code: 연결 14개를 추가합니다…" / "연결되어 있습니다(14개)")이고, 미리보기는 맨 끝에 "아직 아무것도 바꾸지 않았습니다. 적용: … --apply"를 찍는다. 이벤트 목록·설정 파일 경로·브리지 명령·상태줄 조각은 `--verbose`(상태줄 조각은 `print`에도) |

모든 명령이 `--help`(`-h`)를 받는다(예: `npm run pair -- --help`).

## 12. 작업 규칙

- 프로젝트 폴더 밖을 수정하지 않는다. 특히 `~/.claude`, `~/.codex`, `~/.gemini`의 설정을 건드리지 않는다. 훅과 확장의 설치는 사용자가 직접 실행하는 명령으로만 제공한다.
- 전역 패키지를 설치하지 않는다.
- 테스트와 수동 확인으로 띄운 서버는 loopback과 임시 홈 폴더를 쓰고, 끝나면 종료한다.
- 커밋하지 않는다.
- 확인하지 못한 동작은 코드 주석이 아니라 확인 목록 문서에 따로 적는다.

## 13. Agents 모듈과 훅 브리지 (2단계 구현 기준)

- 구성: `bridge/resurrection-hook`(POSIX sh, curl) → `POST /local/agents/hook?agent=<claude|codex|agy>&event=<이벤트>` → `src/host/modules/agents/`(`engine.ts`가 상태·권한 대기와 공개 메서드, `types.ts`가 모양·설정 기본값, `view.ts`가 발행할 슬라이스 계산, `poll.ts`가 대조 결과 적용, `terminal-actions.ts`가 터미널 조작·사진 전달, `usage-tracker.ts`가 게이지 보관, `model.ts`가 상태 기계, `policy.ts`가 대기 정책과 결정 JSON, `reconcile.ts`가 `claude agents --json` 해석, `usage.ts`가 게이지 해석).
- 브리지 계약: 본문은 훅 stdin 그대로(해석하지 않음). 터미널 식별은 헤더 `X-RZ-Pid`·`X-RZ-Tty`(부모를 최대 8단계 거슬러 올라가 처음 TTY가 있는 프로세스. agy는 훅 셸도 TTY를 가질 수 있어서 실행 파일 이름이 `agy`인 조상만 받는다. `ps -o comm=`의 경로에는 공백이 있을 수 있으므로 앞의 두 필드 뒤 나머지 전체를 실행 파일 경로로 본다. TTY가 있는 조상이 없으면 두 헤더는 비어 있다 — Codex 공유 데몬이 돌리는 훅이 그렇다)·`X-RZ-Term-Program`·`X-RZ-Iterm-Session`·`X-RZ-Term-Session`·`X-RZ-Tmux`·`X-RZ-Tmux-Pane`·`X-RZ-Hook-Pid`, 값은 안전 문자만 남긴다. `X-RZ-Wait: 1`은 응답을 기다리는 권한 요청. 서버는 곧바로 204(결정 없음), 200+결정 JSON, 또는 붙잡을 때 202 `{"wait": token}`으로 답하고, 브리지는 이어서 `GET /local/agents/wait?token=…`에서 결정을 기다린다(2단계라 서버가 멈춰 있어도 알림용 1초, 권한 요청 2초 안에 끝난다. 202 뒤 5초 안에 대기를 시작하지 않거나 대기 연결이 끊기면 호출자가 사라진 것으로 보고 카드를 내린다). 브리지는 항상 0으로 끝나고, **200이면서 서버 증명(`X-RZ-Proof`, §5)이 맞을 때만** 본문을 그대로 stdout에 쓴다(202의 대기 토큰도 증명이 맞아야 따른다). 증명이 없으면 아무것도 쓰지 않아 에이전트가 평소처럼 터미널에서 묻는다. agy에는 항상 `{}`를 쓴다. 요청은 §5의 방식으로 서명하고 비밀값 자체는 보내지 않는다. 비밀값은 디스크에도 argv에도 남지 않는다: HMAC은 셸 산술과 표준 입력을 읽는 `openssl dgst -sha256`으로 계산하고, curl은 헤더 설정을 파이프(`curl -K -`)로 읽는다. 포트는 `RESURRECTION_PORT` > 살아 있는 서버의 `runtime.json` > `config.json` > 8787 순으로 찾는다. 본문은 여전히 비공개 임시 폴더(`mktemp -d`, 700)의 파일에서 `--data-binary @파일`로 보내고 폴더는 trap으로 지운다. `event=statusline`은 Claude Code 상태줄 JSON.
- 세션 벽 규칙: 카드 이름(`project`)은 그 세션 자신의 프로젝트 폴더 이름이다. `claude agents --json`의 `cwd`가 가장 믿을 만하고, 없으면 메인 세션 훅에서 처음 본 폴더를 쓴다. 한 번 정하면 `cd`로 바뀌지 않고(전체 경로 `cwd`는 메인 세션의 현재 폴더를 따른다), `<저장소>/.claude/worktrees/<이름>` 안의 폴더는 그 저장소로 본다. 하위 에이전트의 훅(`agent_id`가 있는 이벤트)은 부모의 `session_id`에 자기 폴더(격리 작업이면 워크트리)를 달고 오지만 이름도 경로도 바꾸지 않는다. 터미널이 없는 세션(헤드리스)과, Claude Code 데몬이 띄운 백그라운드 세션(부모 프로세스가 `--bg-pty-host`, `ps`로 한 번 확인) 중 한 번도 작업 중·대기가 된 적 없는 것은 벽에서 빼고 개수만 "백그라운드 실행 N"으로 보인다. 대기 중이거나 권한 카드가 있으면 언제나 보인다. `claude agents --json`에 한 번이라도 나왔던 세션이 3번 연속 빠지고 훅이 60초 넘게 없으면, 프로세스가 살아 있어도 그 대화가 그 프로세스를 떠난 것(백그라운드로 포크됨, `/resume`으로 다른 대화로 바꿈)으로 보고 내린다. 다시 훅이 오면 새 카드로 돌아온다.
- 슬라이스: `agents`(세션 벽: `sessions[]`, `away`, `tablets`, `prompts`, `reconcile`, `hooks`), `agents.requests`(권한 카드, 도구 입력 전체를 필드별 원문으로), `agents.usage`(`claude`/`codex`의 `limits[]`, `contextPct`, `costUsd`).
- 액션: `approve {requestId}`, `deny {requestId, preset?}`(`preset`은 서버가 가진 거부 문구 목록 `DENY_PRESETS`의 번호이고, 그 문구가 훅 응답으로 에이전트에게 간다. 상태 `agents.denyPresets`가 태블릿에 보일 라벨을 준다. 자유 글 `message`나 범위 밖 번호는 `bad-request`로 거절한다), `focus|interrupt {sessionKey}`, `send {sessionKey, prompt: <정해 둔 프롬프트 번호>}`, `away {on}`. 늦거나 중복된 승인·거부는 `{ok:false, reason:'late'}`로 돌려주고 훅에는 전달하지 않는다. 중단은 Esc 키다.
- 글자를 넣기 직전 생존 확인: `send`(프롬프트 + Enter)와 사진 경로 입력은 1초 틱의 상태를 믿지 않고 바로 앞에서 다시 확인한다 — 세션의 pid를 알고 살아 있어야 하며(`pidAlive`), `ps -o tty= -p <pid>`(제한 1초)의 TTY가 세션 TTY와 같아야 한다. pid를 모르거나 죽었으면 "세션이 끝났습니다 — 터미널에서 확인하세요", TTY가 다르면(`??` 포함) "세션의 터미널이 바뀌었습니다 — …", `ps`가 실패하면 "…확인하지 못했습니다 — …"로 거절하고 아무것도 넣지 않는다(빈 출력은 판단 근거로 보지 않는다). 사진은 거절되면 클립보드로 간다. `interrupt`(Esc 하나, 셸에서 무해)는 지연을 늘리지 않도록 pid 확인만 한다(pid를 알 때).
- Claude Code 백그라운드(데몬) 세션(`background: true`, `modules/agents/viewer.ts`): 세션 TTY는 데몬의 `--bg-pty-host <dir>/pty/<id>.sock`이 만든 것이라 어느 터미널 앱에도 없다. 사용자가 그 세션을 보는 터미널의 `claude` 프로세스는 pty 소켓이 아니라 데몬의 `<dir>/control.sock`에 붙어 있다(2.1.331–2.1.332에서 `lsof`로 확인). 그래서 `ps`(세션 → 부모 pty 호스트의 명령줄 → `control.sock`)와 `lsof -nP -U -Fpdn`(그 소켓에 연결한 프로세스)로 찾고, 진짜 TTY가 있는 `claude` 프로세스만 남기며, `claude agents --json`이 interactive로 내놓은 pid와 최근 훅이 온 터미널 세션 pid(자기 대화를 돌리는 프로세스)는 뺀다. 여럿이면 세션 폴더와 현재 폴더(`lsof -d cwd`)가 같은 하나를 고르고, 그래도 여럿이면 고르지 않는다. 데몬 바깥에는 그 터미널이 어느 세션을 보는지, 작업 창 목록(`←`)으로 돌아가 있는지 알려 주는 것이 없으므로 **찾은 터미널은 `focus`에만 쓴다.** `send`·`interrupt`는 거절하고, 사진은 클립보드로 보낸다. 세션 보기의 `terminal`에는 `background: true`, `viewer`(찾은 TTY 또는 null), `viewers`(-1 아직 안 찾음, 0 없음, 2 이상 여럿)가 붙고, 엔진 틱이 벽에 보이는 백그라운드 세션마다 30초에 한 번(동시에 하나) 다시 찾는다.
- Codex·AGY 작업 창 찾기(`modules/agents/discovery.ts`, 대조 주기마다 `ps -x -o pid=,ppid=,etime=,tty=,comm=` 한 번, 후보가 있으면 `lsof -a -p <pid들> -d cwd` 한 번): 진짜 TTY에서 같은 TTY의 셸(`zsh`·`bash`·`fish`·`sh`)이 직접 띄운 `codex`·`agy`를 찾는다. npm으로 설치한 Codex는 `node …/codex.js`가 네이티브 `codex`를 자식으로 띄우므로, 같은 TTY의 셸이 띄운 `node` 밑의 `codex`도 받는다(실기기 미확인). 훅이 자기 터미널(`X-RZ-Pid`)로 가리키는 프로세스는 그 대화 카드가 대신한다. 나머지 규칙:
  - **이동 대상 연결.** 터미널 식별이 없는 Codex·AGY 대화(공유 데몬)에 창 하나를 `focusTerminal`로 붙일지는 첫 훅 뒤 첫 탐색에서 한 번만 정한다. 첫 훅 직전 탐색과 이번 탐색을 합쳐, 같은 에이전트·같은 폴더이면서 첫 훅보다 먼저 시작한(`etime`, 1초 여유) 프로세스가 정확히 하나이고, 아직 살아 있고, 다른 대화가 쥐고 있지 않을 때만 붙인다. 직전 탐색이 없거나 폴더를 모르는 프로세스가 있으면 붙이지 않는다. 같은 폴더에 터미널 식별 없는 대화가 나중에 또 생기면 앞 대화의 연결을 영구히 거둔다. 프로세스가 끝나거나 폴더를 떠나면 연결도 끝난다. 폴더가 같다는 것만으로는 붙이지 않는다. 이 연결은 `focus`에만 쓰고 `send`·`interrupt`에는 쓰지 않는다.
  - **한 창은 한 줄.** 연결되지 않은 그런 대화를 첫 훅이 늦은 것부터, 같은 에이전트·폴더에서 첫 훅보다 먼저 시작한 프로세스 중 가장 늦게 시작한 것과 짝짓는다. 짝지은 대화는 `terminalSeen`으로 벽에 보이고(이동 버튼은 없다) 그 프로세스는 따로 줄을 만들지 않는다. 남은 프로세스만 `terminal:<agent>:<pid>` 줄이 된다(이동만 되고 문구·중단·사진은 거절).
  - **조회 실패와 종료를 구분.** `ps`가 실패하거나 `lsof`가 1보다 큰 코드로 끝나면 아무것도 바꾸지 않는다. `lsof`가 어떤 프로세스의 폴더를 빠뜨리면 3번 연속 빠질 때까지 마지막으로 안 폴더를 쓴다. 줄은 프로세스가 `ps`에서 사라지거나 죽었을 때 내린다.
- 감사 기록: `data/agents/audit.jsonl`(덧붙이기만, 권한 600). 자리 비움 설정: `data/agents/settings.json`.
- **사진 보내기** — 태블릿 경로 `POST /api/m/agents/photo?session=<sessionKey>`. 본문은 이미지 그대로이고 `Content-Type: image/jpeg | image/png`, 구형 브라우저는 base64 글자를 `text/plain;base64`로 보낸다. `Content-Type`은 믿지 않고 첫 바이트로 JPEG(`FF D8 FF`)·PNG만 받는다. HEIC(`ftyp` heic/heix/mif1 …)는 "HEIC는 지원하지 않습니다. 설정 > 카메라 > 포맷 > 높은 호환성"으로 거절한다. 상한 12MB, 기기당 한 번에 하나(겹치면 409 `busy`).
  - 순서: 세션 확인(없음 404 `no-session`, TTY 없음 409 `no-terminal`, 권한 요청 중 409 `permission-pending`) → 본문(413 `too-large`) → 판별(415 `heic`/`unsupported`, 빈 본문 400 `empty`) → `data/agents/inbox/<yyyyMMdd-HHmmss>-<6hex>.jpg|png`에 원자적으로 저장(임시 파일 + rename, 폴더 700, 파일 600) → 보관 정리(7일 지난 것 삭제 후 최신 50개만 남김. 이 이름 형식의 파일만 건드린다) → 전달 → 감사 기록 한 줄(`event:'photo'`, 시각, 기기, 세션 키, 파일 이름, 바이트, 전달 방식. 이미지 데이터는 없다).
  - 전달: 그 세션의 터미널에 드래그 앤 드롭처럼 백슬래시로 이스케이프한 **절대 경로 + 공백 하나**를 Enter 없이, 창을 앞으로 가져오지 않고(`sendText(…, {newline:false, background:true})`) 넣는다. 넣을 수 없으면(Terminal.app, 터미널을 못 찾음, 그 사이 세션이 끝남) 이미지 자체를 맥 클립보드에 넣는다(`runAppleScript`에 경로를 인자로 넘긴다. JPEG는 `JPEG picture`, PNG는 `«class PNGf»`). 둘 다 실패하면 500 `not-delivered`(파일은 남는다).
  - 응답: `{ok:true, file, bytes, delivered:'typed'|'clipboard', note?}` 또는 `{ok:false, reason, message}`(한국어). `note`는 Claude가 아닌 세션일 때("…가 경로를 이미지로 읽는지는 확인되지 않았습니다")와 클립보드로 간 이유다. 세션 보기에는 `can.photo`/`why.photo`, `photos`(보낸 장수), `lastPhotoAt`가 붙는다.
  - 태블릿: 컨트롤 밴드 "화면" 줄의 `사진 보내기` 칸. 진짜 `<input type=file accept=image/*>`(`capture` 없음: 카메라와 사진 보관함 모두)를 칸 위에 투명하게 덮어 손가락이 입력 요소를 직접 누른다. 클라이언트가 EXIF 방향을 바로잡고(스스로 방향을 적용하는 브라우저는 2×1 탐침 JPEG로 알아내 두 번 돌리지 않는다) 긴 변 1600px·JPEG 0.82로 줄여 XHR로 올린다(`src/client/surfaces/agents/photo.ts`, EXIF 해석은 호스트 테스트와 함께 쓰는 `src/shared/exif.ts`). 실패하면 12MB 이하 원본을 그대로 보낸다. 권한 요청 밴드에는 넣지 않았다(그 줄에 자리가 없고, 요청에 답하는 중에는 글자를 넣지 않는다).
- 태블릿 화면 코드(`src/client/surfaces/agents/`): `index.ts`가 상태(슬라이스·선택·보고 있는 요청·문구 확인·결정 중)·액션·컨트롤 밴드를 맡고 부분을 잇는다. `model.ts`(데이터 모양과 순수 서식, 호스트 테스트 `test/client-agents-view.test.ts`), `hero.ts`(HERO), `list.ts`(INDEX 행과 "▼ N개 더" 뷰포트), `usage.ts`(사용량 표), `photo-cell.ts`(사진 칸, 업로드 상태는 화면이 바뀌어도 유지), `photo.ts`(사진 준비·업로드), `ui.ts`(작은 요소 생성기).
- 설치 도구: `src/host/hooks.ts`(입출력) + `src/host/modules/agents/install.ts`(순수 계획). 계약 문서의 "bridge/에 설치 도구"와 다른 점이다. JSON을 안전하게 다루고 테스트하려고 TypeScript로 옮겼다. 설정 파일이 심볼릭 링크(dotfiles)면 실제 파일을 따라가 그 옆에 임시 파일·백업을 만들고 실제 파일을 원자적으로 바꾼다(링크는 링크로 남고 권한도 유지, 출력에 "(→ 실제 파일 …)"). 가리키는 파일이 없는 링크는 짐작하지 않고 거부한다. install·uninstall 모두 같다.
- 모듈 설정(`modules.agents`): `claudeBin`(false면 대조 끔), `reconcileMs`(2000), `holdMs`(570000), `awayHoldMs`(90000), `prompts`(최대 8개, 기본 "계속 진행해줘"·"테스트를 돌려줘"·"변경 사항을 커밋해줘"), `includeBackground`(false, true면 PID 없는 백그라운드 항목과 아직 아무 일도 하지 않은 Claude Code 데몬 세션도 보인다), `codexHome`(false면 Codex 게이지 끔), `codexUsageMs`(30000), `tabletApprove`(`false` 기본 | `true` | `"away-only"`, 2026-11-24에 기본값을 `true`에서 `false`로 바꿨다). 값이 없거나 `false`면 태블릿은 요청을 보기만 하고 승인·거부를 받지 않으며 훅도 붙잡지 않는다. `"away-only"`면 자리 비움일 때만 받는다.

## 14. Media 모듈, 브라우저 확장, Watch 서피스 (3단계 구현 기준)

- 구성: 확장(`extension/`)의 서비스 워커 → `ws://127.0.0.1:<port>/local/media/ext`(URL에 자격 증명 없음) → `src/host/modules/media/` → 슬라이스 → `src/client/surfaces/watch/`. 콘텐츠 스크립트는 서버에 연결하지 않는다. 연결하는 것은 서비스 워커 하나다.
- 토큰 받기: 확장을 처음 설치하면 옵션 화면이 열리고, 토큰이 없으면 한 번 저절로 `POST /local/media/link`를 보낸다(§5의 확장 연결 요청). 옵션 화면은 4자리 숫자를 보여 주고, 사람이 맥 관리 화면에서 같은 숫자를 확인해 허용하면 서비스 워커가 `claim`으로 토큰을 받아 `chrome.storage.local`에 둔다. 예비 수단은 페어링 화면의 "연결 코드 복사"(`rzx1:<포트>:<토큰>`)를 옵션 화면에 붙여 넣는 것이다. 옵션 화면은 토큰을 읽지도 받지도 않는다(모든 동작이 서비스 워커로 가는 메시지다). 0.2 이전 버전이 저장한 마스터 비밀값은 업데이트 때 지운다.
- 소켓 핸드셰이크(코어가 모듈보다 먼저 처리, `core/http.ts` 머리말):

  | 순서 | 프레임 |
  | :--- | :--- |
  | 확장 → 서버 | `{"t":"auth","v":1,"id":"<토큰 id>","nonce":"<base64url, 16바이트 이상>"}` |
  | 서버 → 확장 | `{"t":"proof","v":1,"proof":"<증명>"}`, 증명 = base64url(HMAC-SHA256(키 = SHA-256(토큰)의 원시 바이트, `'rz-media-server-v1:' + nonce`)) |
  | 확장 → 서버 | 확장이 증명을 확인한 뒤에만 `{"t":"token","token":"<id>.<비밀>"}` |
  | 서버 → 확장 | `{"t":"ready","v":1}`, 그다음부터 모듈의 프레임(`hello` …) |

  서버는 토큰의 해시만 가지므로 증명은 해시로 만든다. 그래서 서버가 꺼진 사이 포트를 차지한 프로그램은 증명을 못 해 토큰을 받지 못한다. 실패하면 소켓을 닫는다: 4400 형식이 틀리거나 순서가 어긋남, 4401 모르는 토큰·틀린 토큰, 4408 5초 안에 핸드셰이크가 끝나지 않음, 4403 토큰이 해제됨(열려 있던 소켓도 닫힌다), **4426** `auth` 프레임의 핸드셰이크 버전 `v`가 1이 아님(사유 `want=<저장소 확장의 버전>`, 아래 버전 맞추기). 업그레이드 자체는 loopback과 미디어 `Origin` 규칙만 본다.
- 확장 출처: 매니페스트의 `key`로 확장 ID를 `gnpkoffmpfkoegcpniiekcanadjpimlm`로 고정했다. 미디어 경로는 `allowedOrigins`와 상관없이 이 출처를 받는다(§5). 기본 `modules`에 `media`가 들어 있고, 예전 `config.json`의 `modules`에 `media`가 없으면 사용자가 `"media": {}`를 넣는다. media 모듈이 꺼져 있으면 연결 요청은 404(`media module off`)다.
- 확장 → 호스트 프레임(JSON): `hello{proto,ext,diag?}`, `diag{d}`(0.3.2부터, 아래 연결 기록), `stale{version,disk}`(아래 버전 맞추기), `reach{n}`(0.3.4부터, 확장이 닿지 못한 유튜브 영상 탭 수 0–99, 아래 열려 있던 유튜브 탭), `ping`, `meta{tab,meta}`(영상 정체성, 챕터, 기능 플래그), `tick{tab,s}`(위치, 재생, 속도, 음량, 광고, 루프 여부. 음량·음소거는 유튜브 플레이어의 값 `getVolume`·`isMuted` 기준이고, 플레이어에 없거나 실패하면 `<video>` 값이다), `captions{tab,c,lines?}`(상태, 경로, 언어, 줄 목록), `gone{tab}`, `result{id,ok,error}`. 호스트 → 확장: `hello`, `pong`, `cmd{id,tab,cmd,args}`(`play pause seek rate volume mute captions loop next prev`. `volume`·`mute`는 플레이어 API `setVolume`·`mute`·`unMute`를 먼저 쓰고, 없거나 실패하면 `<video>`로 떨어진다. 유튜브가 자기 음량을 `<video>`에 다시 씌우는 순간에도 소리가 유지되게 하려는 것이다. 플레이어가 받아들이면 확장은 그 값을 유튜브의 저장값 `yt-player-volume`(localStorage·sessionStorage, 유튜브 자신의 컨트롤이 쓰는 모양 그대로)에도 쓴다(0.3.3부터). 유튜브가 새로 만드는 플레이어(쇼츠 플레이어, 새로고침)는 이 저장값으로 시작하는데 플레이어 API는 저장하지 않아, 태블릿으로 음소거를 풀어도 쇼츠로 가면 옛 저장값대로 다시 음소거됐다. 명령 때만 쓰고 주기적으로 덮지 않으며, 모르는 모양의 저장값은 건드리지 않는다). 확장이 보내는 모든 값은 신뢰하지 않고 `wire.ts`에서 걸러 크기를 제한한다(프레임 8 MiB, 자막 20000줄, 챕터 300개). 프레임 8 MiB는 media 모듈이 `ctx.local.ws('/ext', …, {maxPayload: MAX_FRAME_BYTES})`로 소켓 단에서도 선언한다(예전에는 태블릿과 같은 1 MiB 서버를 써서 큰 자막이 1009로 끊기고 재접속마다 다시 보내는 고리가 생겼다). 확장 허브(`extension/lib/hub.js`)도 8 MiB를 넘는 자막 프레임은 줄 없이(`state:'failed'`) 보내고, 호스트가 1009로 닫으면 마지막 큰 자막 프레임의 줄을 버려 재접속 재생에서 다시 보내지 않으며 그 크기 이상은 미리 거른다. 옵션 화면 탭 목록에 "자막이 너무 큽니다"를 보여준다. 하트비트는 확장이 20초마다 `ping`, 60초 동안 아무 소리가 없으면 호스트가 끊는다. 명령 응답 제한은 4초(`commandTimeoutMs`).
- 슬라이스: `media`(느림: `connected`, `extensions`, `tab{key,videoId,url,title,channel,duration,live,chapters,can,caption{state,path,lang,auto,translated,on,total,rev}}`, `tabs[]`, `back{pos,label}`), `media.pos`(빠름, 250ms에 한 번 이하: `{key,pos,at,playing,rate,volume,muted,ad,ended,loop}`. 태블릿은 `pos + (serverNow-at)*rate`로 보간한다), `media.lines`(자막 창: `{key,rev,lineRev,from,total,lines:[[시작초,끝초,글]]}`, 재생 위치 기준 앞 30줄 뒤 90줄, 가장자리 15줄 안으로 들어와야 다시 중심을 잡는다). 3시간 영상이어도 한 번에 가는 자막은 약 120줄(16KB 미만)이다. 창 밖은 `lines {from,count,key,lineRev}` 액션으로 한 번에 최대 200줄씩 받는다.
- 액션: `play pause toggle seek{to} seekBy{by} rate{value} volume{value} mute{on?} captions{on?} chapter{index|t} next prev back loop{mode:'auto'|'current'|'last'|line|from,to} unloop save{note?} lines tab{key}`. 결과는 `{ok:true,…}` 또는 `{ok:false, reason, error}`(`no-extension`, `no-video`, `ad`, `unsupported`, `timeout`, `bad-args` …)이고 액션 오류(ack.error)가 아니다. 광고 중에는 `seek seekBy chapter next prev back loop`를 거절한다. `back`은 점프 직전 위치로 돌아가고(연속 이동은 처음 위치를 유지, 120초 뒤 사라짐) 다시 누르면 방금 위치로 돌아온다. `loop`는 확장이 정확히 반복하고(`can.loop`), 확장이 못 하면 호스트가 틱으로 되감는다. `save`는 `data/media/moments.md`에 시각, 주변 자막 3줄, 제목, `&t=` 링크를 덧붙인다.
- 디렉터: 재생해도 힌트를 올리지 않는다(태블릿이 Watch로 저절로 바뀌지 않는다, §7). 예전 설정의 `hintLingerMs`는 무시된다.
- 확장이 없으면 `media.connected:false`, `tab:null`이고 모든 액션이 `no-extension`을 돌려준다. 태블릿 화면은 상태별 "맥에서 하세요 ①②③" 안내를 보여준다(아래 `ext.state`). 확장 없이 쓰는 대체 경로(macOS의 지금 재생 중 정보)는 만들지 않았다(아래 두 번째 소스).
- 모듈 설정(`modules.media`): `fastMinMs`(250, 최소 250), `windowBefore`(30), `windowAfter`(90), `commandTimeoutMs`(4000), `deadAfterMs`(60000).
- 두 번째 소스(자리 표시): `engine.ts`의 `upsertTab/setMeta/setTick/setCaptions`가 소스 중립이다. macOS의 now-playing 대체(`media-control`)는 만들지 않았다. 만든다면 같은 호출로 `source:'system'` 탭을 올리면 슬라이스와 액션이 그대로 동작한다.
- **버전 맞추기와 스스로 다시 불러오기(확장 0.3.0, 2차 UAT).** Chrome은 압축해제 확장의 파일이 바뀌어도 다시 불러오기 전까지 옛 코드를 돌린다(서비스 워커를 깨워도 그대로). 사람은 그 사실을 모르고, `chrome://extensions`에서 ↻ 대신 "오류"를 눌러 길을 잃었다. 그래서:
  - 핸드셰이크(auth → proof → token → ready)는 그대로다. 그 뒤 서버의 `hello`에 **`wantVersion`**(서버가 저장소의 `extension/manifest.json`에서 읽은 version)이 붙는다. 없으면(옛 서버) 확장은 아무것도 하지 않는다.
  - 핸드셰이크 버전이 맞지 않는 확장(`auth.v`가 1이 아님)은 닫힘 코드 **4426**, 사유 `want=<버전>`으로 끊긴다. 확장은 이것도 `wantVersion`과 같이 취급하고 백오프 재접속을 계속한다(서버가 새 버전으로 다시 뜨면 붙는다).
  - 확장의 판단(`extension/lib/reload.js`, 순수 함수 `decide`, 테스트 `test/watch-extension-reload.test.ts`): 서비스 워커가 `fetch(chrome.runtime.getURL('manifest.json'), {cache:'no-store'})`로 디스크의 매니페스트를 읽고, 그 매니페스트가 가리키는 파일(서비스 워커, 콘텐츠 스크립트, 팝업, 옵션)을 모두 받아 비어 있지 않은지 본다. 실행 중 버전과 다르면 1.5초 뒤 한 번 더 읽어 내용이 같아야 한다(업데이트 도중). 다시 불러오는 조건: 매니페스트가 MV3로 해석되고 파일이 다 있음 && 디스크 버전 ≠ 실행 중 버전 && (`wantVersion`이 없거나 디스크 버전과 같음) && 같은 목표 버전에 대해 마지막 자동 시도에서 10분이 지났고 24시간 안에 3번 미만(`chrome.storage.local`의 `reloadRecord {target, at, n, since}`). 그러면 기록을 저장하고 `chrome.runtime.reload()`. 사람이 누른 "다시 불러오기"는 횟수 제한만 건너뛰고 나머지 안전 검사는 같다.
  - 다시 불러오지 않는 경우와 이유: `disk-broken`(매니페스트가 깨짐: 이때 reload하면 Chrome이 확장을 **꺼 버리고** 저절로 돌아오지 않는다), `disk-incomplete`, `other-folder`(디스크 = 실행 중인데 서버는 더 새 버전을 원함: 다른 폴더에서 불러옴), `disk-mismatch`, `wait`/`limit`(횟수 제한), `server-old`(서버가 더 옛 버전: 서버를 다시 시작해야 함, stale을 보내지 않는다). `server-old`와 `same`을 뺀 경우 확장은 연결되어 있으면 `{"t":"stale","version":"<실행 중>","disk":"<디스크, 깨졌으면 빈 문자열>"}`을 연결마다 한 번(값이 바뀌면 다시) 보내고, 툴바 배지 "!"와 팝업 "다시 불러오기 필요"를 띄운다.
  - 검사 시점: 서버의 `hello`를 받을 때마다, 4426으로 닫힐 때, 30초 알람마다(서버에 붙어 있지 않을 때도), 서비스 워커가 뜰 때.
  - 열려 있던 유튜브 탭(0.3.4, `extension/lib/sweep.js`): Chrome은 확장보다 먼저 열린 탭에 콘텐츠 스크립트를 넣지 않는다. 설치·업데이트·다시 불러오기(스스로든 `chrome://extensions`든) 뒤에도, **확장을 끄고 다시 켠 뒤에도**(이때는 `onInstalled`가 오지 않는다) 그렇다. 그래서 서비스 워커는 뜰 때마다(`onInstalled`면 바로, 아니면 4초 뒤: 살아 있는 브리지가 먼저 다시 붙게) 그리고 30초 알람마다 `https://www.youtube.com/*` 탭을 훑는다. 브리지가 붙어 있고 페이지 스크립트가 응답한(`{type:'page'}`) 탭은 그대로 둔다. 브리지가 붙어 있는데 페이지 스크립트가 없으면 MAIN 세계 파일(`lib/captions.js`, `lib/agent.js`, `page.js`)을 넣는다. 브리지가 없으면 먼저 페이지에 어떤 페이지 스크립트가 있는지 묻고(`executeScript`의 `func`로 `window.__rzPage.build`, 0.3.3 이하는 `legacy`, 없으면 `''`) 지금 버전이 아니면 MAIN 세계 파일을, 그다음 `bridge.js`를 넣는다(같은 버전이면 브리지만: 끄고 켤 때 돌던 에이전트와 반복 구간을 그대로 둔다). 넣은 뒤 3.5초 만에 다시 보고, 영상 탭(`/watch`, `/shorts/`, `/live/`)이 세 번째 훑기에도 안 되면 `{"t":"reach","n":<탭 수>}`로 서버에 알린다(값이 바뀔 때, 다시 붙을 때마다). 버려진(discarded) 탭은 보여질 때 다시 로드되므로 건너뛴다.
  - 페이지 스크립트 교체(0.3.4): `page.js`는 `window.__rzPage = {gen: 2, build, stop}`(설정 가능, 열거 안 됨)을 남긴다. 새로 들어온 `page.js`는 앞선 것의 `stop()`을 불러 옛 에이전트를 페이지에서 걷어낸다: 폴링·틱·반복 타이머, 창 이벤트 리스너(`yt-navigate-*`, `popstate`), `PerformanceObserver`, `<video>` 리스너를 지우고, `fetch`·`XMLHttpRequest.open` 감싸개는 (그 뒤에 페이지가 또 감쌌을 수 있어 되돌리지 않고) 그냥 통과시키며, 아무것도 내보내지 않는다. 새 에이전트는 옛 감싸개 위에 다시 감싼다. 페이지 스크립트의 메시지에는 `gen: 2`가 붙고, `bridge.js`는 `gen: 2`의 `ready`만 받아 가장 최근 것을 따른다(새 nonce로 바꾸고 `resync`). 0.3.3 이하의 `page.js`는 `stop`이 없어 탭을 새로고침할 때까지 보이지 않게 계속 돈다(그 메시지에는 `gen`이 없어 아무 브리지도 받지 않는다. 자막 json3를 한 번 더 받아 가는 정도가 남는다). `page.js`의 `BUILD`는 매니페스트 버전과 같아야 한다(테스트가 확인한다).
  - `bridge.js`는 로드되자마자 포트를 열고, 페이지 스크립트가 응답하면 `{type:'page', legacy}`를 보낸다. 확장 실행마다 격리 세계가 따로라서(실제 Chrome에서 확인: 업데이트 전 브리지는 `chrome.runtime.id`가 없는 다른 세계에 남는다) 같은 실행 안의 두 번째 `bridge.js`만 막으면 되고(`window.__rzBridge`), 끊긴 옛 브리지는 `chrome.runtime.id`가 없으면 다시 시도하지 않는다.
  - 실제 Chrome으로 다시 확인하는 방법: `node scripts/watch-chrome-check.mjs [--from <ref>] [--idle-min 6]`(임시 홈·포트 8797·임시 프로필의 Chrome for Testing, 확장 사본의 기본 포트를 바꿔 실제 8787에는 닿지 않는다). 2026-11-26 Chrome for Testing 159에서 0.3.3 그대로는 끄고 켠 뒤 탭이 등록되지 않았고(연결됨인데 영상 없음), 업데이트 뒤에는 첫 로드의 옛 에이전트가 계속 돌았다. 0.3.4에서는 업데이트(0.3.3 → 0.3.4, 새로고침 없이 0.3.4 에이전트), 끄고 켜기, `chrome://extensions` 다시 불러오기, 서비스 워커 강제 종료(탭이 있으면 약 1초, 없으면 알람으로 약 15초), 탭 새로고침 뒤 모두 등록되고 일시정지·음량·재생이 먹었다.
  - 임시 프로필 Chrome 158에서 확인한 것(2026-11-24): 디스크 버전만 올림 → 알람에서 스스로 다시 불러오고 토큰을 유지해 "허용" 없이 다시 붙음(약 25초), `wantVersion`을 붙인 hello → 약 4초 안에 다시 불러옴, 10분 제한·하루 3번 제한에서 멈추고 stale 프레임이 서버에 닿음, 깨진 매니페스트에서는 다시 불러오지 않고 버튼도 거절, 열린 (가짜) 유튜브 탭이 새로고침 없이 다시 추적됨. **개발자 모드를 끈 프로필에서는 `chrome.runtime.reload()`가 확장을 꺼 버린다**(`unsupportedDeveloperExtension`). 확장은 개발자 모드 여부를 알 수 없으므로 문서에서 "개발자 모드를 켠 채로 두라"고 안내한다.
- **툴바 아이콘·배지·팝업(확장 0.3.0).** `action.default_popup = popup.html`, 아이콘 16/32/48/128(`extension/icons/`, 앱 아이콘과 같은 고리 모양). 배지: 연결됨 = 없음, 허용 대기 = "…"(노랑), 연결 안 됨·다시 불러오기 필요 = "!"(주황). 팝업과 옵션 화면이 보여 줄 상태 한 줄과 할 일 하나는 순수 함수 `extension/lib/view.js`가 고른다(`link` 연결 요청 / `console` 맥 관리 화면 열기 / `reload` / `retry` / `enable`). "맥 관리 화면 열기"는 서비스 워커가 `chrome.tabs.create({url: 'http://127.0.0.1:<포트>/console'})`로 연다(`tabs` 권한 불필요, §5.2). 팝업·옵션은 토큰을 받지 않고 서비스 워커에 `status | link | code | retry | enable | forget | console | reload` 메시지만 보낸다(보낸 쪽 URL이 확장 자신의 페이지일 때만 받는다).
- **media 슬라이스의 확장 상태(`ext`, 구현: `modules/media/engine.ts`의 `extInfo`와 `core/server.ts`의 `extensionStatus`).** `media.ext: {state: 'none'|'stale'|'pending'|'connected', staleVersion?, wantVersion, pendingCode?, port, version?, unreached?, last?}`(`last`는 `none`일 때만, 위 연결 기록. `unreached`는 `connected`이고 확장이 `reach`로 1 이상을 알렸을 때만: 새로고침해야 하는 유튜브 탭 수). `wantVersion`은 서버가 시작 때 저장소 `extension/manifest.json`에서 읽은 버전(못 읽으면 `''`), `port`는 서버 포트(태블릿이 `localhost:<포트>`를 보여 줄 때 쓴다), `version`은 연결된 확장이 `hello`로 알린 버전이다. 상태 우선순위(위가 이긴다): ① 연결된 확장이 `{t:'stale'}`을 보냈다 → `stale`(`staleVersion` = 확장이 알린 실행 중 버전, 모르면 `'?'`) ② 확장이 연결되어 있다 → `connected` ③ 허용을 기다리는 연결 요청이 있다 → `pending`(`pendingCode` = 가장 최근 요청의 4자리 숫자) ④ 최근 10분(`STALE_EXTENSION_MS`) 안에 옛 확장(0.1.x)이 연결을 시도했다 → `stale`(`staleVersion` = 첫 프레임 `hello`의 버전, 모르면 `'0.1.x'`) ⑤ 그 밖 → `none`. **`none`은 "연결된 적 없음"과 "연결됐다가 지금 끊김"(Chrome을 닫음 등)을 가리지 않는다**(doctor는 지금까지 허용된 연결 정보가 있는지로 두 경우를 말로 나눈다). 옛 확장 감지는 `core/http.ts`의 `mediaHandshake`가 한다: URL에 `secret=`가 있거나 첫 프레임이 `auth`가 아니라 `hello`이면 옛 빌드로 보고 `onLegacyAttempt(version)`을 한 번 부르며(소켓은 4400으로 끊긴다. URL의 값은 기록하지 않는다), 서버는 그 시도를 메모리에만 10분 기억한다(같은 버전의 기록 줄은 10분에 한 번). 현재 빌드의 연결 요청(`onLinkRequest`)이나 인증된 연결(`onAuthenticated`)이 오면 그 기억을 지운다. media 모듈은 `connected`와 `stale` 프레임만 알고, 나머지(`pending`, 옛 확장 시도, `port`)는 코어가 `store.overlay('media')`로 덧씌운다. 같은 객체가 맥 관리 화면 API의 `ext`와 doctor의 [5] 항목에도 쓰인다. 태블릿 Watch는 상태별 안내를 보여 준다(`src/client/core/guide-text.ts`, 순수 함수): none = "맥의 Chrome이 연결되어 있지 않습니다" + "Chrome을 껐다면 다시 켜세요. 처음이라면 맥에서:" ① 맥 Chrome 주소창에 `localhost:<포트>` ② 'Chrome 확장 프로그램' 칸의 안내대로 설치 ③ 맥 관리 화면에서 [허용](서버가 켜진 뒤 붙었다가 끊긴 경우(`last`가 있음)는 "맥의 Chrome 확장 프로그램과 끊겼습니다" + "켜져 있는데도 1분 넘게 이대로면" ① `chrome://extensions` ② 꺼져 있으면 켬 ③ 맨 위 [업데이트]: 2026-11-26에 Chrome이 1001로 확장을 내린 뒤 40분 넘게 다시 띄우지 않은 일이 있었다), stale = ① `chrome://extensions` ② 맨 위 [업데이트] ③ [허용], pending = 큰 숫자를 맥 관리 화면과 대조해 [허용], connected인데 영상이 없고 `unreached`가 있으면 reload = "맥에서 유튜브 탭을 새로고침해 주세요" ① 맥 Chrome에서 유튜브 영상이 열린 탭을 누름 ② 새로고침(⌘R)(맥 관리 화면 확장 칸에도 같은 뜻의 빨간 줄). 옛 서버가 `ext`를 보내지 않으면 `connected`만 보고 `none`/`connected`로 판단한다. 맥 관리 화면은 `stale`일 때 맨 위에 주황 막대와 확장 칸에 3단계 안내를 띄운다.
- **doctor의 확장·에이전트 항목.** `npm run doctor`의 [5] "Chrome 확장 프로그램"은 실행 중인 서버의 `ext`를 한 줄로 말한다(연결됨 + 버전과 최신 여부 / 옛 버전 → `chrome://extensions`의 [업데이트] / 허용 대기 + 숫자 / 지금은 연결되어 있지 않음 / 연결된 적 없음 / 서버가 옛 버전이라 모름). [6] "코딩 에이전트 연결"은 에이전트 설정 파일을 읽기만 해서 연결됨·일부만·안 됨·설정 파일 없음을 한 줄씩 말하고, 고치는 명령(`npm run hooks -- install --apply`)을 붙인다. `--verbose`는 pid, `runtime.json`, 듣는 주소(host), 서버가 연결 정보를 증명했는지, 기기 id 같은 내부 정보를 더한다(기본 출력에는 없다).
- **연결 기록(확장 0.3.2).** 확장이 끊긴 이유를 나중에 기록만으로 알 수 있게 한다. 영상 제목·URL·탭 제목·토큰은 어디에도 남기지 않고, 연결을 가를 때는 맥 관리 화면이 보여 주는 토큰 id(`연결 #<id>`)만 쓴다.
  - 서버 기록(`[core:media]`, 모두 INFO라 자동 시작에서는 `launchd.out.log`에 태블릿 연결 줄과 같이 남는다): 붙을 때 `Chrome 확장 프로그램 연결: <버전> (연결 #<id>) — …`(서버가 켜진 뒤 앞선 끊김이 있으면 몇 초 만에 다시 붙었는지, 확장이 알린 사정, 버전이 `wantVersion`과 다르면 "스스로 다시 불러와야 함"), 끊길 때 `Chrome 확장 프로그램 연결 끊김: <버전> (연결 #<id>) — <닫힘 코드와 뜻> · 붙어 있던 시간 …`(서버가 닫은 경우는 종료 1001, 60초 무응답, 1009를 구별하고, 확장 쪽 코드는 1000 설정 변경, 1001 Chrome이 멈춤, 1006 신호 없이 끊김, 4000 하트비트 없음, 4403 해제 등으로 풀어 쓴다. 확장이 보낸 닫힘 사유 문자열은 알려진 고정 값만 쓴다). 붙고 끊기는 줄은 1분에 12줄까지 쓰고 나머지는 센 뒤 다음 줄에 "건너뜀 N개"로 붙인다(`modules/media/linklog.ts`). 핸드셰이크가 끝나지 않은 경우(`core/http.ts`의 `mediaHandshake`가 `onFail`로 알림)는 `Chrome 확장 프로그램 연결 실패 (연결 #<id>): <이유>`(4400 형식, 4401 모르는·틀린 연결 정보, 4408 5초 시간 초과, 4426 옛 연결 절차, 확장이 도중에 끊음: 4000 `bad proof`·`handshake timeout`·`connect timeout`, 그 밖 코드)로 남기고, 같은 실패는 10분에 한 줄만 쓰고 센다(`core/ext-log.ts`의 `RepeatGate`). 그 뒤 인증이 통과하면 센 횟수를 한 줄로 남긴다. 0.1.x 옛 확장 줄은 예전 그대로다.
  - 확장의 사정 보고: `hello`에 `diag:1`을 붙이고 바로 뒤에 `{"t":"diag","d":{start, from, closeAt, closeCode, closeWhy, tries, fail, failAt, maxGap, defer:{why,n,first,last,want}|null, wantAt, reloadAt}}`를 한 번 보낸다. `start`는 이번 서비스 워커 실행이 어떻게 시작됐는지(`wake` 그냥 깨어남, `browser` `onStartup`, `install`, `update`(`from` = `previousVersion`), `self-reload`(스스로 다시 불러옴: 직전 실행이 남긴 기록, 0.3.1에서 넘어올 때는 `reloadRecord`의 목표가 지금 버전이고 5분 안이면), `chrome-update`, 같은 실행의 두 번째 연결부터는 `running`), `closeWhy`는 `peer`(서버가 닫았거나 끊김, `closeCode` 참고) `no-heartbeat` `handshake-timeout` `connect-timeout` `bad-proof` `reconfigure` `worker-ended`(연결된 채로 직전 서비스 워커가 끝남: 다시 불러오기, Chrome 종료 등. 닫힘을 보지 못했으므로 `closeAt`은 0), `fail`은 그 뒤 마지막 실패의 종류(`refused` 열리지 않음, `dropped` 핸드셰이크 도중 끊김, `handshake-timeout`, `connect-timeout`, `impostor`, `want`, `unauthorized`), `maxGap`은 끊긴 동안 두 시도 사이의 가장 긴 간격(서비스 워커가 잠들어 타이머가 사라졌다가 알람에 깨어난 시간이 여기 드러난다), `defer`는 서버가 다른 버전을 원하는데도 다시 불러오지 않은 이유(`reload.js`의 `server-old` `wait` `limit` `disk-incomplete` `disk-mismatch` `disk-broken` `other-folder`)와 횟수, `wantAt`·`reloadAt`은 다른 버전 요청을 처음 들은 때와 다시 불러온 때다. 확장은 이 기록을 `chrome.storage.local`의 `linkDiag`에 두고(시각·코드·버전만) 보고한 뒤 새로 시작한다. `onStartup`/`onInstalled`가 오기를 최대 1.5초 기다렸다가 보낸다. 서버는 `wire.ts`의 `sanitizeDiag`로 걸러(열거값은 목록에서만, 시각은 최근 30일 안, 수는 정수로 제한) 연결 줄에 사람 말로 붙인다. `diag:1`을 받고 3초 안에 `diag`가 오지 않으면 그것 없이 쓴다. 옛 확장(0.3.1)은 `diag`를 보내지 않고 서버는 "사정을 알리지 않는 버전"이라고 적는다. 옛 서버는 모르는 `diag` 프레임을 무시한다.
  - 연결 시간 제한: 확장은 소켓이 15초 안에 열리지 않으면(거부도 응답도 없음) 그 소켓을 버리고 백오프로 다시 시도한다. 예전에는 열리지 않은 소켓이 `CONNECTING`에 머무는 동안 30초 알람의 `ensure()`가 아무것도 하지 않았고, 알람이 서비스 워커를 계속 깨워 두므로 Chrome이 그 소켓을 포기할 때까지 다시 시도하지 않았다.
  - 진단: 연결된 확장이 없으면 `media.ext`에 `last {version, openedAt, closedAt, code, why}`(서버가 켜진 뒤 마지막으로 닫힌 연결)가 붙고, doctor [5]가 그것을 "마지막으로 붙어 있던 때: …까지(…전, 버전, …동안) · 끊긴 이유: …" 한 줄로 더 보여 준다. `npm run status -- media`(`GET /local/media/status`)에는 `last`와 같은 문장 `lastText`가 있다.
- **확장의 `scripting` 권한(0.3.0).** Chrome은 다시 불러온 확장을 이미 열려 있던 유튜브 탭에 연결해 주지 않으므로, 서비스 워커가 `chrome.scripting.executeScript`로 매니페스트의 콘텐츠 스크립트를 다시 넣고 그 전에 페이지에 어떤 페이지 스크립트가 있는지 묻는다(0.3.4부터 서비스 워커가 뜰 때마다와 30초 알람마다, 위 열려 있던 유튜브 탭). 그 용도뿐이다. 나머지 권한은 `storage`, `alarms`, 호스트 `https://www.youtube.com/*`·`http://127.0.0.1/*`이고 `tabs`는 없다.

## 15. 자동 시작 (macOS launchd)

- 입출력은 `src/host/autostart.ts`, 순수 로직은 `src/host/autostart-logic.ts`(plist 생성, `launchctl print` 해석, 설치·해제 계획, `doctor`용 한 줄 요약).
- 라벨 `app.resurrection.server`, 파일 `~/Library/LaunchAgents/app.resurrection.server.plist`(권한 644, 임시 파일 + rename). 내용: `ProgramArguments` = [설치할 때의 `process.execPath`, `<프로젝트>/dist/src/host/main.js`], `WorkingDirectory` = 프로젝트, `EnvironmentVariables.PATH` = node 폴더 + `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`(사용자가 `RESURRECTION_HOME`을 정했으면 그것도), `RunAtLoad`, `KeepAlive`, `ThrottleInterval 10`, `ProcessType Interactive`, 로그 `<RESURRECTION_HOME>/logs/launchd.out.log`·`launchd.err.log`.
- `install`: macOS가 아니면 안내 후 종료(1). `main.js`가 없으면 빌드 안내 후 종료(1). 라벨이 이미 등록되어 있으면 bootout(갱신). bootout 뒤에는 `launchctl print`가 사라질 때까지 최대 3초 기다린다(바로 bootstrap하면 EIO가 날 수 있다). 로그 폴더·LaunchAgents 폴더를 만들고 plist를 쓴 뒤 `launchctl bootstrap gui/<uid> <plist>`.
- `uninstall`: bootout + plist 삭제. `status`: 등록 여부(`launchctl print`의 종료 코드 0), `state`/`pid`/`last exit code`(탭 하나로 들여 쓴 최상위 줄만 읽는다), plist의 node 경로와 지금 `process.execPath` 비교, 로그 경로. 로그 경로는 plist의 `StandardOutPath`/`StandardErrorPath`를 읽는다(예전에는 명령을 실행한 쪽의 홈으로 계산해, 홈이 다르면 엉뚱한 곳을 가리켰다). 사람용 한 줄은 `plainStatus`, dry-run 요약은 `dryRunSummary`(`autostart-logic.ts`).
- `--dry-run`은 launchctl을 **부르지 않고**(등록 여부를 모르므로 bootout은 “(등록되어 있으면)”으로 표시) 파일도 쓰지 않는다.
- 명령 실행기(`launchctl`), uid, 경로, node 경로는 `AutostartDeps`로 주입한다. 테스트는 가짜 실행기와 임시 폴더만 쓴다.
