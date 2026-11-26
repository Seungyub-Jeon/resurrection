/*
 * Face `clockclock` (after "ClockClock 24" by Humans since 1982): 24 square dials, 8 columns x 3 rows, each with two
 * thick hands. A digit is a 2x3 block of dials whose hands draw its strokes (clockclock-model.ts has the angle
 * table). At rest the wall reads HH:MM. The change is ANTICIPATED: at :51 (the first tick at or after it) the next
 * minute's targets are computed and every hand gets its own transition-duration (6.2-8.75 s) and transition-delay so that
 * it LANDS exactly at :00.0 (the long left hands start first: a wave from left to right; a hand that would barely move
 * gets an extra full turn). A hand is magenta only while it is on its way (a CSS keyframe animation with the same
 * duration/delay). Mounting or waking inside the window shortens the durations to land on time, under 1 s it snaps.
 * Between minutes: a row of 8 small dials under the wall sweeps the seconds as a travelling spiral, and at :12 :24 :36
 * the parked dials spin once (finished by :44, well before the window).
 *
 *
 * Motion is CSS transitions on rotate() with ever-increasing angles (direction is always stable), driven from
 * tick() only: no timers, no rAF. All geometry is whole pixels from the box; nothing is read back from the DOM.
 */
import { clockLayout, digitsOf, isParked, planHands, scheduleHand, targetsOf, travelDuration, waveDelay, WINDOW_START, type CCLayout, type Pair } from './clockclock-model';
import type { ClockFace, ClockFaceBox, ClockFaceEnv, ClockTime } from './types';
import { div, place } from '../../../core/dom';
import { pad2 } from '../../../core/text';

var EASE = 'cubic-bezier(0.45, 0, 0.2, 1)';

