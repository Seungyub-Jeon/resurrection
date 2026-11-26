import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hub, type Conn } from '../src/host/core/hub.js';
import { StateStore } from '../src/host/core/store.js';
import { createLogger, logSafe } from '../src/host/core/log.js';

function fakeConn(name: string): Conn {
  return { id: 'c1', deviceId: 'd1', deviceName: name, transport: 'ws', view: null, lastSeen: 0, send: () => undefined, close: () => undefined, isDead: () => false };
}

test('client {t:log} messages reach the host log, capped and rate-limited per connection', () => {
  const lines: Array<[string, string]> = [];
  const log = { debug: () => undefined, info: () => undefined, warn: (m: string) => lines.push(['warn', m]), error: (m: string) => lines.push(['error', m]) };
  const hub = new Hub(new StateStore(), () => 'b', async () => ({ t: 'ack', id: 'x', ok: true }) as never, log as never);
  const conn = fakeConn('iPad mini');
  hub.add(conn);
  hub.receive(conn, { t: 'log', level: 'error', msg: 'x'.repeat(1000), stack: 'at a\n  at b' });
  hub.receive(conn, { t: 'log', level: 'warn', msg: 'slow mount' });
  assert.equal(lines.length, 2);
  assert.match(lines[0]![1], /^\[태블릿 iPad mini\] x{300} \| at a at b$/);
  assert.equal(lines[1]![0], 'warn');
  for (let i = 0; i < 100; i++) hub.receive(conn, { t: 'log', level: 'error', msg: 'spam' + i });
  assert.ok(lines.length <= 30, `rate limit: ${lines.length}`);
  // malformed input is ignored, never throws
  hub.receive(conn, { t: 'log' });
  hub.receive(conn, { t: 'log', level: 'error', msg: { a: 1 } });
});

test('tablet-supplied log text cannot carry terminal control sequences (ANSI, OSC 52, bidi, line separators)', () => {
  const lines: string[] = [];
  const log = { debug: () => undefined, info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m), error: (m: string) => lines.push(m) };
  const hub = new Hub(new StateStore(), () => 'b', async () => ({ t: 'ack', id: 'x', ok: true }) as never, log as never);
  const conn = fakeConn('iPad\x1b]0;evil\x07 mini\u202e');
  hub.add(conn);
  const osc52 = '\x1b]52;c;ZWNobyBwd25lZA==\x07';
  hub.receive(conn, { t: 'log', level: 'error', msg: `boom ${osc52}\x1b[31mred\x1b[0m\u2028fake\r\nline\x9b2J\u2066x\u2069\x7f`, stack: `at a\x1b[2K\n\u202eat b` });
  const all = lines.join('\n');
  assert.doesNotMatch(all, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/, JSON.stringify(lines));
  const last = lines[lines.length - 1]!;
  assert.equal(last, '[태블릿 iPad]0;evil mini] boom ]52;c;ZWNobyBwd25lZA==[31mred[0m fake line2Jx | at a[2K at b');
});

test('logSafe strips every control/bidi character; the console sink keeps only \\n and \\t', () => {
  assert.equal(logSafe('a\x00b\x1bc\x7fd\x85e\u202bf\u202ag\u2069h'), 'abcdefgh');
  assert.equal(logSafe('a\tb\nc\r\nd'), 'a b c d');
  assert.equal(logSafe(undefined), '');
  assert.equal(logSafe('x'.repeat(10), 4), 'xxxx');
  const out: string[] = [];
  const orig = console.error;
  console.error = (s: string) => out.push(s);
  try {
    createLogger('t', 'debug').error('hook said \x1b]52;c;AAAA\x07', new Error('payload \x1b[31m quoted'));
  } finally {
    console.error = orig;
  }
  assert.equal(out.length, 1);
  assert.doesNotMatch(out[0]!, /[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  assert.match(out[0]!, /hook said \]52;c;AAAA/);
  assert.match(out[0]!, /payload \[31m quoted\n/, 'stack stays multi-line');
});
