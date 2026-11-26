/*
 * Agents surface: the small element builders shared by its parts. ES5 only.
 */
import { h } from '../../core/dom';

/** A one-line text element (`rz-1line` + extra classes). */
export function t1(extra: string, content?: string): HTMLElement {
  return h('div.rz-1line' + (extra ? '.' + extra : ''), null, content === undefined ? null : content);
}

/** A button cell. `labelEl` is the (fixed-policy) text element inside. */
export function cell(extra: string, labelEl: HTMLElement, aria?: string): HTMLElement {
  var attrs: any = { role: 'button' };
  if (aria) attrs['aria-label'] = aria;
  return h('div.ag-cell' + (extra ? '.' + extra : ''), attrs, [labelEl]);
}
