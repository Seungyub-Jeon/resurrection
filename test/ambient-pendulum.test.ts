import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AMP_DEG, K_BASE, MAX_N, MIN_N, cssDelaySec, cycleFraction, legSec, pendulumAngle, pendulumLayout, periodSec } from '../src/client/surfaces/ambient/faces/pendulum-model.js';

test('pendulum wave: all angles equal (+A) at u = 0 and u = 60, mirrored at u = 30', () => {
  for (let k = 0; k < MAX_N; k++) {
    assert.ok(Math.abs(pendulumAngle(k, 0) - AMP_DEG) < 1e-9);
    assert.ok(Math.abs(pendulumAngle(k, 60) - AMP_DEG) < 1e-9, `k=${k}`);
    // (K + k) swings in 60 s: at 30 s that is (K + k) / 2 swings, i.e. a half-integer or integer number of cycles
    const c = (K_BASE + k) / 2;
    const want = Number.isInteger(c) ? AMP_DEG : -AMP_DEG * 0 + AMP_DEG * Math.cos(Math.PI * (K_BASE + k));
    assert.ok(Math.abs(pendulumAngle(k, 30) - want) < 1e-9);
    // symmetry about the half minute: angle(30 - d) == angle(30 + d)
    for (const d of [0.3, 4.1, 17.77]) assert.ok(Math.abs(pendulumAngle(k, 30 - d) - pendulumAngle(k, 30 + d)) < 1e-9);
  }
});

test('pendulum wave: period is 60 / (K + k), angle stays within +-A and is continuous', () => {
  for (let k = 0; k < MAX_N; k++) {
    assert.ok(Math.abs(periodSec(k) * (K_BASE + k) - 60) < 1e-9);
    assert.ok(Math.abs(legSec(k) * 2 - periodSec(k)) < 1e-12);
    let prev = pendulumAngle(k, 0);
    for (let i = 1; i <= 6000; i++) {
      const a = pendulumAngle(k, i / 100);
      assert.ok(Math.abs(a) <= AMP_DEG + 1e-9);
      assert.ok(Math.abs(a - prev) < 1.2, `jump ${k} ${i}`); // max slope ~ A 2 PI 38 / 60 deg/s * 0.01 s
      prev = a;
    }
  }
});

test('pendulum wave: CSS phase delay reproduces the angle of the half-sine ease (alternate legs)', () => {
  for (let k = 0; k < MAX_N; k++) {
    for (const u of [0, 0.4, 7.3, 29.99, 41.2, 59.9]) {
      const f = cycleFraction(k, u);
      assert.ok(f >= 0 && f < 1);
      const d = cssDelaySec(k, u);
      assert.ok(d <= 0 && d > -periodSec(k) - 1e-9);
      // elapsed = -d seconds into the period: first half is the +A -> -A leg, second half back
      const x = (-d) / legSec(k); // 0..2
      const leg = x < 1 ? x : 2 - x; // 0 at +A, 1 at -A
      const angle = AMP_DEG * Math.cos(Math.PI * leg);
      assert.ok(Math.abs(angle - pendulumAngle(k, u)) < 1e-6, `k=${k} u=${u}`);
    }
  }
});

test('pendulum layout: whole pixels, 9..15 rods, rods inside the box at full swing, no hang on tiny boxes', () => {
  for (const [w, h] of [[1004, 495], [748, 640], [355, 420], [630, 150], [1330, 780], [300, 300], [50, 50], [1, 1], [0, 0]] as Array<[number, number]>) {
    const l = pendulumLayout(w, h);
    assert.ok(l.n >= MIN_N && l.n <= MAX_N);
    assert.equal(l.xs.length, l.n);
    for (const v of [l.spacing, l.railLeft, l.railW, l.railY, l.rodLen, l.rodW, l.bob, l.timeTop, l.timeH, l.timeFs, ...l.xs]) assert.ok(Number.isInteger(v), `${w}x${h}`);
    if (w < 100 || h < 100) continue;
    const sin = Math.sin((AMP_DEG * Math.PI) / 180);
    for (const x of [l.xs[0]!, l.xs[l.n - 1]!]) {
      assert.ok(x - l.rodLen * sin - l.bob * 0.72 >= -1, `${w}x${h} left`);
      assert.ok(x + l.rodLen * sin + l.bob * 0.72 <= w + 1, `${w}x${h} right`);
    }
    assert.ok(l.railY + l.rodLen + Math.ceil(l.bob * 0.75) <= h + 1, `${w}x${h} bottom ${l.railY + l.rodLen}`);
    assert.ok(l.timeTop >= 0 && l.timeTop + l.timeH <= l.railY);
    if (w / l.n * 0.86 >= 36) assert.ok(l.spacing >= 36 || l.n === MIN_N);
  }
});

test('pendulum wave: exactly aligned at :00.0 (u = 0 and u = 60), mirrored at :30, the CSS phase starts every rod at +A', () => {
  for (let k = 0; k < MAX_N; k++) {
    assert.equal(cssDelaySec(k, 0), -0); // a restart on the boundary needs no phase offset
    assert.ok(Math.abs(pendulumAngle(k, 0) - pendulumAngle(0, 0)) < 1e-12);
    assert.ok(Math.abs(pendulumAngle(k, 60) - pendulumAngle(k, 0)) < 1e-9);
    assert.ok(cycleFraction(k, 60 - 1e-9) > 0.999 || cycleFraction(k, 60 - 1e-9) < 1e-6); // wraps back to the start
    // at :30 each rod is at an extreme (+A for an even number of half-swings, -A for odd): the pattern is a mirror image
    assert.ok(Math.abs(Math.abs(pendulumAngle(k, 30)) - AMP_DEG) < 1e-9);
    assert.ok(Math.abs(pendulumAngle(k, 30) - (k % 2 === 0 ? AMP_DEG : -AMP_DEG)) < 1e-9); // K_BASE = 24 is even
  }
});
