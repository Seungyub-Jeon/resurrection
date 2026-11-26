import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ago, agoShort, pickWindows, primaryLine, sortSessions, statusGlyph, statusWord, termLabel, until, type SessionView } from '../src/client/surfaces/agents/model.js';

// Pure formatting of the tablet's Agents surface (src/client/surfaces/agents/model.ts).

function session(over: Partial<SessionView>): SessionView {
  return {
    key: 'k',
    agent: 'claude',
    project: 'p',
    name: null,
    cwd: null,
    status: 'idle',
    waitingFor: null,
    waitingText: null,
    tool: null,
    toolDetail: null,
    message: null,
    prompt: null,
    error: null,
    startedAt: 0,
    statusSince: 0,
    updatedAt: 0,
    subagents: 0,
    limited: false,
    contextPct: null,
    terminal: null,
    can: { focus: false, interrupt: false, send: false, approve: false },
    why: {},
    requests: 0,
    ...over,
  };
}

test('status word and glyph never rely on colour alone', () => {
  assert.equal(statusWord(session({ status: 'waiting', waitingFor: 'permission' })), '승인 대기');
  assert.equal(statusWord(session({ status: 'waiting', waitingFor: 'input' })), '입력 대기');
  assert.equal(statusWord(session({ status: 'working' })), '작업 중');
  assert.equal(statusWord(session({ status: 'done' })), '완료');
  assert.equal(statusWord(session({ status: 'error' })), '오류');
  assert.equal(statusWord(session({ status: 'whatever' })), '쉬는 중');
  const glyphs = ['waiting', 'working', 'done', 'error', 'idle'].map((st) => statusGlyph(session({ status: st })));
  assert.equal(new Set(glyphs).size, 5);
});

test('agoShort is one unit', () => {
  assert.equal(agoShort(10_000), '방금');
  assert.equal(agoShort(59 * 60_000), '59분');
  assert.equal(agoShort(63 * 60_000), '1시간');
  assert.equal(agoShort(23 * 3600_000 + 59 * 60_000), '23시간');
  assert.equal(agoShort(100 * 86400_000), '100일');
});

test('ago and until', () => {
  assert.equal(ago(-5000), '방금');
  assert.equal(ago(44_000), '방금');
  assert.equal(ago(45_000), '1분');
  assert.equal(ago(59 * 60_000), '59분');
  assert.equal(ago(60 * 60_000), '1시간');
  assert.equal(ago(90 * 60_000), '1시간 30분');
  assert.equal(ago(49 * 3600_000), '2일');
  assert.equal(until(0), '곧');
  assert.equal(until(1), '1분 후');
  assert.equal(until(59 * 60_000), '59분 후');
  assert.equal(until(61 * 60_000), '1시간 1분 후');
  assert.equal(until(120 * 60_000), '2시간 후');
  assert.equal(until(72 * 3600_000), '3일 후');
});

test('terminal label', () => {
  assert.equal(termLabel(null), '');
  assert.equal(termLabel({ tty: '/dev/ttys003', program: 'iTerm.app', tmux: false }), 'iTerm2 · ttys003');
  assert.equal(termLabel({ tty: '/dev/ttys004', program: 'Apple_Terminal', tmux: true }), 'tmux · 터미널 · ttys004');
  assert.equal(termLabel({ tty: '/dev/ttys005', program: null, tmux: false }), 'ttys005');
  // a Claude Code background session: the terminal found showing it, not the daemon's own TTY
  const bg = { tty: '/dev/ttys905', program: null, tmux: false, background: true };
  assert.equal(termLabel({ ...bg, viewer: '/dev/ttys900', viewers: 1 }), '백그라운드 · ttys900');
  assert.equal(termLabel({ ...bg, viewer: null, viewers: 0 }), '백그라운드 · 붙은 터미널 없음');
  assert.equal(termLabel({ ...bg, viewer: null, viewers: 2 }), '백그라운드 · 붙은 터미널 2개');
  assert.equal(termLabel({ ...bg, viewer: null, viewers: -1 }), '백그라운드');
});

test('primary line per status', () => {
  assert.equal(primaryLine(session({ status: 'error' })), '오류로 멈췄습니다');
  assert.equal(primaryLine(session({ status: 'error', error: 'boom' })), 'boom');
  assert.equal(primaryLine(session({ status: 'waiting', tool: 'Bash', toolDetail: 'ls' })), 'Bash · ls');
  assert.equal(primaryLine(session({ status: 'waiting', waitingFor: 'permission' })), '권한 요청');
  assert.equal(primaryLine(session({ status: 'working', prompt: 'hi' })), '“hi”');
  assert.equal(primaryLine(session({ status: 'working' })), '생각하는 중');
  assert.equal(primaryLine(session({ status: 'done', message: 'ok' })), 'ok');
  assert.equal(primaryLine(session({ status: 'idle', limited: true })), '아직 활동 없음 (활동하면 자세히 보임)');
  assert.equal(primaryLine(session({ status: 'idle' })), '');
});

test('sessions keep fixed places by start time, ties by key; the input is not mutated', () => {
  const list = [session({ key: 'b', startedAt: 5 }), session({ key: 'a', startedAt: 5 }), session({ key: 'c', startedAt: 1 })];
  assert.deepEqual(sortSessions(list).map((s) => s.key), ['c', 'a', 'b']);
  assert.deepEqual(list.map((s) => s.key), ['b', 'a', 'c']);
});

test('usage windows: 5h and 7d first, then the others in order', () => {
  const g = (key: string) => ({ key, label: key, pct: 1, resetsAt: null });
  assert.deepEqual(pickWindows(null), [null, null]);
  assert.deepEqual(pickWindows({ limits: 5 }), [null, null]);
  assert.deepEqual(pickWindows({ limits: [g('7d'), g('5h')] }).map((w) => w && w.key), ['5h', '7d']);
  assert.deepEqual(pickWindows({ limits: [g('x'), g('7d')] }).map((w) => w && w.key), ['x', '7d']);
  assert.deepEqual(pickWindows({ limits: [g('x'), g('y'), g('z')] }).map((w) => w && w.key), ['x', 'y']);
  assert.deepEqual(pickWindows({ limits: [g('5h')] }).map((w) => w && w.key), ['5h', null]);
});
