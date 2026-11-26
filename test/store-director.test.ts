import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Director } from '../src/host/core/director.js';
import { StateStore } from '../src/host/core/store.js';
import type { DirectorState } from '../src/shared/protocol.js';
import { tempDir } from './helpers.js';

test('store: rev bumps on change, identical values are no-ops', () => {
  const s = new StateStore();
  const events: Array<[string, number]> = [];
  s.subscribe((slice, _v, rev) => events.push([slice, rev]));
  assert.equal(s.rev, 0);
  assert.equal(s.set('a', { x: 1 }), true);
  assert.equal(s.rev, 1);
  assert.equal(s.set('a', { x: 1 }), false, 'same value must not bump rev');
  assert.equal(s.rev, 1);
  s.set('b', 2);
  s.set('a', { x: 2 });
  assert.equal(s.rev, 3);
  assert.equal(s.sliceRev('a'), 3);
  assert.equal(s.sliceRev('b'), 2);
  assert.deepEqual(events, [
    ['a', 1],
    ['b', 2],
    ['a', 3],
  ]);
  assert.deepEqual(s.snapshot(), { rev: 3, slices: { a: { x: 2 }, b: 2 } });
});

test('store: values are detached copies and must be JSON-serialisable', () => {
  const s = new StateStore();
  const v = { list: [1] };
  s.set('a', v);
  v.list.push(2);
  assert.deepEqual(s.get('a'), { list: [1] });
  const circ: any = {};
  circ.self = circ;
  assert.throws(() => s.set('c', circ), TypeError);
  assert.equal(s.rev, 1);
});

const dir = (s: StateStore) => s.get('director') as DirectorState;

test('director: defaults to ambient (calm), follows highest-priority hint and is urgent while any hint is up', () => {
  const s = new StateStore();
  const d = new Director(s);
  assert.equal(dir(s).surface, 'ambient');
  assert.equal(dir(s).pinned, null);
  assert.equal(dir(s).urgent, false);
  d.hint('other', { surface: 'watch', priority: 10, reason: 'needs you' });
  assert.equal(dir(s).urgent, true);
  d.hint('agents', { surface: 'agents', priority: 90, reason: 'waiting' });
  assert.equal(dir(s).surface, 'agents');
  assert.equal(dir(s).urgent, true);
  assert.deepEqual(
    dir(s).hints.map((h) => h.module),
    ['agents', 'other'],
  );
  d.hint('agents', null);
  assert.equal(dir(s).surface, 'watch');
  assert.equal(dir(s).urgent, true);
  d.clearModule('other');
  assert.equal(dir(s).surface, 'ambient');
  assert.equal(dir(s).urgent, false, 'every hint gone: calm again (tablets come back)');
});

test('director: equal priority goes to the most recent hint', () => {
  const s = new StateStore();
  const d = new Director(s);
  d.hint('a', { surface: 'one', priority: 5, reason: '' });
  d.hint('b', { surface: 'two', priority: 5, reason: '' });
  assert.equal(dir(s).surface, 'two');
});

test('director: pin overrides hints, unpin restores, pin persists', () => {
  const home = tempDir();
  const file = join(home, 'director.json');
  const s = new StateStore();
  const d = new Director(s, file);
  d.hint('agents', { surface: 'agents', priority: 50, reason: '' });
  assert.equal(dir(s).urgent, true);
  d.pin('ambient');
  assert.equal(dir(s).surface, 'ambient');
  assert.equal(dir(s).pinned, 'ambient');
  assert.equal(dir(s).urgent, false, 'a pin outranks a wait: never urgent while pinned');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { pinned: 'ambient' });
  const s2 = new StateStore();
  new Director(s2, file);
  assert.equal(dir(s2).pinned, 'ambient', 'pin restored from disk');
  d.pin(null);
  assert.equal(dir(s).surface, 'agents');
  assert.equal(dir(s).urgent, true);
  assert.throws(() => d.pin('Bad Name!'));
  rmSync(home, { recursive: true, force: true });
});

test('director: attention is independent of surface, urgent first then oldest', () => {
  let t = 1000;
  const s = new StateStore();
  const d = new Director(s, null, () => t);
  d.pin('ambient');
  d.raise('agents', 's1', { title: 'info one', surface: 'agents', level: 'info' });
  t = 2000;
  d.raise('agents', 's2', { title: 'urgent', surface: 'agents', level: 'urgent', detail: 'npm test' });
  t = 3000;
  d.raise('media', 'm1', { title: 'info two', surface: 'watch', level: 'info' });
  const st = dir(s);
  assert.equal(st.surface, 'ambient', 'attention does not change surface');
  assert.deepEqual(
    st.attention.map((a) => a.key),
    ['s2', 's1', 'm1'],
  );
  assert.equal(st.attention[0]!.module, 'agents');
  assert.equal(st.attention[0]!.detail, 'npm test');
  // Updating keeps the original `since`.
  t = 9000;
  d.raise('agents', 's1', { title: 'info one (updated)', surface: 'agents', level: 'info' });
  assert.equal(dir(s).attention.find((a) => a.key === 's1')!.since, 1000);
  d.raise('agents', 's2', null);
  assert.deepEqual(
    dir(s).attention.map((a) => a.key),
    ['s1', 'm1'],
  );
  d.clearModule('agents');
  assert.deepEqual(
    dir(s).attention.map((a) => a.key),
    ['m1'],
  );
  assert.throws(() => d.raise('x', 'k', { title: '', surface: 'agents', level: 'info' }));
  assert.throws(() => d.raise('x', 'k', { title: 't', surface: 'agents', level: 'loud' as any }));
});
