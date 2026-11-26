import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BANDS, bandPos, cellUnderIndex, cellValue, glideDelaySec, stripOffset, tapeLayout } from '../src/client/surfaces/ambient/faces/tape-model.js';

const [HB, MB, SB] = BANDS as [(typeof BANDS)[0], (typeof BANDS)[0], (typeof BANDS)[0]];
const BOXES: Array<[number, number]> = [[1004, 495], [748, 640], [355, 420], [630, 150], [1330, 780], [50, 50]];

test('tape position: seconds glide continuously, minutes only in their last 4 s, hours in their last 60 s', () => {
  const s = bandPos(SB, 10, 42, 7, 250);
  assert.equal(s.base, 7);
  assert.ok(s.gliding && Math.abs(s.frac - 0.25) < 1e-9 && Math.abs(s.elapsed - 0.25) < 1e-9);
  const hold = bandPos(MB, 10, 42, 30, 0);
  assert.equal(hold.base, 42);
  assert.ok(!hold.gliding && hold.frac === 0 && hold.elapsed === 0);
  const g = bandPos(MB, 10, 42, 58, 0); // 2 s into the 4 s window
  assert.ok(g.gliding && Math.abs(g.frac - 0.5) < 1e-9);
  assert.ok(!bandPos(MB, 10, 42, 55, 999).gliding);
  const h = bandPos(HB, 10, 59, 30, 0); // 30 s into the 60 s window
  assert.equal(h.base, 10);
  assert.ok(h.gliding && Math.abs(h.frac - 0.5) < 1e-9);
  assert.ok(!bandPos(HB, 10, 30, 0, 0).gliding);
});

test('tape: a value is CENTRED on the line exactly at its .0 (the change completes at the time, it does not start there)', () => {
  const L = tapeLayout(1000, 480);
  const cases: Array<[number, number, number]> = [[10, 41, 59], [10, 42, 0], [23, 59, 59], [0, 0, 0], [12, 0, 0]];
  for (const [h, m, s] of cases) {
    // at .000 of the second / minute / hour the strip rests (frac 0) and the cell centred on the line carries the value
    for (const [b, want] of [[SB, s], [MB, m], [HB, h]] as Array<[typeof SB, number]>) {
      const ms = 0;
      const p = bandPos(b, h, m, s, ms);
      const atStartOfValue = b.id === 's' || (b.id === 'm' && s === 0) || (b.id === 'h' && m === 0 && s === 0);
      if (!atStartOfValue) continue;
      assert.equal(p.frac, 0, `${b.id} ${h}:${m}:${s}`);
      assert.equal(cellValue(p.base, L.H, L.H, b.mod), want);
      assert.equal(cellUnderIndex(p.frac, L.H), L.H);
    }
  }
  // the glide toward v + 1 ends AT the boundary: the last instant of the window is frac -> 1, and the next
  // instant is the new value at frac 0 -- the strip never jumps (cell H + 1 at -cw is where cell H of the new label rests)
  for (const b of BANDS) {
    const last = b.id === 's' ? bandPos(b, 5, 6, 7, 999) : b.id === 'm' ? bandPos(b, 5, 6, 59, 999) : bandPos(b, 5, 59, 59, 999);
    assert.ok(last.gliding && last.frac > 0.99 && last.frac < 1);
    const L2 = tapeLayout(1000, 480);
    const lastValue = cellValue(last.base, L2.H + 1, L2.H, b.mod); // the cell that is about to be centred
    const next = b.id === 's' ? bandPos(b, 5, 6, 8, 0) : b.id === 'm' ? bandPos(b, 5, 7, 0, 0) : bandPos(b, 6, 0, 0, 0);
    assert.equal(next.frac, 0);
    assert.equal(next.base, lastValue);
  }
});

test('tape wrap-around: 59 -> 00 for seconds and minutes, 23 -> 00 for hours', () => {
  assert.equal(bandPos(SB, 0, 0, 59, 999).base, 59);
  assert.equal(bandPos(SB, 0, 0, 0, 0).base, 0);
  assert.equal(bandPos(MB, 3, 59, 59, 999).base, 59);
  assert.equal(bandPos(MB, 4, 0, 0, 0).base, 0);
  assert.equal(bandPos(HB, 23, 59, 59, 999).base, 23);
  assert.equal(bandPos(HB, 0, 0, 0, 0).base, 0);
  for (const b of BANDS) {
    for (const f of [0, 0.3, 0.999]) {
      const d = glideDelaySec(b, f);
      assert.ok(d <= 0 && d >= -b.glideSec);
    }
    assert.ok(b.glideSec > 0 && b.glideSec <= b.periodSec);
  }
  const L = tapeLayout(1000, 480);
  assert.equal(cellValue(59, L.H + 1, L.H, 60), 0);
  assert.equal(cellValue(0, L.H - 1, L.H, 60), 59);
  assert.equal(cellValue(23, L.H + 1, L.H, 24), 0);
  assert.equal(cellValue(0, L.H - 1, L.H, 24), 23);
});

test('tape layout: whole pixels, even cells, bands stacked inside the box', () => {
  for (const [w, h] of BOXES) {
    const l = tapeLayout(w, h);
    for (const v of [l.cx, l.cw, l.Hc, l.H, l.NC, l.stripLeft, l.zoneL, l.zoneR, l.lensLeft, l.lensW, ...l.bands.flatMap((b) => [b.top, b.h])]) assert.ok(Number.isInteger(v), `${w}x${h}`);
    assert.equal(l.cw % 2, 0);
    let y = 0;
    for (const b of l.bands) {
      assert.ok(b.top >= y && b.h > 0);
      y = b.top + b.h;
    }
    assert.ok(y <= h);
    assert.ok(l.lensLeft >= 0 && l.lensLeft + l.lensW <= w);
  }
});

test('tape layout: every strip cell is inside [0, w] at EVERY glide phase; the zone is covered at every phase', () => {
  for (const [w, h] of BOXES) {
    if (w < 100) continue; // below 50 px nothing is drawn; 50..100 px boxes are not a supported cell
    const l = tapeLayout(w, h);
    assert.equal(l.NC, 2 * l.Hc + 2);
    for (const frac of [0, 0.25, 0.5, 0.999999]) {
      const off = stripOffset(frac, l.cw);
      const left = l.stripLeft + off;
      const right = l.stripLeft + l.NC * l.cw + off;
      assert.ok(left >= 0 && right <= w, `${w}x${h} frac ${frac}: ${left}..${right}`);
      // the visible zone [zoneL, zoneR] stays covered by cells
      assert.ok(left <= l.zoneL + 1e-9 && right >= l.zoneR - 1e-9, `${w}x${h} cover ${frac}: ${left}..${right} vs ${l.zoneL}..${l.zoneR}`);
    }
    assert.ok(l.stripLeft >= l.cw, `${w}x${h}: a full-cell glide must stay >= 0`);
    // the centred cell sits on the line at rest
    assert.equal(l.stripLeft + l.H * l.cw + l.cw / 2, l.cx);
    assert.ok(Math.abs(l.zoneL + l.zoneR - 2 * l.cx) <= 1);
    assert.ok(l.zoneL > 0 && l.zoneR < w);
  }
});
