/*
 * `agents` — the session wall for terminal coding agents.
 *
 * One screen, three parts (master-detail, no separate sheets):
 *   HERO    the selected session (flat state fill) or, when it has a permission
 *           request, that request: tool, full input, expiry            (./hero)
 *   INDEX   one ruled row per session in start order (./list), usage gauges
 *           (./usage), background count, away-mode toggle
 *   BAND    fixed control cells; session variant (prompts, interrupt / focus,
 *           photo (./photo-cell)) or request variant (deny, approve, deny
 *           presets, focus). The session variant's cell widths are whole pixels
 *           (layoutBand): the second row's rule sits under a rule of the first.
 *
 * This file owns the state (slices, selection, the request being viewed, armed
 * prompt, busy decision), the actions and the control band, and wires the parts.
 * Data shapes and formatting: ./model. ES5 only (var/function, no
 * Promise/Map/find/includes). Slices: agents, agents.requests, agents.usage.
 */
import { on } from '../../core/env';
import { awayHint, awayToast } from '../../core/guide-text';
import { clean } from '../../core/text';
import { registerSurface, type SurfaceApi } from '../../core/surfaces';
import { createToast, type Toast } from '../../core/toast';
import { buildHero, dropHero, renderHero } from './hero';
import { buildList, dropList, layoutList, renderList } from './list';
import { sortSessions, type AgentUsage, type RequestView, type SessionView } from './model';
import { buildPhotoCell, dropPhotoCell, renderPhotoCell } from './photo-cell';
import { cell, t1 } from './ui';
import { buildUsagePanel, renderUsagePanel } from './usage';

var MAX_PROMPT_CELLS = 3;
var MAX_PRESET_CELLS = 2;

// ------------------------------------------------------------------ module state

var api: SurfaceApi | null = null;
var els: { [name: string]: HTMLElement } | null = null;
var unbinds: Array<() => void> = [];
var sessions: SessionView[] = [];
var requests: RequestView[] = [];
var usage: { claude: AgentUsage | null; codex: AgentUsage | null; agy?: AgentUsage | null } = { claude: null, codex: null, agy: null };
var state: any = null;
var picked: string | null = null; // the user's last tap
var autoKey: string | null = null; // set when a NEW actionable request arrives; cleared when it is answered
var seenReq: { [id: string]: boolean } = {};
var viewIdx = 0; // 0..n-1 = request n, n = session view
var lastSel = '';
var busy = false;
var timer: any = null;
var toaster: Toast | null = null;
var awayPending = false;
var armed: { idx: number; at: number } | null = null;
var promptCells: HTMLElement[] = [];
var presetCells: HTMLElement[] = [];
var lastLaidOut: string | null = null;
var bandKey = ''; // the inputs of the last layoutBand (it only writes widths when they change)

function A(): SurfaceApi {
  return api as SurfaceApi;
}

function now(): number {
  return api ? api.serverNow() : new Date().getTime();
}

function findSession(key: string): SessionView | null {
  for (var i = 0; i < sessions.length; i++) if (sessions[i].key === key) return sessions[i];
  return null;
}

function requestsOf(key: string): RequestView[] {
  var out: RequestView[] = [];
  for (var i = 0; i < requests.length; i++) if (requests[i].sessionKey === key) out.push(requests[i]);
  return out;
}

function hasActionable(key: string): boolean {
  var r = requestsOf(key);
  for (var i = 0; i < r.length; i++) if (r[i].actionable) return true;
  return false;
}

/** Selection rule: a session with a (new) actionable request, else the last tap, else the first row. */
function selectedKey(): string | null {
  if (autoKey && findSession(autoKey) && hasActionable(autoKey)) return autoKey;
  autoKey = null;
  if (picked && findSession(picked)) return picked;
  return sessions.length ? sessions[0].key : null;
}

function curSession(): SessionView | null {
  var key = selectedKey();
  return key ? findSession(key) : null;
}

