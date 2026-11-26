/*
 * `ambient` — the home screen: what the tablet shows when nothing needs the user.
 *
 * ONE strict 4-column grid (docs/DESIGN.md): every vertical rule of every row sits at
 * 25 / 50 / 75 % of the frame width, computed once in whole pixels (layoutGrid).
 *   1. CLOCK  4 columns: the chosen clock face (src/client/surfaces/ambient/faces, one object per face)
 *   2. INFO   date (2 columns) | one status sentence (2 columns)
 *   3. USAGE  four equal cells: remaining quota per limit window, last cell = media / page weight
 *
 * The surface owns everything shared by faces: measuring the cell, the per-second ticker aligned to host time,
 * the optional rAF loop, pausing while hidden, theme change -> remount, the accessible label. Burn-in is the
 * core's job (frame shift + idle dimming). Clock faces may animate; everything else here stays static.
 */
import type { DirectorState } from '../../../shared/protocol';
import { cls } from '../../core/dom';
import { on, pageHidden, visibilityEvent } from '../../core/env';
import { registerSurface, type SurfaceApi } from '../../core/surfaces';
import { clean, until } from '../../core/text';
import { chosenFaceIndex, saveFaceId, urlParam } from './faces/choice';
import { readPref, writePref } from '../../core/pref';
import { reportError } from '../../core/report';
import { FACES } from './faces/index';
import { installFaceTestKit } from './faces/testkit';
import type { ClockFace, ClockTime } from './faces/types';
import { clockParts } from '../../core/clock';
import { sessionList, sessionState } from './summary';

var api: SurfaceApi | null = null;
var timer: any = null;
var els: { [name: string]: HTMLElement } | null = null;
var last: { [name: string]: any } = {};
var unbinds: Array<() => void> = [];

var face: ClockFace | null = null;
var lastMinute = -1;
var lastTick = 0;
var reduced = false;
var themeNow = '';
var laidW = 0;
var laidH = 0;
var fakeOffset = 0; // ?at=HH:MM:SS (testing): shifts the displayed host time
var faceFails: { [id: string]: number } = {}; // lifecycle exceptions per face this session
var recovering = false;
var mounting = false;
var rafId: any = null;
var lastFrame = 0;
var previewIdx: number | null = null; // face being previewed while the picker layer is open
/*
 * The clock cell is ONE explicit state machine. Input that is not valid for the current state is ignored.
 *   idle -> holding (finger down) -> idle (released early) | hinting (tap) | pickerOpen (700 ms)
 *   hinting -> idle (timer) | holding;   pickerOpen <-> switching (a face swap); pickerOpen/switching -> idle
 * `gen` is bumped whenever a cell session ends or restarts; every timer / animationend / transitionend callback
 * captures it and does nothing when it is stale, so a late callback can never act on a newer state.
 */
type Cell = 'idle' | 'hinting' | 'holding' | 'pickerOpen' | 'switching';
var cell: Cell = 'idle';
var gen = 0;
var mounted = false;
var surfaceGen = 0; // bumped on every mount/unmount: guards the surface-level timers
var HOLD_TOKEN = 'ambient.picker';
var picker = { start: 0, timer: null as any, hintTimer: null as any, sx: 0, sy: 0 };

// ------------------------------------------------------------------ host time

/** Host-local time (the Mac's zone when known). */
function hostTime(): ClockTime {
  var sys = last.system;
  var tz = sys ? sys.tzOffsetMin : undefined;
  var ms = (api as SurfaceApi).serverNow() + fakeOffset;
  var use = typeof tz === 'number' && isFinite(tz) && Math.abs(tz) <= 14 * 60;
  var d = new Date(use ? ms + tz * 60000 : ms);
  return use
    ? { h: d.getUTCHours(), m: d.getUTCMinutes(), s: d.getUTCSeconds(), ms: d.getUTCMilliseconds(), epochMs: ms }
    : { h: d.getHours(), m: d.getMinutes(), s: d.getSeconds(), ms: d.getMilliseconds(), epochMs: ms };
}

