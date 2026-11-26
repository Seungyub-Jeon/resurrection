/*
 * Shell: ONE ruled frame (docs/DESIGN.md). From the top:
 *
 *  ┌──────┬───────────────────────────┬─────────────────────────┐
 *  │  RZ  │ AGENTS │ WATCH │ AMBIENT  │ 09:41 │ 연결됨 │ ◐ │ 고정 │   masthead
 *  ├──────┴───────────────────────────┴─────────────────────────┤
 *  │ 승인 대기 · project · Bash                                   │   attention (only when needed)
 *  ├─────────────────────────────────────────────────────────────┤
 *  │                    surface root                              │
 *  └─────────────────────────────────────────────────────────────┘
 *
 * Which surface is shown: a local choice made in the masthead or via the
 * attention bar ("override") wins until the director picks a different
 * surface; otherwise the director's surface (which already reflects a pin).
 * A page load starts on the standby screen as such a local choice, except after
 * a reload the app asked for itself (see saveStay), which stays on the screen
 * that was showing. Unknown surfaces fall back to `ambient`. The rules are pure
 * functions in ./screen (tested without a DOM); this class only calls them.
 */
import { DEFAULT_SURFACE, type DirectorAttention, type DirectorState } from '../../shared/protocol';
import { attr, cls, dom, h, hasClass, show, text, transform } from './dom';
import { hasOwn, now, on, storage } from './env';
import { input, press } from './input';
import { clockParts } from './clock';
import { clean } from './text';
import { createToast, type Toast } from './toast';
import { chooseLocal, clearHolds, directorChanged, dropHold, keepShown, pinSet, startScreen, stayMarker, takeHold, wantedSurface, type ScreenState } from './screen';
import { reportError, setRecoverHook } from './report';
import type { Store } from './store';
import { getSurface, listSurfaces, type SurfaceApi, type SurfaceDef } from './surfaces';
import type { Theme } from './theme';
import type { ConnState, Mode } from './transport';

export interface ShellDeps {
  store: Store;
  act: SurfaceApi['act'];
  serverNow: () => number;
  sendView: (surface: string, visible: boolean) => void;
  requestReload: (reason: string) => void;
  /** Drop the connection and reconnect immediately. */
  reconnect: () => void;
  theme: Theme;
  pauseBurnIn: (on: boolean) => void;
}

var UI_KEY = 'rz.shell';
/** The surface flagged `home: true`; the RZ wordmark cell opens it and it is not a nav cell. */
function homeSurface(): SurfaceDef | null {
  var all = listSurfaces();
  for (var i = 0; i < all.length; i++) if (all[i].home) return all[i];
  return null;
}

/** The surfaces shown as nav cells, in masthead order (everything except home). */
function navSurfaces(): SurfaceDef[] {
  var all = listSurfaces();
  var out: SurfaceDef[] = [];
  for (var i = 0; i < all.length; i++) if (!all[i].home && !all[i].system) out.push(all[i]);
  return out;
}

function known(id: string): boolean {
  return !!getSurface(id);
}

export class Shell {
  private deps: ShellDeps;
  private root: HTMLElement;
  private frame!: HTMLElement;
  private mast!: HTMLElement;
  private brandEl!: HTMLElement;
  private navEl!: HTMLElement;
  private utilEl!: HTMLElement;
  private brandHost!: HTMLElement;
  private navCells: { [id: string]: { el: HTMLElement; badge: HTMLElement } } = {};
  private clockEl!: HTMLElement;
  private setBtn!: HTMLElement;
  private connDot!: HTMLElement;
  private connLabel!: HTMLElement;
  private connCell!: HTMLElement;
  private clockTimer: any = null;
  private standalone = false;
  private main!: HTMLElement;
  private banner!: HTMLElement;
  private bannerTitle!: HTMLElement;
  private bannerMore!: HTMLElement;
  private staleBar!: HTMLElement;
  private surfaceRoot!: HTMLElement;
  private dimmer!: HTMLElement;

