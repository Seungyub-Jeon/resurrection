import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cw, clockLayout, DIGITS, digitsOf, HALF_EDGES, isParked, LEAD, MIN_MOVE, P, planHands, scheduleHand, targetsOf, travelDuration, WINDOW_START } from '../src/client/surfaces/ambient/faces/clockclock-model.js';

const DIR: Record<number, [number, number]> = { 0: [0, -1], 90: [1, 0], 180: [0, 1], 270: [-1, 0] };

test('clockclock table: 10 digits x 6 cells x 2 angles, only compass angles and the park angle', () => {
  assert.equal(DIGITS.length, 10);
  for (let d = 0; d < 10; d++) {
    assert.equal(DIGITS[d]!.length, 6);
    for (const p of DIGITS[d]!) {
      assert.equal(p.length, 2);
      for (const a of p) assert.ok(a === 0 || a === 90 || a === 180 || a === 270 || a === P, `digit ${d} angle ${a}`);
      assert.ok(!(p.includes(P) && p[0] !== p[1]), 'a parked dial parks both hands');
    }
  }
  const keys = new Set(DIGITS.map((d) => JSON.stringify(d)));
  assert.equal(keys.size, 10, 'all digits differ');
});

test('clockclock strokes connect: every hand points at a neighbour that points back, except declared half edges', () => {
  for (let d = 0; d < 10; d++) {
    const found: string[] = [];
    DIGITS[d]!.forEach((pair, i) => {
      if (isParked(pair)) return;
      const r = Math.floor(i / 2);
      const c = i % 2;
      for (const a of pair) {
        const [dx, dy] = DIR[a]!;
        const nr = r + dy;
        const nc = c + dx;
        assert.ok(nr >= 0 && nr < 3 && nc >= 0 && nc < 2, `digit ${d} cell ${i} points outside its block (${a})`);
        const nb = DIGITS[d]![nr * 2 + nc]!;
        const back = (a + 180) % 360;
        if (!nb.includes(back)) found.push(`${i}:${a}`);
      }
    });
    const declared = (HALF_EDGES[d] ?? []).map(([i, a]) => `${i}:${a}`).sort();
    assert.deepEqual([...new Set(found)].sort(), declared, `digit ${d} half edges`);
    assert.ok(declared.length <= 2);
  }
});

test('clockclock targets and travel: 24 clocks, always clockwise, barely-moving hands get a full extra turn', () => {
  assert.deepEqual(digitsOf(9, 5), [0, 9, 0, 5]);
  assert.equal(targetsOf([1, 2, 3, 4]).length, 24);
  assert.equal(cw(350, 10), 20);
  assert.equal(cw(10, 10), 0);
  for (let cur0 = 0; cur0 < 1000; cur0 += 37) {
    for (let cur1 = 5; cur1 < 1000; cur1 += 53) {
      for (const t of [[0, 90], [225, 225], [180, 270]] as Array<[number, number]>) {
        const m = planHands(cur0, cur1, t, 90);
        for (const k of [0, 1]) {
          assert.ok(m.travel[k]! >= 90 && m.travel[k]! < 450);
          const cur = k === 0 ? cur0 : cur1;
          assert.ok(cw(cur + m.travel[k]!, t[m.order[k]!]!) === 0, 'lands on its target');
        }
      }
    }
  }
  assert.ok(planHands(0, 0, [0, 0], 90).travel[0]! >= 360, 'staying put = one full turn');
  assert.ok(planHands(0, 0, [0, 90], 90).moved[0] === false && planHands(0, 0, [0, 90], 90).moved[1] === true);
});

test('clockclock scheduler: every hand lands exactly on the boundary, no negative delay, short moves snap', () => {
  assert.equal(WINDOW_START, 60 - LEAD);
  let maxNominal = 0;
  const starts: number[] = [];
  for (let col = 0; col < 8; col++) for (let row = 0; row < 3; row++) for (const h of [0, 1]) {
    const d = travelDuration(col, row, h);
    assert.ok(d >= 6 && d <= LEAD, `nominal ${d}`);
    maxNominal = Math.max(maxNominal, d);
    if (h === 0 && row === 0) starts.push(60 - d);
  }
  assert.ok(maxNominal <= LEAD);
  assert.ok(starts.every((v, i) => i === 0 || v >= starts[i - 1]!), 'the start wave runs left to right');
  // ticks at :51.000 .. :59.999 (and a tick that arrives a little late), any nominal duration
  for (let sNow = WINDOW_START; sNow < 60; sNow += 0.137) {
    const remain = 60 - sNow;
    for (let col = 0; col < 8; col++) for (let row = 0; row < 3; row++) for (const h of [0, 1]) {
      const sc = scheduleHand(remain, travelDuration(col, row, h));
      assert.ok(sc.delay >= 0 && sc.dur >= 0);
      if (remain < MIN_MOVE) assert.deepEqual(sc, { dur: 0, delay: 0 });
      else {
        assert.ok(sc.dur >= MIN_MOVE, `dur ${sc.dur}`);
        assert.ok(Math.abs(sc.delay + sc.dur - remain) < 1e-9, 'ends at the boundary');
        assert.ok(sc.dur <= travelDuration(col, row, h) + 1e-9);
      }
    }
  }
  // at the first tick of the window nothing has to be shortened (the longest hand starts at once)
  assert.ok(scheduleHand(LEAD, maxNominal).delay >= 0);
  assert.equal(scheduleHand(LEAD, 6.2).dur, 6.2);
});

test('clockclock layout: whole pixels, centred, inside the box; portrait stacks when cells would be small', () => {
  for (const [W, H] of [[1000, 480], [748, 640], [560, 300], [300, 600], [200, 500], [60, 60]] as Array<[number, number]>) {
    const l = clockLayout(W, H);
    assert.equal(l.cells.length, 24);
    for (const v of [l.cell, l.th, l.len, l.left, l.top, l.width, l.height, l.mini]) assert.ok(Number.isInteger(v) && v >= 0);
    if (l.cell >= 12) assert.ok(l.left + l.width <= W && l.top + l.height <= H, `${W}x${H} fits`);
    for (const c of l.cells) assert.ok(c.x + l.cell <= l.width && c.y + l.cell <= l.height);
  }
  assert.equal(clockLayout(1000, 480).portrait, false);
  assert.equal(clockLayout(300, 600).portrait, true);
});
