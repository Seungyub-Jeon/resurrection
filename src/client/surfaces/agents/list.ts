/*
 * Agents surface: the INDEX list, one ruled row per session (place number, project, primary line, state, age),
 * shown as a whole number of rows with an explicit "▼ N개 더" cell instead of a sliced row. ES5 only.
 */
import { attr, detach, h, hasClass, show, text } from '../../core/dom';
import { on } from '../../core/env';
import { press } from '../../core/input';
import { clean, pad2 } from '../../core/text';
import { agoShort, primaryLine, statusGlyph, statusWord, type SessionView } from './model';
import { t1 } from './ui';

interface RowEls {
  root: HTMLElement;
  num: HTMLElement;
  name: HTMLElement;
  dim: HTMLElement;
  glyph: HTMLElement;
  word: HTMLElement;
  age: HTMLElement;
  stateCell: HTMLElement;
  unbind: () => void;
}

// the list box parts, set while mounted (listEl = null otherwise)
var listEl: HTMLElement | null = null;
var moreEl: HTMLElement;
var moreTextEl: HTMLElement;
var boxEl: HTMLElement;
var emptyEl: HTMLElement;
var unbinds: Array<() => void> = [];
/** A row was tapped. */
var onRowTap: (key: string) => void = function () {};
/** State classes of a session ('is-working', 'is-waiting is-wait-input', …). */
var stateClass: (s: SessionView) => string = function () {
  return '';
};
var rows: { [key: string]: RowEls } = {};
var rowOrder = '';
var shown: SessionView[] = [];
var idx = { overflow: false, rowH: 72, k: 0 };

/** Build the list box (rows come later from renderList). */
export function buildList(onTap: (key: string) => void, stateCls: (s: SessionView) => string): HTMLElement {
  onRowTap = onTap;
  stateClass = stateCls;
  var list = (listEl = h('div.ag-list.rz-scroll'));
  moreTextEl = t1('ag-moretext');
  moreEl = h('div.ag-more', { role: 'button' }, [moreTextEl]);
  boxEl = h('div.ag-listbox', null, [list, moreEl]);
  emptyEl = h('div.ag-empty', null, [t1('ag-empty-t', '작업 창 없음'), h('div.ag-empty-d.rz-2line', null, '코딩 에이전트를 연결하면 작업 창이 여기에 나옵니다.')]);
  list.appendChild(emptyEl);
  unbinds.push(press(moreEl, { onTap: pageIndex }));
  var snap: any = null;
  unbinds.push(
    on(list, 'scroll', function () {
      updateMore();
      if (snap) clearTimeout(snap);
      snap = setTimeout(function () {
        if (!idx.overflow || !listEl) return;
        var want = Math.round(listEl.scrollTop / idx.rowH) * idx.rowH;
        if (Math.abs(listEl.scrollTop - want) > 1) listEl.scrollTop = want;
        updateMore();
      }, 150);
    }),
  );
  return boxEl;
}

/** Unbind every row and listener (unmount). */
export function dropList(): void {
  for (var k in rows) if (Object.prototype.hasOwnProperty.call(rows, k)) rows[k].unbind();
  for (var i = 0; i < unbinds.length; i++) unbinds[i]();
  unbinds = [];
  rows = {};
  rowOrder = '';
  shown = [];
  listEl = null;
}

function buildRow(s: SessionView): RowEls {
  var r: RowEls = {
    root: h('div.ag-row', { role: 'button' }),
    num: t1('ag-num'),
    name: t1('ag-name'),
    dim: t1('ag-dim'),
    glyph: h('span.ag-glyph', { 'aria-hidden': 'true' }),
    word: h('span.ag-word'),
    age: t1('ag-age'),
    stateCell: h('div.ag-state'),
    unbind: function () {},
  };
  var wordLine = h('div.rz-1line.ag-wordline', null, [r.glyph, r.word]);
  r.stateCell.appendChild(wordLine);
  r.stateCell.appendChild(r.age);
  r.root.appendChild(h('div.ag-numcell', null, [r.num]));
  r.root.appendChild(h('div.ag-namecell', null, [r.name, r.dim]));
  r.root.appendChild(r.stateCell);
  var key = s.key;
  r.unbind = press(r.root, {
    onTap: function () {
      onRowTap(key);
    },
  });
  return r;
}

