/*
 * The transcript list: a bounded buffer of caption rows, current-line
 * highlight, auto-follow that yields to the user, paging in both directions,
 * and a tap detector that does not mistake a scroll (or the touch that stops
 * a flick) for a tap.
 *
 * Rows are [start, end, text] with absolute indexes buf.from + i. The host
 * publishes a window around the playhead (`media.lines`); everything beyond it
 * comes from the `lines` action.
 */
import { clean } from '../../core/text';
import { cls, clear, h } from '../../core/dom';
import { now, on } from '../../core/env';
import type { SurfaceApi } from '../../core/surfaces';
import { fmt } from './util';

export interface TranscriptHooks {
  /** A deliberate tap on a row. */
  onTap(index: number, line: any[]): void;
  /** The current line is not in the buffer: ask for a window that has it. */
  needWindow(index: number): void;
}

export interface Transcript {
  el: HTMLElement;
  /** Replace the buffer with the host's window. */
  setWindow(key: string, lineRev: number, from: number, total: number, lines: any[]): void;
  clear(): void;
  range(): { key: string; lineRev: number; from: number; to: number; total: number };
  /** Called every ~200 ms with the current line index (or -1). */
  tick(index: number, loopIndex: number): void;
  /** Resume following immediately and scroll the current line into place. */
  resumeFollow(): void;
  following(): boolean;
  setTapEnabled(on: boolean): void;
  setDisabled(d: boolean): void;
  /** For tests / debugging. */
  rowCount(): number;
}

var MAX_BUFFER = 420;
var PAGE_UP = 60;
var PAGE_DOWN = 80;
var RESUME_AFTER_MS = 8000;
var TAP_MAX_MS = 650;
var TAP_SLOP = 9;
var MOMENTUM_MS = 140;