  private current: SurfaceDef | null = null;
  private currentUnsub: (() => void) | null = null;
  /** Local choice, start screen, last recommendation and holds (the clock-face picker): see ./screen. */
  private scr: ScreenState;
  private note!: Toast;
  private switching = false;
  private lastRecover = 0;
  private prevSurface: string | null = null;
  private conn: { state: ConnState; mode: Mode; stale: boolean } = { state: 'connecting', mode: 'ws', stale: false };

  constructor(root: HTMLElement, deps: ShellDeps) {
    this.root = root;
    this.deps = deps;
    // A page load starts on the standby screen (user decision, 2026-11-23), except after a reload the app asked for
    // itself, which stays on the screen that was showing (saveStay; the marker is read once). The start screen is a
    // local choice like a rail tap. The screen moves by itself only while an agent waits for the user (the director
    // is urgent), and comes back when the wait ends (core/screen.ts). A pinned screen outranks only the default
    // standby start.
    var saved = storage.get(UI_KEY);
    storage.del(UI_KEY);
    this.scr = startScreen(saved, now());
    this.build();
    this.detectStandalone();
    this.fitHeight();
    var self = this;
    var refit = function () {
      self.fitHeight();
      // iOS reports the final size late after rotation / toolbar changes.
      setTimeout(function () {
        self.fitHeight();
      }, 350);
      setTimeout(function () {
        self.fitHeight();
      }, 1000);
    };
    on(window, 'resize', refit);
    on(window, 'orientationchange', refit);
    on(window, 'pageshow', refit);
    // Stop the page from rubber-banding; elements with class rz-scroll may scroll.
    on(
      document,
      'touchmove',
      function (e: TouchEvent) {
        try {
          var n = e.target as any;
          while (n && n !== document.body) {
            if (n.className && typeof n.className === 'string' && (' ' + n.className + ' ').indexOf(' rz-scroll ') >= 0) return;
            n = n.parentNode;
          }
          if (e.cancelable) e.preventDefault();
        } catch (err) {
          reportError('touchmove: ' + String(err));
        }
      },
      false,
    );
    setRecoverHook(function (reason) {
      self.recover(reason);
    });
    // stray overlays (a leftover picker layer / caption) must never be able to swallow touches for long
    setInterval(function () {
      self.sweepOverlays();
    }, 2000);
    deps.store.subscribe(['director'], function () {
      self.onDirector();
    });
    // The Mac's time zone arrives with the system slice: `auto` may need to re-resolve.
    deps.store.subscribe(['system'], function () {
      deps.theme.refresh();
      self.tickClock();
    });
    this.onDirector();
  }

  // ---------------------------------------------------------------- public

  /** The surface element tree is shifted by the burn-in guard. */
  frameElement(): HTMLElement {
    return this.frame;
  }

  dimmerElement(): HTMLElement {
    return this.dimmer;
  }

  setConnection(state: ConnState, mode: Mode): void {
    this.conn.state = state;
    this.conn.mode = mode;
    this.renderConnection();
  }

  setStale(stale: boolean): void {
    if (this.conn.stale === stale) return;
    this.conn.stale = stale;
    this.renderConnection();
  }

  connection(): { state: ConnState; stale: boolean; mode: Mode } {
    return { state: this.conn.state, stale: this.conn.stale, mode: this.conn.mode };
  }

  shownSurface(): string {
    return this.current ? this.current.id : DEFAULT_SURFACE;
  }

  /** Re-announce the visible surface (after reconnect / visibility change). */
  announceView(visible: boolean): void {
    this.deps.sendView(this.shownSurface(), visible);
  }

  /**
   * Called right before the app reloads the page itself: the next load starts on the screen showing now, once.
   * Settings are never restored, so it is the screen the user came from.
   */
  saveStay(): void {
    storage.set(UI_KEY, stayMarker(this.shownSurface(), this.prevSurface, known, now()));
  }

  /** Jump to a surface locally (rail tap, banner tap). */
  go(id: string): void {
    try {
      var shown = this.shownSurface();
      if (id === 'settings' && shown !== 'settings') this.prevSurface = shown;
      // an explicit choice of ANOTHER surface ends the holds (the old surface unmounts); the same surface keeps them
      if (chooseLocal(this.scr, id, shown, this.director())) this.deps.pauseBurnIn(false);
      this.render();
    } catch (e) {
      reportError('go ' + id + ': ' + String(e), e && (e as any).stack);
      this.recover('go');
    }
  }

