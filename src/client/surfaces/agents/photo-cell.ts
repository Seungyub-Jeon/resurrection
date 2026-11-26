/*
 * Agents surface: the 사진 보내기 cell of the control band.
 *
 * The cell holds a real <input type=file accept=image/*> stretched over it (opacity 0), so the finger lands on the
 * native control: iOS opens the camera/library sheet only for a genuine tap on the input itself, never for a
 * synthetic click from our touch handling. While the cell is disabled or busy the input is hidden and a plain
 * overlay explains why (toast). The upload itself is ./photo. ES5 only.
 */
import { attr, cls, h, hasClass, show, text } from '../../core/dom';
import { on } from '../../core/env';
import { press } from '../../core/input';
import type { CoreApi } from '../../core/surfaces';
import { clean } from '../../core/text';
import type { SessionView } from './model';
import { sendPhoto } from './photo';
import { t1 } from './ui';

// survives unmount: an upload keeps going when the director switches surfaces
var photo = { busy: false, pct: -1 };
// the cell's parts, set while mounted (cellEl = null otherwise)
var cellEl: HTMLElement | null = null;
var labelEl: HTMLElement;
var inputEl: HTMLInputElement;
var blockEl: HTMLElement;
var unbinds: Array<() => void> = [];
// from the surface while it is mounted (null / no-ops otherwise)
var coreApi: CoreApi | null = null;
/** The session the photo would go to (the selected one). */
var session: () => SessionView | null = noSession;
var toast: (msg: string, kind?: 'error') => void = function () {};
/** Re-render the whole surface. */
var rerender: () => void = function () {};

function noSession(): SessionView | null {
  return null;
}

function why(): string {
  if (photo.busy) return '사진을 보내는 중입니다';
  var s = session();
  if (!s) return '사진을 보낼 작업 창을 먼저 고르세요';
  if (s.can.photo === undefined) return '맥의 Resurrection을 다시 시작하면 사진 보내기를 쓸 수 있습니다';
  return s.why.photo || '지금은 사진을 보낼 수 없습니다';
}

/** Build the cell (no `capture` on the input: iOS offers camera AND library). */
export function buildPhotoCell(core: CoreApi, sessionFn: () => SessionView | null, toastFn: (msg: string, kind?: 'error') => void, rerenderFn: () => void): HTMLElement {
  coreApi = core;
  session = sessionFn;
  toast = toastFn;
  rerender = rerenderFn;
  labelEl = t1('ag-cl', '사진 보내기');
  var input = (inputEl = h('input.ag-file', { type: 'file', accept: 'image/*', role: 'button', 'aria-label': '사진 보내기' }) as HTMLInputElement);
  blockEl = h('div.ag-photoblock', { role: 'button', 'aria-label': '사진 보내기', 'aria-disabled': 'true' });
  var cell = (cellEl = h('div.ag-cell.ag-photo', null, [labelEl, input, blockEl]));
  var tip = function () {
    toast(why(), 'error');
  };
  var u = unbinds;
  u.push(press(blockEl, { onTap: tip, onBlocked: tip }));
  var pressing = function (on2: boolean) {
    return function () {
      if (cellEl) cls(cellEl, 'is-pressing', on2);
    };
  };
  // pressed look without touching the event: no preventDefault, the native tap must reach the input
  u.push(on(input, 'touchstart', pressing(true), true));
  u.push(on(input, 'touchend', pressing(false), true));
  u.push(on(input, 'touchcancel', pressing(false), true));
  u.push(on(input, 'mousedown', pressing(true), true));
  u.push(on(input, 'mouseup', pressing(false), true));
  u.push(on(input, 'mouseleave', pressing(false), true));
  u.push(
    on(input, 'focus', function () {
      if (cellEl) cls(cellEl, 'is-focus', true);
    }),
  );
  u.push(
    on(input, 'blur', function () {
      if (cellEl) cls(cellEl, 'is-focus', false);
    }),
  );
  u.push(on(input, 'change', onChosen));
  return cell;
}

export function dropPhotoCell(): void {
  for (var i = 0; i < unbinds.length; i++) unbinds[i]();
  unbinds = [];
  cellEl = null;
  coreApi = null;
  session = noSession;
  toast = rerender = function () {};
}

export function renderPhotoCell(s: SessionView | null): void {
  var c = cellEl;
  if (!c) return;
  var ready = !!s && s.can.photo === true && !photo.busy;
  cls(c, 'is-disabled', !ready && !photo.busy);
  cls(c, 'is-busy', photo.busy);
  var root = document.getElementById('app');
  var narrow = !!root && hasClass(root, 'rz-w0');
  // Say WHERE the photo goes: it lands in the selected session, which is easy to forget (one line, ellipsis).
  var idle = ready && s && !narrow ? '사진 → ' + clean(s.project, 18) : '사진 보내기';
  text(labelEl, !photo.busy ? idle : photo.pct < 0 ? '준비 중' : (narrow ? '' : '보내는 중 ') + photo.pct + '%');
  if (inputEl.disabled !== !ready) inputEl.disabled = !ready;
  show(inputEl, ready);
  show(blockEl, !ready);
  // the overlay only ever explains; keep it marked disabled whatever is-disabled did
  attr(blockEl, 'aria-disabled', 'true');
  attr(blockEl, 'aria-label', ready ? '사진 보내기' : '사진 보내기: ' + why());
  attr(inputEl, 'aria-label', ready && s ? clean(s.project, 30) + ' 작업 창으로 사진 보내기' : '사진 보내기');
}

function resetInput(): void {
  if (!cellEl) return;
  try {
    inputEl.value = '';
  } catch (e) {
    /* very old engines: the next pick of the same file may not fire change */
  }
}

function onChosen(): void {
  if (!cellEl || !coreApi) return;
  var input = inputEl;
  var file = input.files && input.files.length ? input.files[0] : null;
  if (!file || photo.busy) {
    resetInput();
    return;
  }
  var s = session();
  if (!s || s.can.photo !== true) {
    resetInput();
    toast(why(), 'error');
    return;
  }
  var project = s.project;
  photo.busy = true;
  photo.pct = -1;
  rerender();
  var core = coreApi; // captured now: the surface may be unmounted when the upload finishes
  sendPhoto(file, '/api/m/agents/photo?session=' + encodeURIComponent(s.key), {
    progress: function (pct) {
      photo.pct = pct;
      renderPhotoCell(session());
    },
    done: function (err, res) {
      photo.busy = false;
      photo.pct = -1;
      resetInput();
      // The result goes through the shell notice: the picker sheet often outlives this surface (the director may
      // have switched screens meanwhile), and the user must always learn WHERE the photo went.
      if (err) core.notify(err, 'error');
      else if (res && res.delivered === 'clipboard') core.notify('사진을 맥 클립보드에 복사했습니다 · ' + clean(project, 30) + ' 터미널에서 Ctrl+V');
      else core.notify(clean(project, 30) + ' 입력창에 사진 경로를 넣었습니다' + (res && res.note ? ' · ' + clean(String(res.note), 50) : ''));
      rerender();
    },
  });
}
