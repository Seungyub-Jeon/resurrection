# 조사 요약

2026-11-21 기준. 조사 에이전트 7개의 결과를 구현에 필요한 사실 위주로 추렸다. **[확인]**은 공식 문서, 소스, 또는 이 맥에서 직접 본 것이고 **[미확인]**은 2차 자료나 추정이다. 조사 에이전트가 기능을 직접 실행해 본 것은 아니다.

## 1. 선행 사례와 빈자리

- **agentdeck** (github.com/jakeparkcolde/agentdeck, MIT): 버튼 13개 물리 덱을 에이전트 대시보드로 만든 프로젝트. Claude Code와 Codex 훅이 상태 파일을 쓰고 Python 프로세스가 읽는다. 결정이 필요하면 키가 깜빡이고 누르면 해당 창으로 간다. 사용량도 보여준다. 웹·태블릿 화면은 없다. [확인: 글과 README]
  - 알려진 함정: 훅은 설치 후 시작한 세션에만 적용된다. VS Code 안의 세션은 안 보일 수 있다. Codex 사용량은 비공식 내부 API다.
- 훅 기반 승인 도구: agentsd(스트림덱), claude-remote-approver(ntfy), onikan27/claude-code-monitor(폰 웹 UI와 터미널 포커스). [확인: README 수준]
- Touch Portal은 안드로이드 5·iOS 12 이상, Stream Deck Mobile은 안드로이드 9 이상. iOS 9나 안드로이드 4.4 브라우저를 겨냥한 제어 화면은 찾지 못했다.
- 구형 기기에서 깨진 것들: Home Assistant(iOS 12 Safari에서 업데이트 뒤 깨진 사례, 2024.6과 2026.6), Grafana 7.1(`Proxy` 사용), MagicMirror(Promise, `for…of`). ES5 변환만으로는 부족하다는 증거다. [확인]
- 구형 iPad Safari는 대시보드를 몇 시간 띄워 두면 죽는다는 보고가 있고, 주기적 새로고침으로 버틴다. [확인: HN 27366205]
- 서버가 화면을 그려 이미지로 보내는 방식(kindle-dash, screenshot-server)이 iPad 1·2급에서 쓰인다. 탭 좌표를 돌려보내는 선례(puppetromium)는 검색 요약으로만 봤다. [미확인]
- 오래 쓰는 조건: 전용이고, 항상 켜져 있고, 한눈에 보이고, PC가 잠겨도 마지막 상태가 남는다.

## 2. 구형 브라우저

| 기능 | iOS 9.3 | iOS 10.3 | iOS 12.5 | 안드로이드 4.4 WebView | 안드로이드 5 이상 Chrome |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 화살표 함수, `let` | 없음 | 있음 | 있음 | 일부 | 있음 |
| Promise | 있음 | 있음 | 있음 | Chromium 30은 없음 | 있음 |
| fetch | 없음 | 있음 | 있음 | 없음 | 있음 |
| WebSocket, EventSource | 있음 | 있음 | 있음 | 있음 | 있음 |
| flexbox | 있음 | 있음 | 있음 | 있음 | 있음 |
| CSS Grid | 없음 | 있음 | 있음 | 없음 | 있음 |
| CSS 변수 | 버그 | 있음 | 있음 | 없음 | 있음 |
| Pointer Events | 없음 | 없음 | 없음 | 없음 | 있음 |
| Wake Lock | 없음 | 없음 | 없음 | 없음 | Chrome 84 이상, HTTPS |

- 안드로이드에서 올릴 수 있는 마지막 Chrome: 4.4는 81, 5는 95, 6은 106, 7은 119, 8~9는 138. [확인]
- esbuild는 ES5로 내리지 못한다. `tsc --target ES5`나 SWC, Babel을 쓴다. [확인]
- iOS는 백그라운드나 잠금 상태의 페이지를 멈춘다. 소켓은 1006으로 닫힌다. 돌아오면 전체 상태를 다시 받는다. [확인: iOS 12 이상 보고]
- Let's Encrypt 루트는 iOS 10, 안드로이드 7.1.1부터 신뢰한다. 터널은 가장 낡은 기기에서 인증서 오류가 난다. [확인]
- 홈 화면 모드는 다른 앱에 다녀오면 새로 로드한다. `100vh`와 반투명 상태바 조합에서 높이가 틀린다. [확인: WebKit 버그]
- iOS USB는 호스트가 기기 포트에 붙는 방향만 된다. 안드로이드는 `adb reverse`(5.0 이상)로 USB 직결이 된다. Tailscale은 iOS 15, 안드로이드 8 이상이다. [확인]
- macOS 권한은 실행을 "책임지는" 앱에 붙는다. 터미널에서 띄운 Node는 그 터미널 앱의 권한을 쓴다. launchd에서 띄우면 자동화 요청이 조용히 실패할 수 있다(-1743). [미확인: 개발자 포럼]

