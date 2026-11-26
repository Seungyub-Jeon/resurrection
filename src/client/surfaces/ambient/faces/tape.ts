/*
 * Face `tape`: three ruled bands (시 / 분 / 초), each an endless tape of numbered cells gliding left under one
 * fixed index line. Seconds glide one cell per second, minutes one cell per minute, hours one cell per hour. A
 * fixed inverted "lens" (ink block, heavy numerals) sits on the index line in every band and states the current
 * value, so the time is readable at once; label caps (left) and scale caps (right) frame the tape and hide the
 * cell that just left / is about to enter, which keeps every element inside the box at every glide phase.
 *
 * Time encoding: the value stands centred on the line at v.0 and the glide toward v + 1 ENDS on the next
 * boundary (a change completes at the time, it does not start there). Seconds glide continuously (1 s linear,
 * restarted by every tick), minutes only during their last 4 s, hours during their last 60 s; otherwise the strip
 * holds. The glide is a CSS animation (transform only, linear, one cell) whose negative delay is the elapsed
 * part of the window; restarts swap two identical @keyframes names (no reflow). No timers or rAF.
 * reducedMotion: no glide, the value just stands centred on the line.
 */
import { BANDS, bandPos, cellValue, glideDelaySec, tapeLayout, type TapeLayout } from './tape-model';
import type { ClockFace, ClockFaceBox, ClockFaceEnv, ClockTime } from './types';
import { clear as empty, div } from '../../../core/dom';
import { pad2 } from '../../../core/text';

var LABELS = ['시', '분', '초'];

interface Band {
  strip: HTMLElement;
  cells: HTMLElement[];
  lensText: HTMLElement;
  shown: number;
  swap: number;
  syncedKey: number;
}