function selectedRequest(reqs: RequestView[]): RequestView | null {
  return viewIdx >= 0 && viewIdx < reqs.length ? reqs[viewIdx] : null;
}

function stateClass(s: SessionView): string {
  var kind = s.waitingFor || 'input';
  // a permission request that can only be answered in the terminal is "input waiting" (yellow), like the hero
  if (s.status === 'waiting' && kind === 'permission' && requestsOf(s.key).length && !hasActionable(s.key)) kind = 'input';
  return 'is-' + s.status + (s.status === 'waiting' ? ' is-wait-' + kind : '');
}

function toast(msg: string, kind?: 'error'): void {
  if (toaster) toaster.show(clean(msg, 120), kind);
}

/** The link to the Mac is down (offline, reconnecting, or no news for a while): the controls are dimmed and say why. */
function linkDown(): boolean {
  if (!api) return false;
  var c = api.connection();
  return c.state !== 'online' || c.stale;
}

function toastLinkDown(): void {
  toast('맥과 연결이 끊겨 있습니다', 'error');
}

/** Run an action; shows errors and `{ok:false}` results as toasts. */
function act(name: string, args: any, okMsg: string | null, done?: (ok: boolean) => void): void {
  if (linkDown()) {
    toastLinkDown();
    if (done) done(false);
    return;
  }
  A().act('agents', name, args, function (err, result) {
    if (err) {
      toast(err.message || '실패했습니다', 'error');
      if (done) done(false);
      return;
    }
    if (result && result.ok === false) {
      toast(result.message || '처리하지 못했습니다', 'error');
      if (done) done(false);
      return;
    }
    if (okMsg) toast(okMsg);
    if (done) done(true);
  });
}

// ------------------------------------------------------------------ binding

function keep(unbind: () => void): void {
  unbinds.push(unbind);
}

function bind(el: HTMLElement, handlers: any): void {
  keep(A().input.press(el, handlers));
}

/** A disabled cell never acts; tapping it says why (toast, aria-live), the hero stays quiet. */
function blockedWith(why: () => string): () => void {
  return function () {
    toast(why(), 'error');
  };
}

function bindTap(el: HTMLElement, fn: () => void, why?: () => string): void {
  bind(el, { onTap: fn, onBlocked: blockedWith(why || function () { return '지금은 쓸 수 없습니다'; }) });
}

/** Long press guards irreversible actions: the bar shows the hold; a plain tap explains. */
function bindHold(el: HTMLElement, ms: number, fn: () => void, why?: () => string): void {
  bind(el, {
    onLongPress: fn,
    longPressMs: ms,
    onTap: function () {
      toast('길게 누르세요 (' + (ms / 1000).toFixed(1).replace('.0', '') + '초). 막대가 차면 실행됩니다.');
    },
    onBlocked: blockedWith(why || function () { return '지금은 쓸 수 없습니다'; }),
  });
}

// ------------------------------------------------------------------ actions

function onRowTap(key: string): void {
  var cur = selectedKey();
  if (cur === key) {
    focusSelected();
    return;
  }
  picked = key;
  autoKey = null;
  armed = null;
  renderAll();
}

function focusSelected(): void {
  var s = curSession();
  if (!s) return;
  if (!s.can.focus) {
    toast(s.why.focus || '이 작업 창의 터미널로는 이동할 수 없습니다', 'error');
    return;
  }
  act('focus', { sessionKey: s.key }, clean(s.project, 40) + ' 터미널로 이동했습니다');
}

function onPromptTap(idx: number): void {
  var s = curSession();
  var list: string[] = state && state.prompts ? state.prompts : [];
  if (!s || list[idx] === undefined) return;
  if (linkDown()) {
    toastLinkDown();
    return;
  }
  if (!s.can.send) {
    toast(s.why.send || '보낼 수 없습니다', 'error');
    return;
  }
  var t = new Date().getTime();
  if (armed && armed.idx === idx && t - armed.at < 3000) {
    armed = null;
    renderAll();
    act('send', { sessionKey: s.key, prompt: idx }, '보냈습니다: ' + clean(list[idx], 40));
    return;
  }
  armed = { idx: idx, at: t };
  renderAll();
  setTimeout(function () {
    if (armed && armed.idx === idx && new Date().getTime() - armed.at >= 3000) {
      armed = null;
      renderAll();
    }
  }, 3100);
}

