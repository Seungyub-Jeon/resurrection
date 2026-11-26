import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { clock, indexAt, needsRecentre, page, sanitizeLines, windowAround, type Line } from '../src/host/modules/media/captions.js';

/** The page script and these tests load the very same file. */
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const C = require(join(root, 'extension/lib/captions.js')) as {
  parse(t: unknown): { format: string; events: unknown[] } | null;
  normalise(events: unknown[], o?: Record<string, unknown>): Array<[number, number, string]>;
  fromText(t: string, o?: Record<string, unknown>): { format: string; asr: boolean; lines: Array<[number, number, string]> } | null;
};

type W = [string, number?];
const ev = (start: number, dur: number, words: W[], extra: Record<string, unknown> = {}) => ({
  tStartMs: start,
  dDurationMs: dur,
  segs: words.map(([utf8, tOffsetMs]) => (tOffsetMs === undefined ? { utf8 } : { utf8, tOffsetMs })),
  ...extra,
});
const j3 = (events: unknown[]) => JSON.stringify({ events });
const texts = (r: { lines: Array<[number, number, string]> } | null) => (r ? r.lines.map((l) => l[2]) : null);

describe('caption normaliser: manual captions', () => {
  test('one line per cue, newlines folded, times in seconds', () => {
    const r = C.fromText(j3([ev(1000, 2000, [['Hello\nthere']]), ev(4000, 1500, [['General Kenobi.']])]));
    assert.equal(r!.asr, false);
    assert.deepEqual(r!.lines, [
      [1, 3, 'Hello there'],
      [4, 5.5, 'General Kenobi.'],
    ]);
  });

  test('exact duplicates and cues that grow in place collapse', () => {
    const r = C.fromText(j3([ev(0, 2000, [['we begin']]), ev(0, 2000, [['we begin']]), ev(500, 2500, [['we begin the lesson']]), ev(5000, 1000, [['next']])]));
    assert.deepEqual(texts(r), ['we begin the lesson', 'next']);
    assert.equal(r!.lines[0]![0], 0);
  });

  test('overlapping cues are trimmed so lines do not overlap', () => {
    const r = C.fromText(j3([ev(0, 5000, [['first']]), ev(3000, 2000, [['second']])]));
    assert.equal(r!.lines[0]![1], 3);
    assert.equal(r!.lines[1]![0], 3);
  });

  test('empty, whitespace-only and garbage input', () => {
    assert.equal(C.fromText(''), null);
    assert.equal(C.fromText('not captions'), null);
    assert.deepEqual(C.fromText(j3([]))!.lines, []);
    assert.deepEqual(C.fromText(j3([ev(0, 100, [['  ']]), ev(200, 100, [['\n']])]))!.lines, []);
    assert.deepEqual(C.normalise([]), []);
    assert.equal(C.parse(null), null);
  });

  test('strips markup and entities in XML tracks (srv3 and transcript)', () => {
    const srv3 = '<timedtext><body><p t="1000" d="2000">Tom &amp; Jerry<br/>run</p><p t="4000" d="1000"><s>a</s></p></body></timedtext>';
    const r = C.fromText(srv3);
    assert.equal(r!.format, 'srv3');
    assert.equal(r!.lines[0]![2], 'Tom & Jerry run');
    const old = '<transcript><text start="1.5" dur="2">Hi &#39;you&#39;</text></transcript>';
    const o = C.fromText(old);
    assert.equal(o!.format, 'transcript');
    assert.deepEqual(o!.lines, [[1.5, 3.5, "Hi 'you'"]]);
  });
});

