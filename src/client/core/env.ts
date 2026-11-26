/*
 * Small environment helpers for old browsers (Safari 9 / Android 4.4).
 * ES5 only: no Promise, Map, Set, Object.assign, Array.prototype.find/includes …
 */

export function now(): number {
  return new Date().getTime();
}

var passiveSupported = false;
try {
  var opts = Object.defineProperty({}, 'passive', {
    get: function () {
      passiveSupported = true;
      return true;
    },
  });
  window.addEventListener('rz-test', function () {}, opts as any);
  window.removeEventListener('rz-test', function () {}, opts as any);
} catch (e) {
  passiveSupported = false;
}

/**
 * addEventListener that never passes an options object to browsers which
 * would misread it as `useCapture = true`. Returns an unbind function.
 */
export function on(target: EventTarget, type: string, fn: (e: any) => void, passive?: boolean): () => void {
  var third: any = passiveSupported ? { passive: !!passive, capture: false } : false;
  target.addEventListener(type, fn as EventListener, third);
  return function () {
    target.removeEventListener(type, fn as EventListener, third);
  };
}

/** localStorage that tolerates private mode and quota errors. */
export var storage = {
  get: function (key: string): any {
    try {
      var raw = window.localStorage.getItem(key);
      return raw === null ? null : JSON.parse(raw);
    } catch (e) {
      return null;
    }
  },
  set: function (key: string, value: any): void {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch (e) {
      /* private mode or quota: UI state is best-effort */
    }
  },
  del: function (key: string): void {
    try {
      window.localStorage.removeItem(key);
    } catch (e) {
      /* ignore */
    }
  },
};

export function hasOwn(obj: any, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function keys(obj: any): string[] {
  return obj ? Object.keys(obj) : [];
}

export function indexOf<T>(arr: T[], item: T): number {
  for (var i = 0; i < arr.length; i++) if (arr[i] === item) return i;
  return -1;
}

/** Shallow merge into a new object (stands in for Object.assign). */
export function extend<T>(base: T, add: any): T {
  var out: any = {};
  var k: string;
  for (k in base as any) if (hasOwn(base, k)) out[k] = (base as any)[k];
  for (k in add) if (hasOwn(add, k)) out[k] = add[k];
  return out;
}

/** Page visibility, including the webkit-prefixed variant of iOS 6–7-era WebKit. */
export function pageHidden(): boolean {
  var d: any = document;
  if (typeof d.hidden === 'boolean') return d.hidden;
  if (typeof d.webkitHidden === 'boolean') return d.webkitHidden;
  return false;
}

export function visibilityEvent(): string {
  var d: any = document;
  if (typeof d.hidden !== 'undefined') return 'visibilitychange';
  if (typeof d.webkitHidden !== 'undefined') return 'webkitvisibilitychange';
  return 'visibilitychange';
}

export function reload(): void {
  window.location.reload();
}