export function createTapeFace(): ClockFace {
  var root: HTMLElement | null = null;
  var reduced = false;
  var lay: TapeLayout | null = null;
  var bands: Band[] = [];

  function clear(): void {
    empty(root as HTMLElement);
    bands = [];
  }

  function build(box: ClockFaceBox): void {
    var r = root as HTMLElement;
    clear();
    if (!(box.w >= 50 && box.h >= 50)) {
      lay = null;
      return;
    }
    var l = tapeLayout(box.w, box.h);
    lay = l;
    for (var i = 0; i < 3; i++) {
      var bd = l.bands[i];
      var band = div('cf-tape-band', r);
      band.style.left = '0px';
      band.style.top = bd.top + 'px';
      band.style.width = box.w + 'px';
      band.style.height = bd.h + 'px';
      var strip = div('cf-tape-strip', band);
      strip.style.left = l.stripLeft + 'px';
      strip.style.top = '0px';
      strip.style.width = l.cw + 'px'; // one cell: the keyframes glide by translateX(-100%) = one cell; the cells overflow it
      strip.style.height = bd.h + 'px';
      var cells: HTMLElement[] = [];
      for (var j = 0; j < l.NC; j++) {
        var c = div('cf-tape-cell rz-1line', strip);
        var cs = c.style;
        cs.left = j * l.cw + 'px';
        cs.width = l.cw + 'px';
        cs.height = bd.h + 'px';
        cs.lineHeight = bd.h + 'px';
        cs.fontSize = l.cellFs + 'px';
        cells.push(c);
      }
      var capL = div('cf-tape-cap cf-tape-capl', band);
      capL.style.left = '0px';
      capL.style.width = l.zoneL + 'px';
      capL.style.height = bd.h + 'px';
      var lab = div('cf-tape-chiplabel rz-1line', capL);
      lab.textContent = LABELS[i];
      lab.style.fontSize = l.chipFs + 'px';
      lab.style.lineHeight = bd.h + 'px';
      lab.style.height = bd.h + 'px';
      lab.style.width = l.zoneL - l.rule + 'px';
      var capR = div('cf-tape-cap cf-tape-capr', band);
      capR.style.left = l.zoneR + 'px';
      capR.style.width = box.w - l.zoneR + 'px';
      capR.style.height = bd.h + 'px';
      var sc = div('cf-tape-scale rz-1line', capR);
      sc.textContent = String(BANDS[i].mod);
      sc.style.fontSize = l.chipFs + 'px';
      sc.style.lineHeight = bd.h + 'px';
      sc.style.height = bd.h + 'px';
      sc.style.width = box.w - l.zoneR - l.rule + 'px';
      var lensEl = div('cf-tape-lens', band);
      lensEl.style.left = l.lensLeft + 'px';
      lensEl.style.top = '0px';
      lensEl.style.width = l.lensW + 'px';
      lensEl.style.height = bd.h + 'px';
      var lt = div('cf-tape-lenstext rz-1line', lensEl);
      lt.style.width = l.lensW + 'px';
      lt.style.height = bd.h + 'px';
      lt.style.lineHeight = bd.h + 'px';
      lt.style.fontSize = l.lensFs + 'px';
      var pt = Math.max(6, Math.round(bd.h * 0.12));
      for (var q = 0; q < 1; q++) {
        var mark = div('cf-tape-pt', band);
        mark.style.width = pt + 'px';
        mark.style.height = pt + 'px';
        mark.style.left = l.cx - Math.floor(pt / 2) + 'px';
        mark.style.top = (q === 0 ? 0 : bd.h - pt) + 'px';
      }
      bands.push({ strip: strip, cells: cells, lensText: lt, shown: -1, swap: 0, syncedKey: -2 });
      if (i < 2) {
        var rule = div('cf-tape-rule', r);
        rule.style.left = '0px';
        rule.style.width = box.w + 'px';
        rule.style.top = bd.top + bd.h + 'px';
        rule.style.height = l.rule + 'px';
      }
    }
  }

  function setAnim(strip: HTMLElement, name: string, dur: number, delay: number): void {
    var st: any = strip.style;
    st.webkitAnimationName = name;
    st.animationName = name;
    st.webkitAnimationDuration = dur + 's';
    st.animationDuration = dur + 's';
    st.webkitAnimationDelay = delay + 's';
    st.animationDelay = delay + 's';
  }

  function setStatic(strip: HTMLElement, px: number): void {
    var st: any = strip.style;
    st.webkitAnimationName = 'none';
    st.animationName = 'none';
    st.webkitTransform = 'translateX(' + px + 'px)';
    st.transform = 'translateX(' + px + 'px)';
  }

  function show(t: ClockTime): void {
    if (!lay) return;
    var l = lay;
    for (var i = 0; i < 3; i++) {
      var spec = BANDS[i];
      var b = bands[i];
      var p = bandPos(spec, t.h, t.m, t.s, t.ms);
      var key = -1; // identifies the glide being shown; -1 = holding
      if (p.base !== b.shown) {
        b.shown = p.base;
        for (var j = 0; j < l.NC; j++) {
          var txt = pad2(cellValue(p.base, j, l.H, spec.mod));
          if (b.cells[j].textContent !== txt) b.cells[j].textContent = txt;
        }
        b.lensText.textContent = pad2(p.base);
        b.syncedKey = -2; // the labels moved by one cell: restart (or stop) the glide in the same style change
      }
      if (reduced || !p.gliding) {
        // holding (or reduced motion: no glide at all): the value stands centred on the line
        if (b.syncedKey !== -1) {
          b.syncedKey = -1;
          setStatic(b.strip, 0);
        }
        continue;
      }
      key = Math.round(t.epochMs / 1000 - p.elapsed);
      if (key !== b.syncedKey) {
        b.syncedKey = key;
        b.swap++;
        var name = b.swap % 2 === 0 ? 'cf-tape-a' : 'cf-tape-b';
        var delay = glideDelaySec(spec, p.frac);
        setAnim(b.strip, name, spec.glideSec, delay);
      }
    }
  }

  return {
    id: 'tape',
    title: '흐르는 눈금 띠',
    description: '띠가 기준선 아래로 흐릅니다',
    mount: function (r: HTMLElement, box: ClockFaceBox, t: ClockTime, env: ClockFaceEnv): void {
      root = r;
      reduced = env.reducedMotion;
      build(box);
      show(t);
    },
    tick: function (t: ClockTime, animate: boolean): void {
      void animate; // position is a pure function of host time: starting the glide at its phase is the snap
      show(t);
    },
    resize: function (box: ClockFaceBox, t: ClockTime): void {
      build(box);
      show(t);
    },
    unmount: function (): void {
      bands = [];
      lay = null;
      root = null;
    },
  };
}