  // ---------------------------------------------------------------- build

  private build(): void {
    var self = this;
    this.root.className = 'rz-root';
    this.frame = h('div.rz-frame');

    // ---- masthead: wordmark | nav | utility, cells divided by single rules
    this.brandHost = h('div.rz-1line.rz-brand-host');
    var brand = h('div.rz-brand', null, [h('div.rz-1line.rz-brand-mark', null, 'RZ'), this.brandHost]);
    text(this.brandHost, '대기 화면');
    this.brandEl = brand;
    var home = homeSurface();
    if (home) {
      brand.setAttribute('role', 'button');
      brand.setAttribute('tabindex', '0');
      brand.setAttribute('aria-label', '대기 화면으로');
      press(brand, {
        onTap: function () {
          self.go((home as SurfaceDef).id);
        },
      });
    }
    var nav = h('div.rz-nav', { role: 'navigation', 'aria-label': '화면 전환' });
    this.navEl = nav;
    var surfaces = navSurfaces();
    for (var i = 0; i < surfaces.length; i++) {
      (function (def: SurfaceDef) {
        var badge = h('span.rz-1line.rz-badge', { 'aria-hidden': 'true' });
        var el = h('div.rz-navcell', { role: 'button', 'aria-label': def.title + ' 화면' }, [
          h('div.rz-1line.rz-nav-label', null, def.label || def.title),
          h('div.rz-1line.rz-nav-ko', null, def.short || def.title),
          badge,
        ]);
        press(el, {
          onTap: function () {
            self.go(def.id);
          },
        });
        self.navCells[def.id] = { el: el, badge: badge };
        nav.appendChild(el);
      })(surfaces[i]);
    }

    this.clockEl = h('div.rz-1line.rz-clock-text', null, '--:--');
    var clock = h('div.rz-clock', { 'aria-hidden': 'true' }, [this.clockEl]);
    this.connDot = h('span.rz-conn-dot', { 'aria-hidden': 'true' });
    this.connLabel = h('span.rz-1line.rz-conn-label', null, '연결 중');
    var conn = h('div.rz-ucell.rz-conn', { role: 'button', 'aria-label': '연결 상태. 누르면 다시 연결, 길게 누르면 새로고침' }, [h('div.rz-conn-row', null, [this.connDot]), this.connLabel]);
    this.connCell = conn;
    // Long-press: reload the page (recovery from a wedged browser).
    press(conn, {
      onTap: function () {
        self.deps.reconnect();
      },
      onLongPress: function () {
        self.deps.requestReload('manual');
      },
      longPressMs: 1200,
    });
    // Settings: theme, screen switching, clock face, connection, away mode, info. Tapping again leaves it.
    this.setBtn = h('div.rz-ucell.rz-set', { role: 'button', 'aria-label': '설정' }, [h('span.rz-1line.rz-set-glyph', { 'aria-hidden': 'true' }, '\u2261'), h('span.rz-1line.rz-ulabel', null, '설정')]);
    press(this.setBtn, {
      onTap: function () {
        if (self.shownSurface() === 'settings') self.go(self.prevSurface && getSurface(self.prevSurface) ? self.prevSurface : DEFAULT_SURFACE);
        else self.go('settings');
      },
    });
    var util = h('div.rz-util', null, [clock, conn, this.setBtn]);
    this.utilEl = util;
    this.mast = h('div.rz-mast', null, [brand, nav, util]);

    // ---- attention bar (only while something waits); lives in the flow under the masthead
    this.bannerTitle = h('div.rz-1line.rz-alert-title');
    this.bannerMore = h('div.rz-1line.rz-alert-more');
    this.banner = h('div.rz-alert', { role: 'button' }, [h('div.rz-alert-text', { role: 'status', 'aria-live': 'polite' }, [this.bannerTitle]), this.bannerMore]);
    press(this.banner, {
      onTap: function () {
        var a = self.topAttention();
        if (a) self.go(a.surface);
      },
    });
    show(this.banner, false);

    this.main = h('div.rz-main');
    this.surfaceRoot = h('div.rz-surface');
    this.staleBar = h('div.rz-stale', { role: 'status', 'aria-live': 'polite' }, [h('div.rz-1line.rz-stale-main', null, '맥과 연결이 끊겼습니다 · 다시 잇는 중…'), h('div.rz-1line.rz-stale-hint', null, '맥이 잠들었거나 꺼져 있을 수 있습니다')]);
    show(this.staleBar, false);
    this.main.appendChild(this.surfaceRoot);
    this.main.appendChild(this.staleBar);

    this.frame.appendChild(this.mast);
    this.frame.appendChild(this.banner);
    this.frame.appendChild(this.main);
    this.dimmer = h('div.rz-dimmer');
    // Shell-level notice: results of things that outlive a surface (e.g. a photo upload that finishes after the
    // director switched screens). Lives in the frame, never takes touches, fixed box.
    var noteEl = h('div.rz-note.rz-1line', { role: 'status', 'aria-live': 'polite' });
    this.note = createToast(noteEl, 'rz-note rz-1line', 6000, 8000);
    this.frame.appendChild(noteEl);
    this.root.appendChild(this.frame);
    this.root.appendChild(this.dimmer);
    this.renderConnection();
    this.tickClock();
  }

