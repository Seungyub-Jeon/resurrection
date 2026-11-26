/*
 * `settings` — a core surface (system: true): not a nav cell, never chosen by the director, and the director
 * cannot pull the user out of it. One scrolling column of ruled SECTIONS: a label cell on the left and option
 * cells on the right (3 per row landscape, 2 portrait, 1 in the narrowest bucket; every cell has a fixed size).
 *   연결 상태 · 시계 모양 · 테마 · 화면 전환 · 맥과 연결 · 자리 비움 · 정보
 * Choices apply immediately and persist per tablet (core/pref.ts, theme storage); the host is only involved
 * for the director pin and the away-mode action, exactly as before.
 */
import { chosenFaceIndex, saveFaceId, savedFaceId } from '../ambient/faces/choice';
import { FACES } from '../ambient/faces/index';
import { buildGuide, type GuideView } from '../../core/guide';
import { agentGuideFor, agentStatus, awayHint, awayToast, extGuideForSettings, extState, extWord, type Guide } from '../../core/guide-text';
import { getSurface, registerSurface, type SurfaceApi } from '../../core/surfaces';
import { clean } from '../../core/text';
import { createToast, type Toast } from '../../core/toast';
import { hasClass, show } from '../../core/dom';
import { on } from '../../core/env';

interface Opt {
  el: HTMLElement;
  title: HTMLElement;
  dim: HTMLElement;
}
interface Section {
  id: string;
  opts: HTMLElement;
  cells: Opt[];
  perRow: number; // 0 = by bucket, otherwise fixed
}

var api: SurfaceApi | null = null;
var root: HTMLElement | null = null;
var sections: Section[] = [];
var toaster: Toast | null = null;
var unbinds: Array<() => void> = [];
var last: { [name: string]: any } = {};
var awayPending = false;
var guide: GuideView | null = null;
var glayer: HTMLElement | null = null;
var openKind = '';

function t1(cls: string, text: string): HTMLElement {
  return (api as SurfaceApi).dom.h('div.rz-1line.' + cls, null, text);
}

function toast(msg: string): void {
  if (toaster) toaster.show(clean(msg, 100));
}

function addSection(id: string, label: string, perRow: number, group: string): Section {
  var h = (api as SurfaceApi).dom.h;
  var opts = h('div.st-opts', group ? { role: group, 'aria-label': label } : null);
  var row = h('div.st-row', null, [h('div.st-lab', null, [t1('st-labt', label)]), opts]);
  (root as HTMLElement).appendChild(row);
  var s: Section = { id: id, opts: opts, cells: [], perRow: perRow };
  sections.push(s);
  return s;
}

/** One option cell. radio=true: role radio (aria-checked is set by render); otherwise a plain button / info cell. */
function addOpt(s: Section, title: string, dim: string, kind: string, onTap: (() => void) | null): Opt {
  var a = api as SurfaceApi;
  var attrs: any = {};
  if (kind === 'radio') {
    attrs.role = 'radio';
    attrs.tabindex = '0';
    attrs['aria-checked'] = 'false';
  } else if (kind === 'button') attrs.role = 'button';
  var o: Opt = { el: a.dom.h('div.st-cell' + (kind === 'info' ? '.is-info' : ''), attrs), title: t1('st-t', title), dim: t1('st-d', dim) };
  o.el.appendChild(o.title);
  o.el.appendChild(o.dim);
  s.opts.appendChild(o.el);
  s.cells.push(o);
  if (onTap) unbinds.push(a.input.press(o.el, { onTap: onTap }));
  return o;
}

function openGuide(kind: string, g: Guide): void {
  if (!guide || !glayer) return;
  openKind = kind;
  guide.set(g);
  show(glayer, true);
}

function closeGuide(): void {
  openKind = '';
  if (glayer) show(glayer, false);
}

function select(s: Section, index: number): void {
  for (var i = 0; i < s.cells.length; i++) {
    var on1 = i === index;
    (api as SurfaceApi).dom.cls(s.cells[i].el, 'is-sel', on1);
    (api as SurfaceApi).dom.attr(s.cells[i].el, 'aria-checked', on1 ? 'true' : 'false');
  }
}

// ------------------------------------------------------------------ geometry (whole pixels, designed wraps)

function perRowNow(s: Section): number {
  if (s.perRow) return s.perRow;
  var app = document.getElementById('app');
  if (app && hasClass(app, 'rz-w0')) return 1;
  if (app && hasClass(app, 'rz-portrait')) return 2;
  return 3;
}

