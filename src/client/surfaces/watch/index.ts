/*
 * `watch` — remote and transcript navigator for the video playing in Chrome.
 *
 * Left: "the remote", one object on the sheet (docs/DESIGN.md, Watch remote): a
 * display (title, time), a jog dial (turn it to scrub; the hub plays/pauses) and
 * round keys (previous / next video, larger; loop, save, four rates, a volume
 * slider). Right, on the same body: a pale panel with the transcript (current
 * line marked and followed until you scroll) or the chapters, pill keys above
 * and below it.
 *
 * One control per job: the hub is the only play/pause where the dial is shown
 * (narrow and short screens hide the dial and get a play key instead), the dial
 * is the only free seek, the slider at zero is mute.
 *
 * Slices: media (slow), media.pos (fast, interpolated here), media.lines
 * (caption window). Position is drawn from the last sample, rate and server
 * time every 200 ms by changing text and one transform: no DOM rebuilds.
 *
 * ES5 only.
 */
import { attr, cls, h, show, text, transform } from '../../core/dom';
import { clean } from '../../core/text';
import { now, on } from '../../core/env';
import { registerSurface, type SurfaceApi } from '../../core/surfaces';
import { buildGuide, type GuideView } from '../../core/guide';
import { extGuide } from '../../core/guide-text';
import { createToast, type Toast } from '../../core/toast';
import { createJog, type Jog } from './jog';
import { createTranscript, type Transcript } from './transcript';
import { chapterIndex, clamp, failText, fmt, interpolate, lineIndex } from './util';

var RATES = [1, 1.25, 1.5, 2];
var LANG: { [k: string]: string } = { ko: '한국어', en: '영어', ja: '일본어', zh: '중국어', es: '스페인어', fr: '프랑스어', de: '독일어', pt: '포르투갈어', ru: '러시아어', it: '이탈리아어', vi: '베트남어', id: '인도네시아어', th: '태국어', hi: '힌디어', ar: '아랍어' };

interface Els {
  wt: HTMLElement;
  state: HTMLElement;
  body: HTMLElement;
  title: HTMLElement;
  chan: HTMLElement;
  ihead2: HTMLElement;
  tabsRow: HTMLElement;
  now: HTMLElement;
  dur: HTMLElement;
  chap: HTMLElement;
  barFill: HTMLElement;
  barTicks: HTMLElement;
  ad: HTMLElement;
  rates: HTMLElement[];
  volFill: HTMLElement;
  volVal: HTMLElement;
  loop: HTMLElement;
  save: HTMLElement;
  vidLeg: HTMLElement;
  prevVid: HTMLElement;
  nextVid: HTMLElement;
  play: HTMLElement;
  tabLines: HTMLElement;
  tabChaps: HTMLElement;
  chip: HTMLElement;
  lock: HTMLElement;
  capNotice: HTMLElement;
  capTitle: HTMLElement;
  capBody: HTMLElement;
  capAction: HTMLElement;
  chapEmpty: HTMLElement;
  follow: HTMLElement;
  undo: HTMLElement;
  toast: HTMLElement;
}

var api: SurfaceApi | null = null;
var els: Els | null = null;
var jog: Jog | null = null;
var lines: Transcript | null = null;
var chaps: Transcript | null = null;
var timer: any = null;
var toaster: Toast | null = null;
var guide: GuideView | null = null;
var saveTimer: any = null;
var M: any = null;
var P: any = null;
var L: any = null;
var pane = 'lines';
var lastSig: { [k: string]: string } = {};
var volDrag = false;
var volHold = 0;
var windowAsk = 0;
var lastSent = 0;

function dur(): number | null {
  return M && M.tab && M.tab.duration ? M.tab.duration : null;
}

function curPos(): number {
  var j = jog ? jog.display() : null;
  if (j !== null) return j;
  return interpolate(P, api ? api.serverNow() : now(), dur());
}

function sig(name: string, value: any): boolean {
  var s = JSON.stringify(value);
  if (lastSig[name] === s) return false;
  lastSig[name] = s;
  return true;
}

// ------------------------------------------------------------------ acting

