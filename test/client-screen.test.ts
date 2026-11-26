import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  chooseLocal,
  clearHolds,
  directorChanged,
  dropHold,
  keepShown,
  pinSet,
  STAY_MAX_AGE,
  startScreen,
  stayMarker,
  takeHold,
  wantedSurface,
  type DirectorView,
  type ScreenState,
} from '../src/client/core/screen.js';

// The shell's screen-selection rules (src/client/core/screen.ts), driven the way core/shell.ts drives them.
// The host's director (src/host/core/director.ts) says: surface = pin ?? hint ?? 'ambient', urgent = no pin && a hint
// is up, and the only hint left is "an agent waits for the user's answer" (agents → 'agents').
const REGISTERED = ['agents', 'watch', 'ambient', 'settings'];
const known = (id: string) => REGISTERED.includes(id);

/** A tiny stand-in for the Shell: one state, the director slice, and "what is on screen" after every event. */
function shell(saved: unknown = null, nowMs = 1_000_000) {
  const st: ScreenState = startScreen(saved, nowMs);
  let d: DirectorView | null = null;
  let pin: string | null = null;
  let waiting = false;
  let prev: string | null = null;
  let shown = wantedSurface(st, d, known, REGISTERED[0]);
  const render = () => (shown = wantedSurface(st, d, known, REGISTERED[0]));
  const publish = () => {
    d = { surface: pin ?? (waiting ? 'agents' : 'ambient'), pinned: pin, urgent: pin === null && waiting };
    directorChanged(st, d);
    render();
  };
  return {
    st,
    get shown() {
      return shown;
    },
    /** The director publishes again with nothing changed (another module's slice, a rev bump). */
    calm() {
      publish();
    },
    /** An agent starts waiting for an approval / an input (agents raises its hint). */
    wait() {
      waiting = true;
      publish();
    },
    /** The wait is over (answered here, on the Mac, or the request vanished). */
    answered() {
      waiting = false;
      publish();
    },
    /** The host pin changes (Settings "지금 화면 고정" on some tablet, or cleared). */
    pinned(surface: string | null) {
      pin = surface;
      publish();
    },
    /** Raw director state (for odd cases). */
    director(view: DirectorView) {
      d = view;
      directorChanged(st, d);
      render();
    },
    go(id: string) {
      if (id === 'settings' && shown !== 'settings') prev = shown;
      chooseLocal(st, id, shown, d);
      render();
    },
    leaveSettings() {
      this.go(prev && known(prev) ? prev : 'ambient');
    },
    hold(token = 'face-picker') {
      takeHold(st, token, shown);
      render();
    },
    release(token = 'face-picker') {
      if (dropHold(st, token)) render();
    },
    stay() {
      keepShown(st, shown, d);
      render();
    },
    marker(at: number) {
      return stayMarker(shown, prev, known, at);
    },
  };
}

/** A tablet that loaded, got its first director state and went to `id` by hand. */
function on(id: string) {
  const s = shell();
  s.calm();
  if (id !== 'ambient') s.go(id);
  assert.equal(s.shown, id);
  return s;
}

// ---------------------------------------------------------------- the only automatic switch: a wait

test('an agent working or finishing never moves the screen (no hint, the director stays calm)', () => {
  const s = on('watch');
  for (let i = 0; i < 3; i++) s.calm(); // the agents slice changes all the time; the director slice does not move
  assert.equal(s.shown, 'watch');
  // even a stray non-urgent recommendation (an old host, a third-party module) does not move it
  s.director({ surface: 'agents', pinned: null });
  assert.equal(s.shown, 'watch');
  s.director({ surface: 'ambient', pinned: null });
  assert.equal(s.shown, 'watch');
  assert.equal(s.st.override, 'watch');
});

test('a wait for the user jumps to Agents; when it ends the screen before comes back', () => {
  for (const before of ['watch', 'ambient']) {
    const s = on(before);
    s.wait();
    assert.equal(s.shown, 'agents', before);
    assert.equal(s.st.jumped, true);
    assert.equal(s.st.override, before, 'the screen to come back to is untouched');
    s.calm(); // the same wait published again: still there
    assert.equal(s.shown, 'agents');
    s.answered();
    assert.equal(s.shown, before, before);
    assert.equal(s.st.jumped, false);
    s.calm();
    assert.equal(s.shown, before);
  }
  // already on Agents: the wait changes nothing, and neither does its end
  const a = on('agents');
  a.wait();
  assert.equal(a.shown, 'agents');
  a.answered();
  assert.equal(a.shown, 'agents');
});

