/*
 * What to tell the user when the Chrome extension is not (yet) working: PURE functions, no DOM, so the wording and the
 * state rules are tested without a browser. The `media` slice (host) may carry
 *   ext: { state: 'none' | 'stale' | 'pending' | 'connected', staleVersion?, wantVersion, pendingCode?, port?, unreached? }
 * `unreached` (extension 0.3.4+): YouTube video tabs the extension could not get into; only reloading that tab helps.
 * `last` (state 'none'): a connection that closed since Resurrection started, so the extension was installed and went.
 * An older host sends no `ext`: the state then follows `connected` alone. ES5 only.
 *
 * Wording rules: the screen never says token / secret / port as a task; the user is told what to do ON THE MAC, in
 * numbered steps. `backticks` mark text to be shown as a literal (address bar input, terminal command).
 */

export type ExtState = 'none' | 'stale' | 'pending' | 'connected';
export type GuideMode = 'none' | 'stale' | 'pending' | 'novideo' | 'reload' | 'ok';

export interface Guide {
  mode: GuideMode;
  title: string;
  /** a small line above the steps ("맥에서 하세요"), may be empty */
  lead: string;
  /** the big number to compare (pending only), may be empty */
  code: string;
  /** numbered steps */
  steps: string[];
  /** unnumbered paragraphs (after the steps) */
  notes: string[];
  /** one small line at the bottom, may be empty */
  foot: string;
  /** changes whenever anything shown changes (the view rebuilds only then) */
  sig: string;
}

export var FOOT_AUTO = '연결되면 이 화면이 저절로 바뀝니다.';
export var STEP_ALLOW = '맥 관리 화면에 숫자가 뜨면 [허용]을 누릅니다';