function currentTheme(): 'light' | 'dark' {
  return (' ' + document.documentElement.className + ' ').indexOf(' rz-light ') >= 0 ? 'light' : 'dark';
}

// ------------------------------------------------------------------ the clock face

function faceBox(): { w: number; h: number } {
  var e = (els as any).faceRoot as HTMLElement;
  return { w: e.clientWidth, h: e.clientHeight };
}

/** A face that throws twice in a session is disabled until reload. */
function faceDisabled(id: string): boolean {
  return (faceFails[id] || 0) >= 2;
}

function clearFace(): void {
  if (!els) return;
  stopFrames();
  if (face) {
    try {
      face.unmount();
    } catch (e) {
      /* best effort: a broken face must not take the surface down */
    }
    face = null;
  }
  var root = els.faceRoot;
  while (root.firstChild) root.removeChild(root.firstChild);
}

/** Any face lifecycle exception lands here: report it, drop the face, fall back to the first shipped face. */
function faceFailed(label: string, e: any): void {
  var id = face ? face.id : '?';
  faceFails[id] = (faceFails[id] || 0) + 1;
  reportError('clock face ' + id + ' ' + label + ': ' + String(e && e.message ? e.message : e), e && e.stack);
  clearFace();
  if (recovering) return;
  recovering = true;
  try {
    mountFace(true);
  } finally {
    recovering = false;
  }
}

/** Run one face lifecycle call inside try/catch. Returns false (and recovers) when it threw. */
function safeFace(label: string, fn: (f: ClockFace) => void): boolean {
  if (!face) return false;
  try {
    fn(face);
    return true;
  } catch (e) {
    faceFailed(label, e);
    return false;
  }
}

function mountFace(fallback?: boolean): void {
  if (!els || !api || mounting) return; // idempotent / never re-entrant
  mounting = true;
  try {
    clearFace();
    var box = faceBox();
    if (box.w <= 0 || box.h <= 0) return;
    themeNow = currentTheme();
    var make = FACES[previewIdx !== null && !fallback ? previewIdx : fallback ? 0 : chosenFaceIndex()];
    var f = make();
    if (faceDisabled(f.id)) {
      f = FACES[0]();
      if (faceDisabled(f.id)) return; // nothing safe left to show
    }
    var t0 = new Date().getTime();
    try {
      f.mount(els.faceRoot, box, hostTime(), { h: api.dom.h, theme: themeNow as 'light' | 'dark', reducedMotion: reduced });
      face = f;
    } catch (e) {
      face = f;
      faceFails[f.id] = (faceFails[f.id] || 0) + 1;
      reportError('clock face ' + f.id + ' mount: ' + String(e && (e as any).message ? (e as any).message : e), e && (e as any).stack);
      var broken = face;
      face = null;
      try {
        broken.unmount();
      } catch (e2) {
        /* ignore */
      }
      while (els.faceRoot.firstChild) els.faceRoot.removeChild(els.faceRoot.firstChild);
      if (!fallback && f.id !== FACES[0]().id) {
        mounting = false;
        mountFace(true);
      }
      return;
    }
    var took = new Date().getTime() - t0;
    if (took > 500) reportError('clock face ' + f.id + ' mount took ' + took + ' ms', undefined, 'warn');
    lastTick = hostTime().epochMs;
    startFrames();
  } finally {
    mounting = false;
  }
}

/** One shared rAF loop (<= 30 fps), only for faces that declare frame(); paused while hidden. */
function startFrames(): void {
  if (rafId !== null || !face || !face.frame || !window.requestAnimationFrame) return;
  var loop = function (): void {
    rafId = null;
    if (!face || !face.frame || !api) return;
    if (!pageHidden()) {
      var n = new Date().getTime();
      if (n - lastFrame >= 33) {
        lastFrame = n;
        safeFace('frame', function (f) {
          if (f.frame) f.frame(hostTime());
        });
      }
    }
    rafId = window.requestAnimationFrame(loop);
  };
  rafId = window.requestAnimationFrame(loop);
}

