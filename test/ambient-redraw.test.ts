import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changedDigits, createWorm, digitsOf, EMPTY, GH, GHOST, GLYPHS, GW, glyphCells, hasTile, HOLD, initialStates, INK, NSEG, PATROL_END, PRE, REST_END, SEG_GAP, SF_MAX, SF_MIN, planMinute, redrawLayout, shiftMinute, startCell, tileIndex, brushAt, wormAt } from '../src/client/surfaces/ambient/faces/redraw-model.js';

test('redraw glyphs: 10 distinct 5x9 bitmaps, each one 4-connected stroke', () => {
  assert.equal(GLYPHS.length, 10);
  const seen = new Set<string>();
  GLYPHS.forEach((g, d) => {
    assert.equal(g.length, GH);
    for (const row of g) assert.ok(/^[#.]{5}$/.test(row), `digit ${d} row ${row}`);
    seen.add(g.join('/'));
    const cells = glyphCells(d);
    const key = (r: number, c: number) => r * 8 + c;
    const todo = [cells[0]!];
    const vis = new Set([key(cells[0]![0], cells[0]![1])]);
    while (todo.length) {
      const [r, c] = todo.pop()!;
      for (const [dr, dc] of [[0, 1], [1, 0], [0, -1], [-1, 0]] as const) {
        const nr = r + dr;
        const nc = c + dc;
        if (nr >= 0 && nr < GH && nc >= 0 && nc < GW && hasTile(d, nr, nc) && !vis.has(key(nr, nc))) {
          vis.add(key(nr, nc));
          todo.push([nr, nc]);
        }
      }
    }
    assert.equal(vis.size, cells.length, `digit ${d} is connected`);
  });
  assert.equal(seen.size, 10);
});

const TIMES: Array<[number, number]> = [[10, 41], [9, 59], [23, 59], [0, 0], [12, 34], [12, 39], [19, 9], [11, 11], [20, 8]];
const LAYOUTS = [redrawLayout(1000, 480), redrawLayout(100, 600)];

test('redraw layout: landscape unless tiles would be tiny; whole pixels inside the box', () => {
  assert.equal(LAYOUTS[0]!.stacked, false);
  assert.equal(LAYOUTS[1]!.stacked, true);
  for (const [W, H] of [[1000, 480], [748, 640], [100, 600], [400, 300]] as Array<[number, number]>) {
    const l = redrawLayout(W, H);
    for (const v of [l.pitch, l.tile, l.left, l.top, l.width, l.height, l.trackY]) assert.ok(Number.isInteger(v) && v >= 0);
    assert.ok(l.left + l.width <= W && l.top + l.height <= H, `${W}x${H}`);
    assert.ok(l.tile < l.pitch);
  }
});

test('planMinute: timeline, every changed tile wiped once / painted once, last paint lands at :00, path continuous', () => {
  const times: Array<[number, number]> = [...TIMES, [10, 0], [0, 9], [14, 59], [5, 5]];
  for (const l of LAYOUTS) {
    for (const [h, m] of times) {
      const [ph, pm] = shiftMinute(h, m, -1);
      const [nh, nm] = shiftMinute(h, m, 1);
      const prev = digitsOf(ph, pm);
      const cur = digitsOf(h, m);
      const next = digitsOf(nh, nm);
      const plan = planMinute(prev, cur, next, l);
      const st = plan.steps;
      const label = `${h}:${m} stacked=${l.stacked}`;
      // path: starts where the previous minute ended, at most one lattice cell per step (equal cells = a hold), inside the ring
      const s0 = startCell(prev, cur, l);
      assert.deepEqual([st[0]!.x, st[0]!.y, st[0]!.t], [s0.x, s0.y, 0], label);
      for (let i = 1; i < st.length; i++) {
        const dist = Math.abs(st[i]!.x - st[i - 1]!.x) + Math.abs(st[i]!.y - st[i - 1]!.y);
        assert.ok(dist <= 1, `${label} step ${i}`);
        assert.equal(st[i]!.ri - st[i - 1]!.ri, dist, `${label} route index ${i}`);
        assert.ok(st[i]!.t > st[i - 1]!.t, `${label} time ${i}`);
        assert.ok(st[i]!.x >= l.x0 && st[i]!.x <= l.x1 && st[i]!.y >= l.y0 && st[i]!.y <= l.y1, `${label} bounds`);
        const dt = st[i]!.t - st[i - 1]!.t;
        if (dist === 1) assert.ok(dt <= 2.2 && dt >= 0.05, `${label} pace ${dt}`);
        else assert.ok(dt <= HOLD + 1e-9 || i === 1 || i === st.length - 1, `${label} hold ${dt}`);
      }
      const end = startCell(cur, next, l);
      assert.deepEqual([st[st.length - 1]!.x, st[st.length - 1]!.y, st[st.length - 1]!.t], [end.x, end.y, 60], `${label} ends where the next minute starts, at :00`);
      // phases: patrol ends at PATROL_END, wipe is inside 25..40 and ends before the paint starts
      const wipeSteps = st.filter((x) => x.phase === 1);
      const paintSteps = st.filter((x) => x.phase === 2);
      assert.ok(st.filter((x) => x.phase === 0).every((x) => x.t <= PATROL_END + 1e-9), label);
      assert.ok(wipeSteps.every((x) => x.t > PATROL_END && x.t <= 40 + 1e-9), `${label} wipe window`);
      assert.ok(paintSteps.every((x) => x.t > (wipeSteps.length ? wipeSteps[wipeSteps.length - 1]!.t : PATROL_END) - 1e-9), `${label} paint after wipe`);
      // events: the current time is fully inked until the wipe starts
      const state = initialStates(cur);
      const chWipe = changedDigits(cur, next);
      const wipes: { [k: number]: number } = {};
      const paints: { [k: number]: number } = {};
      const clears: { [k: number]: number } = {};
      let lastT = 0;
      let lastWipe = 0;
      let firstPaint = 99;
      let lastPaint = 0;
      for (const e of plan.events) {
        assert.ok(e.t >= lastT, `${label} sorted`);
        lastT = e.t;
        const d = Math.floor(e.tile / 45);
        const r = Math.floor((e.tile % 45) / 5);
        const c = e.tile % 5;
        if (e.phase === 4 || e.phase === 5) {
          // a tile lifted during the patrol (digits that do not change only) and put back
          assert.ok(!chWipe.includes(d), `${label} lift only on a steady digit`);
          assert.ok(e.t > REST_END && e.t < PATROL_END, `${label} lift in the patrol`);
          assert.equal(e.to, e.phase === 4 ? GHOST : INK);
          assert.equal(state[e.tile], e.phase === 4 ? INK : GHOST);
          state[e.tile] = e.to;
          continue;
        }
        assert.ok(chWipe.includes(d), `${label} only changing digits are touched`);
        if (e.phase === 1) {
          assert.ok(e.t >= PATROL_END && e.t <= 40 + 1e-9, `${label} wipe t=${e.t}`);
          assert.equal(state[e.tile], INK);
          assert.equal(e.to, GHOST);
          assert.ok(hasTile(cur[d]!, r, c));
          wipes[e.tile] = (wipes[e.tile] ?? 0) + 1;
          lastWipe = Math.max(lastWipe, e.t);
        } else if (e.phase === 2) {
          assert.equal(e.to, INK);
          assert.ok(hasTile(next[d]!, r, c));
          assert.equal(state[e.tile], hasTile(cur[d]!, r, c) ? GHOST : EMPTY);
          paints[e.tile] = (paints[e.tile] ?? 0) + 1;
          firstPaint = Math.min(firstPaint, e.t);
          lastPaint = Math.max(lastPaint, e.t);
        } else {
          assert.equal(e.phase, 3);
          assert.equal(e.to, EMPTY);
          assert.equal(state[e.tile], GHOST);
          assert.ok(!hasTile(next[d]!, r, c));
          assert.ok(e.t >= 59.5 && e.t <= 60, `${label} clear t=${e.t}`);
          clears[e.tile] = (clears[e.tile] ?? 0) + 1;
        }
        state[e.tile] = e.to;
      }
      assert.ok(lastWipe <= firstPaint, `${label} wipe ends (${lastWipe}) before paint starts (${firstPaint})`);
      assert.ok(lastPaint >= 59.5 && lastPaint <= 60, `${label} last paint at ${lastPaint}`);
      for (const k of Object.keys(wipes)) assert.equal(wipes[+k], 1);
      for (const k of Object.keys(paints)) assert.equal(paints[+k], 1);
      for (const k of Object.keys(clears)) assert.equal(clears[+k], 1);
      // every changed tile is wiped once; every new tile is painted once; every leftover ghost clears once
      for (const d of chWipe) {
        for (let r = 0; r < GH; r++) {
          for (let c = 0; c < GW; c++) {
            const i = tileIndex(d, r, c);
            assert.equal(wipes[i] ?? 0, hasTile(cur[d]!, r, c) ? 1 : 0, `${label} wiped d${d} r${r} c${c}`);
            assert.equal(paints[i] ?? 0, hasTile(next[d]!, r, c) ? 1 : 0, `${label} painted d${d} r${r} c${c}`);
          }
        }
      }
      // final state: exactly the next minute's numerals, all ink (this is also the start state of the next plan)
      assert.deepEqual(state, initialStates(next), `${label} final state reads ${nh}:${nm}`);
      // just before the wipe nothing has changed; mid-way the changing digits read as ghosts of the current time
      const atWipeEnd = initialStates(cur);
      for (const e of plan.events) if (e.phase === 1) atWipeEnd[e.tile] = e.to;
      for (const d of chWipe) for (let r = 0; r < GH; r++) for (let c = 0; c < GW; c++) assert.equal(atWipeEnd[tileIndex(d, r, c)], hasTile(cur[d]!, r, c) ? GHOST : EMPTY);
      // plan K ends where plan K+1 begins
      const [nnh, nnm] = shiftMinute(h, m, 2);
      const p2 = planMinute(cur, next, digitsOf(nnh, nnm), l);
      assert.deepEqual([p2.steps[0]!.x, p2.steps[0]!.y], [st[st.length - 1]!.x, st[st.length - 1]!.y], `${label} continuity`);
    }
  }
});

test('planMinute: hour rollovers (09:59 -> 10:00, 23:59 -> 00:00) change four digits and still end at :00', () => {
  for (const [h, m] of [[9, 59], [23, 59]] as Array<[number, number]>) {
    for (const l of LAYOUTS) {
      const [nh, nm] = shiftMinute(h, m, 1);
      const [ph, pm] = shiftMinute(h, m, -1);
      const cur = digitsOf(h, m);
      const next = digitsOf(nh, nm);
      assert.ok(changedDigits(cur, next).length >= 3);
      const plan = planMinute(digitsOf(ph, pm), cur, next, l);
      const paints = plan.events.filter((e) => e.phase === 2);
      assert.ok(paints.length > 20);
      assert.ok(Math.max(...paints.map((e) => e.t)) <= 60 && Math.max(...paints.map((e) => e.t)) >= 59.5);
      assert.equal(plan.steps[plan.steps.length - 1]!.t, 60);
      const clears = plan.events.filter((e) => e.phase === 3);
      assert.ok(clears.every((e) => e.t >= 59.5 && e.t <= 60));
    }
  }
  assert.deepEqual(shiftMinute(23, 59, 1), [0, 0]);
});

test('brushAt interpolates between steps and never leaves the route', () => {
  const l = LAYOUTS[0]!;
  const plan = planMinute(digitsOf(10, 40), digitsOf(10, 41), digitsOf(10, 42), l);
  let hint = 0;
  for (let ts = 0; ts < 60; ts += 0.033) {
    const p = brushAt(plan.steps, ts, hint);
    hint = p.i;
    assert.ok(p.x >= l.x0 && p.x <= l.x1 && p.y >= l.y0 && p.y <= l.y1);
  }
});

// ------------------------------------------------------------------------------------------------ the worm

function segDist(px: number, py: number, a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const f = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / len2));
  return Math.hypot(px - (a[0] + dx * f), py - (a[1] + dy * f));
}