  /**
   * Masthead widths in explicit pixels. iOS 12 Safari does not shrink flex items reliably,
   * so nothing here depends on flex shrinking: brand and utility cells have fixed widths
   * (CSS), the nav gets exactly what is left and is split evenly, last cell takes the remainder.
   */
  private layoutMast(): void {
    var inner = this.mast.clientWidth;
    if (!inner) return;
    var navW = inner - this.brandEl.offsetWidth - this.utilEl.offsetWidth;
    if (navW < 0) navW = 0;
    var ns = this.navEl.style;
    ns.webkitFlex = '0 0 auto';
    ns.flex = '0 0 auto';
    ns.width = navW + 'px';
    var ids: string[] = [];
    for (var id in this.navCells) if (hasOwn(this.navCells, id)) ids.push(id);
    var cellsW = navW - 3; // the nav's own left rule
    var each = ids.length ? Math.floor(cellsW / ids.length) : 0;
    for (var i = 0; i < ids.length; i++) {
      var st = this.navCells[ids[i]].el.style;
      st.webkitFlex = '0 0 auto';
      st.flex = '0 0 auto';
      st.width = (i === ids.length - 1 ? cellsW - each * (ids.length - 1) : each) + 'px';
    }
  }

  /**
   * Safety net, run every 2 s while nothing holds the screen. `rz-overlay` layers (picker) may only be visible while
   * a hold is active; `rz-transient` captions only until their `data-until` time. A leftover one would swallow
   * touches and look like a frozen screen: it is hidden (or removed when it sits outside any surface) and the surface
   * is rebuilt. Surfaces own their overlays inside the surface root; anything else with these classes is removed.
   */
  sweepOverlays(): void {
    if (this.scr.holdCount > 0 || this.switching) return;
    var list = document.querySelectorAll('.rz-overlay, .rz-transient');
    for (var i = 0; i < list.length; i++) {
      var el = list[i] as HTMLElement;
      if (!this.surfaceRoot.contains(el)) {
        if (el.parentNode) el.parentNode.removeChild(el);
        reportError('stray overlay removed outside the surface', undefined, 'warn');
        continue;
      }
      if (el.style.display === 'none') continue;
      if (hasClass(el, 'rz-transient')) {
        var until = Number(el.getAttribute('data-until')) || 0;
        if (until && now() < until + 1000) continue;
        el.style.display = 'none';
        reportError('expired caption hidden on ' + this.shownSurface(), undefined, 'warn');
        continue;
      }
      el.style.display = 'none';
      reportError('leftover overlay removed on ' + this.shownSurface());
      this.recover('overlay');
      return;
    }
  }

  private clearHolds(): void {
    if (clearHolds(this.scr)) this.deps.pauseBurnIn(false);
  }