function stopFrames(): void {
  if (rafId !== null && window.cancelAnimationFrame) window.cancelAnimationFrame(rafId);
  rafId = null;
}

/** One tick of the clock; animate=false for the first one, after a sleep and when coming back from hidden. */
function drawClock(force: boolean): void {
  if (!api || !els || !face) return;
  var t = hostTime();
  var animate = !force && !pageHidden() && t.epochMs - lastTick <= 1600 && t.epochMs - lastTick >= 0;
  lastTick = t.epochMs;
  safeFace('tick', function (f) {
    f.tick(t, animate);
  });
  if (t.m !== lastMinute) {
    lastMinute = t.m;
    var h12 = t.h % 12 === 0 ? 12 : t.h % 12;
    api.dom.attr(els.clock, 'aria-label', '시계, ' + (t.h < 12 ? '오전 ' : '오후 ') + h12 + '시 ' + t.m + '분. 길게 누르면 모양 변경');
    var sys = last.system;
    api.dom.text(els.date, clockParts(t.epochMs, sys ? sys.tzOffsetMin : undefined).date);
  }
}

/** The attention bar appearing above (or any other size change) resizes this surface without a window resize. */
function relayoutIfResized(): void {
  if (els && (els.amb.clientWidth !== laidW || els.amb.clientHeight !== laidH)) layoutGrid();
}

/** Tick on the host second boundary; nothing is drawn while the page is hidden. */
function schedule(): void {
  if (!api) return;
  var ms = api.serverNow() + fakeOffset;
  var delay = 1000 - (ms % 1000) + 15;
  var g = surfaceGen;
  timer = setTimeout(function () {
    timer = null;
    if (g !== surfaceGen || !api) return; // unmounted (or remounted) meanwhile
    try {
      relayoutIfResized();
      if (currentTheme() !== themeNow) mountFace(); // a theme change remounts the face
      if (!pageHidden()) drawClock(false);
      renderStatus();
    } catch (e) {
      ambientFault('tick', e);
    }
    schedule(); // the clock keeps running even after a failed tick
  }, delay);
}

// ------------------------------------------------------------------ face picker layer (long-press the clock)

/** While the picker is open the face lives in the stage between the strips and arrows (it re-lays out there). */
function setStage(on: boolean): void {
  if (!els) return;
  var w = els.faceRoot.parentNode as HTMLElement; // .amb-clock
  var wrap = w.parentNode as HTMLElement; // .amb-clockwrap
  api!.dom.cls(wrap, 'is-picking', on);
  if (face) {
    var t = hostTime();
    safeFace('resize', function (f) {
      f.resize(faceBox(), t);
      f.tick(t, false);
    });
  }
}

/** Which transitions the machine allows; anything else is ignored. */
var NEXT: { [from: string]: string } = {
  idle: ' holding hinting ',
  hinting: ' idle holding hinting ',
  holding: ' idle hinting pickerOpen ',
  pickerOpen: ' switching idle ',
  switching: ' pickerOpen idle ',
};

function goCell(next: Cell): boolean {
  if (next === cell) return true;
  if (NEXT[cell].indexOf(' ' + next + ' ') < 0) return false;
  cell = next;
  return true;
}

function hideHint(): void {
  if (picker.hintTimer) clearTimeout(picker.hintTimer);
  picker.hintTimer = null;
  if (els) {
    els.hint.style.display = 'none';
    els.hint.setAttribute('data-until', '0');
  }
}

/** Every overlay of the cell off, every timer off, hold released: valid from any state, safe to call twice. */
function resetCell(): void {
  gen++;
  if (picker.timer) clearTimeout(picker.timer);
  picker.timer = null;
  hideHint();
  previewIdx = null;
  cell = 'idle';
  if (els) {
    els.picker.style.display = 'none';
    api && api.dom.cls(els.clock, 'is-holding', false);
    var w = els.faceRoot.parentNode as HTMLElement;
    if (w && w.parentNode) api && api.dom.cls(w.parentNode as HTMLElement, 'is-picking', false);
  }
  if (api) {
    api.core.release(HOLD_TOKEN);
    api.core.pauseBurnIn(false);
  }
}

