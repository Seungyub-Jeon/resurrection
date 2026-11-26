/*
 * Pure model for the `clockclock` face (no DOM): the digit/hand-angle table, the travel rule and the layout.
 *
 * Angles are compass degrees clockwise from 12 o'clock: U=0 R=90 D=180 L=270. A digit is a block of 2 columns x 3
 * rows of mini clocks (cells a b / c d / e f, row-major); each cell has two hands. A hand that points to a
 * neighbouring cell of the same digit draws one half of a stroke, the neighbour's hand pointing back draws the
 * other half. An unused cell parks both hands at P (7:30, down-left).
 */
// digitsOf lives with pad2 in core/text (shared with the other faces); re-exported for this face and its test.
export { digitsOf } from '../../../core/text.js';

export var U = 0;
export var R = 90;
export var D = 180;
export var L = 270;
export var P = 225;

export type Pair = [number, number];

/* cell order inside a digit: a b / c d / e f */
export var DIGITS: Pair[][] = [
  /* 0 */ [[R, D], [L, D], [U, D], [U, D], [U, R], [U, L]],
  /* 1 */ [[P, P], [D, D], [P, P], [U, D], [P, P], [U, U]],
  /* 2 */ [[R, R], [L, D], [R, D], [U, L], [U, R], [L, L]],
  /* 3 */ [[R, R], [L, D], [R, R], [U, D], [R, R], [U, L]],
  /* 4 */ [[D, D], [D, D], [U, R], [U, D], [P, P], [U, U]],
  /* 5 */ [[R, D], [L, L], [U, R], [L, D], [R, R], [U, L]],
  /* 6 */ [[R, D], [L, L], [U, D], [L, D], [U, R], [U, L]],
  /* 7 */ [[R, R], [L, D], [P, P], [U, D], [P, P], [U, U]],
  /* 8 */ [[R, D], [L, D], [U, R], [U, L], [U, R], [U, L]],
  /* 9 */ [[R, D], [L, D], [U, R], [U, D], [R, R], [U, L]],
];

/**
 * One-sided strokes: a hand that points at a neighbouring cell which does not point back. They are the T-joints
 * (the stub of a 3, 4, 6, 9 meets a straight stroke) and the two hooks of the 8. [cell index, angle].
 */
export var HALF_EDGES: { [digit: number]: Array<[number, number]> } = {
  3: [[2, R]],
  4: [[2, R]],
  6: [[3, L]],
  8: [[4, U], [5, U]],
  9: [[2, R]],
};

/** Target angles for the 24 clocks: index = digit * 6 + cell. */
export function targetsOf(digits: number[]): Pair[] {
  var out: Pair[] = [];
  for (var d = 0; d < 4; d++) for (var c = 0; c < 6; c++) out.push(DIGITS[digits[d]][c]);
  return out;
}

export function isParked(p: Pair): boolean {
  return p[0] === P && p[1] === P;
}

/** Clockwise distance in degrees (0 <= x < 360) from the accumulated angle `cur` to the compass angle `target`. */
export function cw(cur: number, target: number): number {
  var d = (target - cur) % 360;
  return d < 0 ? d + 360 : d;
}

export interface HandMove {
  /** hand 0/1 gets this travel (degrees, clockwise, always > 0) */
  travel: [number, number];
  /** which target angle each hand takes: [0,1] straight, [1,0] swapped */
  order: [number, number];
  /** whether the hand has to travel at all to read the new digit (false: it only dances an extra turn) */
  moved: [boolean, boolean];
}

/**
 * Both hands always turn clockwise. The two targets are assigned to the two hands in whichever order moves them
 * less in total; a hand that would barely move (< minTravel degrees, including "stay") gets one extra full turn so
 * that the whole wall dances, whatever the digits.
 */
export function planHands(cur0: number, cur1: number, t: Pair, minTravel: number): HandMove {
  var a0 = cw(cur0, t[0]);
  var a1 = cw(cur1, t[1]);
  var b0 = cw(cur0, t[1]);
  var b1 = cw(cur1, t[0]);
  var swap = b0 + b1 < a0 + a1;
  var d0 = swap ? b0 : a0;
  var d1 = swap ? b1 : a1;
  var moved: [boolean, boolean] = [d0 > 1 && d0 < 359, d1 > 1 && d1 < 359];
  if (d0 < minTravel) d0 += 360;
  if (d1 < minTravel) d1 += 360;
  return { travel: [d0, d1], order: swap ? [1, 0] : [0, 1], moved: moved };
}

/** Wave delay in seconds for a clock at (column, row) of the wall: left to right, a little top to bottom. */
export function waveDelay(col: number, row: number): number {
  return col * 0.2 + row * 0.12;
}