  /**
   * After an error: drop every hold, hide every overlay now, then rebuild the current surface without animation
   * (at most once per 10 s, so a face that fails on every mount cannot loop).
   */
  recover(reason: string): void {
    try {
      this.clearHolds();
      if (this.current && this.current.reset) this.current.reset();
      var list = this.surfaceRoot.querySelectorAll('.rz-overlay, .rz-transient');
      for (var i = 0; i < list.length; i++) (list[i] as HTMLElement).style.display = 'none';
    } catch (e0) {
      /* ignore */
    }
    var t = now();
    if (t - this.lastRecover < 10000 || this.switching) return;
    this.lastRecover = t;
    try {
      this.mount(this.shownSurface());
    } catch (e) {
      reportError('recover(' + reason + '): ' + String(e));
    }
  }

  /** Host-time clock in the masthead; redraws once a minute (text() skips no-op writes). */
  private tickClock(): void {
    var sys = this.deps.store.get('system');
    var p = clockParts(this.deps.serverNow(), sys ? sys.tzOffsetMin : undefined);
    text(this.clockEl, p.time);
    if (this.clockTimer) clearTimeout(this.clockTimer);
    var self = this;
    var delay = 60000 - (this.deps.serverNow() % 60000) + 80;
    if (delay < 1000) delay = 1000;
    if (delay > 15000) delay = 15000;
    this.clockTimer = setTimeout(function () {
      self.tickClock();
    }, delay);
  }

  /** Home-screen web app (iOS navigator.standalone, or display-mode: standalone elsewhere). */
  private detectStandalone(): void {
    var sa = (window.navigator as any).standalone === true;
    try {
      if (!sa && window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) sa = true;
    } catch (e) {
      /* ignore */
    }
    cls(document.documentElement, 'rz-standalone', sa);
    this.standalone = sa;
  }

  /**
   * Size from the measured viewport, never from vh: iOS 12 Safari reports a
   * stale innerHeight right after rotation, so this runs again after 350 ms,
   * 1 s and on the next resize. In a home-screen app with status-bar-style
   * `black` the 20 px status bar sits ABOVE the web view (only
   * `black-translucent` overlays it), so innerHeight already excludes it.
   */
  private fitHeight(): void {
    var w = window.innerWidth;
    var hgt = window.innerHeight;
    // Home-screen app: the root is position:fixed top/bottom:0, so the CSS box already IS the visible web view;
    // iOS 12 reports an innerHeight that can exceed it there, which cut off the bottom row. Only tab mode needs the measured height.
    if (hgt > 0 && !this.standalone) this.root.style.height = hgt + 'px';
    else if (this.standalone && this.root.style.height) this.root.style.height = '';
    if (window.scrollY || window.pageYOffset) window.scrollTo(0, 0);
    // iOS exposes window.orientation reliably; elsewhere compare the sizes.
    var o: any = (window as any).orientation;
    var landscape = typeof o === 'number' ? Math.abs(o) === 90 : w >= hgt;
    cls(this.root, 'rz-landscape', landscape);
    cls(this.root, 'rz-portrait', !landscape);
    // Width buckets (docs/DESIGN.md rule 6): explicit sizes per bucket, no fluid scaling.
    var bucket = w < 600 ? 0 : w < 900 ? 1 : w < 1200 ? 2 : 3;
    for (var k = 0; k < 4; k++) cls(this.root, 'rz-w' + k, k === bucket);
    cls(this.root, 'rz-short', hgt > 0 && hgt < 500);
    cls(this.root, 'rz-tall', hgt >= 900);
    this.layoutMast();
  }

  // ---------------------------------------------------------------- director

  private director(): DirectorState | null {
    var d = this.deps.store.get('director');
    return d && typeof d.surface === 'string' ? d : null;
  }

  private topAttention(): DirectorAttention | null {
    var d = this.director();
    return d && d.attention && d.attention.length ? d.attention[0] : null;
  }

  private onDirector(): void {
    // a wait jumps to its surface and the end of it comes back; a changed pin ends a manual choice (core/screen.ts)
    directorChanged(this.scr, this.director());
    this.render();
  }