function plan(h: number, m: number, l = LAYOUTS[0]!) {
  const [ph, pm] = shiftMinute(h, m, -1);
  const [nh, nm] = shiftMinute(h, m, 1);
  return planMinute(digitsOf(ph, pm), digitsOf(h, m), digitsOf(nh, nm), l);
}

test('wormAt: segments lie on the head path, never jump, spacing factor within bounds', () => {
  for (const l of LAYOUTS) {
    for (const [h, m] of [[10, 41], [12, 39], [9, 59], [23, 59], [13, 59], [0, 0]] as Array<[number, number]>) {
      const p = plan(h, m, l);
      // the head's whole path (the cells of the previous minute's end, then every position this minute), densely sampled
      const trail: Array<[number, number]> = [];
      for (let i = 0; i < PRE; i++) trail.push([p.route[i]!.x, p.route[i]!.y]);
      const w = createWorm();
      const times = p.steps.map((x) => x.t);
      for (let ts = 0; ts <= 60; ts += 0.05) times.push(ts);
      times.sort((x, y) => x - y);
      for (const ts of times) {
        wormAt(p, ts, w);
        trail.push([w.head.x, w.head.y]);
      }
      const w2 = createWorm();
      let prev: Array<[number, number]> | null = null;
      let frame = 0;
      for (let ts = 0; ts <= 60; ts += 1 / 30) {
        frame++;
        wormAt(p, ts, w2);
        assert.ok(w2.sf >= SF_MIN - 1e-9 && w2.sf <= SF_MAX + 1e-9, `sf ${w2.sf}`);
        assert.equal(w2.segs.length, NSEG);
        const cur: Array<[number, number]> = [];
        for (let q = 0; q < NSEG; q++) {
          const sg = w2.segs[q]!;
          let best = 1e9;
          if (frame % 8 === 0) for (let k = 1; k < trail.length; k++) best = Math.min(best, segDist(sg.x, sg.y, trail[k - 1]!, trail[k]!));
          else best = 0;
          assert.ok(best <= 0.06, `${h}:${m} seg ${q} at ${ts.toFixed(2)} is ${best.toFixed(3)} off the path`);
          assert.ok(sg.scale > 0.4 && sg.scale < 1 && sg.alpha > 0.5 && sg.alpha <= 1);
          cur.push([sg.x, sg.y]);
          if (prev) assert.ok(Math.hypot(sg.x - prev[q]![0], sg.y - prev[q]![1]) <= 1.5, `${h}:${m} seg ${q} jumps at ${ts.toFixed(2)}`);
        }
        prev = cur;
        const d = Math.hypot(w2.segs[0]!.x - w2.head.x, w2.segs[0]!.y - w2.head.y);
        assert.ok(d <= SEG_GAP * SF_MAX + 1e-6);
        assert.ok(w2.head.scale >= 0.9 && w2.head.scale <= 1.23);
        assert.ok(Math.abs(w2.eye.dx) + Math.abs(w2.eye.dy) === 1);
      }
    }
  }
});