function decide(behavior: 'allow' | 'deny', preset: number): void {
  var s = curSession();
  var req = s ? selectedRequest(requestsOf(s.key)) : null;
  if (!s || !req || busy || !req.actionable) return;
  busy = true;
  renderAll();
  var id = req.id;
  act(behavior === 'allow' ? 'approve' : 'deny', preset >= 0 ? { requestId: id, preset: preset } : { requestId: id }, behavior === 'allow' ? '승인했습니다' : '거부했습니다', function (ok) {
    busy = false;
    if (ok) viewIdx = 0;
    renderAll();
  });
}

// ------------------------------------------------------------------ control band and footer

function setDisabled(el: HTMLElement, off: boolean): void {
  A().dom.cls(el, 'is-disabled', off);
}

function renderBand(s: SessionView | null, reqs: RequestView[]): void {
  if (!els || !api) return;
  var d = api.dom;
  var req = selectedRequest(reqs);
  d.show(els.bandSession, !req);
  d.show(els.bandRequest, !!req && req.actionable);
  d.show(els.bandNote, !!req && !req.actionable);
  if (req) {
    if (!req.actionable) {
      d.text(els.noteHead, '터미널에서 답하세요');
      var why = req.note ? clean(req.note, 120) : '이 요청은 태블릿으로 답할 수 없습니다';
      d.text(els.noteWhy, why);
      setDisabled(els.noteFocus, !s || !s.can.focus);
      return;
    }
    setDisabled(els.deny, busy);
    setDisabled(els.approve, busy);
    var pl: string[] = state && state.denyPresets ? state.denyPresets : [];
    for (var p = 0; p < presetCells.length; p++) {
      d.text(presetCells[p].firstChild as HTMLElement, pl[p] === undefined ? '—' : clean(pl[p], 40));
      setDisabled(presetCells[p], busy || pl[p] === undefined);
    }
    setDisabled(els.reqFocus, !s || !s.can.focus);
    d.text(els.approveLabel, '길게 눌러 승인');
    return;
  }
  var none = !s;
  setDisabled(els.focus, none || !s!.can.focus);
  setDisabled(els.stop, none || !s!.can.interrupt);
  renderPhotoCell(s);
  layoutBand();
  var list: string[] = state && state.prompts ? state.prompts : [];
  for (var i = 0; i < promptCells.length; i++) {
    var pc = promptCells[i];
    var label = list[i];
    var on = !!armed && armed.idx === i;
    var lab = pc.firstChild as HTMLElement;
    d.text(lab, label === undefined ? '—' : on ? '한 번 더 눌러 보내기' : clean(label, 40));
    d.cls(pc, 'is-armed', on);
    setDisabled(pc, none || label === undefined || !s!.can.send);
  }
}

function displayed(el: HTMLElement): boolean {
  return window.getComputedStyle(el).display !== 'none';
}

/**
 * Whole-pixel widths for the session band, so every vertical rule of the second row continues one of the first
 * (iOS 12 rounds fractional flex widths differently from Chrome). First row: [label] p1..pn [stop], where the label
 * and the stop keep their fixed bucket widths (CSS) and the n visible prompt cells share the rest (the last one takes
 * the remainder). Second row: [label] focus [photo]; with k = n + 1 buttons above, the focus cell spans the first
 * ceil(k / 2) of them (3 prompts: 계속 | 테스트 over 터미널로 이동, 커밋 | 중단 over 사진). When the photo cell is not
 * shown (short screens) the focus cell takes the whole row.
 */
