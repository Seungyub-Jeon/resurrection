/*
 * Tap and long-press on Touch Events, with mouse support and no double firing.
 *
 * - A touch that moves more than SLOP px is a scroll, not a tap.
 * - Holding for longPressMs fires onLongPress (and suppresses the tap).
 *   While holding, the element gets class `is-pressing`; long-press capable
 *   elements also get `is-holding` so CSS can animate a progress cue.
 * - Pointer cancellation (WCAG 2.5.2): nothing fires on down, only on release
 *   over the same control; sliding off the control (or scrolling) cancels.
 * - Keyboard / switch access: Enter or Space acts like a tap, and a held key
 *   like a long press. Disabled controls (aria-disabled) never act.
 * - After any touch, synthetic mouse events are ignored for GHOST_MS, and
 *   touchend calls preventDefault so the 300 ms delayed click never fires.
 */
import { cls } from './dom';
import { now, on } from './env';
import { guard, recoverNow, reportError } from './report';

export interface PressHandlers {
  onTap?: (e: Event) => void;
  onLongPress?: (e: Event) => void;
  /** Default 600 ms. */
  longPressMs?: number;
  /** A tap landed on a control that is currently disabled (aria-disabled): explain why, do not act. */
  onBlocked?: (e: Event) => void;
  /** Only for long-press capable controls: true when a hold starts, false when it ends (released, cancelled or fired). */
  onHoldChange?: (holding: boolean) => void;
}

var SLOP = 10;
var GHOST_MS = 800;
var lastTouchAt = 0;
var activity: Array<() => void> = [];

/** Register a callback fired on every user interaction (watchdog / dimming). */
export function onActivity(fn: () => void): void {
  activity.push(fn);
}

function noteActivity(): void {
  for (var i = 0; i < activity.length; i++) {
    try {
      activity[i]();
    } catch (e) {
      /* ignore */
    }
  }
}

/** True when the element or an ancestor is marked aria-disabled. */
function isDisabled(el: HTMLElement): boolean {
  var n: any = el;
  while (n && n.nodeType === 1) {
    if (n.getAttribute('aria-disabled') === 'true') return true;
    n = n.parentNode;
  }
  return false;
}

