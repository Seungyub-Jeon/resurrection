/*
 * Face `pendulum`: a pendulum wave. N (9..15) ink rods hang from a rail, pendulum k swings (24 + k) times per
 * minute, so they start in a line at second 0, ripple into travelling waves and criss-cross patterns, and are
 * back in one line at the next minute: the realignment is the minute tick. HH:MM stands above the rail.
 *
 * Time encoding: minutes = the realignment (one line); seconds = the wave pattern itself (angle_k is a pure
 * function of host time, so it is right after any sleep/remount); hours/minutes = the large text readout.
 *
 * Motion (default, USE_RAF = false): one CSS animation per rod, `alternate` between +A and -A with half the
 * pendulum's period, a sine-like ease and a negative delay derived from host time. It runs on the compositor
 * (transform only). Every minute (all rods aligned anyway) the animations are restarted by swapping between two
 * identical @keyframes names, so any clock drift is erased invisibly. USE_RAF = true selects the comparison
 * version: the host's shared rAF loop (<= 30 fps) sets rotate() on the rods from pendulumAngle().
 */
import { AMP_DEG, cssDelaySec, legSec, minuteSeconds, pendulumAngle, pendulumLayout, type PendulumLayout } from './pendulum-model';
import type { ClockFace, ClockFaceBox, ClockFaceEnv, ClockTime } from './types';
import { clear as empty, div } from '../../../core/dom';
import { pad2 } from '../../../core/text';

var USE_RAF = false;