function layoutBand(): void {
  if (!els) return;
  var row = els.sendRow;
  var W = Math.floor(row.getBoundingClientRect().width);
  if (W <= 0) return; // the variant is hidden: measured again when it shows
  var lab = row.firstChild as HTMLElement;
  var labW = displayed(lab) ? lab.offsetWidth : 0;
  var stopW = els.stop.offsetWidth;
  var vis: HTMLElement[] = [];
  for (var i = 0; i < promptCells.length; i++) if (displayed(promptCells[i])) vis.push(promptCells[i]);
  var n = vis.length;
  var key = W + ':' + labW + ':' + stopW + ':' + n + ':' + (displayed(els.photo) ? 1 : 0);
  if (key === bandKey) return;
  bandKey = key;
  var rest = Math.max(0, W - labW - stopW);
  var each = n ? Math.floor(rest / n) : 0;
  var widths: number[] = [];
  for (var k = 0; k < n; k++) widths.push(k === n - 1 ? rest - each * (n - 1) : each);
  widths.push(stopW);
  for (var j = 0; j < n; j++) vis[j].style.width = widths[j] + 'px';
  var span = Math.ceil(widths.length / 2);
  var focusW = 0;
  for (var m = 0; m < span; m++) focusW += widths[m];
  if (!displayed(els.photo)) focusW = W - labW;
  els.focus.style.width = focusW + 'px';
  els.photo.style.width = Math.max(0, W - labW - focusW) + 'px';
}

function renderFooter(): void {
  if (!els || !api) return;
  var d = api.dom;
  var recErr = state && state.reconcile && state.reconcile.enabled && !state.reconcile.ok && state.reconcile.error ? clean(state.reconcile.error, 120) : '';
  var nH = state && typeof state.headless === 'number' ? state.headless : 0;
  d.text(els.bg, recErr || '백그라운드 실행 ' + nH);
  d.cls(els.bgCell, 'is-warn', !!recErr);
  // informational only; hidden when there is nothing to say (the away cell then spans the row)
  d.show(els.bgCell, !!recErr || nH > 0);
  var away = !!(state && state.away);
  d.text(els.awayState, awayPending ? '…' : away ? '켜짐' : '꺼짐');
  d.cls(els.away, 'is-on', away);
  d.attr(els.away, 'aria-pressed', away ? 'true' : 'false');
  d.text(els.awayDim, awayHint(state));
}

// ------------------------------------------------------------------ orchestration

function renderAll(): void {
  if (!els || !api) return;
  // a NEW actionable request pulls the selection to its session
  var live: { [id: string]: boolean } = {};
  for (var i = 0; i < requests.length; i++) {
    var r = requests[i];
    live[r.id] = true;
    if (r.actionable && !seenReq[r.id]) {
      seenReq[r.id] = true;
      if (findSession(r.sessionKey)) {
        autoKey = r.sessionKey;
        viewIdx = 0;
      }
    }
  }
  for (var id in seenReq) if (Object.prototype.hasOwnProperty.call(seenReq, id) && !live[id]) delete seenReq[id];
  var sel = selectedKey();
  if (sel !== lastSel) {
    lastSel = sel || '';
    viewIdx = 0;
    armed = null;
  }
  var s = sel ? findSession(sel) : null;
  var reqs = s ? requestsOf(s.key) : [];
  if (viewIdx > reqs.length) viewIdx = 0;
  if (!reqs.length) viewIdx = 0;
  // sessions without requests open the session view (index == length == 0)
  var t = now();
  // the footer's height depends on how many agents have usage data: settle it before measuring the index
  renderUsagePanel(usage, t);
  renderList(sessions, sel, t);
  layoutList(sel === lastLaidOut ? null : sel);
  lastLaidOut = sel;
  renderHero(s, reqs, viewIdx, busy, t, s ? stateClass(s) : '');
  renderBand(s, reqs);
  renderFooter();
}

function tick(): void {
  if (!api) return;
  renderAll();
}