  private setPin(target: string | null, cb?: (err: Error | null) => void): void {
    var self = this;
    this.deps.act('director', 'pin', { surface: target }, function (err) {
      if (!err) pinSet(self.scr, target);
      self.render();
      if (cb) cb(err);
    });
  }

  // ---------------------------------------------------------------- render

  private wantedSurface(): string {
    var all = listSurfaces();
    return wantedSurface(this.scr, this.director(), known, all.length ? all[0].id : null);
  }

  private render(): void {
    if (this.switching) return;
    try {
      var want = this.wantedSurface();
      if (!this.current || this.current.id !== want) this.mount(want);
      this.renderRail();
      this.renderBanner();
    } catch (e) {
      reportError('render: ' + String(e), e && (e as any).stack);
      this.recover('render');
    }
  }

  private mount(id: string): void {
    // Never re-entrant: an unmount() or mount() that triggers render() must not start a second switch.
    if (this.switching) return;
    this.switching = true;
    try {
      this.mountNow(id);
    } finally {
      this.switching = false;
    }
  }

  private mountNow(id: string): void {
    var found = getSurface(id);
    var old = this.current;
    this.current = null; // cleared BEFORE the old surface unmounts
    this.clearHolds(); // leaving a surface ends every hold taken by it
    if (old) {
      if (this.currentUnsub) this.currentUnsub();
      this.currentUnsub = null;
      try {
        if (old.unmount) old.unmount();
      } catch (e) {
        reportError('unmount ' + old.id + ': ' + String(e), e && (e as any).stack);
      }
      dom.clear(this.surfaceRoot);
    }
    if (!found) return;
    var def: SurfaceDef = found;
    this.current = def;
    this.surfaceRoot.className = 'rz-surface rz-surface-' + def.id;
    var api = this.makeApi(def);
    var self = this;
    try {
      def.mount(this.surfaceRoot, api);
      if (def.update) def.update(this.deps.store.pick(def.slices), def.slices.slice());
    } catch (e) {
      reportError('mount ' + def.id + ': ' + String(e), e && (e as any).stack);
      dom.clear(this.surfaceRoot);
      this.surfaceRoot.appendChild(h('div.rz-surface-error', null, '이 화면을 그리지 못했습니다: ' + def.title));
    }
    this.currentUnsub = this.deps.store.subscribe(def.slices, function (changed) {
      if (self.current !== def || !def.update) return;
      try {
        def.update(self.deps.store.pick(def.slices), changed);
      } catch (e) {
        reportError('update ' + def.id + ': ' + String(e), e && (e as any).stack);
      }
    });
    this.deps.sendView(def.id, true);
    this.sweepOverlays();
  }

  private makeApi(def: SurfaceDef): SurfaceApi {
    var self = this;
    var key = 'rz.surface.' + def.id;
    return {
      act: this.deps.act,
      store: this.deps.store,
      dom: dom,
      input: input,
      ui: {
        get: function (k: string) {
          var all = storage.get(key) || {};
          return hasOwn(all, k) ? all[k] : undefined;
        },
        set: function (k: string, v: any) {
          var all = storage.get(key) || {};
          all[k] = v;
          storage.set(key, all);
        },
      },
      serverNow: this.deps.serverNow,
      connection: function () {
        return self.connection();
      },
      core: {
        theme: function () {
          return { mode: self.deps.theme.mode, resolved: self.deps.theme.resolved };
        },
        setTheme: function (mode) {
          self.deps.theme.setMode(mode);
        },
        pinned: function () {
          var d = self.director();
          return d && typeof d.pinned === 'string' && d.pinned !== '' ? d.pinned : null;
        },
        previous: function () {
          return self.prevSurface;
        },
        setPin: function (surface, cb) {
          self.setPin(surface, cb);
        },
        reconnect: function () {
          self.deps.reconnect();
        },
        reload: function () {
          self.deps.requestReload('manual');
        },
        stay: function () {
          keepShown(self.scr, self.shownSurface(), self.director());
        },
        notify: function (msg, kind) {
          self.note.show(String(msg || '').replace(/\s+/g, ' ').slice(0, 120), kind);
        },
        hold: function (token) {
          // the screen the user is on stays; override / pin are never touched, so releasing gives everything back
          takeHold(self.scr, token, self.shownSurface());
        },
        release: function (token) {
          if (!dropHold(self.scr, token)) return;
          // A jump deferred by the hold shows now if the wait is still on; a manual choice was never touched.
          setTimeout(function () {
            if (self.scr.holdCount === 0) self.render();
          }, 0);
        },
        pauseBurnIn: function (on) {
          self.deps.pauseBurnIn(on);
        },
        build: function () {
          return document.documentElement.getAttribute('data-build') || '';
        },
      },
    };
  }