/** Something threw inside the surface: report, reset the cell and put a safe face back (no animation). */
function ambientFault(label: string, e: any): void {
  reportError('ambient ' + label + ': ' + String(e && e.message ? e.message : e), e && e.stack);
  try {
    resetCell();
    mountFace(true);
  } catch (e2) {
    /* nothing more to do: the shell watchdog sweeps what is left */
  }
}

function showHint(ms: number): void {
  if (!els || !(cell === 'idle' || cell === 'hinting' || cell === 'holding')) return;
  if (!goCell('hinting')) return;
  if (picker.hintTimer) clearTimeout(picker.hintTimer);
  var g = gen;
  els.hint.style.display = 'block';
  els.hint.setAttribute('data-until', String(new Date().getTime() + ms)); // the shell sweeps a caption that outlives this
  picker.hintTimer = setTimeout(function () {
    picker.hintTimer = null;
    if (g !== gen || !els) return; // stale
    hideHint();
    if (cell === 'hinting') cell = 'idle';
  }, ms);
}

function resetPickerTimer(): void {
  if (picker.timer) clearTimeout(picker.timer);
  var g = gen;
  picker.timer = setTimeout(function () {
    picker.timer = null;
    if (g !== gen) return;
    cancelPicker(); // 30 s without input: back to the face that was active
  }, 30000);
}

function updatePicker(): void {
  if (!els || !api || previewIdx === null) return;
  var f = FACES[previewIdx]();
  api.dom.text(els.pkTitle, '시계 모양 · ' + (previewIdx + 1) + '/' + FACES.length + ' · ' + clean(f.title, 20));
  api.dom.text(els.pkDesc, clean(f.description, 40));
  var ticks = els.pkTicks.children;
  for (var i = 0; i < ticks.length; i++) api.dom.cls(ticks[i], 'is-cur', i === previewIdx);
}

function openPicker(): void {
  if (!els || !api) return;
  if (!(cell === 'idle' || cell === 'hinting' || cell === 'holding')) return; // invalid in this state
  try {
    hideHint();
    gen++;
    cell = 'pickerOpen';
    picker.start = chosenFaceIndex();
    previewIdx = picker.start;
    api.core.hold(HOLD_TOKEN);
    api.core.pauseBurnIn(true);
    els.picker.style.display = 'block';
    setStage(true);
    updatePicker();
    resetPickerTimer();
    try {
      els.picker.focus();
    } catch (e) {
      /* focus is a nicety */
    }
  } catch (e2) {
    ambientFault('openPicker', e2);
  }
}

/** The one exit path of the picker (confirm, cancel, Escape, 30 s idle, leaving Ambient all end here). */
function leavePicker(): void {
  if (cell !== 'pickerOpen' && cell !== 'switching') return;
  var wasOpen = cell;
  resetCell(); // idle, overlay hidden, timers off, hold + burn-in pause released
  if (els && wasOpen) setStage(false);
}

function stepPicker(d: number): void {
  if (cell !== 'pickerOpen' || previewIdx === null) return; // ignore input while a switch is under way
  goCell('switching');
  var g = gen;
  try {
    var n = FACES.length;
    previewIdx = (previewIdx + d + n) % n;
    mountFace(); // one face at a time: the old one is unmounted first
    drawClock(true);
    updatePicker();
    resetPickerTimer();
  } catch (e) {
    ambientFault('stepPicker', e);
  } finally {
    if (g === gen && (cell as Cell) === 'switching') cell = 'pickerOpen';
  }
}

function confirmPicker(): void {
  if (cell !== 'pickerOpen' || previewIdx === null) return;
  saveFaceId(FACES[previewIdx]().id);
  previewIdx = null; // the mounted face is now the saved one
  if (api) api.core.stay(); // the user just chose a clock: keep them on it even if the director moved on meanwhile
  leavePicker();
}

