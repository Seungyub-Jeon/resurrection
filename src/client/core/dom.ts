/*
 * Tiny DOM helper. No framework, no virtual DOM: build elements once with h(),
 * then update only what changed with text()/cls()/attr(), which skip no-op writes.
 */

export type Child = Node | string | number | null | undefined | false;
export interface Attrs {
  [name: string]: string | number | boolean | null | undefined;
}

/** Create an element: h('div.card.urgent', {title: 'x'}, [h('span', null, 'hi')]). */
export function h(spec: string, attrs?: Attrs | null, children?: Child | Child[]): HTMLElement {
  var parts = spec.split('.');
  var el = document.createElement(parts[0] || 'div');
  if (parts.length > 1) el.className = parts.slice(1).join(' ');
  // Every custom button is reachable by keyboard / switch access / VoiceOver.
  if (attrs && attrs.role === 'button' && attrs.tabindex === undefined) el.setAttribute('tabindex', '0');
  if (attrs) {
    for (var k in attrs) {
      if (!Object.prototype.hasOwnProperty.call(attrs, k)) continue;
      attr(el, k, attrs[k]);
    }
  }
  if (children !== undefined && children !== null) append(el, children);
  return el;
}

export function append(el: Node, children: Child | Child[]): void {
  var list: Child[] = isArray(children) ? (children as Child[]) : [children as Child];
  for (var i = 0; i < list.length; i++) {
    var c = list[i];
    if (c === null || c === undefined || c === false) continue;
    el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
}

export function attr(el: Element, name: string, value: string | number | boolean | null | undefined): void {
  if (value === null || value === undefined || value === false) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
    return;
  }
  var v = value === true ? '' : String(value);
  if (el.getAttribute(name) !== v) el.setAttribute(name, v);
}

/** Set text content only when it differs (avoids layout work on old devices). */
export function text(el: Node, value: string | number): void {
  var v = String(value);
  if (el.textContent !== v) el.textContent = v;
}

export function hasClass(el: Element, name: string): boolean {
  return (' ' + el.className + ' ').indexOf(' ' + name + ' ') >= 0;
}

/** Toggle a class (className based; classList is avoided for very old engines). */
export function cls(el: Element, name: string, on: boolean): void {
  if (name === 'is-disabled') markDisabled(el, on);
  var has = hasClass(el, name);
  if (on && !has) el.className = el.className ? el.className + ' ' + name : name;
  else if (!on && has) el.className = (' ' + el.className + ' ').replace(' ' + name + ' ', ' ').replace(/^\s+|\s+$/g, '');
}

/** `is-disabled` is mirrored to aria-disabled on the element and on any buttons inside it. */
function markDisabled(el: Element, on: boolean): void {
  var v = on ? 'true' : null;
  if (el.getAttribute('role') === 'button') attr(el, 'aria-disabled', v);
  if (el.querySelectorAll) {
    var kids = el.querySelectorAll('[role="button"]');
    for (var i = 0; i < kids.length; i++) attr(kids[i], 'aria-disabled', v);
  }
}

export function clear(el: Node): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

/** Remove a node from its parent (named detach so nobody confuses it with Element.remove(), missing on old browsers). */
export function detach(el: Node | null): void {
  if (el && el.parentNode) el.parentNode.removeChild(el);
}

export function show(el: HTMLElement, visible: boolean): void {
  var v = visible ? '' : 'none';
  if (el.style.display !== v) el.style.display = v;
}

/** Set a CSS transform with the -webkit- prefix that Android 4.4 needs. */
export function transform(el: HTMLElement, value: string): void {
  var s: any = el.style;
  s.webkitTransform = value;
  s.transform = value;
}

/** A bare <div class=cn> appended to parent (the clock faces build hundreds of these; h() would parse a spec each time). */
export function div(cn: string, parent: HTMLElement): HTMLElement {
  var e = document.createElement('div');
  e.className = cn;
  parent.appendChild(e);
  return e;
}

/** Absolute box in whole px: left, top, width, height. */
export function place(el: HTMLElement, l: number, t: number, w: number, h: number): void {
  var s = el.style;
  s.left = l + 'px';
  s.top = t + 'px';
  s.width = w + 'px';
  s.height = h + 'px';
}

export function byId(id: string): HTMLElement | null {
  return document.getElementById(id);
}

function isArray(x: any): boolean {
  return Object.prototype.toString.call(x) === '[object Array]';
}

export var dom = { h: h, append: append, attr: attr, text: text, cls: cls, hasClass: hasClass, clear: clear, detach: detach, show: show, transform: transform, byId: byId };
export type Dom = typeof dom;