describe('caption normaliser: auto-generated (rolling word-level) captions', () => {
  test('growing fragments merge into one line', () => {
    const r = C.fromText(
      j3([
        ev(0, 3000, [['hello', 0], [' world', 400], [' how', 800]]),
        ev(0, 3000, [['hello', 0], [' world', 400], [' how', 800], [' are', 1200], [' you', 1600]]),
        ev(0, 3000, [['hello', 0], [' world', 400], [' how', 800], [' are', 1200], [' you', 1600], [' doing', 2000]]),
      ]),
    );
    assert.equal(r!.asr, true);
    assert.deepEqual(texts(r), ['hello world how are you doing']);
    assert.equal(r!.lines[0]![0], 0);
  });

  test('scrolling window repeats the tail of the previous event (same absolute times)', () => {
    const r = C.fromText(
      j3([
        ev(0, 2000, [['one', 0], [' two', 400], [' three', 800]]),
        ev(800, 2000, [['three', 0], [' four', 400], [' five', 800]]), // "three" repeated at 800
        ev(1600, 2000, [['five', 0], [' six', 400]]), // "five" repeated at 1600
      ]),
    );
    assert.deepEqual(texts(r), ['one two three four five six']);
  });

  test('a pause splits lines; duplicates of an old fragment are ignored', () => {
    const r = C.fromText(
      j3([
        ev(0, 2500, [['good', 0], [' morning', 400], [' everyone', 900]]),
        ev(0, 2500, [['good', 0], [' morning', 400], [' everyone', 900]]), // exact repeat
        ev(6000, 2500, [['let', 0], [' us', 300], [' begin', 700]]),
      ]),
    );
    assert.deepEqual(texts(r), ['good morning everyone', 'let us begin']);
    assert.equal(r!.lines[1]![0], 6);
    assert.ok(r!.lines[0]![1] < 6 && r!.lines[0]![1] > 1);
  });

  test('sentence punctuation, speaker changes and length limits split lines', () => {
    const punct = C.fromText(j3([ev(0, 4000, [['it', 0], [' is', 200], [' done.', 400], [' now', 700], [' what', 900]])]));
    assert.deepEqual(texts(punct), ['it is done.', 'now what']);
    const speaker = C.fromText(j3([ev(0, 4000, [['yes', 0], [' sure', 300], ['>> no', 600], [' way', 900]])]), { asr: true });
    assert.deepEqual(texts(speaker), ['yes sure', '>> no way']);
    const words: W[] = [];
    for (let i = 0; i < 40; i++) words.push([(i ? ' ' : '') + 'word' + i, i * 250]);
    const long = C.fromText(j3([ev(0, 11000, words)]), { asr: true });
    assert.ok(long!.lines.length >= 3, 'long run is cut');
    for (const l of long!.lines) assert.ok(l[2].length <= 90, 'line stays short: ' + l[2].length);
  });

  test('Korean (wide characters) count double and split earlier', () => {
    const words: W[] = [];
    for (let i = 0; i < 30; i++) words.push([(i ? ' ' : '') + '안녕하세요', i * 400]);
    const r = C.fromText(j3([ev(0, 12000, words)]), { asr: true });
    assert.ok(r!.lines.length >= 3);
    assert.ok(r!.lines[0]![2].split(' ').length <= 9);
  });

  test('one-word fragments fold into a neighbour, output stays sorted and non-overlapping', () => {
    const r = C.fromText(j3([ev(0, 1000, [['hi', 0]]), ev(900, 1000, [['there', 0], [' friend', 300]]), ev(9000, 1000, [['bye', 0]])]), { asr: true });
    assert.deepEqual(texts(r), ['hi there friend', 'bye']);
    for (let i = 1; i < r!.lines.length; i++) {
      assert.ok(r!.lines[i]![0] >= r!.lines[i - 1]![0]);
      assert.ok(r!.lines[i - 1]![1] <= r!.lines[i]![0] + 0.001);
    }
  });

  test('newline-only append events are ignored; srv3 word timing works', () => {
    const r = C.fromText(j3([ev(0, 3000, [['alpha', 0], [' beta', 500]]), { tStartMs: 1500, dDurationMs: 100, aAppend: 1, segs: [{ utf8: '\n' }] }]));
    assert.deepEqual(texts(r), ['alpha beta']);
    const srv3 = '<timedtext format="3"><body><p t="0" d="3000"><s>alpha</s><s t="500"> beta</s><s t="1000"> gamma</s></p></body></timedtext>';
    const x = C.fromText(srv3, { asr: true });
    assert.deepEqual(texts(x), ['alpha beta gamma']);
  });

  test('a long real-sized track normalises quickly', () => {
    const events: unknown[] = [];
    for (let i = 0; i < 3000; i++) events.push(ev(i * 3500, 3000, [['w' + i, 0], [' x' + i, 400], [' y' + i, 800]]));
    const t0 = Date.now();
    const r = C.fromText(j3(events), { asr: true });
    assert.equal(r!.lines.length, 3000);
    assert.ok(Date.now() - t0 < 1500);
  });
});