function toast(msg: string): void {
  if (toaster) toaster.show(msg);
}

/** The link to the Mac is down (offline, reconnecting, or no news for a while): keys do not act, a tap says why. */
function linkDown(): boolean {
  if (!api) return false;
  var c = api.connection();
  return c.state !== 'online' || c.stale;
}

function run(name: string, args: any, done?: (res: any) => void): void {
  if (!api) return;
  if (linkDown()) {
    toast('맥과 연결이 끊겨 있습니다');
    return;
  }
  api.act('media', name, args || {}, function (err, res) {
    if (err) {
      toast('맥에 닿지 못했습니다.');
      return;
    }
    if (res && res.ok === false) toast(failText(res));
    if (done) done(res);
  });
}

function seekTo(to: number): void {
  run('seek', { to: Math.max(0, to) });
}

function adNow(): boolean {
  return !!(P && P.ad);
}

// ------------------------------------------------------------------ small widgets

/** A ruled button cell: the label is its own fixed one-line element (see lab()). */
function button(label: string, extra: string, onTap: () => void): HTMLElement {
  var b = h('div.wt-btn' + (extra ? '.' + extra : ''), { role: 'button' }, [h('div.rz-1line.wt-bl', null, label)]);
  (api as SurfaceApi).input.press(b, {
    onTap: function () {
      if (b.className.indexOf('is-disabled') >= 0) return;
      onTap();
    },
  });
  return b;
}

function lab(b: HTMLElement, s: string): void {
  text(b.firstChild as HTMLElement, s);
}

/** Horizontal slider by touch or mouse; calls onChange(0..1) while dragging and onEnd on release. */
function slider(area: HTMLElement, track: HTMLElement, onChange: (v: number) => void, onEnd: () => void): void {
  var dragging = false;
  var lastTouch = 0;
  var pos = function (x: number): number {
    var r = track.getBoundingClientRect();
    return clamp((x - r.left) / r.width, 0, 1);
  };
  on(area, 'touchstart', function (e: TouchEvent) {
    lastTouch = now();
    dragging = true;
    onChange(pos(e.touches[0].clientX));
    if (e.cancelable) e.preventDefault();
  });
  on(area, 'touchmove', function (e: TouchEvent) {
    if (!dragging) return;
    onChange(pos(e.touches[0].clientX));
    if (e.cancelable) e.preventDefault();
  });
  on(area, 'touchend', function (e: TouchEvent) {
    lastTouch = now();
    if (dragging) onEnd();
    dragging = false;
    if (e.cancelable) e.preventDefault();
  });
  on(area, 'mousedown', function (e: MouseEvent) {
    if (now() - lastTouch < 800) return;
    dragging = true;
    onChange(pos(e.clientX));
    var un1 = on(document, 'mousemove', function (ev: MouseEvent) {
      onChange(pos(ev.clientX));
    });
    var un2 = on(document, 'mouseup', function () {
      un1();
      un2();
      if (dragging) onEnd();
      dragging = false;
    });
  });
}

// ------------------------------------------------------------------ rendering

function langName(code: string | null): string {
  if (!code) return '';
  var base = String(code).split('-')[0].toLowerCase();
  return LANG[base] || code;
}

function renderMode(): string {
  if (!els) return 'none';
  var e = els;
  // the words and the state rules are pure (core/guide-text): none / stale / pending / novideo / reload / ok
  var g = extGuide(M, window.location.port);
  show(e.body, g.mode === 'ok');
  show(e.state, g.mode !== 'ok');
  if (g.mode !== 'ok' && guide) guide.set(g);
  return g.mode;
}