test('a screen chosen during a wait stays when the wait ends', () => {
  const s = on('watch');
  s.wait();
  s.go('ambient');
  assert.equal(s.shown, 'ambient');
  assert.equal(s.st.jumped, false);
  s.answered();
  assert.equal(s.shown, 'ambient');

  // going away and coming back to Agents by hand is a choice of Agents: it stays after the wait
  const t = on('watch');
  t.wait();
  t.go('watch');
  t.go('agents');
  assert.equal(t.shown, 'agents');
  assert.equal(t.st.override, 'agents', 'an urgent surface chosen by hand is a choice, not "follow the director"');
  t.answered();
  assert.equal(t.shown, 'agents');

  // tapping the attention bar (or the Agents tab) on the screen the jump opened is not a new choice
  const u = on('watch');
  u.wait();
  u.go('agents');
  assert.equal(u.st.jumped, true);
  u.answered();
  assert.equal(u.shown, 'watch');
});

test('waits in a row come back to the screen before the first one', () => {
  const s = on('watch');
  s.wait();
  s.answered();
  assert.equal(s.shown, 'watch');
  s.wait(); // another request right away
  assert.equal(s.shown, 'agents');
  s.answered();
  assert.equal(s.shown, 'watch');

  // overlapping waits: the director stays urgent while one is still open, so the tablet stays on Agents
  const t = on('ambient');
  t.wait(); // request A
  t.calm(); // request B arrives: still urgent, nothing changes
  assert.equal(t.shown, 'agents');
  t.answered(); // both gone
  assert.equal(t.shown, 'ambient');
});

// ---------------------------------------------------------------- pin

test('a pin outranks everything: a wait does not move a pinned tablet', () => {
  const s = shell();
  s.pinned('watch'); // the first state: a pin outranks the standby start
  assert.equal(s.shown, 'watch');
  s.wait(); // the director stays on the pin and is not urgent
  assert.equal(s.shown, 'watch');
  assert.equal(s.st.jumped, false);
  s.answered();
  assert.equal(s.shown, 'watch');
});

test('a pin set or cleared on the host hands the screen to the director; a wait then works again', () => {
  const s = on('watch');
  s.pinned('ambient'); // another tablet pinned standby: this one follows
  assert.equal(s.shown, 'ambient');
  assert.equal(s.st.override, null);
  s.go('watch'); // a local look at another screen while pinned
  assert.equal(s.shown, 'watch');
  s.pinned(null); // pin cleared: follow the director again (standby)
  assert.equal(s.shown, 'ambient');
  s.go('watch');
  s.wait();
  assert.equal(s.shown, 'agents');
  s.answered();
  assert.equal(s.shown, 'watch');

  // a pin set during a jump ends the jump on the pinned screen
  const t = on('watch');
  t.wait();
  t.pinned('ambient');
  assert.equal(t.shown, 'ambient');
  assert.equal(t.st.jumped, false);
  t.answered();
  assert.equal(t.shown, 'ambient');

  // the pin cleared while an agent waits: the director is urgent at once and the tablet follows it to Agents
  const u = shell();
  u.pinned('watch');
  u.wait();
  assert.equal(u.shown, 'watch');
  u.pinned(null);
  assert.equal(u.shown, 'agents');
  u.answered();
  assert.equal(u.shown, 'ambient');
});

test('a pin in the first director state outranks the default standby start, not a restored screen', () => {
  const fresh = shell();
  fresh.pinned('agents');
  assert.equal(fresh.shown, 'agents');

  const now = 9_000_000;
  const restored = shell({ stay: 'watch', at: now - 100 }, now);
  restored.pinned('agents');
  assert.equal(restored.shown, 'watch');
});

test('a successful pin hands the screen to the director; clearing the pin keeps the choice', () => {
  const st = startScreen(null, 0);
  st.override = 'watch';
  st.jumped = true;
  pinSet(st, null);
  assert.equal(st.override, 'watch');
  assert.equal(st.jumped, true);
  pinSet(st, 'agents');
  assert.equal(st.override, null);
  assert.equal(st.jumped, false);
});

// ---------------------------------------------------------------- Settings and holds

test('in Settings a wait is only remembered; leaving Settings is a local choice', () => {
  const s = on('watch');
  s.go('settings');
  s.wait();
  assert.equal(s.shown, 'settings');
  assert.equal(s.st.jumped, false);
  s.leaveSettings(); // back to the screen before Settings
  assert.equal(s.shown, 'watch');
  s.answered();
  assert.equal(s.shown, 'watch');
  s.wait(); // the next wait jumps again
  assert.equal(s.shown, 'agents');

  // opening Settings during a jump is a choice: leaving it goes back to Agents, which then stays
  const t = on('watch');
  t.wait();
  t.go('settings');
  t.answered();
  assert.equal(t.shown, 'settings');
  t.leaveSettings();
  assert.equal(t.shown, 'agents');

  // a pin change in Settings is remembered, not applied (the user is not pulled out)
  const u = on('watch');
  u.go('settings');
  u.pinned('ambient');
  assert.equal(u.shown, 'settings');

  // Settings is a local choice even when the director would name it
  const v = shell();
  v.director({ surface: 'settings', pinned: null, urgent: true });
  v.go('settings');
  assert.equal(v.st.override, 'settings');
});