describe('caption windowing (host)', () => {
  const mk = (n: number): Line[] => Array.from({ length: n }, (_, i) => [i * 3, i * 3 + 2.5, `line number ${i} with some typical caption text`] as Line);

  test('sanitizeLines drops malformed rows, clamps, sorts and bounds', () => {
    const r = sanitizeLines([[5, 6, ' b '], [1, 2, 'a'], ['x', 1, 'bad'], [3, 1, 'fixed end'], [4, 5, ''], 'junk', [7, 8, 'y'.repeat(900)]]);
    assert.deepEqual(r.map((l) => l[2].length > 100 ? 'long' : l[2]), ['a', 'fixed end', 'b', 'long']);
    assert.equal(r[3]![2].length, 400);
    assert.equal(r[1]![1], 3.5);
    assert.deepEqual(sanitizeLines('nope'), []);
    assert.equal(sanitizeLines(mk(50), 10).length, 10);
  });

  test('indexAt finds the line being spoken', () => {
    const l = mk(10);
    assert.equal(indexAt(l, -1), -1);
    assert.equal(indexAt(l, 0), 0);
    assert.equal(indexAt(l, 2.9), 0);
    assert.equal(indexAt(l, 3), 1);
    assert.equal(indexAt(l, 2.96), 1, 'tolerance');
    assert.equal(indexAt(l, 999), 9);
    assert.equal(indexAt([], 5), -1);
  });

  test('windowAround is bounded and clamped at both ends', () => {
    const l = mk(1000);
    const mid = windowAround(l, 500, 30, 90);
    assert.equal(mid.from, 470);
    assert.equal(mid.lines.length, 120);
    const head = windowAround(l, 3, 30, 90);
    assert.equal(head.from, 0);
    assert.equal(head.lines.length, 120);
    const tail = windowAround(l, 998, 30, 90);
    assert.equal(tail.from, 968);
    assert.equal(tail.lines.length, 32);
    assert.deepEqual(windowAround([], 0, 30, 90), { from: 0, lines: [] });
  });

  test('a 3-hour video (3600 lines) never ships more than a few KB per slice or page', () => {
    const l = mk(3600);
    const w = windowAround(l, 1800, 30, 90);
    const size = JSON.stringify({ key: 'e1:3', rev: 1, from: w.from, total: l.length, lines: w.lines }).length;
    assert.ok(size < 16 * 1024, `window is ${size} bytes`);
    const p = page(l, 100, 5000);
    assert.equal(p.lines.length, 200, 'page cap');
    assert.ok(JSON.stringify(p).length < 24 * 1024);
    assert.equal(page(l, -5, 10).from, 0);
    assert.equal(page(l, 99999, 10).lines.length, 0);
  });

  test('recentring only happens near the window edge', () => {
    const win = { from: 470, to: 590 };
    assert.equal(needsRecentre(win, 1000, 500, 15), false);
    assert.equal(needsRecentre(win, 1000, 480, 15), true, 'near the start');
    assert.equal(needsRecentre(win, 1000, 580, 15), true, 'near the end');
    assert.equal(needsRecentre(win, 1000, 900, 15), true, 'jumped away');
    assert.equal(needsRecentre({ from: 0, to: 120 }, 1000, 5, 15), false, 'at the very start nothing is behind');
    assert.equal(needsRecentre({ from: 880, to: 1000 }, 1000, 995, 15), false, 'at the very end nothing is ahead');
  });

  test('clock formats like the tablet', () => {
    assert.equal(clock(5), '0:05');
    assert.equal(clock(754), '12:34');
    assert.equal(clock(3723), '1:02:03');
    assert.equal(clock(-3), '0:00');
  });
});