function captionNotice(): void {
  if (!els || !M || !M.tab) return;
  var e = els;
  var c = M.tab.caption || { state: 'idle' };
  var st = c.state;
  if (pane !== 'lines') {
    show(e.capNotice, false);
    return;
  }
  var can = !M.tab.can || M.tab.can.captions !== false;
  var title = '';
  var body = '';
  var action = '';
  if (st === 'ok' && c.total > 0) {
    show(e.capNotice, false);
    return;
  }
  if (st === 'loading' || st === 'idle') {
    title = '자막을 불러오는 중…';
  } else if (st === 'off') {
    title = '플레이어 자막이 꺼져 있습니다';
    body = '자막을 켜면 그 자막을 읽어 와서 이 화면에 펼칩니다.';
    action = can ? '자막 켜기' : '';
  } else if (st === 'none') {
    title = '이 영상에는 자막이 없습니다';
    body = '재생 조작과 챕터는 그대로 쓸 수 있습니다.';
  } else if (st === 'failed') {
    title = '자막을 가져오지 못했습니다';
    body = '플레이어의 자막(CC)을 직접 켜면 다시 시도합니다.';
    action = can ? '자막 켜기' : '';
  } else {
    title = '자막이 비어 있습니다';
  }
  text(e.capTitle, title);
  text(e.capBody, body);
  lab(e.capAction, action || '\u2014');
  show(e.capAction, !!action);
  show(e.capNotice, true);
}

function renderMeta(): void {
  if (!els || !api) return;
  var e = els;
  var mode = renderMode();
  if (mode !== 'ok') {
    if (lines) lines.clear();
    return;
  }
  var t = M.tab;
  text(e.title, clean(t.title || '(제목 없음)', 160));
  var chanText = t.channel || '';
  if (M.tabs && M.tabs.length > 1) chanText += (chanText ? ' · ' : '') + '탭 ' + M.tabs.length + '개';
  text(e.chan, 'YOUTUBE \u00B7 ' + clean(chanText || '\u2014', 60));
  text(e.dur, t.live ? '실시간' : t.duration ? '/ ' + fmt(t.duration) : '');
  var can = t.can || {};
  // Shorts feed: previous / next are up / down
  var shorts = /\/shorts\//.test(String(t.url || ''));
  text(e.vidLeg, shorts ? '쇼츠' : '영상');
  lab(e.prevVid, shorts ? '\u25B2' : '이전');
  lab(e.nextVid, shorts ? '\u25BC' : '다음');
  attr(e.prevVid, 'aria-label', shorts ? '위 쇼츠' : '이전 영상');
  attr(e.nextVid, 'aria-label', shorts ? '아래 쇼츠' : '다음 영상');
  cls(e.prevVid, 'is-glyph', shorts);
  cls(e.nextVid, 'is-glyph', shorts);
  cls(e.prevVid, 'is-disabled', can.prev === false);
  cls(e.nextVid, 'is-disabled', can.next === false);

  // caption chip
  var c = t.caption || {};
  var chip = '';
  if (c.state === 'ok') chip = (langName(c.lang) || '자막') + (c.auto ? ' · 자동 생성' : '') + (c.translated ? ' · 번역' : '') + ' · ' + c.total + '줄';
  else if (c.state === 'loading') chip = '자막 불러오는 중';
  else if (c.state === 'off') chip = '자막 꺼짐';
  else if (c.state === 'none') chip = '자막 없음';
  else if (c.state === 'failed') chip = '자막 실패';
  text(e.chip, chip);
  captionNotice();

  // chapters
  var chs = t.chapters || [];
  if (sig('chapters', [t.key, chs])) {
    var rows: any[] = [];
    for (var i = 0; i < chs.length; i++) rows.push([chs[i].t, chs[i].t, chs[i].title]);
    if (chaps) {
      chaps.clear();
      if (rows.length) chaps.setWindow('c:' + t.key, 0, 0, rows.length, rows);
    }
    var bt = e.barTicks;
    while (bt.firstChild) bt.removeChild(bt.firstChild);
    if (t.duration && chs.length < 120) {
      for (var k = 1; k < chs.length; k++) {
        var tk = h('div.wt-bar-tick');
        tk.style.left = Math.min(99.5, (chs[k].t / t.duration) * 100) + '%';
        bt.appendChild(tk);
      }
    }
  }
  lab(e.tabChaps, chs.length ? '챕터 ' + chs.length : '챕터');
  cls(e.tabChaps, 'is-empty', !chs.length);
  show(e.chapEmpty, !chs.length && pane === 'chapters');

  // tabs row (several YouTube tabs)
  if (sig('tabs', M.tabs)) {
    var tr = e.tabsRow;
    while (tr.firstChild) tr.removeChild(tr.firstChild);
    var list = M.tabs || [];
    if (list.length > 1) {
      for (var j = 0; j < list.length; j++) {
        (function (tb: any) {
          var chipEl = h('div.rz-1line.wt-tab-chip' + (tb.active ? '.is-on' : ''), { role: 'button', 'aria-pressed': tb.active ? 'true' : 'false' }, (tb.playing ? '재생 · ' : '') + (tb.title || '탭'));
          api!.input.press(chipEl, {
            onTap: function () {
              run('tab', { key: tb.key });
            },
          });
          tr.appendChild(chipEl);
        })(list[j]);
      }
    }
    show(e.ihead2, list.length > 1);
  }

  // back pill
  if (M.back) {
    lab(els.undo, '이동 전 위치로 ' + clean(M.back.label, 16));
    cls(els.undo, 'is-disabled', false);
  } else {
    lab(els.undo, '이동 전 위치로');
    cls(els.undo, 'is-disabled', true);
  }

  syncLines();
}

