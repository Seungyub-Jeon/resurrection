/*
 * Tape-clock maths and layout for the `tape` clock face (pure, no DOM, no imports; ES5 style).
 *
 * Three bands (hours mod 24, minutes mod 60, seconds mod 60). Each is an endless tape of cells one cell wide
 * (cw px, EVEN so a cell has an integer centre). The fixed index line is the centre of the lens; cell value v is
 * CENTRED on the line exactly at the instant its value begins (v.0 of its band), so a change COMPLETES on the
 * boundary instead of starting there: the glide toward value v + 1 runs during the last `glideSec` seconds of
 * the cell's period and ends exactly at the boundary, where the new value stands centred. Outside that window
 * the band holds still. Seconds: glideSec = 1 (continuous, linear); minutes: 4 s; hours: 60 s.
 * Rendering keeps NC cells in a strip whose cell H is centred on the index line at frac = 0; the strip then
 * glides left by `frac * cw` (a CSS animation of one full cell over glideSec, phase from host time).
 */
export interface BandSpec {
  id: string;
  mod: number;
  /** length of the value's period in seconds */
  periodSec: number;
  /** length of the glide that ends on the boundary (<= periodSec) */
  glideSec: number;
}

export var BANDS: BandSpec[] = [
  { id: 'h', mod: 24, periodSec: 3600, glideSec: 60 },
  { id: 'm', mod: 60, periodSec: 60, glideSec: 4 },
  { id: 's', mod: 60, periodSec: 1, glideSec: 1 },
];

export interface BandPos {
  /** value of the cell centred on the index line while the band holds (0..mod-1) */
  base: number;
  /** how far (0 <= frac < 1) the tape has glided toward base + 1; 0 while holding */
  frac: number;
  /** true inside the glide window */
  gliding: boolean;
  /** seconds elapsed inside the glide window (0 when not gliding) */
  elapsed: number;
}

export function bandPos(band: BandSpec, h: number, m: number, s: number, ms: number): BandPos {
  var sec = s + ms / 1000;
  var inPeriod: number; // seconds since this band's value began
  var value: number;
  if (band.id === 's') {
    value = s;
    inPeriod = ms / 1000;
  } else if (band.id === 'm') {
    value = m;
    inPeriod = sec;
  } else {
    value = h;
    inPeriod = m * 60 + sec;
  }
  var start = band.periodSec - band.glideSec;
  var gliding = inPeriod >= start;
  var elapsed = gliding ? inPeriod - start : 0;
  var frac = gliding ? elapsed / band.glideSec : 0;
  if (frac >= 1) frac = 0.999999;
  return { base: ((value % band.mod) + band.mod) % band.mod, frac: frac, gliding: gliding, elapsed: elapsed };
}

/** Value written in strip cell j when the cell centred on the index is strip cell H. */
export function cellValue(base: number, j: number, H: number, mod: number): number {
  return (((base + j - H) % mod) + mod) % mod;
}

/** Negative animation-delay (seconds) that puts the one-cell glide (duration glideSec) at `frac` of the way. */
export function glideDelaySec(band: BandSpec, frac: number): number {
  return -frac * band.glideSec;
}

/** Horizontal offset (px, <= 0) of the strip relative to its rest position at a glide fraction. */
export function stripOffset(frac: number, cw: number): number {
  return -frac * cw;
}

/** The strip cell j (0..NC-1) centred on (nearest to) the index line at `frac`. */
export function cellUnderIndex(frac: number, H: number): number {
  return H + Math.floor(frac + 0.5);
}

export interface TapeLayout {
  cx: number;
  /** cell width, EVEN (integer cell centres) */
  cw: number;
  /** cells on each side of the centre cell that are fully visible */
  Hc: number;
  /** index of the cell that is centred on the line at frac = 0 */
  H: number;
  /** number of cells in a strip: indexes 0 .. NC - 1 */
  NC: number;
  /** x of the strip's left edge at rest; the strip is NC * cw wide and glides left by up to cw */
  stripLeft: number;
  /** visible tape zone [zoneL, zoneR]; the caps (label left, scale right) cover the rest */
  zoneL: number;
  zoneR: number;
  rule: number;
  bands: Array<{ top: number; h: number }>;
  lensLeft: number;
  lensW: number;
  cellFs: number;
  lensFs: number;
  chipFs: number;
}

/**
 * Layout from the cell box. By construction every element, at every glide phase, lies inside [0, w] x [0, h]:
 * the strip rests at stripLeft >= cw (so a full-cell glide keeps it >= 0) and ends at or before w; the two caps
 * hide the cell that has left the zone on the left and the one waiting on the right.
 */
export function tapeLayout(w: number, h: number): TapeLayout {
  w = Math.max(1, Math.floor(w));
  h = Math.max(1, Math.floor(h));
  var rule = 3;
  var usable = Math.max(3, h - 2 * rule);
  var hH = Math.floor(usable * 0.3);
  var sH = hH;
  var mH = usable - hH - sH;
  var tops = [0, hH + rule, hH + rule + mH + rule];
  var cx = Math.floor(w / 2);
  var minBand = Math.min(hH, mH, sH);
  // about 0.9 * the band height per cell, but whole cells on both sides of the centre (1..8 of them)
  var Hc = Math.max(1, Math.min(8, Math.round(cx / Math.max(8, minBand * 0.9) - 1.5)));
  var cw = Math.floor(cx / (Hc + 1.5));
  cw -= cw % 2;
  cw = Math.max(2, cw);
  var stripLeft = cx - cw / 2 - Hc * cw;
  var NC = 2 * Hc + 2;
  return {
    cx: cx,
    cw: cw,
    Hc: Hc,
    H: Hc,
    NC: NC,
    stripLeft: stripLeft,
    zoneL: stripLeft,
    zoneR: 2 * cx - stripLeft,
    rule: rule,
    bands: [
      { top: tops[0], h: hH },
      { top: tops[1], h: mH },
      { top: tops[2], h: sH },
    ],
    lensLeft: cx - cw / 2,
    lensW: cw,
    cellFs: Math.max(8, Math.min(Math.round(minBand * 0.3), Math.floor((cw * 0.6) / 1.25))),
    lensFs: Math.max(8, Math.min(Math.round(minBand * 0.62), Math.floor((cw * 0.86) / 1.25))),
    chipFs: Math.max(8, Math.min(Math.round(minBand * 0.3), Math.floor(stripLeft * 0.6))),
  };
}
