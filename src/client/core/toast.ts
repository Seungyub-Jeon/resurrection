/*
 * One implementation for every short-lived notice: the shell strip (CoreApi.notify) and the surfaces' own toasts
 * (Agents, Watch, Settings). Each keeps its own element, CSS class and timings, so it looks and lasts exactly as
 * before; only the show / hide / timer logic lives here. The element's class becomes `base is-on [is-error]` while
 * shown and `base` afterwards; aria-live follows the kind (assertive for errors).
 */
import { attr, text } from './dom';

export interface Toast {
  /** Show `msg` (already cleaned by the caller) for `ms`, or `errorMs` when kind is 'error'. */
  show(msg: string, kind?: 'error'): void;
  /** Cancel the pending hide (call from unmount / reset). */
  stop(): void;
  /** Hide now (a tap on the notice closes it). */
  hide(): void;
}

export function createToast(el: HTMLElement, base: string, ms: number, errorMs?: number): Toast {
  var timer: any = null;
  function stop(): void {
    if (timer) clearTimeout(timer);
    timer = null;
  }
  function hide(): void {
    stop();
    el.className = base;
  }
  return {
    hide: hide,
    show: function (msg, kind) {
      var err = kind === 'error';
      text(el, msg);
      attr(el, 'aria-live', err ? 'assertive' : 'polite');
      el.className = base + ' is-on' + (err ? ' is-error' : '');
      stop();
      timer = setTimeout(function () {
        timer = null;
        el.className = base;
      }, err && errorMs ? errorMs : ms);
    },
    stop: stop,
  };
}