function build(root: HTMLElement): void {
  var h = A().dom.h;
  var e: { [name: string]: HTMLElement } = {};
  var hero = buildHero();
  // index
  var listbox = buildList(onRowTap, stateClass);
  e.bg = t1('ag-bgtext');
  e.bgCell = h('div.ag-bgcell', null, [e.bg]);
  e.awayState = t1('ag-awaystate');
  e.away = h('div.ag-cell.ag-away', { role: 'button', 'aria-pressed': 'false' }, [
    h('div.ag-awayline', null, [t1('ag-awaylabel', '자리 비움'), e.awayState]),
    (e.awayDim = t1('ag-awaydim', awayHint(null))),
  ]);
  var footer = h('div.ag-ifoot', null, [buildUsagePanel(), h('div.ag-ifoot-row', null, [e.away, e.bgCell])]);
  var index = h('div.ag-index', null, [listbox, footer]);
  // band: session variant
  var prompts: HTMLElement[] = [];
  for (var i = 0; i < MAX_PROMPT_CELLS; i++) {
    (function (idx: number) {
      var c = cell('ag-prompt', h('div.rz-2line.ag-pl', null, '—'));
      bindTap(
        c,
        function () {
          onPromptTap(idx);
        },
        function () {
          var ss = curSession();
          var l: string[] = state && state.prompts ? state.prompts : [];
          return l[idx] === undefined ? '설정된 문구가 없습니다' : (ss && ss.why.send) || '지금은 문구를 보낼 수 없습니다';
        },
      );
      promptCells.push(c);
      prompts.push(c);
    })(i);
  }
  e.stop = h('div.ag-cell.ag-stop', { role: 'button' }, [h('span.ag-hold-fill'), t1('ag-hl', '길게 눌러 중단')]);
  e.focus = cell('ag-sfocus', t1('ag-cl', '터미널로 이동'));
  var photo = buildPhotoCell(A().core, curSession, toast, renderAll);
  var whyFocus = function (): string {
    var ss = curSession();
    return (ss && ss.why.focus) || '이 작업 창의 터미널로는 이동할 수 없습니다';
  };
  bindTap(e.focus, focusSelected, whyFocus);
  bindHold(
    e.stop,
    1000,
    function () {
      var key = selectedKey();
      if (key) act('interrupt', { sessionKey: key }, '중단 키(Esc)를 보냈습니다');
    },
    function () {
      var ss = curSession();
      return (ss && ss.why.interrupt) || '지금은 중단할 수 없습니다';
    },
  );
  e.sendRow = h('div.ag-brow', null, [h('div.ag-lab', null, [t1('ag-labt', '작업 창에 보내기')])].concat(prompts, [e.stop]));
  e.photo = photo;
  e.bandSession = h('div.ag-bandvar', null, [e.sendRow, h('div.ag-brow', null, [h('div.ag-lab', null, [t1('ag-labt', '화면')]), e.focus, photo])]);
  // band: request variant
  e.deny = cell('ag-deny', t1('ag-cl', '거부'));
  e.approveLabel = t1('ag-hl', '길게 눌러 승인');
  e.approve = h('div.ag-cell.ag-approve', { role: 'button' }, [h('span.ag-hold-fill'), e.approveLabel]);
  var whyReq = function (): string {
    var ss = curSession();
    var rr = ss ? selectedRequest(requestsOf(ss.key)) : null;
    return (rr && rr.note) || '이 요청은 터미널에서 답하세요';
  };
  bindTap(
    e.deny,
    function () {
      decide('deny', -1);
    },
    whyReq,
  );
  bindHold(
    e.approve,
    900,
    function () {
      decide('allow', -1);
    },
    whyReq,
  );
  var presets: HTMLElement[] = [];
  // The texts are the server's: the tablet shows the labels from the state and sends only the index.
  for (var p = 0; p < MAX_PRESET_CELLS; p++) {
    (function (idx: number) {
      var c = cell('ag-preset', h('div.rz-2line.ag-pl', null, '—'));
      bindTap(
        c,
        function () {
          decide('deny', idx);
        },
        whyReq,
      );
      presetCells.push(c);
      presets.push(c);
    })(p);
  }
  e.reqFocus = cell('ag-preset', h('div.rz-2line.ag-pl', null, '터미널로 이동'));
  bindTap(e.reqFocus, focusSelected, whyFocus);
  e.bandRequest = h('div.ag-bandvar', null, [
    h('div.ag-brow', null, [h('div.ag-lab', null, [t1('ag-labt', '응답')]), e.deny, e.approve]),
    h('div.ag-brow', null, [h('div.ag-lab', null, [t1('ag-labt', '거부하고 전하기')])].concat(presets, [e.reqFocus])),
  ]);
  // not answerable from the tablet: no deny/approve at all, just the instruction and the way to the terminal
  e.noteHead = t1('ag-notehead');
  e.noteWhy = t1('ag-notewhy');
  e.noteFocus = cell('ag-wide', t1('ag-cl', '터미널로 이동'));
  bindTap(e.noteFocus, focusSelected, whyFocus);
  e.bandNote = h('div.ag-bandvar', null, [
    h('div.ag-brow', null, [h('div.ag-notecell', null, [e.noteHead, e.noteWhy])]),
    h('div.ag-brow', null, [h('div.ag-lab', null, [t1('ag-labt', '화면')]), e.noteFocus]),
  ]);
  var band = h('div.ag-band', null, [e.bandSession, e.bandRequest, e.bandNote]);
  var toastEl = h('div.ag-toast.rz-1line', { role: 'status', 'aria-live': 'polite' });
  root.appendChild(h('div.ag', null, [hero.hero, index, band, toastEl]));
  els = e;
  toaster = createToast(toastEl, 'ag-toast rz-1line', 3000, 3500);
  // a tap on the notice closes it (it covers the top of the HERO while it shows)
  bind(toastEl, {
    onTap: function () {
      if (toaster) toaster.hide();
    },
  });
  // hero step: request 1 -> 2 -> … -> session -> request 1
  bindTap(hero.step, function () {
    var key = selectedKey();
    var n = key ? requestsOf(key).length : 0;
    if (!n) return;
    viewIdx = viewIdx >= n ? 0 : viewIdx + 1;
    renderAll();
  });
  var refit = function () {
    renderAll();
    setTimeout(renderAll, 400);
    setTimeout(renderAll, 1100);
  };
  keep(on(window, 'resize', refit));
  keep(on(window, 'orientationchange', refit));
  bindTap(e.away, function () {
    if (awayPending) return;
    awayPending = true;
    renderAll();
    var next = !(state && state.away);
    act('away', { on: next }, awayToast(state, next), function () {
      awayPending = false;
      renderAll();
    });
  });
}

registerSurface({
  id: 'agents',
  title: '에이전트',
  short: '에이전트',
  label: 'AGENTS',
  slices: ['agents', 'agents.requests', 'agents.usage'],
  mount: function (r, a) {
    api = a;
    build(r);
    timer = setInterval(tick, 5000);
  },
  update: function (slices) {
    if (!api) return;
    var st = slices.agents;
    state = st && typeof st === 'object' ? st : null;
    sessions = state && state.sessions && state.sessions.length !== undefined ? sortSessions(state.sessions) : [];
    var rq = slices['agents.requests'];
    requests = rq && rq.length !== undefined ? rq : [];
    var us = slices['agents.usage'];
    usage = us && typeof us === 'object' ? us : { claude: null, codex: null };
    renderAll();
  },
  unmount: function () {
    if (timer) clearInterval(timer);
    if (toaster) toaster.stop();
    timer = toaster = null;
    for (var i = 0; i < unbinds.length; i++) unbinds[i]();
    unbinds = [];
    dropList();
    dropHero();
    dropPhotoCell();
    promptCells = [];
    presetCells = [];
    bandKey = '';
    picked = autoKey = null;
    seenReq = {};
    armed = null;
    busy = false;
    api = null;
    els = null;
  },
});