export function createTranscript(api: SurfaceApi, hooks: TranscriptHooks): Transcript {
  var list = h('div.wt-lines-inner');
  var scroller = h('div.wt-lines.rz-scroll', null, [list]);
  var el = scroller;

  var buf = { key: '', lineRev: -1, from: 0, total: 0, lines: [] as any[], rows: [] as HTMLElement[] };
  var curIdx = -1;
  var loopIdx = -1;
  var follow = true;
  var tapEnabled = true;
  var disabled = false;
  var touching = false;
  var lastUserAt = 0;
  var lastScrollAt = 0;
  var progUntil = 0;
  var anim: any = null;
  var paging = false;
  var lastTouchAt = 0;

  // ---------------------------------------------------------------- building

  function makeRow(i: number, line: any[]): HTMLElement {
    var row = h('div.wt-line', { 'data-i': i }, [h('div.rz-1line.wt-lt', null, fmt(line[0])), h('div.wt-lx', null, clean(line[2], 400))]);
    return row;
  }

  function rebuild(from: number, lines: any[]): void {
    clear(list);
    var frag = document.createDocumentFragment();
    var rows: HTMLElement[] = [];
    for (var i = 0; i < lines.length; i++) {
      var r = makeRow(from + i, lines[i]);
      rows.push(r);
      frag.appendChild(r);
    }
    list.appendChild(frag);
    buf.from = from;
    buf.lines = lines;
    buf.rows = rows;
    curIdx = -1;
    loopIdx = -1;
  }

  function rowOf(node: any): HTMLElement | null {
    var n = node;
    while (n && n !== scroller) {
      if (n.className && typeof n.className === 'string' && (' ' + n.className + ' ').indexOf(' wt-line ') >= 0) return n as HTMLElement;
      n = n.parentNode;
    }
    return null;
  }

  function indexOfRow(row: HTMLElement): number {
    var v = row.getAttribute('data-i');
    return v === null ? -1 : parseInt(v, 10);
  }

  // ---------------------------------------------------------------- scrolling

  function progScroll(to: number, animate: boolean): void {
    var max = scroller.scrollHeight - scroller.clientHeight;
    to = Math.max(0, Math.min(max, to));
    var from = scroller.scrollTop;
    if (Math.abs(to - from) < 3) return;
    if (anim) {
      cancelAnimationFrame(anim);
      anim = null;
    }
    if (!animate || Math.abs(to - from) > scroller.clientHeight * 2) {
      progUntil = now() + 120;
      scroller.scrollTop = to;
      return;
    }
    var t0 = now();
    var dur = 260;
    var step = function () {
      var p = Math.min(1, (now() - t0) / dur);
      var e = 1 - Math.pow(1 - p, 3);
      progUntil = now() + 90;
      scroller.scrollTop = from + (to - from) * e;
      anim = p < 1 ? requestAnimationFrame(step) : null;
    };
    anim = requestAnimationFrame(step);
  }

  function scrollToIndex(idx: number, animate: boolean): void {
    var row = buf.rows[idx - buf.from];
    if (!row) return;
    var target = row.offsetTop - (scroller.clientHeight * 0.36 - row.offsetHeight / 2);
    progScroll(target, animate);
  }

  function userScrolled(): void {
    lastUserAt = now();
    follow = false;
    cls(el, 'is-browsing', true);
  }

  function userActive(): boolean {
    return touching || now() - lastUserAt < RESUME_AFTER_MS;
  }

  on(scroller, 'scroll', function () {
    var t = now();
    lastScrollAt = t;
    if (t < progUntil) return;
    userScrolled();
    maybePage();
  });
  on(scroller, 'wheel', function () {
    userScrolled();
  });

  // ---------------------------------------------------------------- paging

  function request(from: number, count: number, cb: (res: any) => void): void {
    paging = true;
    var key = buf.key;
    var rev = buf.lineRev;
    api.act('media', 'lines', { key: key, lineRev: rev, from: from, count: count }, function (err, res) {
      paging = false;
      if (err || !res || !res.ok || res.key !== buf.key || res.lineRev !== buf.lineRev) return;
      cb(res);
    });
  }

  function maybePage(): void {
    if (paging || !buf.lines.length) return;
    var st = scroller.scrollTop;
    var end = buf.from + buf.lines.length;
    if (st < 360 && buf.from > 0) {
      var from = Math.max(0, buf.from - PAGE_UP);
      request(from, buf.from - from, function (res) {
        if (res.from !== from || buf.from !== from + res.lines.length) return;
        var before = scroller.scrollHeight;
        var frag = document.createDocumentFragment();
        var rows: HTMLElement[] = [];
        for (var i = 0; i < res.lines.length; i++) {
          var r = makeRow(from + i, res.lines[i]);
          rows.push(r);
          frag.appendChild(r);
        }
        list.insertBefore(frag, list.firstChild);
        buf.lines = res.lines.concat(buf.lines);
        buf.rows = rows.concat(buf.rows);
        buf.from = from;
        progUntil = now() + 120;
        scroller.scrollTop += scroller.scrollHeight - before;
        trim(true);
        reapply();
      });
    } else if (st + scroller.clientHeight > scroller.scrollHeight - 360 && end < buf.total) {
      request(end, PAGE_DOWN, function (res) {
        if (res.from !== end || buf.from + buf.lines.length !== end) return;
        var frag2 = document.createDocumentFragment();
        for (var i = 0; i < res.lines.length; i++) {
          var r = makeRow(end + i, res.lines[i]);
          buf.rows.push(r);
          frag2.appendChild(r);
        }
        list.appendChild(frag2);
        buf.lines = buf.lines.concat(res.lines);
        trim(false);
        reapply();
      });
    }
  }

  /** Keep the buffer bounded: drop rows on the side the user is not heading to. */
  function trim(prepended: boolean): void {
    var extra = buf.lines.length - MAX_BUFFER;
    if (extra <= 0) return;
    if (prepended) {
      for (var i = 0; i < extra; i++) list.removeChild(buf.rows.pop() as HTMLElement);
      buf.lines.length = buf.lines.length - extra;
    } else {
      var before = scroller.scrollHeight;
      for (var j = 0; j < extra; j++) list.removeChild(buf.rows[j]);
      buf.rows.splice(0, extra);
      buf.lines.splice(0, extra);
      buf.from += extra;
      progUntil = now() + 120;
      scroller.scrollTop -= before - scroller.scrollHeight;
    }
  }

  function reapply(): void {
    var c = curIdx;
    var l = loopIdx;
    curIdx = -1;
    loopIdx = -1;
    mark(c, l);
  }

  function mark(idx: number, loopI: number): void {
    if (idx !== curIdx) {
      var old = buf.rows[curIdx - buf.from];
      if (old) cls(old, 'is-cur', false);
      var nr = buf.rows[idx - buf.from];
      if (nr) cls(nr, 'is-cur', true);
      curIdx = idx;
    }
    if (loopI !== loopIdx) {
      var ol = buf.rows[loopIdx - buf.from];
      if (ol) cls(ol, 'is-loop', false);
      var nl = buf.rows[loopI - buf.from];
      if (nl) cls(nl, 'is-loop', true);
      loopIdx = loopI;
    }
  }

  // ---------------------------------------------------------------- tapping

  var press: { row: HTMLElement | null; x: number; y: number; t: number; top: number; moving: boolean; moved: boolean; timer: any } | null = null;

  function pressStart(target: any, x: number, y: number): void {
    var row = rowOf(target);
    press = { row: row, x: x, y: y, t: now(), top: scroller.scrollTop, moving: now() - lastScrollAt < MOMENTUM_MS, moved: false, timer: null };
    if (row && !press.moving && !disabled) {
      var p = press;
      p.timer = setTimeout(function () {
        if (press === p && !p.moved && p.row) cls(p.row, 'is-pressing', true);
      }, 90);
    }
  }

  function pressMove(x: number, y: number): void {
    if (!press) return;
    if (Math.abs(x - press.x) > TAP_SLOP || Math.abs(y - press.y) > TAP_SLOP) {
      press.moved = true;
      userScrolled(); // a drag is the user taking over, whether or not scroll events arrive
      if (press.timer) clearTimeout(press.timer);
      if (press.row) cls(press.row, 'is-pressing', false);
    }
  }

  /** Returns true when this was a deliberate tap on a row. */
  function pressEnd(target: any): boolean {
    var p = press;
    press = null;
    if (!p) return false;
    if (p.timer) clearTimeout(p.timer);
    if (p.row) cls(p.row, 'is-pressing', false);
    var row = rowOf(target);
    var ok =
      !!p.row &&
      row === p.row &&
      !p.moved &&
      !p.moving && // the touch that stops a flick is not a tap
      now() - p.t < TAP_MAX_MS &&
      Math.abs(scroller.scrollTop - p.top) < 2 &&
      tapEnabled &&
      !disabled;
    if (!ok) return false;
    var i = indexOfRow(p.row as HTMLElement);
    var line = buf.lines[i - buf.from];
    if (i < 0 || !line) return false;
    cls(p.row as HTMLElement, 'is-picked', true);
    var picked = p.row as HTMLElement;
    setTimeout(function () {
      cls(picked, 'is-picked', false);
    }, 500);
    hooks.onTap(i, line);
    return true;
  }

  on(scroller, 'touchstart', function (e: TouchEvent) {
    lastTouchAt = now();
    touching = true;
    lastUserAt = now();
    if (e.touches.length === 1) pressStart(e.target, e.touches[0].clientX, e.touches[0].clientY);
    else press = null;
  }, true);
  on(scroller, 'touchmove', function (e: TouchEvent) {
    lastUserAt = now();
    if (e.touches[0]) pressMove(e.touches[0].clientX, e.touches[0].clientY);
  }, true);
  on(scroller, 'touchend', function (e: TouchEvent) {
    lastTouchAt = now();
    touching = false;
    lastUserAt = now();
    var target = e.changedTouches[0] ? document.elementFromPoint(e.changedTouches[0].clientX, e.changedTouches[0].clientY) : e.target;
    if (pressEnd(target) && e.cancelable) e.preventDefault();
  });
  on(scroller, 'touchcancel', function () {
    touching = false;
    press = null;
  });
  // mouse, for desktop testing; ignored right after touch
  on(scroller, 'mousedown', function (e: MouseEvent) {
    if (now() - lastTouchAt < 800 || e.button !== 0) return;
    pressStart(e.target, e.clientX, e.clientY);
  });
  on(scroller, 'mousemove', function (e: MouseEvent) {
    if (now() - lastTouchAt < 800 || e.buttons !== 1) return;
    pressMove(e.clientX, e.clientY);
  });
  on(scroller, 'mouseup', function (e: MouseEvent) {
    if (now() - lastTouchAt < 800) return;
    pressEnd(e.target);
  });
  on(scroller, 'click', function (e: MouseEvent) {
    e.preventDefault();
  });

  // ---------------------------------------------------------------- public

  return {
    el: el,
    setWindow: function (key, lineRev, from, total, lines) {
      var same = buf.key === key && buf.lineRev === lineRev;
      buf.total = total;
      if (same && !follow) return; // the user is browsing elsewhere; keep their buffer
      if (same && buf.lines.length && from >= buf.from && from + lines.length <= buf.from + buf.lines.length) return;
      // Keep the current line where it is on screen across the rebuild (no visible jump).
      var anchor = buf.rows[curIdx - buf.from];
      var offset = anchor ? anchor.offsetTop - scroller.scrollTop : 0;
      var keepIdx = same ? curIdx : -1;
      buf.key = key;
      buf.lineRev = lineRev;
      rebuild(from, lines);
      progUntil = now() + 150;
      var again = keepIdx >= from && keepIdx < from + lines.length ? buf.rows[keepIdx - from] : null;
      scroller.scrollTop = again ? Math.max(0, again.offsetTop - offset) : 0;
      follow = true;
      cls(el, 'is-browsing', false);
    },
    clear: function () {
      buf.key = '';
      buf.lineRev = -1;
      buf.lines = [];
      buf.rows = [];
      buf.total = 0;
      clear(list);
      curIdx = loopIdx = -1;
    },
    range: function () {
      return { key: buf.key, lineRev: buf.lineRev, from: buf.from, to: buf.from + buf.lines.length, total: buf.total };
    },
    tick: function (index, loopIndex) {
      if (!buf.lines.length) return;
      var changed = index !== curIdx;
      mark(index, loopIndex);
      if (!follow && !userActive()) {
        follow = true;
        cls(el, 'is-browsing', false);
        changed = true;
      }
      if (index < 0) return;
      if (index < buf.from || index >= buf.from + buf.lines.length) {
        if (follow) hooks.needWindow(index);
        return;
      }
      if (follow && (changed || !userActive())) scrollToIndex(index, true);
    },
    resumeFollow: function () {
      follow = true;
      lastUserAt = 0;
      cls(el, 'is-browsing', false);
      if (curIdx >= 0) {
        if (curIdx < buf.from || curIdx >= buf.from + buf.lines.length) hooks.needWindow(curIdx);
        else scrollToIndex(curIdx, true);
      }
    },
    following: function () {
      return follow;
    },
    setTapEnabled: function (v) {
      tapEnabled = v;
      cls(el, 'is-locked', !v);
    },
    setDisabled: function (d) {
      disabled = d;
      cls(el, 'is-disabled', d);
    },
    rowCount: function () {
      return buf.rows.length;
    },
  };
}