function cancelPicker(): void {
  if (cell !== 'pickerOpen') return;
  var changed = previewIdx !== picker.start;
  previewIdx = null;
  leavePicker();
  if (changed) {
    mountFace();
    drawClock(true);
  }
}

function buildPicker(h: any, a: SurfaceApi): HTMLElement {
  var ticks = h('div.amb-pk-ticks');
  for (var i = 0; i < FACES.length; i++) ticks.appendChild(h('span.amb-pk-tick'));
  var title = h('div.rz-1line.amb-pk-title');
  var desc = h('div.rz-1line.amb-pk-desc');
  var prev = h('div.amb-pk-nav.is-prev', { role: 'button', 'aria-label': '이전 시계 모양' }, [h('span.rz-1line.amb-pk-arrow', null, '\u25C0')]);
  var next = h('div.amb-pk-nav.is-next', { role: 'button', 'aria-label': '다음 시계 모양' }, [h('span.rz-1line.amb-pk-arrow', null, '\u25B6')]);
  var ok = h('div.amb-pk-ok', { role: 'button' }, [h('div.rz-1line.amb-pk-btn', null, '이 모양으로')]);
  var no = h('div.amb-pk-no', { role: 'button' }, [h('div.rz-1line.amb-pk-btn', null, '취소')]);
  var layer = h('div.amb-picker.rz-overlay', { role: 'dialog', 'aria-label': '시계 모양 고르기. 좌우로 밀어서 바꿉니다', tabindex: '0' }, [
    h('div.amb-pk-head', null, [title, desc]),
    prev,
    next,
    ticks,
    h('div.amb-pk-foot', null, [ok, no]),
  ]);
  layer.style.display = 'none';
  els = els || {};
  var press = a.input.press;
  unbinds.push(press(prev, { onTap: function () { stepPicker(-1); } }));
  unbinds.push(press(next, { onTap: function () { stepPicker(1); } }));
  unbinds.push(press(ok, { onTap: confirmPicker }));
  unbinds.push(press(no, { onTap: cancelPicker }));
  // swipe anywhere on the layer: horizontal drag >= 48 px with |dx| > 2|dy|, decided on touchend
  unbinds.push(
    on(layer, 'touchstart', function (e: TouchEvent) {
      var t0 = e.touches[0];
      if (t0) {
        picker.sx = t0.clientX;
        picker.sy = t0.clientY;
      }
      resetPickerTimer();
    }),
  );
  unbinds.push(
    on(layer, 'touchend', function (e: TouchEvent) {
      var t1 = e.changedTouches[0];
      if (!t1) return;
      var dx = t1.clientX - picker.sx;
      var dy = t1.clientY - picker.sy;
      if (Math.abs(dx) >= 48 && Math.abs(dx) > 2 * Math.abs(dy)) stepPicker(dx < 0 ? 1 : -1);
    }),
  );
  unbinds.push(
    on(layer, 'keydown', function (e: KeyboardEvent) {
      var k = e.key || '';
      if (k === 'ArrowLeft' || e.keyCode === 37) stepPicker(-1);
      else if (k === 'ArrowRight' || e.keyCode === 39) stepPicker(1);
      else if (k === 'Escape' || e.keyCode === 27) cancelPicker();
      else if (k === 'Enter' && e.target === layer) confirmPicker();
    }),
  );
  pickerRefs = { pkTitle: title, pkDesc: desc, pkTicks: ticks };
  return layer;
}
var pickerRefs: { [name: string]: HTMLElement } = {};

// ------------------------------------------------------------------ the 4-column grid

