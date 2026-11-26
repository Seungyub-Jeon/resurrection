/*
 * The jog dial: a large ring you turn with one finger, with the play/pause
 * button in its hub.
 *
 * Feel:
 *  - Turning is relative: wherever the finger lands, the first movement is
 *    zero, then clockwise advances and anticlockwise rewinds. No jump on touch.
 *  - Sensitivity depends on WHERE you touch, fixed for the whole gesture:
 *    near the hub one revolution is ~15 s (frame-level control), at the rim
 *    ~150 s. The spread is exponential, so the middle feels like "normal".
 *  - The ring's tick marks turn with the finger, so you see the motion even
 *    when the picture lags. The label shows the current ratio.
 *  - Seeks go out while turning (about 6 per second) so you hear where you
 *    are, and once more on release.
 */
import { cls, h, text, transform } from '../../core/dom';
import { now, on } from '../../core/env';
import { clamp, fmtDelta } from './util';

export interface JogOptions {
  /** Playhead the gesture starts from (already interpolated). */
  getPos(): number;
  getDuration(): number | null;
  /** Ask the host to seek. `final` is true on release. */
  send(to: number, final: boolean): void;
  /** Called when a gesture begins/ends so the surface can freeze its own position display. */
  onActive(active: boolean): void;
}

export interface Jog {
  el: HTMLElement;
  hub: HTMLElement;
  setDisabled(d: boolean): void;
  /** Target position while a gesture is running (or just ended and not yet confirmed), else null. */
  display(): number | null;
  /** Drop the post-release hold (the server has confirmed). */
  release(): void;
  holding(): boolean;
  /** Stop the send timer and drop document listeners (the surface is going away mid-gesture). */
  destroy(): void;
}

var R_HUB = 56; // px from centre where the hub ends
var SEC_PER_REV_MIN = 15;
var SEC_PER_REV_MAX = 150;
var SEND_EVERY_MS = 160;
var HOLD_MS = 1400;
var TICKS = 60;