function layout(): void {
  for (var i = 0; i < sections.length; i++) {
    var s = sections[i];
    var W = s.opts.clientWidth;
    if (!W) continue;
    var per = perRowNow(s);
    var n = s.cells.length;
    for (var k = 0; k < n; k++) {
      var row = Math.floor(k / per);
      var inRow = Math.min(per, n - row * per);
      var pos = k - row * per;
      var w = Math.floor(W / inRow);
      var width = pos === inRow - 1 ? W - w * (inRow - 1) : w;
      var el = s.cells[k].el;
      el.style.width = width + 'px';
      (api as SurfaceApi).dom.cls(el, 'is-first', pos === 0);
      (api as SurfaceApi).dom.cls(el, 'is-below', row > 0);
    }
  }
}

// ------------------------------------------------------------------ build

function build(): void {
  var a = api as SurfaceApi;
  var core = a.core;

  // 0. what is connected (Chrome extension, coding agents): a tap says what to do on the Mac
  var link = addSection('link', '연결 상태', 0, '');
  addOpt(link, '연결 안 됨', 'Chrome 확장 프로그램', 'button', function () {
    openGuide('ext', extGuideForSettings(last.media, window.location.port));
  });
  addOpt(link, '연결 확인 안 됨', '코딩 에이전트', 'button', function () {
    openGuide('agent', agentGuideFor(last.agents));
  });

  // 1. clock face
  var face = addSection('face', '시계 모양', 0, 'radiogroup');
  for (var i = 0; i < FACES.length; i++) {
    (function (idx: number) {
      var f = FACES[idx]();
      addOpt(face, f.title, f.description, 'radio', function () {
        saveFaceId(f.id);
        toast('시계 모양: ' + f.title);
        render();
      });
    })(i);
  }

  // 2. theme
  var theme = addSection('theme', '테마', 0, 'radiogroup');
  var modes: Array<['auto' | 'light' | 'dark', string, string]> = [
    ['auto', '자동', '브라우저·시각에 따라'],
    ['light', '밝게', '흰 바탕'],
    ['dark', '어둡게', '검은 바탕 · 밤에 편함'],
  ];
  for (var m = 0; m < modes.length; m++) {
    (function (mode: 'auto' | 'light' | 'dark', title: string) {
      addOpt(theme, title, modes[m][2], 'radio', function () {
        core.setTheme(mode);
        toast('테마: ' + title);
        render();
      });
    })(modes[m][0], modes[m][1]);
  }

  // 3. screen switching
  var pin = addSection('pin', '화면 전환', 0, 'radiogroup');
  // the screen moves by itself only while an agent waits for an answer, and comes back after (core/screen.ts)
  addOpt(pin, '자동 전환', '답이 필요할 때만 바뀝니다', 'radio', function () {
    core.setPin(null, function () {
      toast('자동 전환');
      render();
    });
  });
  addOpt(pin, '지금 화면 고정', '', 'radio', function () {
    var target = core.previous() || 'ambient';
    core.setPin(target, function () {
      var def = getSurface(target);
      toast('화면 고정: ' + (def ? def.title : target));
      render();
    });
  });

  // 4. connection
  var conn = addSection('conn', '맥과 연결', 0, '');
  addOpt(conn, '연결 중', '', 'info', null);
  addOpt(conn, '다시 연결', '끊겼을 때 눌러 보세요', 'button', function () {
    core.reconnect();
    toast('다시 연결하는 중…');
  });
  addOpt(conn, '새로고침', '화면을 처음부터 다시 불러옴', 'button', function () {
    core.reload();
  });

  // 5. away mode (shared with Agents)
  var away = addSection('away', '자리 비움', 1, '');
  addOpt(away, '자리 비움', awayHint(null), 'button', function () {
    if (awayPending) return;
    awayPending = true;
    var ag = last.agents;
    var next = !(ag && ag.away);
    a.act('agents', 'away', { on: next }, function (err, res) {
      awayPending = false;
      if (err || (res && res.ok === false)) toast((err && err.message) || (res && res.message) || '바꾸지 못했습니다');
      else toast(awayToast(last.agents, next));
      render();
    });
  });

  // 6. info
  var info = addSection('info', '정보', 0, '');
  addOpt(info, '빌드', '', 'info', null);
  addOpt(info, '페이지', '', 'info', null);
  addOpt(info, '맥', '', 'info', null);
  addOpt(info, '이 기기', '', 'info', null);
}

// ------------------------------------------------------------------ state -> DOM

function find(id: string): Section {
  for (var i = 0; i < sections.length; i++) if (sections[i].id === id) return sections[i];
  return sections[0];
}

/** The tablet's own name from its user agent ("iPad · iOS 12.5.8"); the host knows no better name for it. */
function deviceName(): string {
  var ua = (window.navigator && window.navigator.userAgent) || '';
  var kind = /iPad/.test(ua) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Macintosh/.test(ua) ? 'Mac' : '기기';
  var m = /OS (\d+)[_.](\d+)(?:[_.](\d+))?/.exec(ua);
  var ver = m ? 'iOS ' + m[1] + '.' + m[2] + (m[3] ? '.' + m[3] : '') : (m = /Android (\d+(?:\.\d+)?)/.exec(ua)) ? 'Android ' + m[1] : '';
  return clean(kind + (ver && ver.indexOf(kind) !== 0 ? ' · ' + ver : ''), 28);
}

