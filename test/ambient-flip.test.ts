import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flipLayout, MIN_ROW_CARD } from '../src/client/surfaces/ambient/faces/flip-model.js';

const CELLS: Array<[number, number]> = [[1000, 480], [1340, 700], [660, 150], [748, 640], [748, 300], [350, 520], [1000, 760], [300, 400]];

test('flip layout: three identical cards, whole pixels, even heights, centred inside the cell with margins', () => {
  for (const [W, H] of CELLS) {
    const l = flipLayout(W, H);
    assert.equal(l.cards.length, 3);
    const c0 = l.cards[0]!;
    for (const c of l.cards) {
      for (const v of [c.x, c.y, c.w, c.h]) assert.ok(Number.isInteger(v) && v >= 0, `${W}x${H} ${JSON.stringify(c)}`);
      assert.equal(c.w, c0.w);
      assert.equal(c.h, c0.h);
      assert.equal(c.h % 2, 0);
      assert.ok(c.x + c.w <= l.width && c.y + c.h <= l.height);
    }
    // the group fits the cell with >= 5 % at the sides and room above and below
    assert.ok(l.width <= W * 0.9 + 1, `${W}x${H} width ${l.width}`);
    assert.ok((W - l.width) / 2 >= 0.05 * W - 1);
    assert.ok(l.height <= H, `${W}x${H} height ${l.height}`);
    // proportions of a flip card
    assert.ok(c0.h / c0.w >= 1.05 && c0.h / c0.w <= 1.16, `${W}x${H} aspect ${c0.h / c0.w}`);
  }
});

test('flip layout: one row of equal gaps when cards stay >= 200 px wide, else HH MM above and SS centred below', () => {
  const r = flipLayout(1000, 480);
  assert.equal(r.rows, 1);
  const gap1 = r.cards[1]!.x - (r.cards[0]!.x + r.cards[0]!.w);
  const gap2 = r.cards[2]!.x - (r.cards[1]!.x + r.cards[1]!.w);
  assert.equal(gap1, gap2);
  assert.ok(Math.abs(gap1 - 0.04 * r.cards[0]!.w) <= 2);
  assert.ok(r.cards[0]!.w >= MIN_ROW_CARD);
  const s = flipLayout(350, 520);
  assert.equal(s.rows, 2);
  assert.ok(s.cards[2]!.y >= s.cards[0]!.y + s.cards[0]!.h);
  assert.ok(Math.abs(s.cards[2]!.x + s.cards[2]!.w / 2 - s.width / 2) <= 1);
  assert.equal(flipLayout(748, 640).rows, 1); // portrait iPad: 3 cards of ~218 px stay in one row
});