test('under a hold a wait waits: it shows when the last hold ends, if it is still on', () => {
  const s = on('ambient');
  s.hold();
  s.wait();
  assert.equal(s.shown, 'ambient', 'the held screen stays');
  s.release();
  assert.equal(s.shown, 'agents');
  s.answered();
  assert.equal(s.shown, 'ambient');

  // the wait started and ended under the hold: nothing happens at all
  const t = on('watch');
  t.hold();
  t.wait();
  t.answered();
  t.release();
  assert.equal(t.shown, 'watch');

  // jumped, then a hold on Agents (e.g. typing), the wait ends meanwhile: back to the screen before when released
  const u = on('watch');
  u.wait();
  u.hold('typing');
  u.answered();
  assert.equal(u.shown, 'agents');
  u.release('typing');
  assert.equal(u.shown, 'watch');
});

test('regression: confirming a clock face does not bounce to Agents', () => {
  // On standby the face picker is open (hold); an approval request arrives; the user confirms a face.
  const s = on('ambient');
  s.hold();
  s.wait();
  assert.equal(s.shown, 'ambient');
  s.stay(); // confirmPicker(): the user just chose something here
  s.release(); // leavePicker()
  assert.equal(s.shown, 'ambient');
  assert.equal(s.st.override, 'ambient');
  s.calm(); // the same wait again does not move them
  assert.equal(s.shown, 'ambient');
  s.answered();
  s.wait(); // a NEW wait does
  assert.equal(s.shown, 'agents');

  // Cancelling (no stay) follows the deferred wait, as documented.
  const c = on('ambient');
  c.hold();
  c.wait();
  c.release();
  assert.equal(c.shown, 'agents');
});

test('frozen > jump > override > director, and holds never touch the manual choice', () => {
  const s = on('watch');
  s.hold();
  assert.equal(s.st.frozen, 'watch');
  s.st.override = 'agents'; // even a different choice underneath does not move a held screen
  assert.equal(wantedSurface(s.st, { surface: 'ambient' }, known, 'agents'), 'watch');
  s.st.override = 'watch';
  s.pinned('ambient'); // remembered, not applied, and the manual choice survives the hold
  assert.equal(s.shown, 'watch');
  assert.equal(s.st.override, 'watch');
  s.release();
  assert.equal(s.st.frozen, null);
  assert.equal(s.shown, 'watch');
  // a jump shows only while the director is urgent and unpinned
  const st = startScreen(null, 0);
  st.override = 'watch';
  st.jumped = true;
  assert.equal(wantedSurface(st, { surface: 'agents', pinned: null, urgent: true }, known, 'agents'), 'agents');
  assert.equal(wantedSurface(st, { surface: 'agents', pinned: null, urgent: false }, known, 'agents'), 'watch');
  assert.equal(wantedSurface(st, { surface: 'agents', pinned: 'agents', urgent: true }, known, 'agents'), 'watch');
  // without a hold or choice: the director; without a director: the default
  st.override = null;
  st.jumped = false;
  assert.equal(wantedSurface(st, null, known, 'agents'), 'ambient');
  assert.equal(wantedSurface(st, { surface: 'watch' }, known, 'agents'), 'watch');
});

// ---------------------------------------------------------------- start screen and reloads

test('fresh load starts on standby; a wait already on at load does not jump, a later one does', () => {
  const s = shell();
  assert.equal(s.shown, 'ambient');
  assert.equal(s.st.standbyStart, true);
  s.wait(); // the first state only records the director (the attention bar shows the wait)
  assert.equal(s.shown, 'ambient');
  assert.equal(s.st.jumped, false);
  s.calm();
  assert.equal(s.shown, 'ambient');
  s.answered();
  assert.equal(s.shown, 'ambient');
  s.wait();
  assert.equal(s.shown, 'agents');
  s.answered();
  assert.equal(s.shown, 'ambient');
});

test('an app-made reload restores the screen from the stay marker (< 30 s, valid only)', () => {
  const now = 5_000_000;
  const restored = startScreen({ stay: 'watch', at: now - 1000 }, now);
  assert.equal(restored.override, 'watch');
  assert.equal(restored.standbyStart, false);
  assert.equal(startScreen({ stay: 'watch', at: now - (STAY_MAX_AGE - 1) }, now).override, 'watch');
  for (const bad of [
    { stay: 'watch', at: now - STAY_MAX_AGE }, // too old
    { stay: 'watch', at: now + 5 }, // from the future (clock moved)
    { stay: '', at: now },
    { stay: 7, at: now },
    { stay: 'watch' },
    { stay: 'watch', at: Number.NaN },
    null,
    undefined,
    'watch',
  ]) {
    const st = startScreen(bad, now);
    assert.equal(st.override, 'ambient', JSON.stringify(bad));
    assert.equal(st.standbyStart, true, JSON.stringify(bad));
  }
  // the restored screen is a manual choice like any other: calm states keep it, a wait comes back to it
  const s = shell({ stay: 'watch', at: now - 10 }, now);
  s.calm();
  assert.equal(s.shown, 'watch');
  s.calm();
  assert.equal(s.shown, 'watch');
  s.wait();
  assert.equal(s.shown, 'agents');
  s.answered();
  assert.equal(s.shown, 'watch');
});

