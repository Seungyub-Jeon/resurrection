/*
 * Agents surface: data shapes (mirroring the host) and pure formatting (no DOM; the host test suite loads this
 * file, hence the `.js` import). ES5 only.
 */
import { agentGuide } from '../../core/guide-text.js';
import { pad2 } from '../../core/text.js';

// `until` ("N분 후") is shared with the standby screen's usage cells: it lives in core/text.
export { until } from '../../core/text.js';

export interface SessionView {
  key: string;
  agent: string;
  project: string;
  name: string | null;
  cwd: string | null;
  status: string;
  waitingFor: string | null;
  waitingText: string | null;
  tool: string | null;
  toolDetail: string | null;
  message: string | null;
  prompt: string | null;
  error: string | null;
  startedAt: number;
  statusSince: number;
  updatedAt: number;
  subagents: number;
  limited: boolean;
  contextPct: number | null;
  terminal: { tty: string; program: string | null; tmux: boolean; background?: boolean; viewer?: string | null; viewers?: number } | null;
  can: { focus: boolean; interrupt: boolean; send: boolean; approve: boolean; photo?: boolean };
  why: { [k: string]: string };
  requests: number;
  /** absent from hosts older than the photo feature */
  photos?: number;
  lastPhotoAt?: number | null;
}

export interface RequestView {
  id: string;
  sessionKey: string;
  agent: string;
  project: string;
  tool: string;
  toolDetail: string | null;
  fields: Array<{ key: string; text: string }>;
  truncated: boolean;
  subagent: boolean;
  agentType: string | null;
  createdAt: number;
  actionable: boolean;
  expiresAt: number | null;
  note: string;
}

export interface Gauge {
  key: string;
  label: string;
  pct: number;
  resetsAt: number | null;
}

export interface AgentUsage {
  reason?: string;
  updatedAt: number;
  contextPct: number | null;
  costUsd: number | null;
  limits: Gauge[];
}

export var AGENT_UP: { [k: string]: string } = { claude: 'CLAUDE CODE', codex: 'CODEX', agy: 'ANTIGRAVITY' };

export function statusWord(s: SessionView): string {
  if (s.status === 'waiting') return s.waitingFor === 'permission' ? '승인 대기' : '입력 대기';
  if (s.status === 'working') return '작업 중';
  if (s.status === 'done') return '완료';
  if (s.status === 'error') return '오류';
  return '쉬는 중';
}

// Shape glyphs, so state never depends on colour alone.
export function statusGlyph(s: SessionView): string {
  if (s.status === 'waiting') return '!';
  if (s.status === 'working') return '▶'; // ▶
  if (s.status === 'done') return '✓'; // ✓
  if (s.status === 'error') return '✕'; // ✕
  return '–'; // –
}

export function ago(ms: number): string {
  var s = Math.max(0, Math.floor(ms / 1000));
  if (s < 45) return '방금';
  var m = Math.floor(s / 60);
  if (m < 1) m = 1;
  if (m < 60) return m + '분';
  var h = Math.floor(m / 60);
  if (h < 24) return h + '시간' + (m % 60 ? ' ' + (m % 60) + '분' : '');
  return Math.floor(h / 24) + '일';
}

/** One-unit form for the narrow list cell: 방금 / 59분 / 23시간 / 3일. */
export function agoShort(ms: number): string {
  var s = Math.max(0, Math.floor(ms / 1000));
  if (s < 45) return '방금';
  var m = Math.max(1, Math.floor(s / 60));
  if (m < 60) return m + '분';
  var h = Math.floor(m / 60);
  if (h < 24) return h + '시간';
  return Math.floor(h / 24) + '일';
}

export function termLabel(t: SessionView['terminal']): string {
  if (!t) return '';
  // a Claude Code background session: name the terminal found showing it, not the daemon's own TTY
  if (t.background) {
    var n = typeof t.viewers === 'number' ? t.viewers : -1;
    if (t.viewer) return '백그라운드 · ' + t.viewer.replace('/dev/', '');
    return n === 0 ? '백그라운드 · 붙은 터미널 없음' : n > 1 ? '백그라운드 · 붙은 터미널 ' + n + '개' : '백그라운드';
  }
  var prog = t.program === 'iTerm.app' ? 'iTerm2' : t.program === 'Apple_Terminal' ? '터미널' : t.program || '';
  var tty = t.tty.replace('/dev/', '');
  return (t.tmux ? 'tmux · ' : '') + (prog ? prog + ' · ' : '') + tty;
}

/** Tablet-local HH:MM. */
export function clock(ms: number): string {
  var t = new Date(ms);
  return pad2(t.getHours()) + ':' + pad2(t.getMinutes());
}

export function primaryLine(s: SessionView): string {
  if (s.status === 'error') return s.error || '오류로 멈췄습니다';
  if (s.status === 'waiting') {
    if (s.tool) return s.tool + (s.toolDetail ? ' · ' + s.toolDetail : '');
    return s.waitingText || (s.waitingFor === 'permission' ? '권한 요청' : '입력을 기다립니다');
  }
  if (s.status === 'working') {
    if (s.tool) return s.tool + (s.toolDetail ? ' · ' + s.toolDetail : '');
    return s.prompt ? '“' + s.prompt + '”' : '생각하는 중';
  }
  return s.message || (s.prompt ? '“' + s.prompt + '”' : s.limited ? '아직 활동 없음 (활동하면 자세히 보임)' : '');
}

/** Fixed place numbers: the index is ordered by start time on the client (the host's permission-first order is for other consumers). */
export function sortSessions(list: SessionView[]): SessionView[] {
  var out = list.slice();
  out.sort(function (a, b) {
    return a.startedAt - b.startedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  });
  return out;
}

/** The two windows of one agent's usage entry: 5h and 7d when present, else the first others, in order. */
export function pickWindows(entry: any): Array<Gauge | null> {
  var lim: Gauge[] = entry && entry.limits && entry.limits.length !== undefined ? entry.limits : [];
  var a: Gauge | null = null;
  var b: Gauge | null = null;
  var rest: Gauge[] = [];
  for (var i = 0; i < lim.length; i++) {
    if (!a && lim[i].key === '5h') a = lim[i];
    else if (!b && lim[i].key === '7d') b = lim[i];
    else rest.push(lim[i]);
  }
  if (!a) a = rest.shift() || null;
  if (!b) b = rest.shift() || null;
  return [a, b];
}

/** Tool-input key names shown as they are, except the common ones, which are said in Korean. */
var KEY_KO: { [k: string]: string } = {
  command: '명령',
  description: '설명',
  file_path: '파일',
  path: '경로',
  pattern: '찾을 글',
  url: '주소',
  prompt: '지시',
  query: '검색어',
  content: '내용',
  old_string: '바꿀 글(기존)',
  new_string: '바꿀 글(새)',
  subagent_type: '서브에이전트 종류',
};

export function keyLabel(key: string): string {
  return Object.prototype.hasOwnProperty.call(KEY_KO, key) ? KEY_KO[key] : key;
}

/** What the HERO says when there are no windows yet: how to connect the coding agents (same words as Settings). */
export function noSessionText(): string {
  var g = agentGuide();
  var lines = [g.title];
  for (var i = 0; i < g.steps.length; i++) lines.push(g.steps[i].replace(/`/g, ''));
  for (var k = 0; k < g.notes.length; k++) lines.push(g.notes[k].replace(/`/g, ''));
  return lines.join('\n');
}