function renderPos(): void {
  if (!els || !api) return;
  var e = els;
  var ok = !!(M && M.connected && M.tab);
  if (!ok || !P) return;
  cls(e.wt, 'is-playing', !!P.playing);
  cls(e.wt, 'is-ad', !!P.ad);
  show(e.ad, !!P.ad);
  // rate chips
  for (var i = 0; i < RATES.length; i++) {
    var rateOn = Math.abs(P.rate - RATES[i]) < 0.011;
    cls(e.rates[i], 'is-on', rateOn);
    attr(e.rates[i], 'aria-pressed', rateOn ? 'true' : 'false');
  }
  // volume
  if (!volDrag && now() > volHold) {
    var v = P.muted ? 0 : P.volume;
    e.volFill.style.width = Math.round(v * 100) + '%';
    text(e.volVal, P.muted ? '음량 · 음소거' : '음량 ' + Math.round(P.volume * 100) + '%');
  }
  lab(e.play, P.playing ? '\u275A\u275A' : '\u25B6');
  attr(e.play, 'aria-label', P.playing ? '일시정지' : '재생');
  // loop
  cls(e.loop, 'is-on', !!P.loop);
  attr(e.loop, 'aria-pressed', P.loop ? 'true' : 'false');
  lab(e.loop, P.loop ? '끄기' : '반복');
  attr(e.loop, 'aria-label', P.loop ? '문장 반복 끄기' : '문장 반복');
  var dis = !!P.ad;
  if (jog) jog.setDisabled(dis);
  if (lines) lines.setDisabled(dis);
  if (chaps) chaps.setDisabled(dis);
  // the server has caught up with a finished jog
  if (jog && jog.holding() && jog.display() !== null && Math.abs(P.pos - (jog.display() as number)) < 1.5) jog.release();
}

/** Window slice in, buffer out. */
function syncLines(): void {
  if (!els || !lines) return;
  if (!M || !M.tab) return;
  var c = M.tab.caption || {};
  var have = c.state === 'ok' && c.total > 0;
  if (!have) {
    lines.clear();
    show(lines.el, false);
    return;
  }
  if (L && L.key === M.tab.key && L.lineRev === c.rev && L.lines && L.lines.length) {
    var r = lines.range();
    var fresh = r.key !== L.key || r.lineRev !== L.lineRev;
    lines.setWindow(L.key, L.lineRev, L.from, L.total, L.lines);
    if (fresh) windowAsk = 0;
  }
  show(lines.el, pane === 'lines');
}

function setPane(p: string): void {
  if (!els || !lines || !chaps) return;
  pane = p;
  if (api) api.ui.set('pane', p);
  cls(els.tabLines, 'is-on', p === 'lines');
  cls(els.tabChaps, 'is-on', p === 'chapters');
  attr(els.tabLines, 'aria-pressed', p === 'lines' ? 'true' : 'false');
  attr(els.tabChaps, 'aria-pressed', p === 'chapters' ? 'true' : 'false');
  var c = M && M.tab && M.tab.caption;
  show(lines.el, p === 'lines' && !!c && c.state === 'ok' && c.total > 0);
  show(els.capNotice, false);
  if (p === 'lines') captionNotice();
  show(chaps.el, p === 'chapters');
  show(els.chapEmpty, p === 'chapters' && !(M && M.tab && M.tab.chapters && M.tab.chapters.length));
  show(els.chip, p === 'lines');
  show(els.lock, p === 'lines');
}

