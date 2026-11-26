/*
 * Block digit geometry for the Ambient flip-clock cards (pure integer math, no DOM, no imports: the host
 * test suite loads this; ES5 style because it is also bundled for the tablet).
 *
 * A digit is a 3 x 5 lattice of cells that tile its box exactly:
 *   column widths [T, W-2T, T]    row heights [T, R1, T, R2, T]    (R1 + R2 = H - 3T)
 *   W = 0.56 H, T = 0.20 W
 * The 7 classic segments sit in the middle column (a, g, d) and the side columns (f, b upper; e, c lower);
 * the 6 T x T corner squares (TL TR ML MR BL BR) are lit when an adjacent segment is lit, so strokes are
 * continuous with square outer corners and no gaps. Unlit cells are not drawn. A lit digit is drawn as the
 * vertical runs of its lit cells per column (few rects, no seams: everything is whole pixels, untransformed).
 */
export interface Rect {
  l: number;
  t: number;
  w: number;
  h: number;
}

/** 0 a, 1 b, 2 c, 3 d, 4 e, 5 f, 6 g, 7 TL, 8 TR, 9 ML, 10 MR, 11 BL, 12 BR */
export var CELL_COUNT = 13;

/** The lattice as rows of cell indices (-1 = the empty inside of the digit). */
export var GRID: number[][] = [
  [7, 0, 8],
  [5, -1, 1],
  [9, 6, 10],
  [4, -1, 2],
  [11, 3, 12],
];

// classic masks, bit0 = a ... bit6 = g
var MASKS = [0x3f, 0x06, 0x5b, 0x4f, 0x66, 0x6d, 0x7d, 0x07, 0x7f, 0x6f];

function bit(m: number, k: number): boolean {
  return ((m >> k) & 1) === 1;
}

/** Which of the 13 cells are lit for a digit 0..9. */
export function litCells(digit: number): boolean[] {
  var m = MASKS[digit] || 0;
  var a = bit(m, 0);
  var b = bit(m, 1);
  var c = bit(m, 2);
  var d = bit(m, 3);
  var e = bit(m, 4);
  var f = bit(m, 5);
  var g = bit(m, 6);
  return [a, b, c, d, e, f, g, a || f, a || b, f || g || e, b || g || c, e || d, c || d];
}

export interface Lattice {
  W: number;
  H: number;
  T: number;
  cols: number[];
  colW: number[];
  rows: number[];
  rowH: number[];
  /** rectangle of each of the 13 cells, by cell index */
  cells: Rect[];
}

export function lattice(H: number): Lattice {
  var W = Math.round(0.56 * H);
  var T = Math.max(2, Math.round(0.2 * W));
  var R1 = Math.ceil((H - 3 * T) / 2);
  var R2 = H - 3 * T - R1;
  var cols = [0, T, W - T];
  var colW = [T, W - 2 * T, T];
  var rows = [0, T, T + R1, 2 * T + R1, 2 * T + R1 + R2];
  var rowH = [T, R1, T, R2, T];
  var cells: Rect[] = [];
  for (var i = 0; i < CELL_COUNT; i++) cells.push({ l: 0, t: 0, w: 0, h: 0 });
  for (var r = 0; r < 5; r++) {
    for (var c = 0; c < 3; c++) {
      var idx = GRID[r][c];
      if (idx >= 0) cells[idx] = { l: cols[c], t: rows[r], w: colW[c], h: rowH[r] };
    }
  }
  return { W: W, H: H, T: T, cols: cols, colW: colW, rows: rows, rowH: rowH, cells: cells };
}

/** Lit cells of one digit merged into vertical runs per column: the rects to draw (relative to the digit box). */
export function digitRects(lat: Lattice, digit: number): Rect[] {
  var lit = litCells(digit);
  var out: Rect[] = [];
  for (var c = 0; c < 3; c++) {
    var start = -1;
    for (var r = 0; r <= 5; r++) {
      var on = r < 5 && GRID[r][c] >= 0 && lit[GRID[r][c]];
      if (on && start < 0) start = r;
      if (!on && start >= 0) {
        var top = lat.rows[start];
        var bottom = lat.rows[r - 1] + lat.rowH[r - 1];
        out.push({ l: lat.cols[c], t: top, w: lat.colW[c], h: bottom - top });
        start = -1;
      }
    }
  }
  return out;
}

export interface Pair {
  /** rects for both digits, relative to the pair box */
  rects: Rect[];
  width: number;
  height: number;
}

/** Two digits "00".."99": H high each, gap 0.24 W between them. */
export function pairRects(H: number, value: string): Pair {
  var lat = lattice(H);
  var gap = Math.round(0.24 * lat.W);
  var rects: Rect[] = [];
  for (var i = 0; i < 2; i++) {
    var d = value.charCodeAt(i) - 48;
    var dr = digitRects(lat, d >= 0 && d <= 9 ? d : 0);
    var x = i * (lat.W + gap);
    for (var k = 0; k < dr.length; k++) rects.push({ l: dr[k].l + x, t: dr[k].t, w: dr[k].w, h: dr[k].h });
  }
  return { rects: rects, width: 2 * lat.W + gap, height: H };
}

export interface PairBox {
  H: number;
  W: number;
  T: number;
  gap: number;
  pairW: number;
  /** position of the pair box inside the card's inner box (integers) */
  left: number;
  top: number;
}

/**
 * Where the numeral pair goes, from the card's INNER box (cardW x cardH, whole pixels) alone: nothing is read
 * back from the DOM, so every engine gets the same numbers. The pair is at most 74 % of the width and 62 % of
 * the height, centred. cardH should be even so the seam crosses the middle row of the lattice exactly.
 */
export function pairBox(cardW: number, cardH: number): PairBox {
  var maxW = Math.floor(0.74 * cardW);
  var maxH = Math.floor(0.62 * cardH);
  var H = Math.min(maxH, Math.floor(maxW / (2 * 0.56 + 0.56 * 0.24)));
  H = Math.max(6, H - (H % 2)); // even
  var W = Math.round(0.56 * H);
  var T = Math.max(2, Math.round(0.2 * W));
  var gap = Math.round(0.24 * W);
  var pairW = 2 * W + gap;
  return { H: H, W: W, T: T, gap: gap, pairW: pairW, left: Math.floor((cardW - pairW) / 2), top: Math.floor((cardH - H) / 2) };
}
