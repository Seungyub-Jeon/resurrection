/*
 * DK (the worm; the user named it) does the work. Face `redraw` (after Maarten Baas, "Real Time"): the digits HH:MM are drawn on a lattice of flat square tiles
 * (5 x 9 per digit, strokes one tile thick; redraw-model.ts has the glyphs and the route planner). DK, a small magenta worm
 * (head, one eye, four body segments that follow the head's path), is always moving. Seconds 0..25 it patrols the frame round the (fully inked) numerals; 25..<=40 it wipes
 * the digits that are about to change down to a faint ghost (still readable); then it paints the NEW digits over the
 * ghosts so that the last tile lands exactly at :00. A thin track under the numerals carries a marker for the seconds.
 *
 * Needs the shared rAF loop (frame()): 7 elements move per frame (head, eye, 4 segments, seconds marker), tiles change class when the brush arrives
 * (opacity transition). Everything is derived from the host time, so a missed frame or tick only skips ahead.
 */
import {
  createWorm,
  digitsOf,
  EMPTY,
  GH,
  GHOST,
  GW,
  hasTile,
  initialStates,
  INK,
  planMinute,
  redrawLayout,
  shiftMinute,
  tileIndex,
  wormAt,
  NSEG,
  type Plan,
  type RDLayout,
  type Worm,
} from './redraw-model';
import type { ClockFace, ClockFaceBox, ClockFaceEnv, ClockTime } from './types';
import { div, place } from '../../../core/dom';

/** True when unprefixed `transform` is supported (decided once; avoids writing two properties every frame). */
var TF_PLAIN = typeof document !== 'undefined' && !!document.documentElement && (document.documentElement.style as any).transform !== undefined;

