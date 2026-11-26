import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clockParts } from '../src/client/core/clock.js';
import { sessionList, summarizeAgents } from '../src/client/surfaces/ambient/summary.js';

test('summarizeAgents: absent or unusable slice yields empty text', () => {
  for (const v of [undefined, null, 0, 'x', true, {}, { sessions: 5 }, { sessions: null }]) {
    const s = summarizeAgents(v);
    assert.equal(s.text, '', JSON.stringify(v));
    assert.equal(s.counts.total, 0);
  }
});

test('summarizeAgents: counts and wording', () => {
  const s = summarizeAgents({ sessions: [{ state: 'working' }, { state: 'working' }, { state: 'waiting' }, { state: 'done' }] });
  assert.equal(s.text, '응답 대기 1 · 작업 중 2');
  assert.equal(s.tone, 'alert');
  assert.equal(summarizeAgents({ sessions: [{ state: 'working' }] }).tone, 'notice');
  assert.equal(summarizeAgents({ sessions: [{ state: 'error' }, { state: 'working' }] }).text, '오류 1 · 작업 중 1');
  assert.equal(summarizeAgents({ sessions: [] }).text, '실행 중인 작업 창 없음');
  assert.equal(summarizeAgents({ sessions: [{ state: 'done' }, { state: 'done' }] }).text, '작업 창 2개 · 모두 조용함');
  assert.equal(summarizeAgents({ sessions: [{ state: 'done' }] }).tone, 'quiet');
});

test('summarizeAgents: tolerates odd shapes', () => {
  // bare array, map of sessions, `status` key, aliases, case, junk entries
  assert.equal(summarizeAgents([{ status: 'BUSY' }, { status: 'waiting' }]).text, '응답 대기 1 · 작업 중 1');
  assert.equal(summarizeAgents({ sessions: { a: { state: 'working' }, b: { state: 'failed' } } }).text, '오류 1 · 작업 중 1');
  const odd = summarizeAgents({ sessions: [null, 7, 'x', {}, { state: 42 }, { state: 'mystery' }, { state: 'working' }] });
  assert.equal(odd.counts.total, 7);
  assert.equal(odd.counts.other, 6);
  assert.equal(odd.text, '작업 중 1');
  assert.deepEqual(sessionList({ sessions: { a: 1 } }), [1]);
  assert.equal(sessionList('nope'), null);
});

test('summarizeAgents: unknown-only states do not claim quiet', () => {
  assert.equal(summarizeAgents({ sessions: [{ state: 'mystery' }] }).text, '작업 창 1개');
});

test('clockParts: uses the Mac offset when given, local otherwise', () => {
  // 2026-11-22T00:05:00Z
  const ms = Date.UTC(2026, 10, 22, 0, 5, 0);
  assert.deepEqual(clockParts(ms, 9 * 60), { time: '09:05', date: '11월 22일 일요일' });
  assert.deepEqual(clockParts(ms, -5 * 60), { time: '19:05', date: '11월 21일 토요일' });
  // junk offsets fall back to local time and must not throw
  for (const bad of [undefined, null, 'x', NaN, 99999]) assert.match(clockParts(ms, bad).time, /^\d\d:\d\d$/);
});