test('wormAt: rest pose in [0, REST_END], the first patrol step comes after it, the body is bunched', () => {
  const p = plan(10, 41);
  assert.equal(p.steps[0]!.t, 0);
  assert.equal(p.steps[1]!.t, REST_END);
  assert.equal(p.steps[1]!.ri, p.steps[0]!.ri);
  assert.ok(REST_END >= 1.5 && REST_END <= 2);
  assert.ok(p.steps[2]!.t > REST_END && p.steps[2]!.ri === p.steps[0]!.ri + 1);
  const w = createWorm();
  for (let ts = 0; ts < REST_END; ts += 0.05) {
    wormAt(p, ts, w);
    assert.equal(w.mood, 'rest');
    assert.equal([w.head.x, w.head.y].join(), [p.steps[0]!.x, p.steps[0]!.y].join());
    assert.ok(w.sf < SF_MIN + 1e-9, 'bunched');
  }
  wormAt(p, 0.8, w); // the sigh: 1 -> 0.92 -> 1
  assert.ok(w.head.scale < 0.93);
  wormAt(p, 1.3, w);
  assert.equal(w.head.scale, 1);
  wormAt(p, REST_END + 0.5, w);
  assert.equal(w.mood, 'patrol');
});

test('wormAt: deterministic for (plan, t), continuous at 25 s, 40 s and the minute boundary, stamps pulse the head', () => {
  const p = plan(10, 41);
  const a = wormAt(p, 33.3);
  const w = createWorm();
  for (let ts = 0; ts < 59; ts += 0.7) wormAt(p, ts, w); // hints must not change results
  wormAt(p, 33.3, w);
  assert.deepEqual(JSON.parse(JSON.stringify({ ...a, i: 0, j: 0, k: 0 })), JSON.parse(JSON.stringify({ ...w, i: 0, j: 0, k: 0 })));
  const near = (t0: number, t1: number, pa: typeof p, pb: typeof p) => {
    const x = wormAt(pa, t0);
    const y = wormAt(pb, t1);
    assert.ok(Math.hypot(x.head.x - y.head.x, x.head.y - y.head.y) <= 1, 'head');
    for (let q = 0; q < NSEG; q++) assert.ok(Math.hypot(x.segs[q]!.x - y.segs[q]!.x, x.segs[q]!.y - y.segs[q]!.y) <= 1, `seg ${q}`);
  };
  near(PATROL_END - 0.01, PATROL_END + 0.01, p, p);
  near(39.99, 40.01, p, p);
  // the minute boundary: this minute's end is the next minute's start, the body included
  const nx = plan(10, 42);
  near(60, 0, p, nx);
  const end = wormAt(p, 60);
  const beg = wormAt(nx, 0);
  assert.equal(end.mood === 'paint' && beg.mood === 'rest', true);
  assert.equal(end.head.heading, beg.head.heading);
  for (let q = 0; q < NSEG; q++) assert.ok(Math.hypot(end.segs[q]!.x - beg.segs[q]!.x, end.segs[q]!.y - beg.segs[q]!.y) < 1e-6, `seg ${q} equal across :00`);
  // each painted tile makes the head swell to 1.22 at its arrival
  const s = p.stamps[Math.floor(p.stamps.length / 2)]!;
  assert.ok(Math.abs(wormAt(p, s).head.scale - 1.22) < 1e-9);
  assert.ok(wormAt(p, s - 0.1).head.scale < 1.001 || p.stamps.some((x) => Math.abs(x - (s - 0.1)) < 0.09));
  assert.equal(p.stamps.length, p.events.filter((e) => e.phase === 2).length);
  assert.ok(p.stamps[p.stamps.length - 1]! === 60 - 0.2);
});