export function createClockclockFace(): ClockFace {
  var root: HTMLElement | null = null;
  var wall: HTMLElement | null = null;
  var lay: CCLayout | null = null;
  var hands: HTMLElement[] = []; // 48: clock i has hands 2i, 2i+1
  var glows: HTMLElement[] = []; // the magenta layer inside each hand (animated by opacity: keyframes cannot carry theme colours)
  var ang: number[] = []; // accumulated compass angle of each hand
  var minis: HTMLElement[] = [];
  var miniAng: number[] = [];
  var shown = '';
  var lastSec = -1;
  var landing = ''; // key the hands are heading to (scheduled before the boundary), '' when none
  var soonOn = false;
  var reduced = false;

  function setHand(el: HTMLElement, deg: number, dur: number, delay: number): void {
    var s = el.style;
    if (dur <= 0) s.transition = 'none';
    else s.transition = 'transform ' + dur + 's ' + EASE + ' ' + delay + 's, opacity 0.6s linear ' + delay + 's';
    s.transform = 'rotate(' + (deg - 90) + 'deg)';
  }

  function build(box: ClockFaceBox): void {
    var r = root as HTMLElement;
    lay = null;
    hands = [];
    glows = [];
    minis = [];
    if (!(box.w >= 50 && box.h >= 50)) return; // tiny or zero box: draw nothing
    lay = clockLayout(box.w, box.h);
    var l = lay;
    wall = div('cf-clockclock-wall', r);
    place(wall, l.left, l.top, l.width, l.height);
    hands = [];
    ang = [];
    var back = Math.floor(l.th / 2);
    for (var i = 0; i < 24; i++) {
      var c = l.cells[i];
      var cellEl = div('cf-clockclock-cell', wall);
      place(cellEl, c.x, c.y, l.cell + 1, l.cell + 1);
      var cx = Math.floor(l.cell / 2);
      for (var k = 0; k < 2; k++) {
        var hd = div('cf-clockclock-hand', cellEl);
        // the hand lies along +x from the pivot (which sits `back` px inside its left end) and turns about the pivot
        place(hd, cx - back, cx - Math.floor(l.th / 2), l.len + back, l.th);
        hd.style.transformOrigin = back + 'px 50%';
        hands.push(hd);
        glows.push(div('cf-clockclock-glow', hd));
        ang.push(P0);
      }
    }
    minis = [];
    miniAng = [];
    var mh = Math.max(2, Math.round(l.mini * 0.14));
    var mlen = Math.floor(l.mini * 0.4);
    var mc = Math.floor(l.mini / 2);
    for (var q = 0; q < l.minis.length; q++) {
      var me = div('cf-clockclock-mini', wall);
      place(me, l.minis[q].x, l.minis[q].y, l.mini + 1, l.mini + 1);
      var mhand = div('cf-clockclock-sec', me);
      var mb = Math.floor(mh / 2);
      place(mhand, mc - mb, mc - Math.floor(mh / 2), mlen + mb, mh);
      mhand.style.transformOrigin = mb + 'px 50%';
      minis.push(mhand);
      miniAng.push(0);
    }
  }

  var P0 = 225;

  /** The new wall at once (first render, wake, resize, reduced motion). */
  function snap(key: string): void {
    var tg = targetsOf(digitsOf(+key.substr(0, 2), +key.substr(2, 2)));
    for (var i = 0; i < 24; i++) {
      applyPark(i, tg[i]);
      for (var k = 0; k < 2; k++) {
        var base = Math.floor(ang[2 * i + k] / 360) * 360;
        ang[2 * i + k] = base + tg[i][k];
        setHand(hands[2 * i + k], ang[2 * i + k], 0, 0);
        glows[2 * i + k].style.animation = 'none';
      }
    }
    shown = key;
  }

  function applyPark(i: number, p: Pair, _remain?: number): void {
    var on = isParked(p);
    for (var k = 0; k < 2; k++) {
      var el = hands[2 * i + k];
      var has = el.className.indexOf(' is-park') >= 0;
      if (on && !has) el.className += ' is-park';
      else if (!on && has) el.className = el.className.replace(' is-park', '');
    }
  }

  /**
   * Called from the tick at :51 (or the first tick after it): every hand is set to land on the NEXT minute's digits
   * exactly at :00.0. Hands that really have to move turn magenta when they start and return to ink after landing.
   */
  function schedule(t: ClockTime, nh: number, nm: number): void {
    var l = lay as CCLayout;
    var tg = targetsOf(digitsOf(nh, nm));
    var remain = 60 - (t.s + t.ms / 1000);
    for (var i = 0; i < 24; i++) {
      var c = l.cells[i];
      var mv = planHands(ang[2 * i], ang[2 * i + 1], tg[i], 90);
      applyPark(i, tg[i], remain);
      for (var k = 0; k < 2; k++) {
        var el = hands[2 * i + k];
        ang[2 * i + k] += mv.travel[k];
        var sc = scheduleHand(remain, travelDuration(c.col, c.row, k));
        var st = el.style;
        if (sc.dur <= 0) {
          st.transition = 'none';
        } else {
          var fade = Math.min(0.6, sc.dur);
          st.transition = 'transform ' + sc.dur + 's ' + EASE + ' ' + sc.delay + 's, opacity ' + fade + 's linear ' + (remain - fade) + 's';
        }
        st.transform = 'rotate(' + (ang[2 * i + k] - 90) + 'deg)';
        // magenta exactly while THIS hand is under way (the keyframes fade it in at its start and back to ink as it lands);
        // the two names alternate so that each minute restarts the animation without a reflow
        glows[2 * i + k].style.animation = sc.dur > 0 ? 'cf-cc-soon-' + (nm % 2 === 0 ? 'a' : 'b') + ' ' + sc.dur + 's linear ' + sc.delay + 's both' : 'none';
      }
    }
    landing = pad2(nh) + pad2(nm);
    soonOn = true;
  }

  function clearSoon(): void {
    soonOn = false;
    for (var i = 0; i < glows.length; i++) glows[i].style.animation = 'none';
  }

  function ripple(): void {
    var l = lay as CCLayout;
    var tg = targetsOf(digitsOf(+shown.substr(0, 2), +shown.substr(2, 2)));
    for (var i = 0; i < 24; i++) {
      if (!isParked(tg[i])) continue;
      var c = l.cells[i];
      for (var k = 0; k < 2; k++) {
        ang[2 * i + k] += 360;
        setHand(hands[2 * i + k], ang[2 * i + k], 5.5, waveDelay(c.col, c.row) * 0.8 + k * 0.5);
      }
    }
  }

  function seconds(t: ClockTime, animate: boolean): void {
    var cur = Math.floor(t.epochMs / 1000);
    var delta = lastSec < 0 ? 0 : cur - lastSec;
    var smooth = animate && !reduced && lastSec >= 0 && delta >= 1 && delta <= 2;
    lastSec = cur;
    for (var q = 0; q < minis.length; q++) {
      if (smooth) miniAng[q] += 6 * delta;
      else miniAng[q] = Math.floor(miniAng[q] / 360) * 360 + ((t.s * 6 + q * 45) % 360);
      var s = minis[q].style;
      s.transition = smooth ? 'transform ' + delta + 's linear' : 'none';
      s.transform = 'rotate(' + (miniAng[q] - 90) + 'deg)';
    }
  }

  function show(t: ClockTime, animate: boolean): void {
    if (!lay) return;
    var key = pad2(t.h) + pad2(t.m);
    var snapped = false;
    if (landing !== '' && key === landing) {
      shown = landing; // landed exactly on the boundary: nothing left to do
      landing = '';
    }
    if (shown === '' || !animate || reduced || key !== shown) {
      if (shown !== key || !animate) {
        snap(key);
        snapped = true;
      }
      landing = '';
    } else if (landing === '' && t.s > 0 && (t.s === 12 || t.s === 24 || t.s === 36)) {
      ripple();
    }
    if (soonOn && t.s < WINDOW_START) clearSoon();
    if (!reduced && t.s >= WINDOW_START && landing === '' && shown === key) {
      if (snapped && wall) void wall.offsetWidth; // the snap must be painted before the landing transitions start
      var n = t.m + 1;
      var nh = t.h;
      if (n === 60) {
        n = 0;
        nh = (t.h + 1) % 24;
      }
      schedule(t, nh, n);
    }
    seconds(t, animate);
  }

  return {
    id: 'clockclock',
    title: '시계들의 시계',
    description: '바늘들이 모여 숫자가 됩니다',
    mount: function (r: HTMLElement, box: ClockFaceBox, t: ClockTime, env: ClockFaceEnv): void {
      root = r;
      reduced = env.reducedMotion;
      shown = '';
      lastSec = -1;
      landing = '';
      soonOn = false;
      build(box);
      show(t, false);
    },
    tick: function (t: ClockTime, animate: boolean): void {
      show(t, animate);
    },
    resize: function (box: ClockFaceBox, t: ClockTime): void {
      var r = root as HTMLElement;
      while (r.firstChild) r.removeChild(r.firstChild);
      shown = '';
      lastSec = -1;
      landing = '';
      soonOn = false;
      build(box);
      show(t, false);
    },
    unmount: function (): void {
      hands = [];
      glows = [];
      minis = [];
      wall = null;
      lay = null;
      root = null;
    },
  };
}