export function createPendulumFace(): ClockFace {
  var root: HTMLElement | null = null;
  var reduced = false;
  var lay: PendulumLayout | null = null;
  var rods: HTMLElement[] = [];
  var timeEl: HTMLElement | null = null;
  var ampmEl: HTMLElement | null = null;
  var syncedMinute = -1;
  var swap = 0;
  var shownTime = '';
  var shownAmpm = '';

  function clear(): void {
    empty(root as HTMLElement);
    rods = [];
    timeEl = null;
    ampmEl = null;
    shownTime = '';
    shownAmpm = '';
    syncedMinute = -1;
  }

  function build(box: ClockFaceBox): void {
    var r = root as HTMLElement;
    clear();
    if (!(box.w >= 50 && box.h >= 50)) {
      lay = null;
      return; // too small to draw anything sensible
    }
    var l = pendulumLayout(box.w, box.h);
    lay = l;
    timeEl = div('cf-pendulum-time rz-1line', r);
    var ts = timeEl.style;
    ts.left = '0px';
    ts.width = box.w + 'px';
    ts.top = l.timeTop + 'px';
    ts.height = l.timeH + 'px';
    ts.lineHeight = l.timeH + 'px';
    ts.fontSize = l.timeFs + 'px';
    ampmEl = div('cf-pendulum-ampm rz-1line', r);
    var as = ampmEl.style;
    as.fontSize = l.ampmFs + 'px';
    as.height = Math.round(l.ampmFs * 1.3) + 'px';
    as.lineHeight = Math.round(l.ampmFs * 1.3) + 'px';
    as.top = l.timeTop + Math.round(l.timeH * 0.12) + 'px';
    as.left = Math.min(box.w - Math.round(l.ampmFs * 3.2), Math.round((box.w + l.timeW) / 2) + Math.round(l.ampmFs * 0.5)) + 'px';
    as.width = Math.round(l.ampmFs * 3) + 'px';
    var rail = div('cf-pendulum-rail', r);
    rail.style.left = l.railLeft + 'px';
    rail.style.top = l.railY + 'px';
    rail.style.width = l.railW + 'px';
    rail.style.height = l.railH + 'px';
    for (var k = 0; k < l.n; k++) {
      var rod = div('cf-pendulum-rod', r);
      var rs = rod.style;
      rs.left = l.xs[k] - Math.floor(l.rodW / 2) + 'px';
      rs.top = l.rodTop + 'px';
      rs.width = l.rodW + 'px';
      rs.height = l.rodLen + 'px';
      var bob = div('cf-pendulum-bob' + (k % 2 === 1 ? ' is-alt' : ''), rod);
      var bs = bob.style;
      bs.width = l.bob + 'px';
      bs.height = l.bob + 'px';
      bs.left = Math.floor((l.rodW - l.bob) / 2) + 'px';
      bs.top = l.rodLen - Math.floor(l.bob / 2) + 'px';
      rods.push(rod);
    }
  }

  function setRod(rod: HTMLElement, k: number, u: number, run: boolean): void {
    var st: any = rod.style;
    if (!run) {
      st.webkitAnimationName = 'none';
      st.animationName = 'none';
      return;
    }
    var name = swap % 2 === 0 ? 'cf-pendulum-a' : 'cf-pendulum-b';
    var dur = legSec(k) + 's';
    var delay = cssDelaySec(k, u) + 's';
    st.webkitAnimationName = name;
    st.animationName = name;
    st.webkitAnimationDuration = dur;
    st.animationDuration = dur;
    st.webkitAnimationDelay = delay;
    st.animationDelay = delay;
  }

  /** (Re)start every rod's animation at the phase of host time `t`. */
  function sync(t: ClockTime): void {
    if (!lay) return;
    swap++;
    var u = minuteSeconds(t.s, t.ms);
    for (var k = 0; k < rods.length; k++) setRod(rods[k], k, u, true);
    syncedMinute = Math.floor(t.epochMs / 60000);
  }

  function rest(): void {
    for (var k = 0; k < rods.length; k++) {
      var st: any = rods[k].style;
      st.webkitAnimationName = 'none';
      st.animationName = 'none';
      st.webkitTransform = 'rotate(0deg)';
      st.transform = 'rotate(0deg)';
    }
  }

  function showTime(t: ClockTime): void {
    var h12 = t.h % 12 === 0 ? 12 : t.h % 12;
    var txt = pad2(h12) + ':' + pad2(t.m);
    if (txt !== shownTime && timeEl) {
      shownTime = txt;
      timeEl.textContent = txt;
    }
    var label = t.h < 12 ? '오전' : '오후';
    if (label !== shownAmpm && ampmEl) {
      shownAmpm = label;
      ampmEl.textContent = label;
    }
  }

  function showMotion(t: ClockTime): void {
    if (reduced) {
      rest();
      return;
    }
    if (USE_RAF) return;
    var minute = Math.floor(t.epochMs / 60000);
    if (minute !== syncedMinute) sync(t);
  }

  var face: ClockFace = {
    id: 'pendulum',
    title: '진자 물결',
    description: '1분마다 한 줄로 모입니다',
    mount: function (r: HTMLElement, box: ClockFaceBox, t: ClockTime, env: ClockFaceEnv): void {
      root = r;
      reduced = env.reducedMotion;
      build(box);
      showTime(t);
      showMotion(t);
    },
    tick: function (t: ClockTime, animate: boolean): void {
      void animate; // the phase is a pure function of host time: nothing to snap
      showTime(t);
      showMotion(t);
    },
    resize: function (box: ClockFaceBox, t: ClockTime): void {
      build(box);
      showTime(t);
      showMotion(t);
    },
    unmount: function (): void {
      rods = [];
      timeEl = null;
      ampmEl = null;
      lay = null;
      root = null;
    },
  };
  if (USE_RAF) {
    face.frame = function (t: ClockTime): void {
      if (reduced) return;
      var u = minuteSeconds(t.s, t.ms);
      for (var k = 0; k < rods.length; k++) {
        var tf = 'rotate(' + pendulumAngle(k, u, AMP_DEG).toFixed(2) + 'deg)';
        var st: any = rods[k].style;
        st.webkitTransform = tf;
        st.transform = tf;
      }
    };
  }
  return face;
}
