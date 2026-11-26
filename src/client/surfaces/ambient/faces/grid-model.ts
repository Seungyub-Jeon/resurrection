/*
 * Lattice maths and layout for the `grid` clock face (pure, no DOM, no imports; ES5 style).
 * 60 cells = the 60 seconds of the current minute, 10 columns x 6 rows in reading order: second s fills cell s
 * (row = floor(s / 10), col = s % 10). Cells < s are filled, cell s is the newest. The minute strip has 60 tiny
 * cells: minutes 0..m-1 are filled, m is the current one.
 */
export var COLS = 10;
export var ROWS = 6;
export var CELLS = 60;

export interface CellPos {
  index: number;
  row: number;
  col: number;
}

export function cellOfSecond(s: number): CellPos {
  var i = Math.max(0, Math.min(CELLS - 1, Math.floor(s)));
  return { index: i, row: Math.floor(i / COLS), col: i % COLS };
}

/** Cells that are lit (filled, newest included) at second s: s + 1. */
export function litCount(s: number): number {
  return Math.max(0, Math.min(CELLS, Math.floor(s) + 1));
}

/** True when the cell finishing at second s completes a row (the row pulses): s = 9, 19, ... 59. */
export function rowCompletedAt(s: number): number {
  var i = Math.floor(s);
  return i % COLS === COLS - 1 ? Math.floor(i / COLS) : -1;
}

/**
 * The sweep that clears the lattice: transition-delay in ms of cell i, in reading order, cell 0 at once and cell
 * 59 at `spanMs`. The sweep is started by the tick at :59 and sized so the last cell is gone AT :00.0.
 */
export function wipeDelayMs(i: number, spanMs: number): number {
  if (i <= 0) return 0;
  return Math.round((Math.min(i, CELLS - 1) * Math.max(0, spanMs)) / (CELLS - 1));
}

/**
 * Span (ms) of the sweep for a tick that lands `msIntoSecond` after the start of second :59: the last cell's fade
 * (fadeMs) must finish `slackMs` before the boundary; never longer than maxMs, never negative.
 */
export function wipeSpanMs(msIntoSecond: number, fadeMs: number, slackMs: number, maxMs: number): number {
  return Math.max(0, Math.min(maxMs, 1000 - msIntoSecond - fadeMs - slackMs));
}
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface GridLayout {
  stacked: boolean;
  /** HH and MM cells */
  hh: Rect;
  mm: Rect;
  /** the lattice backing (draws the rules) and its cell size / gap */
  grid: Rect;
  cell: number;
  gap: number;
  strip: Rect;
  stripCell: number;
  numFs: number;
  labelFs: number;
}

/**
 * Landscape (wide box): HH over MM on the left, lattice + minute strip on the right.
 * Stacked (narrow or tall box): HH | MM on top, lattice + strip below.
 */
export function gridLayout(w: number, h: number): GridLayout {
  w = Math.max(1, Math.floor(w));
  h = Math.max(1, Math.floor(h));
  var gap = 3;
  var m = Math.max(4, Math.round(Math.min(w, h) * 0.03));
  var stripH = Math.max(6, Math.round(h * 0.03));
  var stacked = w / h < 1.5;
  var hintRoom = h >= 300 ? 24 : 0; // the host's long-press hint sits along the bottom edge of the cell
  var hh: Rect, mm: Rect, grid: Rect, strip: Rect, cell: number, lw: number, lh: number;
  var tw = stacked ? w - 2 * m : Math.round(w * 0.36);
  var th: number;
  if (stacked) {
    th = Math.round(h * 0.34);
    var cellW = Math.floor((tw - gap) / 2);
    hh = { x: m, y: m, w: cellW, h: th };
    mm = { x: m + cellW + gap, y: m, w: tw - cellW - gap, h: th };
    var availW = w - 2 * m;
    var availH = h - 2 * m - th - m - stripH - m - hintRoom;
    cell = Math.max(2, Math.min(Math.floor((availW - (COLS + 1) * gap) / COLS), Math.floor((availH - (ROWS + 1) * gap) / ROWS)));
    lw = COLS * cell + (COLS + 1) * gap;
    lh = ROWS * cell + (ROWS + 1) * gap;
    var gy = m + th + m;
    var gx = Math.floor((w - lw) / 2);
    grid = { x: gx, y: gy, w: lw, h: lh };
    strip = { x: gx, y: gy + lh + m, w: lw, h: stripH };
  } else {
    th = Math.floor((h - 2 * m - gap) / 2);
    hh = { x: m, y: m, w: tw, h: th };
    mm = { x: m, y: m + th + gap, w: tw, h: h - 2 * m - th - gap };
    var rx = m + tw + m;
    var aW = w - rx - m;
    var aH = h - 2 * m - m - stripH;
    cell = Math.max(2, Math.min(Math.floor((aW - (COLS + 1) * gap) / COLS), Math.floor((aH - (ROWS + 1) * gap) / ROWS)));
    lw = COLS * cell + (COLS + 1) * gap;
    lh = ROWS * cell + (ROWS + 1) * gap;
    var totalH = lh + m + stripH;
    var oy = Math.max(0, Math.floor((h - totalH) / 2));
    var ox = rx + Math.max(0, Math.floor((aW - lw) / 2));
    grid = { x: ox, y: oy, w: lw, h: lh };
    strip = { x: ox, y: oy + lh + m, w: lw, h: stripH };
  }
  var stripCell = Math.max(1, Math.floor((strip.w - 61 * 1) / 60));
  var numFs = Math.max(10, Math.min(Math.round(Math.min(hh.h, mm.h) * 0.8), Math.floor((hh.w * 0.9) / 1.3)));
  return {
    stacked: stacked,
    hh: hh,
    mm: mm,
    grid: grid,
    cell: cell,
    gap: gap,
    strip: strip,
    stripCell: stripCell,
    numFs: numFs,
    labelFs: Math.max(10, Math.round(numFs * 0.16)),
  };
}