export function createJog(opts: JogOptions): Jog {
  var ticks = h('div.wt-ticks');
  for (var i = 0; i < TICKS; i++) {
    var t = h('div.wt-tick' + (i % 5 === 0 ? '.is-major' : ''));
    transform(t, 'rotate(' + i * (360 / TICKS) + 'deg)');
    ticks.appendChild(t);
  }
  var readout = h('div.rz-1line.wt-jog-read');
  var ratio = h('div.rz-1line.wt-jog-ratio');
  var hub = h('div.wt-hub', { role: 'button', 'aria-label': '재생 또는 일시정지' }, [h('div.wt-hub-icon', { 'aria-hidden': 'true' })]);
  var ring = h('div.wt-ring', { 'aria-hidden': 'true' }, [ticks, h('div.wt-pointer'), h('div.wt-jog-label', null, [readout, ratio])]);
  var el = h('div.wt-dial', null, [ring, hub]);

  var disabled = false;
  var active = false;
  var cx = 0;
  var cy = 0;
  var lastAngle = 0;
  var total = 0; // accumulated rotation (radians)
  var startPos = 0;
  var spr = 60;
  var target = 0;
  var sentTarget = -1;
  var sendTimer: any = null;
  var holdUntil = 0;
  var lastTouchAt = 0;
  var ringRot = 0;

  function angleOf(x: number, y: number): number {
    return Math.atan2(y - cy, x - cx);
  }

  function begin(x: number, y: number): void {
    if (disabled || active) return;
    var rect = ring.getBoundingClientRect();
    cx = rect.left + rect.width / 2;
    cy = rect.top + rect.height / 2;
    var rim = rect.width / 2;
    var dx = x - cx;
    var dy = y - cy;
    var r = Math.sqrt(dx * dx + dy * dy);
    if (r < R_HUB * 0.9) return; // the hub is the play button, not the jog
    var f = clamp((r - R_HUB) / (rim - R_HUB), 0, 1);
    spr = SEC_PER_REV_MIN * Math.pow(SEC_PER_REV_MAX / SEC_PER_REV_MIN, f);
    lastAngle = angleOf(x, y);
    total = 0;
    startPos = opts.getPos();
    target = startPos;
    sentTarget = -1;
    active = true;
    holdUntil = 0;
    cls(el, 'is-jog', true);
    text(ratio, '한 바퀴 ' + (spr < 120 ? Math.round(spr) + '초' : Math.round(spr / 6) / 10 + '분'));
    text(readout, '');
    opts.onActive(true);
    sendTimer = setInterval(function () {
      if (target !== sentTarget) {
        sentTarget = target;
        opts.send(target, false);
      }
    }, SEND_EVERY_MS);
  }

  function move(x: number, y: number): void {
    if (!active) return;
    var a = angleOf(x, y);
    var d = a - lastAngle;
    if (d > Math.PI) d -= 2 * Math.PI;
    else if (d < -Math.PI) d += 2 * Math.PI;
    lastAngle = a;
    total += d;
    var dur = opts.getDuration();
    var raw = startPos + (total / (2 * Math.PI)) * spr;
    target = clamp(raw, 0, dur && dur > 0 ? Math.max(0, dur - 0.25) : 1e9);
    ringRot = (total * 180) / Math.PI;
    transform(ticks, 'rotate(' + ringRot.toFixed(1) + 'deg)');
    text(readout, fmtDelta(target - startPos));
  }

  function end(): void {
    if (!active) return;
    active = false;
    if (sendTimer) clearInterval(sendTimer);
    sendTimer = null;
    cls(el, 'is-jog', false);
    text(readout, '');
    text(ratio, '');
    holdUntil = now() + HOLD_MS;
    if (Math.abs(target - startPos) > 0.01 || sentTarget >= 0) opts.send(target, true);
    opts.onActive(false);
  }

  // touch
  on(ring, 'touchstart', function (e: TouchEvent) {
    lastTouchAt = now();
    if (e.touches.length !== 1) return;
    var t0 = e.touches[0];
    begin(t0.clientX, t0.clientY);
    if (active && e.cancelable) e.preventDefault();
  });
  on(ring, 'touchmove', function (e: TouchEvent) {
    if (!active) return;
    var t1 = e.touches[0];
    if (t1) move(t1.clientX, t1.clientY);
    if (e.cancelable) e.preventDefault();
  });
  on(ring, 'touchend', function (e: TouchEvent) {
    lastTouchAt = now();
    if (active && e.cancelable) e.preventDefault();
    end();
  });
  on(ring, 'touchcancel', function () {
    end();
  });
  // mouse (desktop testing); ignored right after a touch
  var unMove: any = null;
  var unUp: any = null;
  on(ring, 'mousedown', function (e: MouseEvent) {
    if (now() - lastTouchAt < 800 || e.button !== 0) return;
    begin(e.clientX, e.clientY);
    if (!active) return;
    unMove = on(document, 'mousemove', function (ev: MouseEvent) {
      move(ev.clientX, ev.clientY);
    });
    unUp = on(document, 'mouseup', function () {
      if (unMove) unMove();
      if (unUp) unUp();
      unMove = unUp = null;
      end();
    });
  });

  return {
    el: el,
    hub: hub,
    setDisabled: function (d: boolean): void {
      disabled = d;
      cls(el, 'is-disabled', d);
    },
    display: function (): number | null {
      if (active || now() < holdUntil) return target;
      return null;
    },
    release: function (): void {
      holdUntil = 0;
    },
    holding: function (): boolean {
      return active || now() < holdUntil;
    },
    destroy: function (): void {
      active = false;
      if (sendTimer) clearInterval(sendTimer);
      sendTimer = null;
      if (unMove) unMove();
      if (unUp) unUp();
      unMove = unUp = null;
    },
  };
}
