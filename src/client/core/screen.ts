/*
 * Which surface the shell shows: the rules, as pure functions over one small state object (no DOM, no storage,
 * no timers; the host test suite loads this file, hence the `.js` import). The Shell owns one ScreenState and
 * calls these at the matching moments; test/client-screen.test.ts walks the scenarios. ES5 style.
 *
 *   frozen (a hold is active)  >  a jump (urgent)  >  override (a local choice)  >  the director's surface  >  DEFAULT_SURFACE
 *
 * - The screen changes by itself in one case only: the director turns `urgent` (an agent waits for the user's
 *   answer). The tablet then JUMPS to the director's surface. The local choice underneath is not touched, so when
 *   the wait is over (the director is no longer urgent) the screen the user was on comes back by itself. Waits that
 *   follow each other keep the same screen to come back to. Choosing ANOTHER screen during a jump ends the jump
 *   there (the user stays on what they chose).
 * - Nothing else moves the screen: an agent working or finishing, a video playing, the recommendation going back to
 *   standby. Only a pin set or cleared on the host (a changed `pinned`) hands the screen back to the director.
 * - A page load starts on the standby screen as a local choice (`standbyStart`), except right after a reload the
 *   app asked for itself: then the `stay` marker (written by stayMarker, at most STAY_MAX_AGE old, read once)
 *   brings back the screen that was showing. The first director state after a load only records the director (no
 *   jump), except that a pinned screen outranks the default standby start (not a restored one).
 * - In Settings a new wait is only remembered (no jump; leaving Settings is a local choice). Under a hold the jump is
 *   noted but the frozen screen wins, so it shows only when the last hold ends, and only if the wait is still on.
 *   A pin changed under a hold or in Settings is only remembered.
 * - An unregistered surface falls back to DEFAULT_SURFACE (then to the first registered one).
 */
import { DEFAULT_SURFACE } from '../../shared/protocol.js';

/** A reload marker older than this was not left by a reload the app just made. */
export var STAY_MAX_AGE = 30000;

export interface ScreenState {
  /** The user's local choice (rail / attention bar / start screen); null = follow the director. */
  override: string | null;
  /** The page started on the standby screen by default (not restored after a reload); only then may a pin outrank it. */
  standbyStart: boolean;
  /** The director's surface as last seen; null until the first state arrives. */
  lastDirector: string | null;
  /** The director's pin as last seen. */
  lastPinned: string | null;
  /** Whether the director was urgent when last seen. */
  lastUrgent: boolean;
  /** This tablet jumped to the director's surface for a wait; `override` is still the screen to come back to. */
  jumped: boolean;
  /** The surface shown when the first hold was taken; it stays until every hold is released. */
  frozen: string | null;
  holds: { [token: string]: boolean };
  holdCount: number;
}

/** The part of the director slice these rules read. */
export interface DirectorView {
  surface: string;
  pinned?: string | null;
  /** Something waits for the user's answer on `surface` (the host never sets it while a pin is set). */
  urgent?: boolean;
}

function pinOf(d: DirectorView): string | null {
  return typeof d.pinned === 'string' && d.pinned !== '' ? d.pinned : null;
}

/** The director wants the user on its surface right now. */
function urgentNow(d: DirectorView | null): boolean {
  return !!d && d.urgent === true && pinOf(d) === null;
}

/** The marker left in storage right before an app-made reload (Settings is never restored: the screen before it is). */
export function stayMarker(shown: string, prev: string | null, known: (id: string) => boolean, nowMs: number): { stay: string; at: number } {
  if (shown === 'settings') shown = prev && known(prev) ? prev : DEFAULT_SURFACE;
  return { stay: shown, at: nowMs };
}

/** State at page load from the stored marker (already removed from storage by the caller). */
export function startScreen(saved: any, nowMs: number): ScreenState {
  var age = saved && typeof saved.at === 'number' ? nowMs - saved.at : -1;
  var stay = saved && typeof saved.stay === 'string' && saved.stay !== '' && age >= 0 && age < STAY_MAX_AGE ? (saved.stay as string) : null;
  return {
    override: stay || DEFAULT_SURFACE,
    standbyStart: !stay,
    lastDirector: null,
    lastPinned: null,
    lastUrgent: false,
    jumped: false,
    frozen: null,
    holds: {},
    holdCount: 0,
  };
}

