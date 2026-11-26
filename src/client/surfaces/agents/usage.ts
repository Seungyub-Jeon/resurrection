/*
 * Agents surface: the usage panel in the index footer (remaining share of each agent's rate-limit windows).
 * A ruled table: one row per agent that HAS data; label cell full height, one cell per window. ES5 only.
 */
import { attr, cls, h, show, text } from '../../core/dom';
import { clean } from '../../core/text';
import { pickWindows, until } from './model';
import { t1 } from './ui';

var AGENT_ROWS = [
  { id: 'claude', name: 'CLAUDE' },
  { id: 'codex', name: 'CODEX' },
  { id: 'agy', name: 'AGY' },
];

interface WinEls {
  root: HTMLElement;
  l1: HTMLElement;
  l2: HTMLElement;
  fill: HTMLElement;
  bar: HTMLElement;
}

var uRows: { [id: string]: { root: HTMLElement; wins: WinEls[] } } = {};
var uEmpty: HTMLElement | null = null;

/** Build the panel (once per mount; replaces the previous one). */
export function buildUsagePanel(): HTMLElement {
  uRows = {};
  var panel = h('div.ag-upanel', { 'aria-label': '사용 한도: 남은 양' });
  uEmpty = h('div.ag-uempty', null, [t1('ag-uemptyt', '사용량: 아직 받지 못함')]);
  panel.appendChild(uEmpty);
  for (var i = 0; i < AGENT_ROWS.length; i++) {
    var wins: WinEls[] = [];
    var rowEl = h('div.ag-urow', null, [h('div.ag-uname', null, [t1('ag-unamet', AGENT_ROWS[i].name)])]);
    for (var w = 0; w < 2; w++) {
      var fill = h('span.ag-ufill');
      var bar = h('div.ag-ubar', null, [fill]);
      var we: WinEls = { root: h('div.ag-uwin'), l1: t1('ag-ul1'), l2: t1('ag-ul2'), fill: fill, bar: bar };
      we.root.appendChild(we.l1);
      we.root.appendChild(we.l2);
      we.root.appendChild(bar);
      wins.push(we);
      rowEl.appendChild(we.root);
    }
    panel.appendChild(rowEl);
    uRows[AGENT_ROWS[i].id] = { root: rowEl, wins: wins };
  }
  return panel;
}

/** Fill the panel from the `agents.usage` slice; nowMs is server time (for "N분 후 리셋"). */
export function renderUsagePanel(usage: any, nowMs: number): void {
  var u: any = usage || {};
  var any = false;
  for (var i = 0; i < AGENT_ROWS.length; i++) {
    var spec = AGENT_ROWS[i];
    var ref = uRows[spec.id];
    var wins = pickWindows(u[spec.id] || null);
    var has = !!(wins[0] || wins[1]);
    show(ref.root, has);
    if (!has) continue;
    any = true;
    // a missing window is not drawn at all; with one window the rule sits only between label and cell
    cls(ref.root, 'has-two', !!(wins[0] && wins[1]));
    for (var w = 0; w < 2; w++) {
      var g = wins[w];
      var we = ref.wins[w];
      show(we.root, !!g);
      if (!g) continue;
      var used = Math.max(0, Math.min(100, Math.round(g.pct)));
      text(we.l1, clean(g.label, 10) + ' · 남음 ' + (100 - used) + '%');
      text(we.l2, g.resetsAt ? until(g.resetsAt - nowMs) + ' 리셋' : '리셋 시각 모름');
      we.fill.style.width = used + '%';
      we.fill.className = 'ag-ufill' + (used >= 95 ? ' is-urgent' : used >= 80 ? ' is-warn' : '');
      attr(we.root, 'aria-label', spec.name + ' ' + g.label + ' 남음 ' + (100 - used) + '퍼센트');
    }
  }
  if (uEmpty) show(uEmpty, !any);
}