export function createRedrawFace(): ClockFace {
  var root: HTMLElement | null = null;
  var lay: RDLayout | null = null;
  var tiles: HTMLElement[] = [];
  var synced: number[] = []; // tiles that changed without a fade this update
  var state: number[] = [];
  var head: HTMLElement | null = null;
  var eye: HTMLElement | null = null;
  var pupil: HTMLElement | null = null;
  var segEls: HTMLElement[] = [];
  var cache: string[] = []; // last transform written per element (0 head, 1 eye, 2.. segments)
  var alphaCache: number[] = [];
  var eyeDir = -1;
  var worm: Worm = createWorm();
  var es = 0;
  var markTf = '';
  var mark: HTMLElement | null = null;
  var plan: Plan | null = null;
  var planKey = -1;
  var evIdx = 0;
  var reduced = false;
  var bs = 0;
  var ms = 0;
  var trackX = 0;
  var trackW = 0;

  function build(b: ClockFaceBox): void {
    lay = null;
    tiles = [];
    synced = [];
    segEls = [];
    cache = [];
    alphaCache = [];
    eyeDir = -1;
    head = null;
    eye = null;
    pupil = null;
    mark = null;
    markTf = '';
    plan = null;
    planKey = -1;
    if (!(b.w >= 50 && b.h >= 50)) return;
    var l = redrawLayout(b.w, b.h);
    lay = l;
    var r = root as HTMLElement;
    var wall = div('cf-redraw-wall', r);
    place(wall, l.left, l.top, l.width, l.height);
    for (var d = 0; d < 4; d++) {
      for (var rr = 0; rr < GH; rr++) {
        for (var c = 0; c < GW; c++) {
          var t = div('cf-redraw-tile', wall);
          place(t, (l.origin[d].x - l.x0 + c) * l.pitch, (l.origin[d].y - l.y0 + rr) * l.pitch, l.tile, l.tile);
          tiles.push(t);
        }
      }
    }
    for (var q = 0; q < l.colon.length; q++) {
      var cd = div('cf-redraw-tile is-fixed', wall);
      place(cd, (l.colon[q].x - l.x0) * l.pitch, (l.colon[q].y - l.y0) * l.pitch, l.tile, l.tile);
    }
    // the seconds track under the numerals
    var inset = l.pitch;
    trackX = inset;
    trackW = l.width - 2 * inset;
    var track = div('cf-redraw-track', wall);
    place(track, trackX, l.trackY, trackW, l.trackH);
    ms = Math.max(3, Math.round(l.pitch * 0.5));
    for (var k = 0; k < 5; k++) {
      var tk = div('cf-redraw-tick', wall);
      var th = Math.round(l.pitch * 0.35);
      place(tk, trackX + Math.round(((trackW - l.trackH) * k) / 4), l.trackY - th, l.trackH, th + l.trackH);
    }
    mark = div('cf-redraw-mark', wall);
    place(mark, 0, 0, ms, ms);
    bs = l.tile + Math.max(2, Math.round(l.pitch * 0.3));
    if (reduced) return;
    // body from the tail up so that the head and the eye are drawn on top
    for (var sq = NSEG - 1; sq >= 0; sq--) {
      var sg = div('cf-redraw-worm' + (sq % 2 === 1 ? ' is-b' : ''), wall);
      place(sg, 0, 0, bs, bs);
      segEls[sq] = sg;
    }
    head = div('cf-redraw-worm is-head', wall);
    place(head, 0, 0, bs, bs);
    es = Math.max(3, Math.round(bs * 0.28));
    eye = div('cf-redraw-eye', wall);
    place(eye, 0, 0, es, es);
    pupil = div('cf-redraw-pupil', eye);
    var ps = Math.max(1, Math.round(es * 0.45));
    place(pupil, 0, 0, ps, ps);
    for (var ci = 0; ci < NSEG + 2; ci++) cache.push('');
    for (var ai = 0; ai < NSEG; ai++) alphaCache.push(-1);
  }

  function setTile(i: number, to: number, instant?: boolean): void {
    if (state[i] === to) return;
    state[i] = to;
    if (instant) {
      // catch-up (mount / wake / new plan): no fade; the inline override is dropped again on the next update
      tiles[i].style.transition = 'none';
      synced.push(i);
    }
    tiles[i].className = 'cf-redraw-tile' + (to === INK ? ' is-ink' : to === GHOST ? ' is-ghost' : '');
  }

  function ensurePlan(t: ClockTime): void {
    var key = t.h * 60 + t.m;
    if (key === planKey || !lay) return;
    planKey = key;
    var p = shiftMinute(t.h, t.m, -1);
    var n = shiftMinute(t.h, t.m, 1);
    var prev = digitsOf(p[0], p[1]);
    var cur = digitsOf(t.h, t.m);
    var next = digitsOf(n[0], n[1]);
    evIdx = 0;
    worm = createWorm();
    if (reduced) {
      // no choreography: the numerals simply read the current time
      plan = null;
      state = [];
      for (var i = 0; i < tiles.length; i++) state.push(-1);
      for (var d = 0; d < 4; d++) for (var r = 0; r < GH; r++) for (var c = 0; c < GW; c++) setTile(tileIndex(d, r, c), hasTile(cur[d], r, c) ? INK : EMPTY, true);
      return;
    }
    plan = planMinute(prev, cur, next, lay);
    var init = initialStates(cur);
    state = [];
    for (var j = 0; j < init.length; j++) state.push(-1);
    for (var k = 0; k < init.length; k++) setTile(k, init[k], true);
  }

  function put(el: HTMLElement, idx: number, cx: number, cy: number, size: number, scale: number): void {
    var l = lay as RDLayout;
    var px = Math.round((cx - l.x0 + 0.5) * l.pitch - size / 2);
    var py = Math.round((cy - l.y0 + 0.5) * l.pitch - size / 2);
    var tf = 'translate(' + px + 'px,' + py + 'px) scale(' + Math.round(scale * 1000) / 1000 + ')';
    if (cache[idx] === tf) return;
    cache[idx] = tf;
    // one write per element per frame: pick the property this browser has, once (Safari 9+ has both; older WebKit only the prefixed one)
    if (TF_PLAIN) el.style.transform = tf;
    else el.style.webkitTransform = tf;
  }

  function update(t: ClockTime): void {
    if (!lay || !root) return;
    for (var u = 0; u < synced.length && u < 400; u++) if (tiles[synced[u]]) tiles[synced[u]].style.transition = '';
    synced = [];
    ensurePlan(t);
    var ts = t.s + t.ms / 1000;
    if (mark) {
      var l = lay;
      var mt = 'translate(' + (trackX + Math.round((ts / 60) * (trackW - ms))) + 'px,' + (l.trackY + Math.round(l.trackH / 2 - ms / 2)) + 'px)';
      if (mt !== markTf) {
        markTf = mt;
        if (TF_PLAIN) mark.style.transform = mt;
        else mark.style.webkitTransform = mt;
      }
    }
    if (!plan || !head || !eye) return;
    // a plan that is entered late (mount, wake, resize) shows its state at once: events more than 0.4 s old are silent
    for (var g = 0; g < 600 && evIdx < plan.events.length && plan.events[evIdx].t <= ts; g++) {
      setTile(plan.events[evIdx].tile, plan.events[evIdx].to, plan.events[evIdx].t < ts - 0.4);
      evIdx++;
    }
    var w = wormAt(plan, ts, worm);
    put(head, 0, w.head.x, w.head.y, bs, w.head.scale);
    var off = 0.22 * bs * w.head.scale;
    var l2 = lay as RDLayout;
    put(eye, 1, w.head.x + (w.eye.dx * off) / l2.pitch, w.head.y + (w.eye.dy * off) / l2.pitch, es, w.head.scale);
    var dir = w.eye.dx > 0 ? 1 : w.eye.dx < 0 ? 3 : w.eye.dy > 0 ? 2 : 0;
    if (dir !== eyeDir && pupil) {
      eyeDir = dir;
      var po = Math.round(es * 0.2);
      var pw = Math.max(1, Math.round(es * 0.45));
      var mid = Math.round((es - pw) / 2);
      pupil.style.left = mid + w.eye.dx * po + 'px';
      pupil.style.top = mid + w.eye.dy * po + 'px';
    }
    for (var q = 0; q < NSEG; q++) {
      var sg = w.segs[q];
      put(segEls[q], 2 + q, sg.x, sg.y, bs, sg.scale);
      var ap = Math.round(sg.alpha * 100);
      if (alphaCache[q] !== ap) {
        alphaCache[q] = ap;
        segEls[q].style.opacity = String(ap / 100);
      }
    }
  }

  return {
    id: 'redraw',
    title: 'DK의 시계',
    description: 'DK가 숫자를 다시 그려요',
    mount: function (r: HTMLElement, b: ClockFaceBox, t: ClockTime, env: ClockFaceEnv): void {
      root = r;
      reduced = env.reducedMotion;
      build(b);
      update(t);
    },
    tick: function (t: ClockTime): void {
      update(t);
    },
    frame: function (t: ClockTime): void {
      update(t);
    },
    resize: function (b: ClockFaceBox, t: ClockTime): void {
      var r = root as HTMLElement;
      while (r.firstChild) r.removeChild(r.firstChild);
      build(b);
      update(t);
    },
    unmount: function (): void {
      tiles = [];
      segEls = [];
      head = null;
      eye = null;
      pupil = null;
      mark = null;
      plan = null;
      lay = null;
      root = null;
    },
  };
}
