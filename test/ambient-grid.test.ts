import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CELLS, COLS, ROWS, cellOfSecond, gridLayout, litCount, rowCompletedAt, wipeDelayMs, wipeSpanMs } from '../src/client/surfaces/ambient/faces/grid-model.js';

test('grid mapping: second -> index/row/col in reading order, 10 x 6', () => {
  assert.equal(COLS * ROWS, CELLS);
  assert.deepEqual(cellOfSecond(0), { index: 0, row: 0, col: 0 });
  assert.deepEqual(cellOfSecond(9), { index: 9, row: 0, col: 9 });
  assert.deepEqual(cellOfSecond(10), { index: 10, row: 1, col: 0 });
  assert.deepEqual(cellOfSecond(37), { index: 37, row: 3, col: 7 });
  assert.deepEqual(cellOfSecond(59), { index: 59, row: 5, col: 9 });
  const seen = new Set<number>();
  for (let s = 0; s < 60; s++) {
    const c = cellOfSecond(s);
    assert.equal(c.row * COLS + c.col, s);
    seen.add(c.index);
  }
  assert.equal(seen.size, 60);
});

test('grid minute rollover: lit count s + 1 grows to 60, next minute starts at 1; rows complete at 9, 19, ... 59', () => {
  assert.equal(litCount(0), 1);
  assert.equal(litCount(59), 60);
  assert.equal(litCount(60), 60); // clamped: a 60th second never lights a 61st cell
  assert.deepEqual([0, 1, 8, 9, 10, 19, 20, 58, 59].map(rowCompletedAt), [-1, -1, -1, 0, -1, 1, -1, -1, 5]);
  const rows = [];
  for (let s = 0; s < 60; s++) if (rowCompletedAt(s) >= 0) rows.push(rowCompletedAt(s));
  assert.deepEqual(rows, [0, 1, 2, 3, 4, 5]);
});

test('grid wipe: reading order, cell 0 at once, cell 59 last, the whole sweep ENDS at :00.0 (a change completes at the time)', () => {
  for (const span of [0, 300, 800]) {
    let prev = -1;
    for (let i = 0; i < CELLS; i++) {
      const d = wipeDelayMs(i, span);
      assert.ok(d >= prev && d <= span);
      prev = d;
    }
    assert.equal(wipeDelayMs(0, span), 0);
    assert.equal(wipeDelayMs(59, span), span);
  }
  // the tick at :59 lands tickMs after the start of the second; the last cell's fade must be over before :00.0
  const FADE = 120, SLACK = 20, MAX = 800;
  for (const tickMs of [0, 1, 40, 150, 500, 839, 900, 999]) {
    const span = wipeSpanMs(tickMs, FADE, SLACK, MAX);
    assert.ok(span >= 0 && span <= MAX);
    const lastDone = tickMs + wipeDelayMs(59, span) + FADE;
    assert.ok(lastDone <= 1000 - SLACK || span === 0, `tick ${tickMs}: last cell gone at ${lastDone} ms`);
  }
  assert.equal(wipeSpanMs(0, FADE, SLACK, MAX), 800); // an on-time tick gets the full ~0.8 s sweep
});

test('grid layout: whole pixels, square cells, everything inside the box, landscape and stacked', () => {
  for (const [w, h] of [[1004, 495], [748, 640], [355, 420], [630, 150], [1330, 780], [300, 300]] as Array<[number, number]>) {
    const l = gridLayout(w, h);
    for (const r of [l.hh, l.mm, l.grid, l.strip]) {
      for (const v of [r.x, r.y, r.w, r.h]) assert.ok(Number.isInteger(v), `${w}x${h}`);
      assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= w && r.y + r.h <= h, `${w}x${h} ${JSON.stringify(r)}`);
    }
    assert.equal(l.grid.w, COLS * l.cell + (COLS + 1) * l.gap);
    assert.equal(l.grid.h, ROWS * l.cell + (ROWS + 1) * l.gap);
    assert.equal(l.stacked, w / h < 1.5);
    const inter = (a: typeof l.hh, b: typeof l.hh) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    assert.ok(!inter(l.hh, l.mm) && !inter(l.hh, l.grid) && !inter(l.mm, l.grid) && !inter(l.grid, l.strip), `${w}x${h} overlap`);
  }
});

test('grid layout: degenerate boxes still return integers (the face itself draws nothing below 50 px)', () => {
  for (const [w, h] of [[60, 60], [1, 1], [0, 0]] as Array<[number, number]>) {
    const l = gridLayout(w, h);
    for (const v of [l.cell, l.grid.w, l.strip.w, l.numFs]) assert.ok(Number.isInteger(v) && v > 0);
  }
});
