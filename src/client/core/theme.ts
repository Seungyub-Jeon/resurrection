/*
 * Theme controller (docs/DESIGN.md). The stylesheet is one file: dark is the
 * default, and `html.rz-light` switches every colour (generated at build time).
 * The pre-paint choice is made by a tiny inline script in the page head
 * (src/host/core/pages.ts); this module takes over after boot, re-resolves
 * `auto` with the Mac's clock, and persists the user's pick on this tablet.
 */
import { cls } from './dom';
import { on } from './env';
import { isDaytime, isMode, nextMode, resolveTheme, THEME_COLOR, type ThemeMode, type ThemeName } from './theme-logic';

var KEY = 'rz.theme';
var KEY_RESOLVED = 'rz.theme.r';
var COOKIE = 'rz_theme';

var memory: { [k: string]: string } = {};

function read(key: string): string | null {
  try {
    var v = window.localStorage.getItem(key);
    if (v !== null) return v;
  } catch (e) {
    /* private mode: fall through */
  }
  if (key === KEY) {
    var m = /(?:^|;\s*)rz_theme=(auto|light|dark)/.exec(document.cookie || '');
    if (m) return m[1];
  }
  return memory[key] !== undefined ? memory[key] : null;
}

function write(key: string, value: string): void {
  memory[key] = value;
  try {
    window.localStorage.setItem(key, value);
    return;
  } catch (e) {
    /* private mode or quota */
  }
  if (key === KEY) {
    try {
      document.cookie = COOKIE + '=' + value + '; path=/; max-age=31536000; samesite=lax';
    } catch (e2) {
      /* memory only */
    }
  }
}

export interface ThemeDeps {
  serverNow: () => number;
  /** The Mac's UTC offset in minutes (system slice), when known. */
  tzOffsetMin: () => any;
}

export class Theme {
  mode: ThemeMode = 'auto';
  resolved: ThemeName = 'dark';
  private deps: ThemeDeps;
  private listeners: Array<() => void> = [];
  private mq: any = null;

  constructor(deps: ThemeDeps) {
    this.deps = deps;
    var saved = read(KEY);
    if (isMode(saved)) this.mode = saved as ThemeMode;
    var mq: any = null;
    try {
      mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    } catch (e) {
      mq = null;
    }
    // iOS 12 answers 'not all' for unknown features: that is "cannot tell".
    this.mq = mq && mq.media && mq.media !== 'not all' ? mq : null;
    var self = this;
    if (this.mq) {
      var change = function () {
        self.refresh();
      };
      if (this.mq.addEventListener) this.mq.addEventListener('change', change);
      else if (this.mq.addListener) this.mq.addListener(change);
    } else {
      // No browser preference: the Mac's clock decides, checked once a minute.
      setInterval(function () {
        self.refresh();
      }, 60000);
    }
    on(document, 'visibilitychange', function () {
      self.refresh();
    });
    this.refresh();
  }

  onChange(fn: () => void): void {
    this.listeners.push(fn);
  }

  setMode(mode: ThemeMode): void {
    if (!isMode(mode) || mode === this.mode) return;
    this.mode = mode;
    write(KEY, this.mode);
    this.refresh(true);
  }

  cycle(): void {
    this.mode = nextMode(this.mode);
    write(KEY, this.mode);
    this.refresh(true);
  }

  /** Re-resolve and apply. Listeners fire when the mode changed or the shown theme did. */
  refresh(force?: boolean): void {
    var prefers: ThemeName | null = this.mq ? (this.mq.matches ? 'dark' : 'light') : null;
    var next = resolveTheme(this.mode, prefers, isDaytime(this.deps.serverNow(), this.deps.tzOffsetMin()));
    var changed = next !== this.resolved;
    this.resolved = next;
    cls(document.documentElement, 'rz-light', next === 'light');
    var meta = document.querySelector ? document.querySelector('meta[name="theme-color"]') : null;
    if (meta) meta.setAttribute('content', THEME_COLOR[next]);
    if (changed || force) {
      write(KEY_RESOLVED, next);
      for (var i = 0; i < this.listeners.length; i++) this.listeners[i]();
    }
  }
}