## 3. 에이전트 연동

### Claude Code 2.1.330 [확인: 공식 문서와 로컬]

- 훅 이벤트: SessionStart, UserPromptSubmit, PreToolUse, PermissionRequest, PermissionDenied, PostToolUse, PostToolUseFailure, Notification, SubagentStart, SubagentStop, Stop, StopFailure, PreCompact, PostCompact, SessionEnd 등.
- 공통 입력: `session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`. 서브에이전트 안에서는 `agent_id`, `agent_type`이 붙는다.
- PermissionRequest 입력: `tool_name`, `tool_input`, `permission_suggestions`. `tool_use_id`는 없다.
- PermissionRequest 출력: `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`. `deny`에는 `message`를 붙일 수 있다. 출력 없이 종료 코드 0이면 "결정 없음"이고 평소 프롬프트가 처리한다.
- 시간 제한 기본 600초, 훅마다 `timeout`으로 지정. 같은 이벤트의 훅들은 병렬로 돈다. 알림용 훅은 `"async": true`로 건다.
- **메인 세션에서는 훅이 대기하는 동안 터미널 프롬프트가 함께 뜨고 먼저 답한 쪽이 이긴다.** [확인: 이슈 #82150의 측정, 2.1.220]. **백그라운드 서브에이전트에서는 훅이 끝날 때까지 프롬프트가 뜨지 않는다.**
- 키보드로 먼저 답했을 때 훅 프로세스가 종료되는지는 모른다. [미확인]
- 훅은 터미널의 환경 변수를 물려받지만 제어 터미널이 없다. TTY는 부모 프로세스를 거슬러 `ps -o tty= -p <pid>`로 찾는다.
- `claude agents --json`: 세션마다 `pid`, `cwd`, `sessionId`, `status`(`busy`/`waiting`/`idle`), `waitingFor`를 준다. 일반 대화형 세션도 나온다. [확인: 로컬에서 3개 세션 확인]
- 상태줄 스크립트 입력: `context_window.used_percentage`, `cost.total_cost_usd`, `rate_limits.five_hour`/`seven_day`(`used_percentage`, `resets_at`), `session_id`. 한도 값은 구독 계정에서 첫 응답 이후에만 온다. 스크립트가 도는 중에 새 갱신이 오면 취소되므로 부수 효과는 백그라운드로 던진다.
- 이 맥에는 이미 모든 주요 이벤트에 iTerm 상태 훅(`~/.config/iterm2/cc-status`)과 상태줄 스크립트가 걸려 있다. 공존해야 한다.

### Codex CLI 0.169 [확인: 공식 문서, 소스, 로컬]

- 훅 위치: `~/.codex/hooks.json` 또는 `config.toml`의 `[hooks]`. 기능 플래그는 필요 없다. 새 훅은 TUI의 `/hooks`에서 신뢰해야 돈다.
- 이벤트: SessionStart, UserPromptSubmit, PreToolUse, PermissionRequest, PostToolUse, Interrupt, Stop, SessionEnd 등.
- PermissionRequest 출력 형식은 Claude Code와 같다. **훅이 끝난 뒤에야 프롬프트가 뜬다.** 대기시키면 터미널 프롬프트가 그동안 사라진다.
- `notify`는 턴 완료에만 온다.
- 세션 파일 `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`의 `token_count` 이벤트에 컨텍스트와 한도 정보가 있다. 비공식 형식이다.

### Antigravity CLI 1.5.14 [확인: 문서와 로컬, 환경 변수 전달은 미확인]

- 훅 위치: `~/.gemini/config/hooks.json` 또는 프로젝트의 `.agents/hooks.json`. 이름 붙은 그룹 형식.
- 이벤트: SessionStart, PreToolUse, PostToolUse, PreInvocation, PostInvocation, Stop.
- 입력: `conversationId`, `workspacePaths`, `transcriptPath`, `toolCall`. Stop에는 `terminationReason`, `error`, `fullyIdle`.
- "사용자를 기다림"을 알리는 이벤트가 없다. 표시 전용으로 쓴다.

### 터미널 조작

- iTerm2: 세션의 `tty` 속성으로 찾는다. 창·탭·세션을 `select`하고 `activate`. `write text "…" newline NO`로 해당 세션에 글자를 보낸다. Ctrl-C(ASCII 3)와 Esc(27) 전송은 미확인.
- Terminal.app: 탭의 `tty`로 찾는다. 이 프로젝트의 Claude Code 세션 중 하나가 Terminal.app에서 돌고 있었다.
- tmux: `switch-client -t %N`, `send-keys -t %N -l '…'`, `send-keys -t %N C-c`, `capture-pane -p -t %N`.

### 상태 기계와 대기 정책

| 이벤트 | Claude Code 상태 |
| :--- | :--- |
| SessionStart | idle, 터미널 식별 정보 기록 |
| UserPromptSubmit, PreToolUse, PostToolUse | working |
| PermissionRequest | waiting(permission) |
| Notification `idle_prompt`, `elicitation_dialog` | waiting(input) |
| Stop | done (백그라운드 작업이 남았으면 working) |
| StopFailure | error |
| SessionEnd | 제거 |

- 키보드로 답한 것을 알아내는 방법: `claude agents --json`을 1~2초마다 확인해 `waiting`에서 벗어나면 카드를 닫고 대기 중인 훅을 빈 응답으로 풀어 준다. 보조로 같은 도구의 PostToolUse.
- Esc 중단은 Stop 훅이 오지 않는다. 같은 폴링으로 `idle`을 감지한다. PID가 사라진 세션은 지운다.
- 대기 정책: Claude 메인 세션은 최대 570초 대기. Claude 서브에이전트와 Codex는 기본적으로 대기하지 않고 정보만 보여준다("자리 비움" 모드에서만 짧게 대기). AGY는 대기하지 않는다. 서버가 죽었거나 연결된 태블릿이 없으면 1초 안에 빈 응답으로 통과시킨다. 카드가 닫힌 뒤 온 태블릿 응답은 버린다.

## 4. 영상 연동

- macOS 15.4부터 MediaRemote 직접 접근이 막혔다. `ungive/mediaremote-adapter`(BSD-3)가 `/usr/bin/perl`을 거쳐 우회한다. Homebrew 없이 CMake로 빌드할 수 있다. `get`, `stream`, `seek`, `speed` 명령과 JSON 출력을 준다. Chrome 유튜브 탭에서 어떤 필드가 채워지는지는 미확인. [확인: README]
- 자막: 자막 주소를 직접 요청하면 빈 응답이 오는 사례가 2026년 4월부터 있다. 유지되는 확장들은 MAIN 월드 스크립트에서 플레이어 자신의 timedtext 요청을 가로채 `json3`로 다시 받는다. 대체 경로는 `baseUrl&fmt=json3`, 화면의 자막 DOM. [확인: README와 PR]
- 자동 생성 자막은 단어 단위로 굴러간다. 문장 반복을 하려면 쉬는 구간으로 직접 잘라야 한다. [확인]
- Chrome 147부터 웹페이지의 로컬 WebSocket에 권한 창이 뜬다. 소켓은 확장의 서비스 워커나 오프스크린 문서에 둔다. Chrome 116부터 활성 WebSocket이 서비스 워커를 살려 둔다. 서비스 워커가 권한 창에서 면제되는지는 미확인. [확인: Chrome 문서, 면제 여부 제외]
- "압축 해제된 확장 로드"는 개발자 모드에서 계속 된다. [확인]
- 챕터, `#movie_player` 내부 메서드, `.ad-showing`, `yt-navigate-finish`는 근거를 찾지 못했다. 실제 Chrome에서 시험한다. [미확인]
- 자막을 눌러 이동하는 기능은 오작동 불만이 있는 것으로 보인다. 한 확장은 기본값을 꺼 두고 방지 장치를 세 겹 둔다.

## 5. 설계에 쓸 교훈

- Touch Bar: 앱마다 키가 바뀌어 손이 위치를 못 외웠고, 화면에 이미 있는 것을 복제했다. 팬들이 좋아한 것은 사용자 정의였다.
- 스트림덱 계열: 앱 전환에 따라 레이아웃이 바뀌되 아이콘으로 한눈에 읽힌다. 다이얼이 미세 조절에 좋다.
- 상시 전원: 배터리 팽창 보고가 있다. iOS 9~12에는 충전 제한이 없다. 스마트 플러그 순환이 흔한 해법이다.

## 6. 실기기나 실제 실행으로 확인할 것

아직 확인하지 못한 것은 이 노트에 사실처럼 적지 않고, 프로젝트의 이슈 목록에 따로 모은다.