  private renderRail(): void {
    var d = this.director();
    var shown = this.shownSurface();
    var att = d && d.attention ? d.attention : [];
    for (var id in this.navCells) {
      if (!hasOwn(this.navCells, id)) continue;
      var c = this.navCells[id];
      cls(c.el, 'is-active', id === shown);
      cls(c.el, 'is-suggested', !!d && d.surface === id && id !== shown);
      attr(c.el, 'aria-current', id === shown ? 'page' : null);
      var n = 0;
      var urgent0 = false;
      for (var q = 0; q < att.length; q++) {
        if (att[q].surface === id) {
          n++;
          if (att[q].level === 'urgent') urgent0 = true;
        }
      }
      text(c.badge, n ? String(n) : '');
      show(c.badge, n > 0);
      cls(c.badge, 'is-urgent', urgent0);
    }
    var homeDef = homeSurface();
    if (homeDef) {
      cls(this.brandEl, 'is-active', homeDef.id === shown);
      attr(this.brandEl, 'aria-current', homeDef.id === shown ? 'page' : null);
    }
    cls(this.setBtn, 'is-active', shown === 'settings');
    attr(this.setBtn, 'aria-current', shown === 'settings' ? 'page' : null);
    var urgent = false;
    for (var i = 0; i < att.length; i++) if (att[i].level === 'urgent') urgent = true;
    cls(this.root, 'has-urgent', urgent);
  }

  private renderBanner(): void {
    var d = this.director();
    var att = d && d.attention ? d.attention : [];
    if (!att.length) {
      show(this.banner, false);
      return;
    }
    var a = att[0];
    var target = getSurface(a.surface);
    text(this.bannerTitle, clean(a.title + (a.detail ? ' · ' + a.detail : ''), 160));
    var more = att.length > 1 ? '+' + (att.length - 1) + ' · ' : '';
    text(this.bannerMore, more + (a.surface === this.shownSurface() ? '' : (target ? target.title : a.surface) + ' →'));
    cls(this.banner, 'is-urgent', a.level === 'urgent');
    attr(this.bannerTitle.parentNode as Element, 'aria-live', a.level === 'urgent' ? 'assertive' : 'polite');
    show(this.banner, true);
  }

  private renderConnection(): void {
    var s = this.conn.state;
    cls(this.connDot, 'is-online', s === 'online' && !this.conn.stale);
    cls(this.connDot, 'is-connecting', s === 'connecting' || (s === 'online' && this.conn.stale));
    cls(this.connDot, 'is-offline', s === 'offline');
    var label = s === 'online' ? (this.conn.mode === 'poll' ? '폴링' : '연결됨') : s === 'connecting' ? '연결 중' : '연결 끊김';
    text(this.connLabel, label);
    // the cell keeps its size; a disconnected state says what a tap does in the accessible name
    attr(this.connCell, 'aria-label', (s === 'offline' ? '연결 끊김. 눌러서 재연결, 길게 누르면 새로고침' : '연결 ' + label + '. 누르면 다시 연결, 길게 누르면 새로고침'));
    show(this.staleBar, this.conn.stale);
    cls(this.main, 'is-stale', this.conn.stale);
    // surfaces dim their controls while the Mac cannot be reached (same rule as SurfaceApi.connection())
    cls(this.root, 'rz-linkdown', s !== 'online' || this.conn.stale);
  }
}

/** Shift the whole frame by a pixel offset (burn-in guard). */
export function shiftFrame(el: HTMLElement, dx: number, dy: number): void {
  transform(el, dx || dy ? 'translate(' + dx + 'px,' + dy + 'px)' : 'none');
}