test('wormAt: mood sequence rest > patrol(+look) > wipe > paint; the hour rollover rushes; a hold has three looks', () => {
  const seqOf = (h: number, m: number) => {
    const p = plan(h, m);
    const w = createWorm();
    const seq: string[] = [];
    for (let ts = 0; ts <= 60; ts += 1 / 30) {
      wormAt(p, ts, w);
      if (seq[seq.length - 1] !== w.mood) seq.push(w.mood);
    }
    return seq;
  };
  const normal = seqOf(10, 41);
  assert.equal(normal[0], 'rest');
  assert.ok(!normal.includes('rush'));
  assert.deepEqual(normal.filter((x) => x !== 'look' && x !== 'patrol'), ['rest', 'wipe', 'paint']);
  assert.equal(normal.filter((x) => x === 'look').length, 3);
  assert.ok(normal.indexOf('wipe') < normal.indexOf('paint'));
  for (const [h, m] of [[9, 59], [13, 59], [23, 59]] as Array<[number, number]>) assert.ok(seqOf(h, m).includes('rush'), `${h}:${m} rushes`);
  // in the rush the body is stretched and the eye looks ahead
  const p = plan(9, 59);
  const w = createWorm();
  let maxSf = 0;
  for (let ts = 0; ts <= 60; ts += 1 / 30) {
    wormAt(p, ts, w);
    maxSf = Math.max(maxSf, w.sf);
    if (w.mood === 'rush') {
      const dirs = [[0, -1], [1, 0], [0, 1], [-1, 0]][w.head.heading]!;
      assert.deepEqual([w.eye.dx, w.eye.dy], dirs);
    }
  }
  assert.ok(maxSf > 1.4);
  // a patrol hold: the eye leaves the heading and comes back
  const q = plan(10, 41);
  const hold = q.steps.findIndex((s, i) => i > 1 && s.look !== undefined);
  const t0 = q.steps[hold]!.t;
  assert.ok(Math.abs(q.steps[hold + 1]!.t - t0 - HOLD) < 1e-9);
  const eyes = new Set<string>();
  for (let ts = t0; ts <= t0 + HOLD; ts += 0.05) {
    wormAt(q, ts, w);
    assert.equal(w.mood, 'look');
    eyes.add(w.eye.dx + ',' + w.eye.dy);
  }
  assert.ok(eyes.size >= 2);
  wormAt(q, t0 + HOLD + 0.05, w);
  assert.equal(w.mood, 'patrol');
});

test('planMinute: patrol holds + a tile lift on a steady digit; tile ghosts for 0.6 s and returns', () => {
  const p = plan(10, 41);
  const lifts = p.events.filter((e) => e.phase === 4);
  const backs = p.events.filter((e) => e.phase === 5);
  assert.equal(lifts.length, 1);
  assert.equal(backs.length, 1);
  assert.ok(Math.abs(backs[0]!.t - lifts[0]!.t - 0.6) < 1e-9);
  assert.equal(lifts[0]!.tile, backs[0]!.tile);
  assert.ok(Math.floor(lifts[0]!.tile / 45) < 3, 'not the minute digit that changes');
});