// ------------------------------------------------------------------ the 200 ms clock

function tick(): void {
  if (!els || !api || !M || !M.tab || !P) return;
  var e = els;
  var pos = curPos();
  var d = dur();
  text(e.now, fmt(pos));
  var frac = d ? clamp(pos / d, 0, 1) : 0;
  transform(e.barFill, 'scaleX(' + frac.toFixed(4) + ')');
  var chs = M.tab.chapters || [];
  var ci = chs.length ? chapterIndex(chs, pos) : -1;
  text(e.chap, ci >= 0 ? chs[ci].title : '');
  if (chaps && pane === 'chapters') chaps.tick(ci, -1);
  var haveLines = !!(lines && L && L.lines && L.lines.length);
  cls(e.follow, 'is-disabled', !(haveLines && pane === 'lines' && !(lines as Transcript).following()));
  if (lines && L && L.lines && L.lines.length) {
    var li = lineIndex(L.lines, pos);
    var abs = li >= 0 ? L.from + li : L.from > 0 ? L.from - 1 : -1;
    var loopAbs = P.loop && typeof P.loop.line === 'number' ? P.loop.line : -1;
    lines.tick(abs, loopAbs);
  }
}

function askWindow(index: number): void {
  if (!api || !lines || now() - windowAsk < 1500) return;
  windowAsk = now();
  var r = lines.range();
  var from = Math.max(0, index - 30);
  api.act('media', 'lines', { key: r.key, lineRev: r.lineRev, from: from, count: 120 }, function (err, res) {
    if (err || !res || !res.ok || !lines) return;
    lines.setWindow(res.key, res.lineRev, res.from, res.total, res.lines);
  });
}

// ------------------------------------------------------------------ mount