/**
 * A director state arrived. THE RULE for when the screen moves by itself: only when a wait starts (the director
 * turns urgent), as a jump that ends when the wait does; and when the host's pin changes (the local choice yields).
 */
export function directorChanged(st: ScreenState, d: DirectorView | null): void {
  if (!d) return;
  var pinned = pinOf(d);
  var urgent = urgentNow(d);
  var first = st.lastDirector === null;
  var inSettings = st.override === 'settings';
  if (first) {
    // A screen pinned on purpose ("화면 고정") outranks the default standby start. A wait already on at load: no jump.
    if (pinned !== null && st.standbyStart) st.override = null;
  } else if (pinned !== st.lastPinned) {
    // A pin set or cleared on the host: the screen follows the director again (only remembered under a hold / in Settings).
    if (st.holdCount === 0 && !inSettings) st.override = null;
    st.jumped = false;
  } else if (urgent && !st.lastUrgent) {
    // A wait started: jump (a hold defers it, Settings ignores it). The local choice stays as the way back.
    if (!inSettings) st.jumped = true;
  }
  if (!urgent) st.jumped = false; // the wait is over: back to the local choice
  st.lastDirector = d.surface;
  st.lastPinned = pinned;
  st.lastUrgent = urgent;
}

/**
 * The user picked `id` locally (rail, banner, RZ, Settings button). Choosing the director's own surface when it is
 * not urgent means "follow the director" again; Settings is always a local choice. Choosing ANOTHER surface than the
 * one shown ends a jump (the user stays on their choice when the wait is over) and every hold (the old surface
 * unmounts); the same surface keeps them. Returns true when holds were dropped.
 */
export function chooseLocal(st: ScreenState, id: string, shown: string, d: DirectorView | null): boolean {
  if (id === shown && st.jumped && st.holdCount === 0) return false; // e.g. the attention bar tapped on the screen the jump opened
  var dropped = id !== shown ? clearHolds(st) : false;
  st.jumped = false;
  st.override = d && id === d.surface && id !== 'settings' && !urgentNow(d) ? null : id;
  return dropped;
}

/** The user confirmed something on the screen shown (e.g. a clock face): it stays after holds end. */
export function keepShown(st: ScreenState, shown: string, d: DirectorView | null): void {
  if (shown === 'settings') return;
  st.jumped = false;
  st.override = d && d.surface === shown && !urgentNow(d) ? null : shown;
}

/** A pin was set successfully: the pinned screen comes through the director, so a local choice yields to it. */
export function pinSet(st: ScreenState, target: string | null): void {
  if (target !== null) {
    st.override = null;
    st.jumped = false;
  }
}

/** Take a named hold (idempotent). The screen shown at the first hold stays. Returns true for the first hold. */
export function takeHold(st: ScreenState, token: string, shown: string): boolean {
  if (st.holds[token]) return false;
  st.holds[token] = true;
  if (st.holdCount++ === 0) {
    st.frozen = shown;
    return true;
  }
  return false;
}

/** Release a named hold (idempotent). Returns true when it was the last one (the shell then re-renders). */
export function dropHold(st: ScreenState, token: string): boolean {
  if (!st.holds[token]) return false;
  delete st.holds[token];
  if (--st.holdCount > 0) return false;
  st.holdCount = 0;
  st.frozen = null;
  return true;
}

/** Drop every hold (surface switch / error recovery). Returns true when there was any. */
export function clearHolds(st: ScreenState): boolean {
  var any = st.holdCount > 0;
  st.holds = {};
  st.holdCount = 0;
  st.frozen = null;
  return any;
}

/** The surface to show. `known` says whether a surface is registered; `first` is the first registered one. */
export function wantedSurface(st: ScreenState, d: DirectorView | null, known: (id: string) => boolean, first: string | null): string {
  var jump = st.jumped && d && urgentNow(d) ? d.surface : null;
  var want = st.frozen || jump || st.override || (d ? d.surface : DEFAULT_SURFACE);
  if (known(want)) return want;
  if (known(DEFAULT_SURFACE)) return DEFAULT_SURFACE;
  return first || DEFAULT_SURFACE;
}
