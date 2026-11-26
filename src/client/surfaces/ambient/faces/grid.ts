/*
 * Face `grid`: the minute being used up. A 10 x 6 lattice of 60 ruled cells is the seconds of the current
 * minute: one ink block per second in reading order (the newest in the accent, popping in with a 250 ms scale),
 * the finished row pulses solid on every 10th second, and the lattice clears in an ordered wave (staggered
 * delays, <= 0.8 s) that starts at the :59 tick and ENDS at :00.0, where the first cell of the new minute appears. HH and MM stand in large ruled cells beside (landscape) or above
 * (stacked); a thin 60-cell strip under the lattice shows the minutes of the hour.
 *
 * Time encoding: seconds = filled cells (s + 1, newest accent); minutes = the strip (+ the MM cell); hours = the
 * HH cell. Everything is derived from host time at each tick, so it is right after any sleep/remount. Motion is
 * CSS only (opacity/transform), no timers, no rAF. reducedMotion: blocks appear without the pop, pulse or wipe.
 */
import { CELLS, COLS, ROWS, cellOfSecond, gridLayout, rowCompletedAt, wipeDelayMs, wipeSpanMs, type GridLayout } from './grid-model';
import type { ClockFace, ClockFaceBox, ClockFaceEnv, ClockTime } from './types';
import { clear as empty, div, place } from '../../../core/dom';
import { pad2 } from '../../../core/text';

var WIPE_MAX_MS = 800; // longest sweep (the tick at :59 starts it)
var FADE_MS = 120; // = the .cf-grid-fill opacity transition
var SLACK_MS = 20; // the last cell is gone this long before :00.0