function layoutGrid(): void {
  if (!els || !api) return;
  var W = els.amb.clientWidth;
  if (!W) return;
  laidW = W;
  laidH = els.amb.clientHeight;
  var col = Math.floor(W / 4);
  var root = document.getElementById('app');
  var portrait = !!root && (' ' + root.className + ' ').indexOf(' rz-portrait ') >= 0;
  els.date.parentNode && ((els.date.parentNode as HTMLElement).style.width = 2 * col + 'px');
  (els.status.parentNode as HTMLElement).style.width = W - 2 * col + 'px';
  var u = els.usage.children;
  for (var i = 0; i < u.length; i++) {
    var w = portrait ? (i % 2 === 0 ? 2 * col : W - 2 * col) : i < 3 ? col : W - 3 * col;
    (u[i] as HTMLElement).style.width = w + 'px';
  }
  if (face) {
    var t = hostTime();
    safeFace('resize', function (f) {
      f.resize(faceBox(), t);
      f.tick(t, false);
    });
  }
}

// ------------------------------------------------------------------ info + usage

function statusLine(): { text: string; fill: string } {
  var c = api!.connection();
  if (c.state !== 'online' || c.stale) return { text: c.state === 'connecting' ? '연결 중…' : '연결이 끊겼습니다 · 마지막 정보', fill: 'notice' };
  var list = sessionList(last.agents) || [];
  var perm = 0;
  var input = 0;
  var work = 0;
  var err = 0;
  var permName = '';
  for (var i = 0; i < list.length; i++) {
    var s = sessionState(list[i]);
    if (s === 'waiting') {
      if (list[i].waitingFor === 'permission') {
        perm++;
        if (!permName) permName = list[i].project || '';
      } else input++;
    } else if (s === 'working') work++;
    else if (s === 'error') err++;
  }
  if (perm) return { text: '승인 대기 ' + perm + (permName ? ' · ' + clean(permName, 30) : ''), fill: 'urgent' };
  if (input) return { text: '입력 대기 ' + input, fill: 'warn' };
  if (err) return { text: '오류 ' + err, fill: 'urgent' };
  if (work) return { text: '▶ 작업 중 ' + work, fill: '' };
  var dir = last.director as DirectorState | undefined;
  var att = dir && dir.attention ? dir.attention : [];
  if (att.length) return { text: '주의 ' + att.length + '건 · ' + clean(att[0].title, 40), fill: 'warn' };
  return { text: '조용합니다', fill: '' };
}

interface Win {
  who: string;
  label: string;
  pct: number;
  resetsAt: number | null;
}

/** Windows that really have data, in the order CLAUDE 5h, CLAUDE 7d, CODEX …, AGY … */
function windows(): Win[] {
  var u = last['agents.usage'] || {};
  var out: Win[] = [];
  var ids = ['claude', 'codex', 'agy'];
  var names = ['CLAUDE', 'CODEX', 'AGY'];
  for (var i = 0; i < ids.length; i++) {
    var e = u[ids[i]];
    var lim = e && e.limits && e.limits.length ? e.limits : [];
    var a: any = null;
    var b: any = null;
    var rest: any[] = [];
    for (var k = 0; k < lim.length; k++) {
      if (!a && lim[k].key === '5h') a = lim[k];
      else if (!b && lim[k].key === '7d') b = lim[k];
      else rest.push(lim[k]);
    }
    if (!a) a = rest.shift() || null;
    if (!b) b = rest.shift() || null;
    var pair = [a, b];
    for (var q = 0; q < 2; q++) {
      if (pair[q]) out.push({ who: names[i], label: clean(pair[q].label, 8), pct: Math.max(0, Math.min(100, Math.round(pair[q].pct))), resetsAt: pair[q].resetsAt || null });
    }
  }
  return out;
}

// renderStatus runs every second next to the clock: write a bar width / class only when it changes
function barWidth(bar: Element, pct: number): void {
  var st = (bar.firstChild as HTMLElement).style;
  if (st.width !== pct + '%') st.width = pct + '%';
}

function setClass(el: Element, c: string): void {
  if (el.className !== c) el.className = c;
}