function render(): void {
  if (!api || !root) return;
  var a = api;
  var d = a.dom;
  // clock face
  var face = find('face');
  var saved = savedFaceId();
  var idx = 0;
  for (var i = 0; i < FACES.length; i++) if (FACES[i]().id === saved) idx = i;
  if (!saved) idx = chosenFaceIndex();
  select(face, idx);
  // theme
  var mode = a.core.theme().mode;
  select(find('theme'), mode === 'light' ? 1 : mode === 'dark' ? 2 : 0);
  // screen switching
  var pin = find('pin');
  var pinned = a.core.pinned();
  select(pin, pinned ? 1 : 0);
  var prev = a.core.previous();
  var shown = getSurface(pinned || prev || 'ambient');
  d.text(pin.cells[1].dim, pinned ? '고정 중: ' + (shown ? shown.title : pinned) : '보던 화면: ' + (shown ? shown.title : '대기'));
  // what is connected
  var link = find('link');
  var es = extState(last.media);
  d.text(link.cells[0].title, extWord(es) + (es === 'connected' ? '' : ' ›'));
  d.text(link.cells[0].dim, 'Chrome 확장 프로그램');
  var ags = agentStatus(last.agents);
  d.text(link.cells[1].title, ags.word + (ags.connected ? '' : ' ›'));
  d.text(link.cells[1].dim, clean('코딩 에이전트 · ' + ags.detail, 40));
  // a panel that is open follows the state (e.g. it turns into "connected" while you read it)
  if (glayer && glayer.style.display !== 'none' && openKind) openGuide(openKind, openKind === 'ext' ? extGuideForSettings(last.media, window.location.port) : agentGuideFor(last.agents));
  // connection
  var c = a.connection();
  var conn = find('conn');
  d.text(conn.cells[0].title, c.state === 'online' ? '연결됨' : c.state === 'connecting' ? '연결 중' : '끊김');
  d.text(conn.cells[0].dim, c.state !== 'online' ? '마지막 정보를 보여 줍니다' : c.mode === 'poll' ? '폴링(1~2초 간격 확인)' : '실시간');
  // away
  var ag = last.agents;
  var away = !!(ag && ag.away);
  var ac = find('away').cells[0];
  d.text(ac.title, awayPending ? '자리 비움 · …' : '자리 비움 · ' + (away ? '켜짐' : '꺼짐'));
  d.text(ac.dim, awayHint(ag));
  d.cls(ac.el, 'is-sel', away);
  d.attr(ac.el, 'aria-pressed', away ? 'true' : 'false');
  // info
  var sys = last.system;
  var info = find('info');
  var bytes = Number(document.documentElement.getAttribute('data-weight'));
  d.text(info.cells[0].dim, clean(a.core.build(), 16));
  d.text(info.cells[1].dim, bytes > 0 ? Math.round(bytes / 1024) + 'KB (압축 전송)' : '—');
  d.text(info.cells[2].dim, clean(sys && sys.hostName ? String(sys.hostName).replace(/\.local$/i, '') : '', 28));
  d.text(info.cells[3].dim, deviceName());
}

registerSurface({
  id: 'settings',
  title: '설정',
  label: 'SETTINGS',
  system: true,
  slices: ['system', 'director', 'agents', 'media'],
  mount: function (r, a) {
    api = a;
    sections = [];
    unbinds = [];
    var h = a.dom.h;
    root = h('div.st-scroll.rz-scroll');
    var toastEl = h('div.st-toast.rz-1line', { role: 'status', 'aria-live': 'polite' });
    toaster = createToast(toastEl, 'st-toast rz-1line', 2600);
    guide = buildGuide();
    var gclose = h('div.st-gclose', { role: 'button' }, [h('div.rz-1line.st-gclose-t', null, '닫기')]);
    unbinds.push(a.input.press(gclose, { onTap: closeGuide }));
    glayer = h('div.st-glayer', null, [h('div.st-gpanel', null, [guide.el]), gclose]);
    show(glayer, false);
    r.appendChild(h('div.st', null, [root, toastEl, glayer]));
    build();
    layout();
    render();
    var refit = function () {
      layout();
      setTimeout(layout, 400);
      setTimeout(layout, 1100);
    };
    unbinds.push(on(window, 'resize', refit));
    unbinds.push(on(window, 'orientationchange', refit));
  },
  update: function (slices) {
    last = slices;
    render();
  },
  unmount: function () {
    if (toaster) toaster.stop();
    for (var i = 0; i < unbinds.length; i++) unbinds[i]();
    unbinds = [];
    sections = [];
    api = null;
    root = null;
    toaster = null;
    guide = null;
    glayer = null;
    openKind = '';
    last = {};
  },
});
