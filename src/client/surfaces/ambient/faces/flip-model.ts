/*
 * Flip-clock card geometry for the Ambient clock (pure integer math, no DOM, no imports: the host test
 * suite loads this; ES5 style because it is also bundled for the tablet).
 *
 * THREE identical cards HH | MM | SS (as in Fliqlo-style flip clocks: equal units, no colon). One row when the
 * cards stay >= 200 px wide, otherwise HH MM on the first row and SS centred below at the same size.
 * Cards are about 1 : 1.10 (w : h), gaps are 4 % of the card width, the group is centred with >= 5 % margins
 * at the sides. Heights are even, so the seam sits at exactly 50 %.
 */
export interface Card {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FlipLayout {
  cards: Card[]; // HH, MM, SS
  width: number;
  height: number;
  rows: number;
}

export var ASPECT = 1.1; // card height / width
export var GAP = 0.04; // gap / card width
export var MIN_ROW_CARD = 200; // below this the cards go onto two rows

function even(n: number): number {
  n = Math.floor(n);
  return n - (n % 2);
}

function fitRow(cellW: number, cellH: number, perRow: number, rows: number): { w: number; h: number; gap: number } {
  var gapK = GAP;
  var w = Math.floor((cellW * 0.9) / (perRow + (perRow - 1) * gapK));
  var h = even(Math.round(w * ASPECT));
  var maxH = rows === 1 ? cellH * 0.78 : (cellH * 0.9) / (2 + gapK);
  if (h > maxH) {
    h = even(maxH);
    w = Math.floor(h / ASPECT);
  }
  var gap = Math.max(4, Math.round(w * gapK));
  return { w: w, h: h, gap: gap };
}

/** Largest equal cards that fit the clock cell (cellW x cellH). */
export function flipLayout(cellW: number, cellH: number): FlipLayout {
  var W = Math.max(0, cellW);
  var H = Math.max(0, cellH);
  var f = fitRow(W, H, 3, 1);
  if (f.w >= MIN_ROW_CARD) {
    return {
      cards: [
        { x: 0, y: 0, w: f.w, h: f.h },
        { x: f.w + f.gap, y: 0, w: f.w, h: f.h },
        { x: 2 * (f.w + f.gap), y: 0, w: f.w, h: f.h },
      ],
      width: 3 * f.w + 2 * f.gap,
      height: f.h,
      rows: 1,
    };
  }
  var g = fitRow(W, H, 2, 2);
  if (g.h < 40) g.h = 40;
  var width = 2 * g.w + g.gap;
  return {
    cards: [
      { x: 0, y: 0, w: g.w, h: g.h },
      { x: g.w + g.gap, y: 0, w: g.w, h: g.h },
      { x: Math.floor((width - g.w) / 2), y: g.h + g.gap, w: g.w, h: g.h },
    ],
    width: width,
    height: 2 * g.h + g.gap,
    rows: 2,
  };
}