/**
 * Nominal duration in seconds of hand `hand` (0/1) of the clock at (col,row): 6.2 .. 8.75 s. Left columns take longer,
 * so they START earlier (the start wave runs left to right) and every hand ends together.
 */
export function travelDuration(col: number, row: number, hand: number): number {
  return 6.2 + (7 - col) * 0.25 + row * 0.1 + hand * 0.6;
}

/** The longest nominal duration rounded up: the minute transition is scheduled this many seconds before the boundary. */
export var LEAD = 9;
/** Second of the minute at which the transition for the next minute is scheduled (the first tick at or after it). */
export var WINDOW_START = 60 - LEAD;
/** Shorter than this and a hand just snaps. */
export var MIN_MOVE = 1;

export interface HandSchedule {
  dur: number; // seconds; 0 = snap
  delay: number;
}

/**
 * Every hand lands exactly on the minute boundary. `remain` = seconds left until :00, `nominal` = the hand's wanted
 * duration. Starts as late as possible (delay = remain - dur); inside the window already (remain < nominal) the
 * duration is shortened to what is left; under MIN_MOVE seconds it snaps. end = delay + dur = remain, always.
 */
export function scheduleHand(remain: number, nominal: number): HandSchedule {
  if (remain < MIN_MOVE) return { dur: 0, delay: 0 };
  var dur = Math.min(nominal, remain);
  return { dur: dur, delay: remain - dur };
}

export interface CCLayout {
  portrait: boolean;
  cell: number;
  th: number; // hand thickness
  len: number; // hand length from the pivot
  /** top-left of each of the 24 cells, index = digit * 6 + cell */
  cells: Array<{ x: number; y: number; col: number; row: number }>;
  /** the seconds row: mini dials (size mini) */
  mini: number;
  minis: Array<{ x: number; y: number }>;
  width: number;
  height: number;
  left: number;
  top: number;
}

function wallLandscape(W: number, H: number): number {
  return Math.min(Math.floor((W * 0.92) / 8.6), Math.floor((H * 0.86) / 3.8));
}
function wallPortrait(W: number, H: number): number {
  return Math.min(Math.floor((W * 0.9) / 4.3), Math.floor((H * 0.9) / 7.5));
}

export function clockLayout(W: number, H: number): CCLayout {
  var cl = wallLandscape(W, H);
  var cp = wallPortrait(W, H);
  var portrait = cl < 56 && cp > cl;
  var cell = Math.max(8, portrait ? cp : cl);
  var gapBlock = Math.round(cell * 0.6); // extra space between HH and MM
  var mini = Math.max(6, Math.floor(cell * 0.5));
  var gapRow = Math.round(cell * 0.3);
  var cells: CCLayout['cells'] = [];
  var minis: CCLayout['minis'] = [];
  var width: number;
  var height: number;
  var d: number;
  var r: number;
  var c: number;
  if (!portrait) {
    width = 8 * cell + gapBlock;
    height = 3 * cell + gapRow + mini;
    for (d = 0; d < 4; d++) {
      for (r = 0; r < 3; r++) {
        for (c = 0; c < 2; c++) {
          cells.push({ x: (d * 2 + c) * cell + (d >= 2 ? gapBlock : 0), y: r * cell, col: d * 2 + c, row: r });
        }
      }
    }
    for (c = 0; c < 8; c++) minis.push({ x: c * cell + (c >= 4 ? gapBlock : 0) + Math.floor((cell - mini) / 2), y: 3 * cell + gapRow });
  } else {
    width = 4 * cell;
    height = 6 * cell + gapBlock + gapRow + mini;
    for (d = 0; d < 4; d++) {
      var bx = (d % 2) * 2;
      var by = d >= 2 ? 3 : 0;
      for (r = 0; r < 3; r++) {
        for (c = 0; c < 2; c++) {
          cells.push({ x: (bx + c) * cell, y: (by + r) * cell + (d >= 2 ? gapBlock : 0), col: bx + c + (d >= 2 ? 4 : 0), row: by + r });
        }
      }
    }
    for (c = 0; c < 4; c++) minis.push({ x: c * cell + Math.floor((cell - mini) / 2), y: 6 * cell + gapBlock + gapRow });
  }
  return {
    portrait: portrait,
    cell: cell,
    th: Math.max(2, Math.round(cell * 0.16)),
    len: Math.round(cell * 0.5),
    cells: cells,
    mini: mini,
    minis: minis,
    width: width,
    height: height,
    left: Math.max(0, Math.floor((W - width) / 2)),
    top: Math.max(0, Math.floor((H - height) / 2)),
  };
}
