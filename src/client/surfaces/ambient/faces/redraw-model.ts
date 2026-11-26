/*
 * Pure model for the `redraw` face (no DOM): glyph bitmaps, the tile lattice layout and planMinute(), the brush's
 * route for one minute.
 *
 * Every digit is 5 columns x 9 rows of square tiles with strokes one tile thick. A tile is EMPTY, GHOST (the faint
 * old numeral) or INK. The new numeral is COMPLETE exactly at the boundary. Timeline of minute K (seconds):
 *    0 .. 25      the current time is fully inked; the brush patrols the frame round the numerals
 *   25 .. <=40    the brush wipes the digits that change at K+1 down to a ghost (INK -> GHOST, still readable)
 *   ..  .. 60     it paints the NEW digits over the ghosts, following the strokes (new tiles -> INK); the last tile
 *                 lands at 59.8 + a 0.2 s fade = exactly :00, and the leftover old-only ghosts clear together then
 * Each plan starts where the previous minute's plan ends (the last painted tile), so the brush never jumps. The
 * whole state is a pure function of the second: nothing needs catching up.
 */
// digitsOf lives with pad2 in core/text (shared with the other faces); re-exported for this face and its test.
export { digitsOf } from '../../../core/text.js';

export var GLYPHS: string[][] = [
  ['#####', '#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '#####'],
  ['.##..', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..', '#####'],
  ['#####', '....#', '....#', '....#', '#####', '#....', '#....', '#....', '#####'],
  ['#####', '....#', '....#', '....#', '#####', '....#', '....#', '....#', '#####'],
  ['#...#', '#...#', '#...#', '#...#', '#####', '....#', '....#', '....#', '....#'],
  ['#####', '#....', '#....', '#....', '#####', '....#', '....#', '....#', '#####'],
  ['#####', '#....', '#....', '#....', '#####', '#...#', '#...#', '#...#', '#####'],
  ['#####', '....#', '....#', '....#', '....#', '....#', '....#', '....#', '....#'],
  ['#####', '#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#', '#####'],
  ['#####', '#...#', '#...#', '#...#', '#####', '....#', '....#', '....#', '#####'],
];

export var GW = 5;
export var GH = 9;
export var EMPTY = 0;
export var GHOST = 1;
export var INK = 2;

export interface Cell {
  x: number;
  y: number;
}

export interface RDLayout {
  stacked: boolean;
  /** lattice origin of each digit (cell coordinates) */
  origin: Cell[];
  colon: Cell[];
  /** the patrol ring: inclusive cell bounds */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** pixels */
  pitch: number;
  tile: number;
  left: number;
  top: number;
  width: number;
  height: number;
  trackY: number;
  trackH: number;
}

export function glyphCells(d: number): Array<[number, number]> {
  var out: Array<[number, number]> = [];
  var g = GLYPHS[d];
  for (var r = 0; r < GH; r++) for (var c = 0; c < GW; c++) if (g[r].charAt(c) === '#') out.push([r, c]);
  return out;
}

export function hasTile(d: number, r: number, c: number): boolean {
  return GLYPHS[d][r].charAt(c) === '#';
}

/** Hour/minute `by` minutes later (24 h, wraps). */
export function shiftMinute(h: number, m: number, by: number): [number, number] {
  var total = (((h * 60 + m + by) % 1440) + 1440) % 1440;
  return [Math.floor(total / 60), total % 60];
}

export function redrawLayout(W: number, H: number): RDLayout {
  // landscape: ring x -1..25, y -1..9 ; stacked (HH above MM): ring x -1..11, y -1..21
  var pl = Math.min(Math.floor((W * 0.94) / 27), Math.floor((H * 0.92) / 12.8));
  var ps = Math.min(Math.floor((W * 0.94) / 13), Math.floor((H * 0.92) / 24.8));
  var stacked = pl < 10 && ps > pl;
  var pitch = Math.max(2, stacked ? ps : pl);
  var gap = Math.max(1, Math.round(pitch * 0.09));
  var cols = stacked ? 13 : 27;
  var rows = stacked ? 23 : 11;
  var trackGap = Math.round(pitch * 1.1);
  var width = cols * pitch;
  var height = rows * pitch + trackGap + Math.round(pitch * 0.5);
  return {
    stacked: stacked,
    origin: stacked ? [{ x: 0, y: 0 }, { x: 6, y: 0 }, { x: 0, y: 12 }, { x: 6, y: 12 }] : [{ x: 0, y: 0 }, { x: 6, y: 0 }, { x: 14, y: 0 }, { x: 20, y: 0 }],
    colon: stacked ? [] : [{ x: 12, y: 2 }, { x: 12, y: 6 }],
    x0: -1,
    y0: -1,
    x1: stacked ? 11 : 25,
    y1: stacked ? 21 : 9,
    pitch: pitch,
    tile: Math.max(1, pitch - gap),
    left: Math.max(0, Math.floor((W - width) / 2)),
    top: Math.max(0, Math.floor((H - height) / 2)),
    width: width,
    height: height,
    trackY: rows * pitch + trackGap,
    trackH: Math.max(2, Math.round(pitch * 0.12)),
  };
}

// ------------------------------------------------------------------------------------------------ routes

export interface Step {
  /** arrival time in seconds within the minute (steps[0].t = 0 is the start position) */
  t: number;
  x: number;
  y: number;
  /** 0 patrol, 1 wipe, 2 paint */
  phase: number;
  /** index into Plan.route of the cell the worm's head is on (two steps with the same ri = a hold) */
  ri: number;
  /** on the first step of a patrol hold: -1 look left first, -2 look right first, 0..3 look at a tile (up/right/down/left) */
  look?: number;
}

export interface TileEvent {
  t: number;
  /** digit*45 + row*5 + col */
  tile: number;
  to: number;
  /** 1 wipe, 2 paint, 3 clear of leftover ghosts, 4 lift a tile (patrol), 5 put it back */
  phase: number;
}

export interface Plan {
  steps: Step[];
  events: TileEvent[];
  /** end of the paint phase, in seconds */
  paintEnd: number;
  /** the head's path as lattice cells: PRE cells of the previous minute's end, then every cell this minute moves to */
  route: Cell[];
  /** arrival times of the painted tiles (the head "stamps" at each) */
  stamps: number[];
}

export function tileIndex(d: number, r: number, c: number): number {
  return d * 45 + r * 5 + c;
}

/** Manhattan route from a to b (horizontal first), exclusive of a, inclusive of b. Hard-capped. */
function travel(a: Cell, b: Cell): Cell[] {
  var out: Cell[] = [];
  var x = a.x;
  var y = a.y;
  for (var i = 0; i < 200 && x !== b.x; i++) {
    x += b.x > x ? 1 : -1;
    out.push({ x: x, y: y });
  }
  for (var j = 0; j < 200 && y !== b.y; j++) {
    y += b.y > y ? 1 : -1;
    out.push({ x: x, y: y });
  }
  return out;
}

interface Visit {
  x: number;
  y: number;
  d: number; // digit, or -1 when travelling
  r: number; // local row/col of the tile acted on at this visit, or -1
  c: number;
  move: boolean; // false: the brush is already standing here
}

/**
 * A continuous walk over a set of local cells ("follow the stroke"): depth-first, preferring to keep going straight,
 * then a clockwise turn, then counter-clockwise; backtracking steps are real moves along already visited tiles.
 * Trailing backtracks are cut. Components that are not adjacent are joined by a Manhattan route. The visit that
 * first reaches a cell carries (r,c); travelling and backtracking visits carry r = -1.
 */
function strokeWalk(d: number, cells: Array<[number, number]>, ox: number, oy: number, from: Cell | null): Visit[] {
  var key = function (r: number, c: number): number {
    return r * 16 + c;
  };
  var inSet: { [k: number]: boolean } = {};
  var seen: { [k: number]: boolean } = {};
  for (var i = 0; i < cells.length; i++) inSet[key(cells[i][0], cells[i][1])] = true;
  var walk: Visit[] = [];
  var guard = 0;
  var dfs = function (r: number, c: number, dx: number, dy: number): void {
    guard++;
    if (guard > 400) return;
    seen[key(r, c)] = true;
    walk.push({ x: ox + c, y: oy + r, d: d, r: r, c: c, move: true });
    var dirs: Array<[number, number]> = dx === 0 && dy === 0 ? [[1, 0], [0, 1], [-1, 0], [0, -1]] : [[dx, dy], [-dy, dx], [dy, -dx], [-dx, -dy]];
    for (var k = 0; k < 4; k++) {
      var nr = r + dirs[k][1];
      var nc = c + dirs[k][0];
      if (inSet[key(nr, nc)] && !seen[key(nr, nc)]) {
        dfs(nr, nc, dirs[k][0], dirs[k][1]);
        walk.push({ x: ox + c, y: oy + r, d: d, r: -1, c: -1, move: true });
      }
    }
  };
  var out: Visit[] = [];
  var last: Cell | null = from;
  for (var s = 0; s < cells.length; s++) {
    if (seen[key(cells[s][0], cells[s][1])]) continue;
    walk = [];
    dfs(cells[s][0], cells[s][1], 0, 0);
    var cut = walk.length;
    for (var g = 0; g < 400 && cut > 0 && walk[cut - 1].r < 0; g++) cut--;
    walk = walk.slice(0, cut);
    if (walk.length === 0) continue;
    if (last) {
      var tr = travel(last, { x: walk[0].x, y: walk[0].y });
      for (var q = 0; q < tr.length - 1; q++) out.push({ x: tr[q].x, y: tr[q].y, d: -1, r: -1, c: -1, move: true });
      walk[0].move = tr.length > 0;
    } else {
      walk[0].move = false;
    }
    for (var w = 0; w < walk.length; w++) out.push(walk[w]);
    last = { x: out[out.length - 1].x, y: out[out.length - 1].y };
  }
  return out;
}

function ringCells(l: RDLayout): Cell[] {
  var out: Cell[] = [];
  var x: number;
  var y: number;
  for (x = l.x0; x <= l.x1; x++) out.push({ x: x, y: l.y0 });
  for (y = l.y0 + 1; y <= l.y1; y++) out.push({ x: l.x1, y: y });
  for (x = l.x1 - 1; x >= l.x0; x--) out.push({ x: x, y: l.y1 });
  for (y = l.y1 - 1; y > l.y0; y--) out.push({ x: l.x0, y: y });
  return out; // clockwise
}

function nearestRing(ring: Cell[], p: Cell): number {
  var best = 0;
  var bd = 1e9;
  for (var i = 0; i < ring.length; i++) {
    var d = Math.abs(ring[i].x - p.x) + Math.abs(ring[i].y - p.y);
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return best;
}

/** Digits (indexes) that differ between two digit arrays. */
export function changedDigits(a: number[], b: number[]): number[] {
  var out: number[] = [];
  for (var i = 0; i < 4; i++) if (a[i] !== b[i]) out.push(i);
  return out;
}

/** The wipe that closes minute `from` (INK -> GHOST over the digits that differ in `to`). */
function wipeRoute(from: number[], to: number[], l: RDLayout): Visit[] {
  var out: Visit[] = [];
  var ch = changedDigits(from, to);
  var last: Cell | null = null;
  for (var i = 0; i < ch.length; i++) {
    var d = ch[i];
    var seg = strokeWalk(d, glyphCells(from[d]), l.origin[d].x, l.origin[d].y, last);
    for (var k = 0; k < seg.length; k++) out.push(seg[k]);
    if (out.length > 0) last = { x: out[out.length - 1].x, y: out[out.length - 1].y };
  }
  return out;
}

function lastOf(v: Visit[], fallback: Cell): Cell {
  return v.length > 0 ? { x: v[v.length - 1].x, y: v[v.length - 1].y } : fallback;
}

/** The brush's position at the very end of minute `from` (= the start of minute `to`): the last tile painted. */
export function startCell(from: number[], to: number[], l: RDLayout): Cell {
  var wEnd = lastOf(wipeRoute(from, to, l), { x: l.origin[3].x, y: l.origin[3].y });
  return lastOf(paintRoute(from, to, l, wEnd), wEnd);
}

function paintRoute(from: number[], to: number[], l: RDLayout, start: Cell): Visit[] {
  var out: Visit[] = [];
  var ch = changedDigits(from, to);
  var last: Cell = start;
  for (var i = 0; i < ch.length; i++) {
    var d = ch[i];
    var cells = glyphCells(to[d]); // only the tiles of the NEW numeral are painted; leftover ghosts clear at :00
    cells.sort(function (p, q) {
      return p[0] - q[0] || p[1] - q[1];
    });
    var seg = strokeWalk(d, cells, l.origin[d].x, l.origin[d].y, last);
    for (var s = 0; s < seg.length; s++) out.push(seg[s]);
    last = lastOf(out, last);
  }
  return out;
}

/** Tile states at any second before the wipe: every digit of `cur` fully inked. */
export function initialStates(cur: number[]): number[] {
  var st: number[] = [];
  for (var d = 0; d < 4; d++) for (var r = 0; r < GH; r++) for (var c = 0; c < GW; c++) st.push(hasTile(cur[d], r, c) ? INK : EMPTY);
  return st;
}

/** Phase boundaries (seconds). */
export var PATROL_END = 25;
export var FADE = 0.2;
/** the worm rests after the last tile of the previous minute: this much of the patrol budget */
export var REST_END = 1.8;
/** one look-around / tile-lift stop */
export var HOLD = 1.2;
/** the last painted tile is reached here; its fade ends exactly at :00 */
export var PAINT_LAND = 60 - FADE;
/** cells of the previous minute's path kept in front of t = 0 so the body has somewhere to lie at rest */
export var PRE = 8;

/** The cells the head moves to during minute `from` (wipe, then paint), in order; the last one is startCell(from, to). */
function moveCells(from: number[], to: number[], l: RDLayout): Cell[] {
  var W = wipeRoute(from, to, l);
  var wEnd = lastOf(W, { x: l.origin[3].x, y: l.origin[3].y });
  var N = paintRoute(from, to, l, wEnd);
  var out: Cell[] = [];
  var i: number;
  for (i = 0; i < W.length; i++) if (W[i].move) out.push({ x: W[i].x, y: W[i].y });
  for (i = 0; i < N.length; i++) if (N[i].move) out.push({ x: N[i].x, y: N[i].y });
  return out;
}

var DX = [0, 1, 0, -1];
var DY = [-1, 0, 1, 0];

/** Could one tile of digit `d`'s numeral be lifted (to a ghost) without the numeral reading as another digit? */
function liftSafe(d: number, r: number, c: number): boolean {
  if (!hasTile(d, r, c)) return false;
  for (var o = 0; o < 10; o++) {
    if (o === d) continue;
    var diff = 0;
    for (var rr = 0; rr < GH; rr++) {
      for (var cc = 0; cc < GW; cc++) {
        var mine = hasTile(d, rr, cc) && !(rr === r && cc === c);
        if (mine !== hasTile(o, rr, cc)) diff++;
      }
    }
    if (diff < 3) return false;
  }
  return true;
}

/** A tile next to the cell that belongs to a digit which does not change this minute and can be lifted safely. */
function liftNear(cell: Cell, cur: number[], next: number[], l: RDLayout): { dir: number; tile: number } | null {
  for (var dir = 0; dir < 4; dir++) {
    var x = cell.x + DX[dir];
    var y = cell.y + DY[dir];
    for (var d = 0; d < 4; d++) {
      if (cur[d] !== next[d]) continue;
      var c = x - l.origin[d].x;
      var r = y - l.origin[d].y;
      if (r >= 0 && r < GH && c >= 0 && c < GW && liftSafe(cur[d], r, c)) return { dir: dir, tile: tileIndex(d, r, c) };
    }
  }
  return null;
}

/**
 * The worm's whole minute. prev/cur/next are the digit arrays of the minutes K-1, K, K+1.
 * steps[0] is the start (t=0); the head then rests until REST_END, patrols with an inch-worm rhythm (and 2-3 holds) to
 * PATROL_END, wipes (a short dwell on each tile when the budget allows) and paints so that the last tile is reached at
 * PAINT_LAND (its fade ends at :00); the last step is a hold at t=60. Consecutive steps are at most one cell apart (equal
 * cells = a hold). Phases: 0 patrol, 1 wipe, 2 paint.
 */
export function planMinute(prev: number[], cur: number[], next: number[], l: RDLayout): Plan {
  var start = startCell(prev, cur, l);
  var tail = moveCells(prev, cur, l);
  tail = tail.slice(Math.max(0, tail.length - (PRE + 1)));
  if (tail.length === 0 || tail[tail.length - 1].x !== start.x || tail[tail.length - 1].y !== start.y) tail = [{ x: start.x, y: start.y }];
  while (tail.length < PRE + 1) tail.unshift({ x: tail[0].x, y: tail[0].y });
  var route: Cell[] = tail;
  var steps: Step[] = [{ t: 0, x: start.x, y: start.y, phase: 0, ri: PRE }];
  var events: TileEvent[] = [];
  var stamps: number[] = [];
  var i: number;

  var W = wipeRoute(cur, next, l);
  var cW: Cell = { x: W[0].x, y: W[0].y };
  var wEnd = lastOf(W, cW);
  var N = paintRoute(cur, next, l, wEnd);

  // patrol: to the ring, clockwise round it until the ring cell nearest the wipe start (at least a quarter lap), then in
  var ring = ringCells(l);
  var n = ring.length;
  var i0 = nearestRing(ring, start);
  var i1 = nearestRing(ring, cW);
  var lap = (i1 - i0 + n) % n;
  if (lap < n / 4) lap += n;
  var B: Cell[] = travel(start, ring[i0]);
  for (i = 1; i <= lap; i++) B.push(ring[(i0 + i) % n]);
  B = B.concat(travel(ring[i1], cW));
  var m = B.length;

  // holds: look around (and once tidy a tile of a digit that is not about to change)
  var nh = m >= 30 ? 3 : 2;
  var fr = nh === 3 ? [0.2, 0.5, 0.8] : [0.35, 0.7];
  var holdAt: number[] = [];
  var holdLook: number[] = [];
  var holdTile: number[] = [];
  for (var h = 0; h < nh; h++) {
    var p = Math.max(2, Math.min(m - 2, Math.round(fr[h] * m)));
    var look = h % 2 === 0 ? -1 : -2;
    var tile = -1;
    if (h === Math.floor(nh / 2)) {
      for (var o = 0; o <= 8 && tile < 0; o++) {
        for (var sg = 0; sg < 2 && tile < 0; sg++) {
          var q = p + (sg === 0 ? o : -o);
          if (q < 2 || q > m - 2) continue;
          var lf = liftNear(B[q - 1], cur, next, l);
          if (lf) {
            p = q;
            look = lf.dir;
            tile = lf.tile;
          }
        }
      }
    }
    holdAt.push(p);
    holdLook.push(look);
    holdTile.push(tile);
  }
  var tt = REST_END;
  steps.push({ t: tt, x: start.x, y: start.y, phase: 0, ri: PRE });
  // inch-worm: the pace swells and ebbs every few cells
  var wts: number[] = [];
  var wsum = 0;
  for (i = 1; i <= m; i++) {
    var wgt = 1 / (1 + 0.5 * Math.sin((2 * Math.PI * (i - 0.5)) / 6));
    wts.push(wgt);
    wsum += wgt;
  }
  var scale = (PATROL_END - REST_END - nh * HOLD) / wsum;
  var hi = 0;
  for (i = 1; i <= m; i++) {
    tt += wts[i - 1] * scale;
    route.push({ x: B[i - 1].x, y: B[i - 1].y });
    var ri = route.length - 1;
    var st: Step = { t: tt, x: B[i - 1].x, y: B[i - 1].y, phase: 0, ri: ri };
    steps.push(st);
    if (hi < nh && holdAt[hi] === i) {
      st.look = holdLook[hi];
      if (holdTile[hi] >= 0) {
        events.push({ t: tt + 0.35, tile: holdTile[hi], to: GHOST, phase: 4 });
        events.push({ t: tt + 0.95, tile: holdTile[hi], to: INK, phase: 5 });
      }
      tt += HOLD;
      steps.push({ t: tt, x: B[i - 1].x, y: B[i - 1].y, phase: 0, ri: ri });
      hi++;
    }
  }
  steps[steps.length - 1].t = PATROL_END;

  // wipe: PATROL_END .. <= 40; the head dwells on a tile and the tile fades as it leaves
  var nW = 0;
  for (i = 0; i < W.length; i++) if (W[i].move) nW++;
  var dtW = Math.min(0.8, (40 - PATROL_END) / Math.max(1, nW));
  var dwell = dtW >= 0.36 ? Math.min(0.2, 0.4 * dtW) : 0;
  var k = 0;
  for (i = 0; i < W.length; i++) {
    var w = W[i];
    if (w.move) {
      k++;
      route.push({ x: w.x, y: w.y });
      var rw = route.length - 1;
      if (w.r >= 0 && dwell > 0) steps.push({ t: PATROL_END + k * dtW - dwell, x: w.x, y: w.y, phase: 1, ri: rw });
      steps.push({ t: PATROL_END + k * dtW, x: w.x, y: w.y, phase: 1, ri: rw });
    }
    if (w.r >= 0) events.push({ t: PATROL_END + k * dtW, tile: tileIndex(w.d, w.r, w.c), to: GHOST, phase: 1 });
  }
  var wipeEnd = PATROL_END + nW * dtW;

  // paint: wipeEnd .. PAINT_LAND, the head arrives on a tile and stamps it (the tile fades in over FADE: the last one ends at :00)
  var nN = 0;
  for (i = 0; i < N.length; i++) if (N[i].move) nN++;
  var dtN = (PAINT_LAND - wipeEnd) / Math.max(1, nN);
  k = 0;
  for (i = 0; i < N.length; i++) {
    var v = N[i];
    if (v.move) {
      k++;
      route.push({ x: v.x, y: v.y });
      steps.push({ t: wipeEnd + k * dtN, x: v.x, y: v.y, phase: 2, ri: route.length - 1 });
    }
    if (v.r >= 0) {
      events.push({ t: wipeEnd + k * dtN, tile: tileIndex(v.d, v.r, v.c), to: INK, phase: 2 });
      stamps.push(wipeEnd + k * dtN);
    }
  }
  steps[steps.length - 1].t = PAINT_LAND;
  var lastStep = steps[steps.length - 1];
  steps.push({ t: 60, x: lastStep.x, y: lastStep.y, phase: 2, ri: lastStep.ri });
  // leftover ghost tiles (in the old numeral, not in the new one) all clear together as the last tile lands
  var ch = changedDigits(cur, next);
  for (i = 0; i < ch.length; i++) {
    var dd = ch[i];
    var old = glyphCells(cur[dd]);
    for (var oo = 0; oo < old.length; oo++) if (!hasTile(next[dd], old[oo][0], old[oo][1])) events.push({ t: 60 - FADE, tile: tileIndex(dd, old[oo][0], old[oo][1]), to: EMPTY, phase: 3 });
  }
  return { steps: steps, events: events, paintEnd: 60, route: route, stamps: stamps };
}

/** Brush position (cell units, fractional) at second ts, using i as a search hint. */
export function brushAt(steps: Step[], ts: number, hint: number): { x: number; y: number; i: number } {
  var i = hint;
  if (i < 0 || i >= steps.length || steps[i].t > ts) i = 0;
  for (var g = 0; g < steps.length && i < steps.length - 1 && steps[i + 1].t <= ts; g++) i++;
  var a = steps[i];
  var b = steps[Math.min(i + 1, steps.length - 1)];
  var f = b.t > a.t ? (ts - a.t) / (b.t - a.t) : 0;
  if (f < 0) f = 0;
  if (f > 1) f = 1;
  return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, i: i };
}

// ------------------------------------------------------------------------------------------------ the worm

export var NSEG = 4;
/** segment spacing in tiles at stretch factor 1 */
export var SEG_GAP = 0.8;
export var SF_MIN = 0.7;
export var SF_MAX = 1.6;
/** smoothed head speed (cells/s) above which wipe/paint count as a rush */
export var RUSH_SPEED = 4.8;
var SEG_SCALE = [0.88, 0.78, 0.68, 0.58];
var SEG_ALPHA = [1, 0.95, 0.9, 0.85];

export interface Worm {
  head: { x: number; y: number; scale: number; heading: number };
  segs: Array<{ x: number; y: number; scale: number; alpha: number }>;
  /** unit direction the eye sits toward (one of up/right/down/left) */
  eye: { dx: number; dy: number };
  mood: 'patrol' | 'look' | 'wipe' | 'paint' | 'rush' | 'rest';
  /** body stretch factor SF_MIN..SF_MAX (1 = SEG_GAP between segments) */
  sf: number;
  /** hints: step index, step index of the speed window, stamp index */
  i: number;
  j: number;
  k: number;
}

export function createWorm(): Worm {
  var segs: Worm['segs'] = [];
  for (var q = 0; q < NSEG; q++) segs.push({ x: 0, y: 0, scale: 1, alpha: 1 });
  return { head: { x: 0, y: 0, scale: 1, heading: 1 }, segs: segs, eye: { dx: 1, dy: 0 }, mood: 'rest', sf: SF_MIN, i: 0, j: 0, k: 0 };
}

function seek(steps: Step[], ts: number, hint: number): number {
  var i = hint;
  if (i < 0 || i >= steps.length || steps[i].t > ts) i = 0;
  for (var g = 0; g < steps.length && i < steps.length - 1 && steps[i + 1].t <= ts; g++) i++;
  return i;
}

function routeIndex(steps: Step[], ts: number, i: number): number {
  var a = steps[i];
  var b = steps[Math.min(i + 1, steps.length - 1)];
  var f = b.t > a.t ? (ts - a.t) / (b.t - a.t) : 0;
  if (f < 0) f = 0;
  if (f > 1) f = 1;
  return a.ri + (b.ri - a.ri) * f;
}

function headingOf(route: Cell[], u: number): number {
  var fl = Math.floor(u);
  var dx: number;
  var dy: number;
  if (u - fl > 1e-6 && fl + 1 < route.length) {
    dx = route[fl + 1].x - route[fl].x;
    dy = route[fl + 1].y - route[fl].y;
  } else if (fl >= 1) {
    dx = route[fl].x - route[fl - 1].x;
    dy = route[fl].y - route[fl - 1].y;
  } else {
    return 1;
  }
  return dx > 0 ? 1 : dx < 0 ? 3 : dy > 0 ? 2 : dy < 0 ? 0 : 1;
}

function pulse(d: number): number {
  // d = |t - stamp| / 0.09
  return d >= 1 ? 0 : (1 + Math.cos(Math.PI * d)) / 2;
}

/**
 * The worm at second `ts` of the plan's minute, as a pure function of (plan, ts): head and body in tile units (cell
 * coordinates, fractional), the eye direction and the mood. `w` is reused for the output (and carries search hints that
 * never change the result). Body segments sit on the head's own path, `k * SEG_GAP * sf` cells behind it.
 */
export function wormAt(plan: Plan, ts: number, w?: Worm): Worm {
  var o = w || createWorm();
  var steps = plan.steps;
  var route = plan.route;
  if (ts < 0) ts = 0;
  if (ts > 60) ts = 60;
  var i = seek(steps, ts, o.i);
  o.i = i;
  var a = steps[i];
  var nb = steps[Math.min(i + 1, steps.length - 1)];
  var u = routeIndex(steps, ts, i);
  var ts2 = ts > 0.4 ? ts - 0.4 : 0;
  var j = seek(steps, ts2, o.j);
  o.j = j;
  var vs = (u - routeIndex(steps, ts2, j)) / 0.4;
  // stretch follows the (smoothed) speed: bunched at a stop, SEG..1.05 while crawling, up to SF_MAX in a rush
  var sf = vs <= 0 ? SF_MIN : vs < 4.5 ? SF_MIN + (0.35 * vs) / 4.5 : 1.05 + 0.55 * Math.min(1, (vs - 4.5) / 4.5);
  if (ts > 59.2) {
    var bw = (ts - 59.2) / 0.8;
    bw = bw * bw * (3 - 2 * bw);
    sf += (SF_MIN - sf) * bw;
  }
  o.sf = sf;
  var hurry = Math.max(0, Math.min(1, (sf - 1.05) / 0.55));

  // head
  var fl = Math.floor(u);
  var fu = u - fl;
  var c0 = route[Math.min(fl, route.length - 1)];
  var c1 = route[Math.min(fl + 1, route.length - 1)];
  var hd = o.head;
  hd.x = c0.x + (c1.x - c0.x) * fu;
  hd.y = c0.y + (c1.y - c0.y) * fu;
  var heading = headingOf(route, u);
  hd.heading = heading;

  // mood
  var still = nb.ri === a.ri;
  var mood: Worm['mood'];
  if (nb.phase === 0) mood = still ? (i === 0 ? 'rest' : 'look') : 'patrol';
  else if (nb.phase === 1) mood = vs > RUSH_SPEED ? 'rush' : 'wipe';
  else mood = vs > RUSH_SPEED ? 'rush' : 'paint';
  o.mood = mood;

  // scale: a stamp pulse at every painted tile (1 -> 1.22 -> 1 in 0.18 s), a sigh in the rest
  var sc = 1;
  var stamps = plan.stamps;
  if (stamps.length > 0) {
    var k = o.k;
    if (k < 0 || k >= stamps.length || stamps[k] > ts) k = 0;
    for (var g = 0; g < stamps.length && k < stamps.length - 1 && stamps[k + 1] <= ts; g++) k++;
    o.k = k;
    var pk = pulse(Math.abs(ts - stamps[k]) / 0.09);
    if (k + 1 < stamps.length) pk = Math.max(pk, pulse(Math.abs(stamps[k + 1] - ts) / 0.09));
    if (k > 0) pk = Math.max(pk, pulse(Math.abs(ts - stamps[k - 1]) / 0.09));
    sc += 0.22 * pk;
  }
  if (ts > 0.5 && ts < 1.1) sc -= 0.08 * Math.sin((Math.PI * (ts - 0.5)) / 0.6);
  hd.scale = sc;

  // eye: toward the heading; in a hold it looks around (or at the tile being tidied)
  var ed = heading;
  if (mood === 'look') {
    var tau = ts - a.t;
    var lk = a.look === undefined ? -1 : a.look;
    if (lk >= 0) {
      if (tau >= 0.2 && tau < 1) ed = lk;
    } else {
      var left = (heading + 3) % 4;
      var right = (heading + 1) % 4;
      var A = lk === -1 ? left : right;
      var Bd = lk === -1 ? right : left;
      if (tau >= 0.2 && tau < 0.5) ed = A;
      else if (tau >= 0.5 && tau < 0.85) ed = Bd;
    }
  }
  o.eye.dx = DX[ed];
  o.eye.dy = DY[ed];

  // body, on the head's path
  var gap = SEG_GAP * sf;
  for (var q = 0; q < NSEG; q++) {
    var wi = u - (q + 1) * gap;
    if (wi < 0) wi = 0;
    var f0 = Math.floor(wi);
    var ff = wi - f0;
    var p0 = route[Math.min(f0, route.length - 1)];
    var p1 = route[Math.min(f0 + 1, route.length - 1)];
    var sg = o.segs[q];
    sg.x = p0.x + (p1.x - p0.x) * ff;
    sg.y = p0.y + (p1.y - p0.y) * ff;
    sg.scale = SEG_SCALE[q] * (1 - 0.12 * hurry);
    sg.alpha = SEG_ALPHA[q] * (1 - 0.1 * hurry);
  }
  return o;
}
