/*
 * Pendulum-wave maths and layout for the `pendulum` clock face (pure integer/float math, no DOM, no imports:
 * the host test suite loads this; ES5 style because it is also bundled for the tablet).
 *
 * Pendulum k (0-based) completes (K + k) full oscillations in exactly 60 s, so
 *   angle_k(u) = A * cos(2 PI (K + k) u / 60)      u = seconds since the minute began (fraction included)
 * All pendulums start aligned (+A) at u = 0, drift into travelling waves, are mirror-symmetric at u = 30 and
 * realign exactly at u = 60: the realignment IS the minute tick. The phase is a pure function of host time.
 */
export var K_BASE = 24;
export var AMP_DEG = 20;
export var MAX_N = 15;
export var MIN_N = 9;

export interface PendulumLayout {
  n: number;
  spacing: number;
  railLeft: number;
  railW: number;
  railY: number;
  railH: number;
  /** pivot = centre of the rail; rod hangs from here */
  rodTop: number;
  rodLen: number;
  rodW: number;
  bob: number;
  /** x of each pendulum's axis (integer) */
  xs: number[];
  timeTop: number;
  timeH: number;
  timeFs: number;
  /** estimated width of "12:42" in the heavy face, used to park the small AM/PM label */
  timeW: number;
  ampmFs: number;
}

/** Seconds since the start of the minute, fraction included (0 <= u < 60). */
export function minuteSeconds(s: number, ms: number): number {
  return s + ms / 1000;
}

/** Swings per minute of pendulum k. */
export function swings(k: number, base?: number): number {
  return (base === undefined ? K_BASE : base) + k;
}

/** Period in seconds of pendulum k (60 / (K + k)). */
export function periodSec(k: number, base?: number): number {
  return 60 / swings(k, base);
}

/** Angle in degrees (+ = leaning right) of pendulum k, u seconds into the minute. */
export function pendulumAngle(k: number, u: number, amp?: number, base?: number): number {
  var a = amp === undefined ? AMP_DEG : amp;
  return a * Math.cos((2 * Math.PI * swings(k, base) * u) / 60);
}

/** Fractional position (0..1) inside the full oscillation of pendulum k at u: 0 = at +A, 0.5 = at -A. */
export function cycleFraction(k: number, u: number, base?: number): number {
  var c = (swings(k, base) * u) / 60;
  return c - Math.floor(c);
}

/**
 * The negative animation-delay (seconds) that puts a CSS `alternate` animation (half period per leg, +A -> -A)
 * at the right phase u seconds into the minute: elapsed time inside the full period is fraction * period.
 */
export function cssDelaySec(k: number, u: number, base?: number): number {
  return -cycleFraction(k, u, base) * periodSec(k, base);
}

/** Duration of one CSS leg (+A -> -A) of pendulum k, seconds. */
export function legSec(k: number, base?: number): number {
  return periodSec(k, base) / 2;
}

function clampInt(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

/**
 * Layout from the cell box: time readout on top, rail across ~86 % of the width, rods ~50 % of the height
 * (shortened where the swing of the outermost pendulum would otherwise leave the box). Everything integer.
 */
export function pendulumLayout(w: number, h: number): PendulumLayout {
  w = Math.max(1, Math.floor(w));
  h = Math.max(1, Math.floor(h));
  var railTarget = Math.round(w * 0.86);
  var n = MAX_N;
  var spacing = Math.floor(railTarget / n);
  for (var guard = 0; guard < MAX_N - MIN_N && n > MIN_N && spacing < 36; guard++) {
    n--;
    spacing = Math.floor(railTarget / n);
  }
  spacing = Math.max(2, spacing);
  var railW = spacing * n;
  var railLeft = Math.max(0, Math.floor((w - railW) / 2));
  var bob = Math.max(6, Math.round(spacing * 0.6));
  var rodW = Math.max(2, Math.round(spacing / 20));
  var railH = Math.max(3, Math.round(h / 130));
  var pad = Math.max(2, Math.round(h * 0.03));
  var bobExt = Math.ceil(bob * 0.75); // below the rod end (half a rotated square)

  // the outermost pendulum at full swing must stay inside the box
  var sinA = Math.sin((AMP_DEG * Math.PI) / 180);
  var edge = railLeft + spacing / 2 - 1 - bob * 0.72;
  var latCap = Math.floor(Math.max(8, edge) / sinA);
  var wantRod = Math.round(h * 0.5);
  // keep at least ~28 % of the height for the readout
  var vertCap = Math.max(8, h - 2 * pad - railH - bobExt - Math.round(h * 0.28));
  var rodLen = Math.max(8, Math.min(wantRod, latCap, vertCap));

  var pendH = railH + rodLen + bobExt;
  var gap = Math.max(2, Math.round(h * 0.03));
  var timeH = clampInt(h * 0.34, 8, Math.max(8, h - 2 * pad - gap - pendH));
  var groupH = timeH + gap + pendH;
  var top0 = Math.max(0, Math.floor((h - groupH) / 2));
  var timeFs = Math.max(8, Math.min(Math.round(timeH * 0.9), Math.floor((w * 0.62) / 2.8)));
  var railY = top0 + timeH + gap;
  var xs: number[] = [];
  for (var k = 0; k < n; k++) xs.push(railLeft + spacing * k + Math.floor(spacing / 2));
  return {
    n: n,
    spacing: spacing,
    railLeft: railLeft,
    railW: railW,
    railY: railY,
    railH: railH,
    rodTop: railY + Math.floor(railH / 2),
    rodLen: rodLen,
    rodW: rodW,
    bob: bob,
    xs: xs,
    timeTop: top0,
    timeH: timeH,
    timeFs: timeFs,
    timeW: Math.round(timeFs * 2.8),
    ampmFs: Math.max(10, Math.round(timeFs * 0.26)),
  };
}