test('the stay marker never names Settings: it names the screen before it, else standby', () => {
  const s = shell();
  s.go('watch');
  assert.deepEqual(s.marker(42), { stay: 'watch', at: 42 });
  s.go('settings');
  assert.equal(s.shown, 'settings');
  assert.deepEqual(s.marker(43), { stay: 'watch', at: 43 });
  assert.deepEqual(stayMarker('settings', null, known, 1), { stay: 'ambient', at: 1 });
  assert.deepEqual(stayMarker('settings', 'gone', known, 1), { stay: 'ambient', at: 1 });
});

// ---------------------------------------------------------------- local choices

test('a manual choice of the calm director surface means follow the director; another surface is a manual choice', () => {
  const s = shell();
  s.calm();
  s.go('ambient');
  assert.equal(s.st.override, null);
  assert.equal(s.shown, 'ambient');
  s.go('watch');
  assert.equal(s.st.override, 'watch');
  s.calm();
  assert.equal(s.shown, 'watch');
});

test('keepShown: the calm director surface means follow, an urgent one is kept, Settings is never kept', () => {
  const st = startScreen(null, 0);
  keepShown(st, 'ambient', { surface: 'ambient' });
  assert.equal(st.override, null);
  keepShown(st, 'watch', { surface: 'agents' });
  assert.equal(st.override, 'watch');
  st.jumped = true;
  keepShown(st, 'agents', { surface: 'agents', pinned: null, urgent: true });
  assert.equal(st.override, 'agents');
  assert.equal(st.jumped, false);
  keepShown(st, 'settings', { surface: 'agents' });
  assert.equal(st.override, 'agents');
  keepShown(st, 'watch', null);
  assert.equal(st.override, 'watch');
});

test('holds are named and idempotent; choosing another surface ends them, the same one keeps them', () => {
  const st = startScreen(null, 0);
  assert.equal(takeHold(st, 'a', 'ambient'), true);
  assert.equal(takeHold(st, 'a', 'watch'), false); // idempotent, frozen screen unchanged
  assert.equal(takeHold(st, 'b', 'watch'), false);
  assert.equal(st.frozen, 'ambient');
  assert.equal(st.holdCount, 2);
  assert.equal(dropHold(st, 'a'), false);
  assert.equal(dropHold(st, 'a'), false);
  assert.equal(dropHold(st, 'zz'), false);
  assert.equal(st.frozen, 'ambient');
  assert.equal(dropHold(st, 'b'), true);
  assert.equal(st.frozen, null);
  assert.equal(st.holdCount, 0);

  takeHold(st, 'a', 'ambient');
  assert.equal(chooseLocal(st, 'ambient', 'ambient', null), false); // same surface: hold stays
  assert.equal(st.holdCount, 1);
  assert.equal(chooseLocal(st, 'watch', 'ambient', null), true); // another surface: every hold ends
  assert.equal(st.holdCount, 0);
  assert.equal(st.frozen, null);
  assert.equal(chooseLocal(st, 'agents', 'watch', null), false); // nothing to drop
  assert.equal(clearHolds(st), false);

  // the shown screen chosen under a hold while a jump waits for the release: the deferred jump is cancelled
  const s = on('ambient');
  s.hold();
  s.wait();
  s.go('ambient');
  assert.equal(s.st.jumped, false);
  s.release();
  assert.equal(s.shown, 'ambient');
});

test('unregistered surfaces fall back to the default, then to the first registered one', () => {
  const st = startScreen(null, 0);
  st.override = null;
  assert.equal(wantedSurface(st, { surface: 'nope' }, known, 'agents'), 'ambient');
  st.override = 'gone';
  assert.equal(wantedSurface(st, { surface: 'watch' }, known, 'agents'), 'ambient');
  const noDefault = (id: string) => id === 'agents';
  assert.equal(wantedSurface(st, { surface: 'watch' }, noDefault, 'agents'), 'agents');
  assert.equal(wantedSurface(st, null, () => false, null), 'ambient');
  st.override = 'watch';
  st.jumped = true;
  assert.equal(wantedSurface(st, { surface: 'nope', pinned: null, urgent: true }, known, 'agents'), 'ambient');
});