export function createGridFace(): ClockFace {
  var root: HTMLElement | null = null;
  var reduced = false;
  var lay: GridLayout | null = null;
  var fills: HTMLElement[] = [];
  var states: string[] = []; // '' off, ' is-on', ' is-new'
  var rows: HTMLElement[] = [];
  var stripCells: HTMLElement[] = [];
  var hhText: HTMLElement | null = null;
  var mmText: HTMLElement | null = null;
  var ampm: HTMLElement | null = null;
  var shownMinuteKey = -1;
  var shownSec = -1;
  var shownMin = -1;
  var shownHm = '';

  function clear(): void {
    empty(root as HTMLElement);
    fills = [];
    states = [];
    rows = [];
    stripCells = [];
    hhText = null;
    mmText = null;
    ampm = null;
    shownMinuteKey = -1;
    shownSec = -1;
    shownMin = -1;
    shownHm = '';
  }

  function numCell(r: HTMLElement, rc: { x: number; y: number; w: number; h: number }, l: GridLayout): HTMLElement {
    var cell = div('cf-grid-num', r);
    place(cell, rc.x, rc.y, rc.w, rc.h);
    var ih = rc.h - 6;
    var tx = div('cf-grid-numtext rz-1line', cell);
    tx.style.width = rc.w - 6 + 'px';
    tx.style.height = ih + 'px';
    tx.style.lineHeight = ih + 'px';
    tx.style.fontSize = l.numFs + 'px';
    return tx;
  }

  function build(box: ClockFaceBox): void {
    var r = root as HTMLElement;
    clear();
    if (!(box.w >= 50 && box.h >= 50)) {
      lay = null;
      return;
    }
    var l = gridLayout(box.w, box.h);
    lay = l;
    hhText = numCell(r, l.hh, l);
    mmText = numCell(r, l.mm, l);
    ampm = div('cf-grid-ampm rz-1line', hhText.parentNode as HTMLElement);
    ampm.style.fontSize = l.labelFs + 'px';
    ampm.style.height = Math.round(l.labelFs * 1.3) + 'px';
    ampm.style.width = Math.round(l.labelFs * 4) + 'px';
    ampm.style.left = Math.round(l.labelFs * 0.7) + 'px';
    ampm.style.top = Math.round(l.labelFs * 0.5) + 'px';
    var lat = div('cf-grid-lattice', r);
    place(lat, l.grid.x, l.grid.y, l.grid.w, l.grid.h);
    var inset = Math.max(3, Math.round(l.cell * 0.12));
    for (var i = 0; i < CELLS; i++) {
      var p = cellOfSecond(i);
      var c = div('cf-grid-cell', lat);
      place(c, l.gap + p.col * (l.cell + l.gap), l.gap + p.row * (l.cell + l.gap), l.cell, l.cell);
      var f = div('cf-grid-fill', c);
      place(f, inset, inset, Math.max(1, l.cell - 2 * inset), Math.max(1, l.cell - 2 * inset));
      fills.push(f);
      states.push('');
    }
    for (var q = 0; q < ROWS; q++) {
      var row = div('cf-grid-row', lat);
      place(row, 0, l.gap + q * (l.cell + l.gap), l.grid.w, l.cell);
      rows.push(row);
    }
    var sw = l.strip.w;
    var sp = div('cf-grid-strip', r);
    place(sp, l.strip.x, l.strip.y, l.strip.w, l.strip.h);
    for (var k = 0; k < 60; k++) {
      var left = Math.floor((k * sw) / 60);
      var right = Math.floor(((k + 1) * sw) / 60);
      var sc = div('cf-grid-sc', sp);
      place(sc, left, 0, Math.max(1, right - left - 1), l.strip.h);
      stripCells.push(sc);
    }
    void COLS;
  }

  function setState(i: number, st: string): void {
    if (states[i] === st) return;
    states[i] = st;
    fills[i].className = 'cf-grid-fill' + st;
  }

  function clearPulses(): void {
    for (var q = 0; q < rows.length; q++) rows[q].className = 'cf-grid-row';
  }

  function setDelay(i: number, ms: number): void {
    var st: any = fills[i].style;
    st.webkitTransitionDelay = ms + 'ms';
    st.transitionDelay = ms + 'ms';
  }

  function showStatic(s: number): void {
    for (var i = 0; i < CELLS; i++) {
      setDelay(i, 0);
      setState(i, i < s ? ' is-on' : i === s ? ' is-new is-still' : '');
    }
    clearPulses();
  }

  /** The tick at :59 starts the sweep so that it ENDS at :00.0: cell i fades out after wipeDelayMs(i). */
  function startSweep(t: ClockTime): void {
    var span = wipeSpanMs(t.ms, FADE_MS, SLACK_MS, WIPE_MAX_MS);
    for (var i = 0; i < CELLS; i++) {
      if (states[i] === '') continue;
      setDelay(i, wipeDelayMs(i, span));
      setState(i, i === CELLS - 1 ? ' is-fade-new' : '');
    }
    clearPulses();
  }

  function showSeconds(t: ClockTime, animate: boolean): void {
    var s = t.s;
    var key = Math.floor(t.epochMs / 60000);
    if (key !== shownMinuteKey) {
      var first = shownMinuteKey === -1;
      shownMinuteKey = key;
      if (first || !animate || reduced || s > 1) {
        showStatic(s);
      } else {
        // normally the lattice is already empty (swept from :59); a missed :59 tick falls back to a quick sweep here
        for (var i = 1; i < CELLS; i++) {
          if (states[i] === '') continue;
          setDelay(i, wipeDelayMs(i, 300));
          setState(i, '');
        }
        clearPulses();
        setDelay(0, 0);
        states[0] = '';
        setState(0, ' is-new');
        for (var j = 1; j <= s; j++) setState(j, j === s ? ' is-new' : ' is-on');
      }
      shownSec = s;
      return;
    }
    if (s === shownSec) return;
    if (reduced || !animate || s < shownSec) {
      showStatic(s);
      shownSec = s;
      return;
    }
    for (var n = shownSec; n < s; n++) setState(n, ' is-on');
    for (var m2 = shownSec + 1; m2 < s; m2++) {
      setDelay(m2, 0);
      setState(m2, ' is-on');
    }
    setDelay(s, 0);
    setState(s, ' is-new');
    var done = rowCompletedAt(shownSec);
    if (done >= 0 && !reduced) rows[done].className = 'cf-grid-row is-pulse';
    shownSec = s;
    if (s === CELLS - 1) startSweep(t);
  }

  function showTime(t: ClockTime): void {
    var h12 = t.h % 12 === 0 ? 12 : t.h % 12;
    var hm = pad2(h12) + pad2(t.m) + (t.h < 12 ? 'a' : 'p');
    if (hm !== shownHm && hhText && mmText) {
      shownHm = hm;
      hhText.textContent = pad2(h12);
      mmText.textContent = pad2(t.m);
      if (ampm) ampm.textContent = t.h < 12 ? '오전' : '오후';
    }
    if (t.m !== shownMin && lay) {
      shownMin = t.m;
      for (var k = 0; k < stripCells.length; k++) stripCells[k].className = 'cf-grid-sc' + (k < t.m ? ' is-on' : k === t.m ? ' is-now' : '');
    }
  }

  function show(t: ClockTime, animate: boolean): void {
    if (!lay) return;
    showTime(t);
    showSeconds(t, animate);
  }

  return {
    id: 'grid',
    title: '채워지는 격자',
    description: '초마다 한 칸씩 채워집니다',
    mount: function (r: HTMLElement, box: ClockFaceBox, t: ClockTime, env: ClockFaceEnv): void {
      root = r;
      reduced = env.reducedMotion;
      build(box);
      show(t, false);
    },
    tick: function (t: ClockTime, animate: boolean): void {
      show(t, animate);
    },
    resize: function (box: ClockFaceBox, t: ClockTime): void {
      build(box);
      show(t, false);
    },
    unmount: function (): void {
      fills = [];
      states = [];
      rows = [];
      stripCells = [];
      hhText = null;
      mmText = null;
      ampm = null;
      lay = null;
      root = null;
    },
  };
}