function renderStatus(): void {
  if (!api || !els) return;
  var d = api.dom;
  var st = statusLine();
  d.text(els.status, st.text);
  var sc = els.status.parentNode as HTMLElement;
  d.cls(sc, 'is-notice', st.fill === 'notice');
  d.cls(sc, 'is-warn', st.fill === 'warn');
  d.cls(sc, 'is-urgent', st.fill === 'urgent');
  // usage cells: three window slots, the fourth is media / page weight
  var wins = windows();
  var cells = els.usage.children;
  for (var i = 0; i < 3; i++) {
    var cell = cells[i] as HTMLElement;
    var parts = cell.children;
    var w = wins[i];
    if (!w) {
      // no data: a clean empty cell; only when nothing at all has arrived the first cell says so
      var waiting = i === 0 && wins.length === 0;
      d.text(parts[0] as HTMLElement, waiting ? '사용량' : ' ');
      d.text(parts[1] as HTMLElement, waiting ? '아직 받지 못함' : ' ');
      barWidth(parts[2], 0);
      d.text(parts[3] as HTMLElement, ' ');
      setClass(cell, 'amb-ucell is-empty' + (waiting ? ' is-waiting' : ''));
      continue;
    }
    d.text(parts[0] as HTMLElement, w.who + ' ' + w.label);
    d.text(parts[1] as HTMLElement, '남음 ' + (100 - w.pct) + '%');
    barWidth(parts[2], w.pct);
    d.text(parts[3] as HTMLElement, w.resetsAt ? until(w.resetsAt - api.serverNow()) + ' 리셋' : '리셋 시각 모름');
    setClass(cell, 'amb-ucell' + (w.pct >= 95 ? ' is-urgent' : w.pct >= 80 ? ' is-warn' : ''));
  }
  var last4 = cells[3] as HTMLElement;
  var m = last.media;
  var pos = last['media.pos'];
  var playing = !!(m && m.connected && m.tab && pos && pos.playing);
  var p4 = last4.children;
  if (playing) {
    d.text(p4[0] as HTMLElement, '재생 중');
    d.text(p4[1] as HTMLElement, clean(m.tab.title, 60));
    d.text(p4[3] as HTMLElement, ' ');
  } else {
    var c = api.connection();
    var bytes = Number(document.documentElement.getAttribute('data-weight'));
    d.text(p4[0] as HTMLElement, '페이지');
    d.text(p4[1] as HTMLElement, (bytes > 0 ? Math.round(bytes / 1024) + 'KB · ' : '') + (c.state !== 'online' ? '연결 끊김' : c.mode === 'poll' ? '폴링' : '실시간 연결'));
    d.text(p4[3] as HTMLElement, ' ');
  }
  barWidth(p4[2], 0);
  cls(last4, 'is-media', playing);
}

// ------------------------------------------------------------------ surface

function ucell(h: any): HTMLElement {
  var fill = h('span.amb-ubarfill');
  return h('div.amb-ucell', null, [h('div.rz-1line.amb-ul', null, ' '), h('div.rz-1line.amb-uv', null, ' '), h('div.amb-ubar', null, [fill]), h('div.rz-1line.amb-ur', null, ' ')]);
}

/** Idempotent: every exit path (shell unmount, remount, recovery) ends here. */
function teardown(): void {
  if (!mounted) return;
  mounted = false;
  surfaceGen++;
  if (timer) clearTimeout(timer);
  timer = null;
  stopFrames();
  try {
    resetCell(); // overlays off, timers off, the screen hold and the burn-in pause released
  } catch (e) {
    /* best effort */
  }
  for (var i = 0; i < unbinds.length; i++) {
    try {
      unbinds[i]();
    } catch (e2) {
      /* ignore */
    }
  }
  unbinds = [];
  if (face) {
    try {
      face.unmount();
    } catch (e3) {
      /* a broken face must not take the surface down */
    }
  }
  face = null;
  api = null;
  els = null;
  last = {};
}