function renderRow(r: RowEls, s: SessionView, index: number, selected: boolean, nowMs: number): void {
  r.root.className = 'ag-row ' + stateClass(s) + (selected ? ' is-sel' : '');
  attr(r.root, 'aria-current', selected ? 'true' : null);
  attr(r.root, 'aria-label', pad2(index + 1) + ' ' + clean(s.project, 60) + ', ' + statusWord(s));
  text(r.num, pad2(index + 1));
  text(r.name, clean(s.project, 60));
  text(r.dim, clean(primaryLine(s), 160));
  text(r.glyph, statusGlyph(s));
  text(r.word, ' ' + statusWord(s));
  text(r.age, agoShort(nowMs - s.statusSince));
}

/** Rows for `sessions` in order (built once per session key, patched afterwards); sel = the selected key. */
export function renderList(sessions: SessionView[], sel: string | null, nowMs: number): void {
  var l = listEl;
  if (!l) return;
  shown = sessions;
  var seen: { [k: string]: boolean } = {};
  var keys: string[] = [];
  for (var i = 0; i < sessions.length; i++) {
    var s = sessions[i];
    seen[s.key] = true;
    keys.push(s.key);
    var r = rows[s.key];
    if (!r) r = rows[s.key] = buildRow(s);
    renderRow(r, s, i, s.key === sel, nowMs);
  }
  for (var k in rows) {
    if (!Object.prototype.hasOwnProperty.call(rows, k) || seen[k]) continue;
    rows[k].unbind();
    detach(rows[k].root);
    delete rows[k];
  }
  var next = keys.join('\n');
  if (next !== rowOrder) {
    for (var j = 0; j < keys.length; j++) l.appendChild(rows[keys[j]].root);
    rowOrder = next;
  }
  show(emptyEl, sessions.length === 0);
}

// ---- viewport: a whole number of rows, an explicit "▼ N개 더" cell instead of a sliced row

function rowBase(): number {
  var root = document.getElementById('app');
  if (root && hasClass(root, 'rz-short')) return 56;
  if (root && (hasClass(root, 'rz-w0') || hasClass(root, 'rz-portrait'))) return 64;
  return 72;
}

/** Fit the rows rendered last into the list box; scrolls `sel` (when given) into view. */
export function layoutList(sel: string | null): void {
  var l = listEl;
  if (!l) return;
  var n = shown.length;
  var base = rowBase();
  var avail = boxEl.clientHeight;
  l.style.height = '';
  l.style.flex = '';
  idx.overflow = false;
  show(moreEl, false);
  for (var i = 0; i < n; i++) rows[shown[i].key].root.style.height = '';
  if (!avail || n * base <= avail) {
    idx.rowH = base;
    idx.k = n;
    return;
  }
  var moreH = 44;
  var k = Math.max(1, Math.floor((avail - moreH) / base));
  var rowH = Math.min(Math.floor((avail - moreH) / k), Math.round(base * 1.4));
  if (rowH < 44) rowH = 44;
  idx.overflow = true;
  idx.rowH = rowH;
  idx.k = k;
  l.style.flex = '0 0 auto';
  l.style.height = k * rowH + 'px';
  for (var j = 0; j < n; j++) rows[shown[j].key].root.style.height = rowH + 'px';
  show(moreEl, true);
  if (sel) {
    for (var s2 = 0; s2 < n; s2++) {
      if (shown[s2].key !== sel) continue;
      var first = Math.round(l.scrollTop / rowH);
      if (s2 < first) l.scrollTop = s2 * rowH;
      else if (s2 >= first + k) l.scrollTop = (s2 - k + 1) * rowH;
    }
  }
  updateMore();
}

function updateMore(): void {
  var l = listEl;
  if (!l || !idx.overflow) return;
  var n = shown.length;
  var first = Math.round(l.scrollTop / idx.rowH);
  var remaining = n - first - idx.k;
  text(moreTextEl, remaining > 0 ? '▼ ' + remaining + '개 더' : '▲ 처음으로');
  attr(moreEl, 'aria-label', remaining > 0 ? '작업 창 ' + remaining + '개 더 보기' : '목록 처음으로');
}

function pageIndex(): void {
  var l = listEl;
  if (!l || !idx.overflow) return;
  var n = shown.length;
  var first = Math.round(l.scrollTop / idx.rowH);
  var remaining = n - first - idx.k;
  l.scrollTop = remaining > 0 ? Math.min(n - idx.k, first + idx.k) * idx.rowH : 0;
  updateMore();
}
