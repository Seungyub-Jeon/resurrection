/*
 * Pure helpers for the ambient surface (no DOM, no imports, so the host test
 * suite can load them). ES5 style: this file is also bundled for the tablet.
 *
 * The `agents` slice is written by another module and its exact shape is not
 * final, so everything here is defensive: the slice may be absent, a bare
 * array, or an object with `sessions` as an array or a map, and a session's
 * state may live under `state` or `status` with several spellings.
 */

export type AgentTone = 'quiet' | 'notice' | 'alert';

export interface AgentCounts {
  working: number;
  waiting: number;
  done: number;
  error: number;
  /** Sessions whose state was missing or not recognised. */
  other: number;
  total: number;
}

export interface AgentSummary {
  /** One line of Korean text, or '' when there is nothing to say. */
  text: string;
  tone: AgentTone;
  counts: AgentCounts;
}

var STATE_ALIASES: { [name: string]: string } = {
  working: 'working',
  busy: 'working',
  running: 'working',
  active: 'working',
  waiting: 'waiting',
  blocked: 'waiting',
  needs_input: 'waiting',
  'needs-input': 'waiting',
  permission: 'waiting',
  input: 'waiting',
  done: 'done',
  idle: 'done',
  finished: 'done',
  complete: 'done',
  completed: 'done',
  stopped: 'done',
  error: 'error',
  failed: 'error',
  failure: 'error',
};

function isArray(x: any): boolean {
  return Object.prototype.toString.call(x) === '[object Array]';
}

function isObject(x: any): boolean {
  return x !== null && typeof x === 'object' && !isArray(x);
}

/** Pull the session list out of whatever shape the slice has. Returns null when it has none. */
export function sessionList(slice: any): any[] | null {
  if (isArray(slice)) return slice;
  if (!isObject(slice)) return null;
  var s = slice.sessions;
  if (isArray(s)) return s;
  if (isObject(s)) {
    var out: any[] = [];
    for (var k in s) if (Object.prototype.hasOwnProperty.call(s, k)) out.push(s[k]);
    return out;
  }
  return null;
}

/** Normalise one session's state to working / waiting / done / error, or '' if unknown. */
export function sessionState(session: any): string {
  if (!isObject(session)) return '';
  var raw = session.state !== undefined ? session.state : session.status;
  if (typeof raw !== 'string') return '';
  var key = raw.toLowerCase().replace(/^\s+|\s+$/g, '');
  return Object.prototype.hasOwnProperty.call(STATE_ALIASES, key) ? STATE_ALIASES[key] : '';
}

/**
 * Summarise the agents slice. `hasSlice` false (slice absent or unusable)
 * yields text '' so the caller can fall back to something else.
 */
export function summarizeAgents(slice: any): AgentSummary {
  var counts: AgentCounts = { working: 0, waiting: 0, done: 0, error: 0, other: 0, total: 0 };
  var list = sessionList(slice);
  if (!list) return { text: '', tone: 'quiet', counts: counts };
  for (var i = 0; i < list.length; i++) {
    var st = sessionState(list[i]);
    counts.total++;
    if (st === 'working') counts.working++;
    else if (st === 'waiting') counts.waiting++;
    else if (st === 'done') counts.done++;
    else if (st === 'error') counts.error++;
    else counts.other++;
  }
  var parts: string[] = [];
  if (counts.waiting) parts.push('응답 대기 ' + counts.waiting);
  if (counts.error) parts.push('오류 ' + counts.error);
  if (counts.working) parts.push('작업 중 ' + counts.working);
  var text: string;
  if (parts.length) text = parts.join(' · ');
  else if (counts.total === 0) text = '실행 중인 작업 창 없음';
  else if (counts.done) text = '작업 창 ' + counts.total + '개 · 모두 조용함';
  else text = '작업 창 ' + counts.total + '개';
  var tone: AgentTone = counts.waiting || counts.error ? 'alert' : counts.working ? 'notice' : 'quiet';
  return { text: text, tone: tone, counts: counts };
}