/** Bind tap / long-press to an element. Returns an unbind function. */
export function press(el: HTMLElement, handlers: PressHandlers): () => void {
  var longMs = handlers.longPressMs || 600;
  var startX = 0;
  var startY = 0;
  var active = false;
  var blocked = false;
  var rect: { left: number; top: number; right: number; bottom: number } | null = null;
  var longFired = false;
  var timer: any = null;
  var unbinds: Array<() => void> = [];
  /** Touch dispatch: an exception in any listener is reported and triggers the shell's recovery instead of wedging the page. */
  var onG = function (target: EventTarget, type: string, fn: (e: any) => void, passive?: boolean): () => void {
    return on(target, type, guard('input ' + type, fn), passive);
  };

  var holdingNow = false;
  function holdChange(on1: boolean): void {
    if (holdingNow === on1) return;
    holdingNow = on1;
    if (!handlers.onHoldChange) return;
    try {
      handlers.onHoldChange(on1);
    } catch (err) {
      reportError('hold handler: ' + String(err), err && (err as any).stack);
    }
  }

  function begin(x: number, y: number, e: Event): void {
    active = true;
    longFired = false;
    startX = x;
    startY = y;
    rect = el.getBoundingClientRect();
    blocked = isDisabled(el);
    if (blocked) return;
    cls(el, 'is-pressing', true);
    if (handlers.onLongPress) {
      cls(el, 'is-holding', true);
      holdChange(true);
      timer = setTimeout(function () {
        timer = null;
        if (!active) return;
        longFired = true;
        active = false;
        cls(el, 'is-pressing', false);
        cls(el, 'is-holding', false);
        holdChange(false);
        try {
          handlers.onLongPress!(e);
        } catch (err) {
          reportError('long-press handler: ' + String(err), err && (err as any).stack);
          recoverNow('long-press');
        }
      }, longMs);
    }
  }

  function cancel(): void {
    active = false;
    blocked = false;
    if (timer) clearTimeout(timer);
    timer = null;
    cls(el, 'is-pressing', false);
    cls(el, 'is-holding', false);
    holdChange(false);
  }

  function move(x: number, y: number): void {
    if (!active) return;
    if (Math.abs(x - startX) > SLOP || Math.abs(y - startY) > SLOP) {
      cancel();
      return;
    }
    // Finger slid off the control: cancel even within the slop.
    if (rect && (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom)) cancel();
  }

  function end(e: Event): void {
    var wasActive = active;
    var wasBlocked = blocked;
    cancel();
    try {
      if (wasActive && wasBlocked) {
        if (handlers.onBlocked) handlers.onBlocked(e);
        return;
      }
      if (wasActive && !longFired && handlers.onTap) handlers.onTap(e);
    } catch (err) {
      reportError('tap handler: ' + String(err), err && (err as any).stack);
      recoverNow('tap');
    }
  }

  // ---- touch
  unbinds.push(
    onG(
      el,
      'touchstart',
      function (e: TouchEvent) {
        lastTouchAt = now();
        noteActivity();
        if (e.touches.length > 1) {
          cancel();
          return;
        }
        var t = e.touches[0];
        begin(t.clientX, t.clientY, e);
      },
      true,
    ),
  );
  unbinds.push(
    onG(
      el,
      'touchmove',
      function (e: TouchEvent) {
        var t = e.touches[0];
        if (t) move(t.clientX, t.clientY);
      },
      true,
    ),
  );
  unbinds.push(
    onG(el, 'touchend', function (e: TouchEvent) {
      lastTouchAt = now();
      if (active || longFired) {
        // Swallow the compatibility mouse events and the delayed click.
        if (e.cancelable) e.preventDefault();
      }
      end(e);
    }),
  );
  unbinds.push(
    onG(el, 'touchcancel', function () {
      cancel();
    }),
  );

  // ---- mouse (desktop testing, Android with mouse); ignored right after touch
  unbinds.push(
    onG(el, 'mousedown', function (e: MouseEvent) {
      if (now() - lastTouchAt < GHOST_MS) return;
      if (e.button !== 0) return;
      noteActivity();
      begin(e.clientX, e.clientY, e);
    }),
  );
  unbinds.push(
    onG(el, 'mousemove', function (e: MouseEvent) {
      if (now() - lastTouchAt < GHOST_MS) return;
      move(e.clientX, e.clientY);
    }),
  );
  unbinds.push(
    onG(el, 'mouseup', function (e: MouseEvent) {
      if (now() - lastTouchAt < GHOST_MS) return;
      end(e);
    }),
  );
  unbinds.push(
    onG(el, 'mouseleave', function () {
      if (now() - lastTouchAt < GHOST_MS) return;
      cancel();
    }),
  );
  // ---- keyboard / switch access
  unbinds.push(
    onG(el, 'keydown', function (e: KeyboardEvent) {
      var k = e.key || (e.keyCode === 13 ? 'Enter' : e.keyCode === 32 ? ' ' : '');
      if (k !== 'Enter' && k !== ' ' && k !== 'Spacebar') return;
      if (e.preventDefault) e.preventDefault();
      if (e.repeat) return;
      noteActivity();
      if (!active) begin(0, 0, e);
    }),
  );
  unbinds.push(
    onG(el, 'keyup', function (e: KeyboardEvent) {
      var k = e.key || (e.keyCode === 13 ? 'Enter' : e.keyCode === 32 ? ' ' : '');
      if (k !== 'Enter' && k !== ' ' && k !== 'Spacebar') return;
      end(e);
    }),
  );
  unbinds.push(
    onG(el, 'blur', function () {
      cancel();
    }),
  );
  // Block the native click so links/buttons inside never double-act.
  unbinds.push(
    onG(el, 'click', function (e: MouseEvent) {
      e.preventDefault();
    }),
  );

  return function () {
    cancel();
    for (var i = 0; i < unbinds.length; i++) unbinds[i]();
    unbinds = [];
  };
}

/** Track any interaction anywhere (for idle detection), without handling it. */
export function watchGlobalActivity(): void {
  on(document, 'touchstart', noteActivity, true);
  on(document, 'mousedown', function () {
    if (now() - lastTouchAt >= GHOST_MS) noteActivity();
  });
  on(document, 'keydown', noteActivity);
}

export var input = { press: press, onActivity: onActivity };
export type Input = typeof input;