registerSurface({
  id: 'watch',
  title: '영상',
  label: 'WATCH',
  slices: ['media', 'media.pos', 'media.lines'],
  mount: function (root, a) {
    api = a;
    var d = a.dom.h;
    lastSig = {};
    pane = a.ui.get('pane') === 'chapters' ? 'chapters' : 'lines';

    jog = createJog({
      getPos: curPos,
      getDuration: dur,
      send: function (to, final) {
        if (!api) return;
        if (linkDown()) {
          if (final) {
            toast('맥과 연결이 끊겨 있습니다');
            if (jog) jog.release();
          }
          return;
        }
        api.act('media', 'seek', { to: to, jog: true }, function (err, res) {
          if (final && !err && res && res.ok === false) {
            toast(failText(res));
            if (jog) jog.release();
          }
        });
        lastSent = now();
      },
      onActive: function (act) {
        cls((els as Els).wt, 'is-jogging', act);
      },
    });
    a.input.press(jog.hub, {
      onTap: function () {
        run('toggle', {});
      },
    });

    lines = createTranscript(a, {
      onTap: function (_i, line) {
        if (adNow()) return;
        seekTo(line[0] - 0.2);
        if (lines) lines.resumeFollow();
      },
      needWindow: askWindow,
    });
    chaps = createTranscript(a, {
      onTap: function (i) {
        if (adNow()) return;
        run('chapter', { index: i });
      },
      needWindow: function () {},
    });
    chaps.el.className += ' wt-chaps';
    lines.setTapEnabled(a.ui.get('tapSeek') !== false);

    var e: any = {};
    guide = buildGuide();
    e.state = d('div.wt-state', null, [guide.el]);
    e.title = d('div.rz-2line.wt-title');
    e.chan = d('div.rz-1line.wt-chan');
    e.vidLeg = d('div.rz-1line.wt-leg', null, '영상');
    e.prevVid = button('이전', 'wt-key.wt-key-v', function () {
      run('prev', {});
    });
    e.nextVid = button('다음', 'wt-key.wt-key-v', function () {
      run('next', {});
    });
    attr(e.prevVid, 'aria-label', '이전 영상');
    attr(e.nextVid, 'aria-label', '다음 영상');
    e.tabsRow = d('div.wt-tabs-row');
    e.ihead2 = d('div.wt-ihead2', null, [e.tabsRow]);
    e.now = d('div.rz-1line.wt-now', null, '0:00');
    e.dur = d('div.rz-1line.wt-dur');
    e.chap = d('div.rz-1line.wt-chap');
    e.barFill = d('div.wt-bar-fill');
    e.barTicks = d('div.wt-bar-ticks');
    e.ad = d('div.rz-2line.wt-ad', null, '광고 재생 중 · 이동과 반복은 광고가 끝나면 쓸 수 있습니다');
    e.rates = [];
    var rateKeys: HTMLElement[] = [];
    for (var i = 0; i < RATES.length; i++) {
      (function (r: number) {
        var chip = button(String(r), 'wt-key.wt-key-s', function () {
          run('rate', { value: r });
        });
        attr(chip, 'aria-label', r + '배속');
        e.rates.push(chip);
        rateKeys.push(chip);
      })(RATES[i]);
    }
    e.volFill = d('div.wt-vol-fill', null, [d('div.wt-vol-knob')]);
    e.volVal = d('div.rz-1line.wt-leg', null, '음량');
    var volRail = d('div.wt-vol-rail', null, [e.volFill]);
    var volTrack = d('div.wt-cell.wt-volcell', null, [volRail]);
    var volSend = 0;
    slider(
      volTrack,
      volRail,
      function (v) {
        volDrag = true;
        e.volFill.style.width = Math.round(v * 100) + '%';
        text(e.volVal, '음량 ' + Math.round(v * 100) + '%');
        if (now() - volSend > 140) {
          volSend = now();
          run('volume', { value: v });
        }
      },
      function () {
        volDrag = false;
        volHold = now() + 900;
        var w = parseFloat(e.volFill.style.width) / 100;
        run('volume', { value: isFinite(w) ? w : 1 });
      },
    );
    // shown only where the dial (whose hub is play/pause) is hidden
    e.play = button('\u25B6', 'wt-key.wt-play', function () {
      run('toggle', {});
    });
    attr(e.play, 'aria-label', '재생');
    e.loop = button('반복', 'wt-key.wt-key-y', function () {
      if (P && P.loop) run('unloop', {});
      else run('loop', { mode: 'auto' });
    });
    attr(e.loop, 'aria-label', '문장 반복');
    e.save = button('저장', 'wt-key.wt-key-g', function () {
      if (!els) return;
      var sv = els.save;
      run('save', {}, function (res) {
        if (res && res.ok) {
          lab(sv, '저장됨');
          cls(sv, 'is-done', true);
          if (saveTimer) clearTimeout(saveTimer);
          saveTimer = setTimeout(function () {
            lab(sv, '저장');
            cls(sv, 'is-done', false);
          }, 2400);
          toast('moments.md에 저장했습니다 · ' + res.label + (res.captioned ? '' : ' (자막 없이)'));
        }
      });
    });
    attr(e.save, 'aria-label', '순간 저장');

    e.tabLines = button('자막', 'wt-pane', function () {
      setPane('lines');
    });
    e.tabChaps = button('챕터', 'wt-pane', function () {
      setPane('chapters');
    });
    e.chip = d('div.rz-1line.wt-chip');
    e.lock = button('', 'wt-lock', function () {
      var locked = (api as SurfaceApi).ui.get('tapSeek') === false;
      (api as SurfaceApi).ui.set('tapSeek', locked); // locked -> enable, enabled -> lock
      if (lines) lines.setTapEnabled(locked);
      lockLabel();
    });
    e.capAction = button('자막 켜기', 'wt-act.wt-cap-act', function () {
      run('captions', { on: true });
    });
    e.capTitle = d('div.rz-2line.wt-cap-title');
    e.capBody = d('div.rz-scroll.wt-cap-body');
    e.capNotice = d('div.wt-cap', null, [e.capTitle, e.capBody, e.capAction]);
    e.chapEmpty = d('div.wt-cap', null, [d('div.rz-2line.wt-cap-title', null, '이 영상에는 챕터가 없습니다')]);
    e.follow = button('현재 줄로', 'wt-follow', function () {
      if (lines) lines.resumeFollow();
    });
    e.undo = button('이동 전 위치로', 'wt-undo', function () {
      run('back', {});
    });
    e.toast = d('div.rz-1line.wt-toast', { role: 'status', 'aria-live': 'polite' });

    var lockLabel = function (): void {
      var on3 = (api as SurfaceApi).ui.get('tapSeek') !== false;
      lab(e.lock, on3 ? '줄 눌러 이동 켜짐' : '줄 눌러 이동 잠김');
      cls(e.lock, 'is-on', on3);
      attr(e.lock, 'aria-pressed', on3 ? 'true' : 'false');
    };
    lockLabel();

    /** A legend over its keys, like the print on a Braun faceplate. */
    var group = function (cl: string, legend: HTMLElement | string, keys: HTMLElement[]): HTMLElement {
      var leg = typeof legend === 'string' ? d('div.rz-1line.wt-leg', null, legend) : legend;
      return d('div.wt-grp.' + cl, null, [leg, d('div.wt-grp-keys', null, keys)]);
    };
    var row1 = d('div.wt-brow', null, [group('wt-g-play', '재생', [e.play]), group('wt-g-loop', '문장 반복', [e.loop]), group('wt-g-save', '순간 저장', [e.save]), group('wt-g-vid', e.vidLeg, [e.prevVid, e.nextVid])]);
    var row2 = d('div.wt-brow.wt-brow2', null, [group('wt-g-rate', '배속', rateKeys), group('wt-g-vol', e.volVal, [volTrack])]);
    e.body = d('div.wt-body', null, [
      d('div.wt-index', null, [
        d('div.wt-ihead', null, [d('div.wt-seg', null, [e.tabLines, e.tabChaps]), e.chip, e.lock]),
        e.ihead2,
        d('div.wt-txt-body', null, [lines.el, chaps.el, e.capNotice, e.chapEmpty, e.toast]),
        d('div.wt-islot', null, [e.follow, e.undo]),
      ]),
      d('div.wt-remote', null, [
        d('div.wt-hero', null, [e.chan, e.title, d('div.wt-time-row', null, [e.now, e.dur]), e.chap, d('div.wt-bar', null, [e.barFill, e.barTicks])]),
        d('div.wt-jogcell', null, [d('div.wt-dialwrap', null, [jog.el, e.ad])]),
        d('div.wt-band', null, [row1, row2]),
      ]),
    ]);
    e.wt = d('div.wt', null, [e.state, e.body]);
    root.appendChild(e.wt);
    els = e as Els;
    toaster = createToast(e.toast, 'rz-1line wt-toast', 2600);
    show(els.ad, false);
    show(els.ihead2, false);
    cls(els.follow, 'is-disabled', true);
    cls(els.undo, 'is-disabled', true);
    show(els.capNotice, false);
    show(els.chapEmpty, false);
    setPane(pane);
    timer = setInterval(tick, 200);
  },
  update: function (slices, changed) {
    M = slices['media'] || null;
    P = slices['media.pos'] || null;
    L = slices['media.lines'] || null;
    var all = changed.length === 0;
    var ch = function (n: string): boolean {
      for (var i = 0; i < changed.length; i++) if (changed[i] === n) return true;
      return all;
    };
    if (ch('media') || ch('media.lines')) renderMeta();
    if (ch('media') || ch('media.pos')) renderPos();
    tick();
  },
  unmount: function () {
    if (timer) clearInterval(timer);
    if (toaster) toaster.stop();
    if (saveTimer) clearTimeout(saveTimer);
    timer = toaster = saveTimer = null;
    guide = null;
    api = null;
    els = null;
    if (jog) jog.destroy();
    jog = null;
    lines = null;
    chaps = null;
    M = P = L = null;
  },
});