registerSurface({
  id: 'ambient',
  title: '대기',
  label: 'AMBIENT',
  home: true,
  slices: ['system', 'director', 'agents', 'agents.usage', 'media', 'media.pos'],
  mount: function (root, a) {
    if (mounted) teardown(); // idempotent: a second mount without an unmount first cleans up after the first
    mounted = true;
    surfaceGen++;
    api = a;
    var h = a.dom.h;
    lastMinute = -1;
    lastTick = 0;
    try {
      reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) {
      reduced = false;
    }
    var faceRoot = h('div.amb-facebox');
    var holdbar = h('span.amb-holdbar', { 'aria-hidden': 'true' });
    var clock = h('div.amb-clock', { role: 'button', 'aria-label': '시계. 길게 누르면 모양 변경' }, [faceRoot, holdbar]);
    var hint = h('div.rz-1line.amb-hint.rz-transient', null, '길게 누르면 모양 변경');
    hint.style.display = 'none';
    var layer = buildPicker(h, a);
    var clockWrap = h('div.amb-clockwrap', null, [clock, hint, layer]);
    var date = h('div.rz-1line.amb-date');
    var status = h('div.rz-1line.amb-status', { role: 'status', 'aria-live': 'polite' });
    var usage = h('div.amb-usage', null, [ucell(h), ucell(h), ucell(h), ucell(h)]);
    var amb = h('div.amb', null, [clockWrap, h('div.amb-info', null, [h('div.amb-icell.amb-dcell', null, [date]), h('div.amb-icell.amb-scell', null, [status])]), usage]);
    els = { amb: amb, clock: clock, faceRoot: faceRoot, date: date, status: status, usage: usage, hint: hint, picker: layer, pkTitle: pickerRefs.pkTitle, pkDesc: pickerRefs.pkDesc, pkTicks: pickerRefs.pkTicks };
    unbinds.push(
      a.input.press(clock, {
        longPressMs: 700,
        // finger down / released early or fired: the machine goes holding <-> idle (the long press itself opens the picker)
        onHoldChange: function (down: boolean) {
          if (down) {
            if (cell === 'idle' || cell === 'hinting') {
              hideHint();
              cell = 'holding';
            }
          } else if (cell === 'holding') cell = 'idle';
        },
        onLongPress: openPicker,
        onTap: function () {
          showHint(3000);
        },
      }),
    );
    // the hint on the first three times Ambient is shown on this tablet
    var seen = parseInt(readPref('rz.facehint') || '0', 10) || 0;
    if (seen < 3) {
      writePref('rz.facehint', String(seen + 1));
      showHint(6000);
    }
    root.appendChild(amb);
    if (urlParam('facetest')) installFaceTestKit(h);
    var at = urlParam('at'); // HH:MM:SS (testing): the face shows this time at load, then runs on
    var m = at ? /^(\d\d):(\d\d):(\d\d)$/.exec(at) : null;
    fakeOffset = 0;
    if (m) {
      var want = (+m[1] * 3600 + +m[2] * 60 + +m[3]) * 1000;
      fakeOffset = 0;
      var cur = hostTime();
      fakeOffset = want - ((cur.h * 3600 + cur.m * 60 + cur.s) * 1000 + cur.ms);
    }
    laidW = els.amb.clientWidth;
    laidH = els.amb.clientHeight;
    layoutGrid(); // sets the cell sizes first
    mountFace();
    renderStatus();
    drawClock(true);
    schedule();
    var refit = function () {
      layoutGrid();
      setTimeout(layoutGrid, 400);
      setTimeout(layoutGrid, 1100);
    };
    unbinds.push(on(window, 'resize', refit));
    unbinds.push(on(window, 'orientationchange', refit));
    unbinds.push(
      on(document, visibilityEvent(), function () {
        if (!pageHidden()) {
          drawClock(true);
          startFrames();
        }
      }),
    );
  },
  update: function (slices) {
    last = slices;
    if (!api || !els) return;
    relayoutIfResized();
    drawClock(false);
    renderStatus();
  },
  unmount: function () {
    teardown();
  },
  reset: function () {
    resetCell();
  },
});
