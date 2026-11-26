import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CELL_COUNT, digitRects, GRID, lattice, litCells, pairBox, pairRects } from '../src/client/surfaces/ambient/faces/segments-model.js';

test('lattice: integer cells tile the digit box exactly (no gaps, no overlap)', () => {
  for (const H of [60, 90, 121, 160, 227, 301, 400]) {
    const lat = lattice(H);
    assert.equal(lat.W, Math.round(0.56 * H));
    assert.equal(lat.colW[0]! + lat.colW[1]! + lat.colW[2]!, lat.W);
    assert.equal(lat.rowH.reduce((a, b) => a + b, 0), H);
    assert.ok(Math.abs(lat.rowH[1]! - lat.rowH[3]!) <= 1);
    let area = 0;
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 3; c++) {
        const idx = GRID[r]![c]!;
        if (idx < 0) continue;
        const cell = lat.cells[idx]!;
        for (const v of [cell.l, cell.t, cell.w, cell.h]) assert.ok(Number.isInteger(v) && v >= 0);
        assert.equal(cell.l, lat.cols[c]);
        assert.equal(cell.t, lat.rows[r]);
        area += cell.w * cell.h;
      }
    }
    const holes = lat.colW[1]! * lat.rowH[1]! + lat.colW[1]! * lat.rowH[3]!;
    assert.equal(area + holes, lat.W * H);
    assert.equal(CELL_COUNT, 13);
  }
});

test('corner lighting truth table for digits 0-9', () => {
  const show = (d: number) => litCells(d).map((x) => (x ? 1 : 0)).join('');
  // order: a b c d e f g | TL TR ML MR BL BR
  const want: { [d: number]: string } = {
    0: '1111110' + '111111',
    1: '0110000' + '010101',
    2: '1101101' + '111111',
    3: '1111001' + '111111',
    4: '0110011' + '111101',
    5: '1011011' + '111111',
    6: '1011111' + '111111',
    7: '1110000' + '110101',
    8: '1111111' + '111111',
    9: '1111011' + '111111',
  };
  for (let d = 0; d <= 9; d++) assert.equal(show(d), want[d], `digit ${d}`);
});

test('drawn rects cover exactly the lit cells (merged vertical runs), few and inside the digit box', () => {
  for (const H of [90, 160, 227]) {
    const lat = lattice(H);
    for (let d = 0; d <= 9; d++) {
      const rects = digitRects(lat, d);
      assert.ok(rects.length >= 1 && rects.length <= 7, `digit ${d}: ${rects.length} rects`);
      const lit = litCells(d);
      let litArea = 0;
      for (let i = 0; i < CELL_COUNT; i++) if (lit[i]) litArea += lat.cells[i]!.w * lat.cells[i]!.h;
      let drawn = 0;
      for (const r of rects) {
        assert.ok(r.l >= 0 && r.t >= 0 && r.l + r.w <= lat.W && r.t + r.h <= H);
        drawn += r.w * r.h;
      }
      assert.equal(drawn, litArea, `digit ${d} area`);
      for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i]!, b = rects[j]!;
        assert.ok(a.l + a.w <= b.l || b.l + b.w <= a.l || a.t + a.h <= b.t || b.t + b.h <= a.t, 'rects must not overlap');
      }
    }
  }
});

test('pair: two digits side by side with a 0.24 W gap, rects offset by the second digit', () => {
  const lat = lattice(200);
  const p = pairRects(200, '08');
  assert.equal(p.width, 2 * lat.W + Math.round(0.24 * lat.W));
  assert.equal(p.height, 200);
  assert.ok(p.rects.some((r) => r.l >= lat.W + Math.round(0.24 * lat.W)));
  assert.ok(p.rects.every((r) => r.l + r.w <= p.width));
});

test('pair box: inside the card with clear margins and centred within 1px, for every card size', () => {
  // inner boxes of cards from 120 x 134 to 700 x 780 (and the 55 % seconds cards), heights even
  for (let w = 100; w <= 700; w += 17) {
    const h = 2 * Math.round((w * 1.12) / 2);
    const b = pairBox(w, h);
    assert.ok(b.pairW === 2 * b.W + b.gap);
    const right = w - (b.left + b.pairW);
    const bottom = h - (b.top + b.H);
    assert.ok(b.left >= 0.1 * w && right >= 0.1 * w, `w=${w} margins ${b.left}/${right}`);
    assert.ok(b.top >= 0.15 * h && bottom >= 0.15 * h, `h=${h} margins ${b.top}/${bottom}`);
    assert.ok(Math.abs(b.left - right) <= 1 && Math.abs(b.top - bottom) <= 1, `w=${w} not centred`);
    assert.equal(b.H % 2, 0);
    for (const v of [b.H, b.W, b.T, b.gap, b.left, b.top]) assert.ok(Number.isInteger(v) && v > 0);
  }
});