function str(v: any): string {
  return typeof v === 'string' || typeof v === 'number' ? String(v).replace(/[`\r\n]/g, ' ').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '') : '';
}

/** The extension's state from a `media` slice; falls back to `connected` when the host sends no `ext`. */
export function extState(media: any): ExtState {
  var e = media && media.ext;
  var s = e && typeof e === 'object' ? e.state : null;
  if (s === 'none' || s === 'stale' || s === 'pending' || s === 'connected') return s;
  return media && media.connected ? 'connected' : 'none';
}

/** "localhost:8787", or plain "localhost" when the page port is unknown (default port). */
export function localAddress(media: any, locPort: any): string {
  var e = media && media.ext;
  var p = e && typeof e === 'object' && typeof e.port === 'number' && e.port > 0 ? String(Math.floor(e.port)) : str(locPort);
  p = /^[0-9]{1,5}$/.test(p) ? p : '';
  return 'localhost' + (p ? ':' + p : '');
}

/** Short word for the Settings row. */
export function extWord(state: ExtState): string {
  return state === 'connected' ? '연결됨' : state === 'stale' ? '옛 버전' : state === 'pending' ? '허용 대기' : '연결 안 됨';
}

function make(mode: GuideMode, title: string, lead: string, code: string, steps: string[], notes: string[], foot: string): Guide {
  return { mode: mode, title: title, lead: lead, code: code, steps: steps, notes: notes, foot: foot, sig: [mode, title, lead, code, steps.join('|'), notes.join('|'), foot].join('\n') };
}

/** The screen for a `media` slice (`locPort` = window.location.port, used when the host sends no port). */
export function extGuide(media: any, locPort: any): Guide {
  var st = extState(media);
  var addr = localAddress(media, locPort);
  var e = media && media.ext && typeof media.ext === 'object' ? media.ext : {};
  if (st === 'connected') {
    if (media && media.tab) return make('ok', '', '', '', [], [], '');
    var lost = typeof e.unreached === 'number' && e.unreached > 0 ? Math.min(99, Math.floor(e.unreached)) : 0;
    if (lost) {
      return make('reload', '맥에서 유튜브 탭을 새로고침해 주세요', '맥에서 하세요 · 닿지 못한 탭 ' + lost + '개', '', ['맥 Chrome에서 유튜브 영상이 열린 탭을 누릅니다', '새로고침(⌘R)을 한 번 누릅니다'], ['Chrome 확장 프로그램이 다시 켜지기 전부터 열려 있던 탭에 닿지 못했습니다.'], FOOT_AUTO);
    }
    return make('novideo', '재생 중인 영상이 없습니다', '', '', [], ['맥의 Chrome에서 유튜브 영상을 열면 여기에 조작과 자막이 나타납니다.'], '');
  }
  if (st === 'pending') {
    return make('pending', '맥 화면에서 [허용]을 눌러 주세요', '', str(e.pendingCode), [], ['맥 관리 화면과 Chrome에 같은 숫자가 보이면 [허용]을 누릅니다.', '맥 관리 화면: 맥 Chrome 주소창에 `' + addr + '`'], '');
  }
  if (st === 'stale') {
    var have = str(e.staleVersion);
    var want = str(e.wantVersion);
    var lead = '맥에서 하세요' + (have && want ? ' · 지금 ' + have + ' → 필요 ' + want : '');
    return make('stale', '맥의 Chrome 확장 프로그램이 옛 버전입니다', lead, '', ['맥 Chrome 주소창에 이 주소를 입력합니다: `chrome://extensions`', '화면 맨 위의 [업데이트] 버튼을 한 번 누릅니다', STEP_ALLOW], [], FOOT_AUTO);
  }
  // It was connected since Resurrection started (`last`) and went: not a first install. Chrome may have stopped the
  // extension and not started it again (seen 2026-11-26: no reconnect for over 40 minutes); [업데이트] starts it again.
  if (e.last && typeof e.last === 'object') {
    return make('none', '맥의 Chrome 확장 프로그램과 끊겼습니다', 'Chrome을 껐다면 다시 켜세요. 켜져 있는데도 1분 넘게 이대로면 맥에서:', '', ['맥 Chrome 주소창에 이 주소를 입력합니다: `chrome://extensions`', 'Resurrection Watch가 꺼져 있으면 켭니다', '화면 맨 위의 [업데이트] 버튼을 한 번 누릅니다'], [], FOOT_AUTO);
  }
  return make('none', '맥의 Chrome이 연결되어 있지 않습니다', 'Chrome을 껐다면 다시 켜세요. 처음이라면 맥에서:', '', ['맥 Chrome 주소창에 이 주소를 입력해 맥 관리 화면을 엽니다: `' + addr + '`', "'Chrome 확장 프로그램' 칸의 안내대로 설치합니다", STEP_ALLOW], [], FOOT_AUTO);
}

/** The Settings panel for a tapped "Chrome 확장 프로그램" row: the same screen, or a short note when all is well. */
export function extGuideForSettings(media: any, locPort: any): Guide {
  var g = extGuide(media, locPort);
  if (g.mode === 'ok' || g.mode === 'novideo') return make('ok', '맥의 Chrome 확장 프로그램이 연결되어 있습니다', '', '', [], ['맥의 Chrome에서 유튜브 영상을 열면 Watch 화면에 나타납니다.'], '');
  return g;
}

/** Connecting the coding agents to the tablet. */
export function agentGuide(): Guide {
  return make('none', '맥에서 코딩 에이전트를 연결하세요', '맥에서 하세요', '', ['맥 터미널에 이 명령을 입력합니다: `npm run hooks -- install --apply`'], ['그 뒤 새로 연 Claude Code 작업 창이 여기에 나옵니다.'], '');
}

/** Settings row for the coding agents: facts the tablet can know (a window that reports in full, not only "limited"). */
export function agentStatus(agents: any): { word: string; detail: string; connected: boolean } {
  var list = agents && agents.sessions && agents.sessions.length !== undefined ? agents.sessions : [];
  var full = 0;
  for (var i = 0; i < list.length; i++) if (list[i] && !list[i].limited) full++;
  var n = list.length;
  if (full > 0) return { word: '연결됨', detail: '작업 창 ' + n + '개 보임', connected: true };
  return { word: '연결 확인 안 됨', detail: n > 0 ? '작업 창 ' + n + '개 간단히 보임' : '작업 창 없음', connected: false };
}

/** The Settings panel for a tapped "코딩 에이전트" row. */
export function agentGuideFor(agents: any): Guide {
  var st = agentStatus(agents);
  if (!st.connected) return agentGuide();
  return make('ok', '코딩 에이전트가 연결되어 있습니다', '', '', [], ['지금 ' + st.detail + '. 새로 연 Claude Code 작업 창도 여기에 나옵니다.'], '');
}

/**
 * What the away-mode switch does under the Mac's `tabletApprove` setting (published in the agents state):
 * one short line for the away cells (Settings, Agents footer). Off (the default) or unknown: it does nothing.
 */
export function awayHint(agents: any): string {
  var m = agents && agents.tabletApprove;
  if (m === 'on') return '켜면 서브에이전트·Codex 요청도 여기서 승인';
  if (m === 'away-only') return '켜 둔 동안만 여기서 승인할 수 있음';
  return '태블릿 승인이 꺼져 있어 쓰이지 않습니다';
}

/** The toast after the away-mode switch was turned on or off. */
export function awayToast(agents: any, on: boolean): string {
  if (!on) return '자리 비움 모드: 꺼짐';
  var m = agents && agents.tabletApprove;
  if (m === 'on') return '자리 비움 모드: 켜짐 (Codex·서브에이전트 요청도 태블릿에서 답합니다)';
  if (m === 'away-only') return '자리 비움 모드: 켜짐 (권한 요청을 태블릿에서 답합니다)';
  return '자리 비움 모드: 켜짐 (태블릿 승인이 꺼져 있어 달라지는 것은 없습니다)';
}

/** Split a guide string at backticks: odd indexes are literals (command, address). */
export function runs(s: string): string[] {
  return String(s).split('`');
}
