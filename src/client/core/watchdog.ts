/*
 * Watchdog (ARCHITECTURE §3): keeps a long-running tablet page healthy.
 *
 * - Timer drift (the device slept / the page was frozen) → resync now.
 * - No traffic for longer than the server's dead threshold → resync.
 * - Disconnected for more than STALE_AFTER → "오래된 데이터" indicator.
 * - Build ID from `hello` differs from the page's → reload.
 * - No user input for idleReloadMinutes (default 60) → reload, to shed the
 *   memory old Safari leaks over hours.
 * - Returning to the page (pageshow / visibilitychange / focus) → resync if
 *   the link may have died while hidden.
 *
 * Reloads only happen after the server answered /api/alive, so a tablet never
 * reloads itself into a browser error page while the Mac is unreachable.
 */
import { PATH_ALIVE } from '../../shared/protocol';
import { now, on, pageHidden, reload, storage, visibilityEvent } from './env';
import { onActivity } from './input';
import type { Transport } from './transport';

var TICK = 1000;
var DRIFT = 5000;
var STALE_AFTER = 4000;
var WAKE_RESYNC_AFTER = 15000;
var RELOAD_GUARD_KEY = 'rz.reloadAt';
var RELOAD_GUARD_MS = 30000;

export interface WatchdogDeps {
  transport: Transport;
  pageBuild: string;
  idleReloadMinutes: number;
  setStale: (stale: boolean) => void;
  beforeReload: () => void;
  onVisible: (visible: boolean) => void;
}

export class Watchdog {
  lastActivity = now();
  private deps: WatchdogDeps;
  private lastTick = now();
  private loadedAt = now();
  private offlineSince = 0;
  private reloading = false;

  constructor(deps: WatchdogDeps) {
    this.deps = deps;
    var self = this;
    onActivity(function () {
      self.lastActivity = now();
    });
    setInterval(function () {
      self.tick();
    }, TICK);
    var wake = function () {
      self.deps.onVisible(!pageHidden());
      if (pageHidden()) return;
      self.lastActivity = now();
      var tr = self.deps.transport;
      // 'connecting' is left alone: pageshow/focus also fire on first load.
      if (tr.state === 'offline' || (tr.state === 'online' && now() - tr.lastMsgAt > WAKE_RESYNC_AFTER)) tr.resync();
    };
    on(window, 'pageshow', wake);
    on(window, 'focus', wake);
    on(document, visibilityEvent(), wake);
  }

  /** Call with each `hello`. */
  checkBuild(serverBuild: string): void {
    if (!serverBuild || serverBuild === 'missing' || this.deps.pageBuild === 'missing') return;
    if (serverBuild !== this.deps.pageBuild) this.reloadWhenServerUp('build');
  }

  /** Reload after confirming the server answers (any HTTP status from our server counts). */
  reloadWhenServerUp(reason: string): void {
    if (this.reloading) return;
    var last = storage.get(RELOAD_GUARD_KEY);
    if (reason !== 'idle' && reason !== 'manual' && typeof last === 'number' && now() - last < RELOAD_GUARD_MS) return;
    this.reloading = true;
    var self = this;
    var xhr = new XMLHttpRequest();
    xhr.open('GET', PATH_ALIVE + '?_=' + now(), true);
    var timer = setTimeout(function () {
      xhr.onreadystatechange = null;
      try {
        xhr.abort();
      } catch (e) {
        /* ignore */
      }
      self.reloading = false;
    }, 8000);
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      clearTimeout(timer);
      if (xhr.status === 200 || xhr.status === 401) {
        storage.set(RELOAD_GUARD_KEY, now());
        try {
          self.deps.beforeReload();
        } catch (e) {
          /* ignore */
        }
        reload();
      } else {
        self.reloading = false;
      }
    };
    xhr.send(null);
  }

  private tick(): void {
    var t = now();
    var gap = t - this.lastTick;
    this.lastTick = t;
    var tr = this.deps.transport;
    if (gap > DRIFT) {
      // Timers were frozen (sleep, background tab): the socket is probably dead.
      tr.resync();
    } else if (tr.silentTooLong()) {
      tr.resync();
    }

    if (tr.state === 'online' && !tr.silentTooLong()) this.offlineSince = 0;
    else if (!this.offlineSince) this.offlineSince = t;
    this.deps.setStale(this.offlineSince > 0 && t - this.offlineSince > STALE_AFTER);

    var idleMs = this.deps.idleReloadMinutes * 60000;
    if (idleMs > 0 && t - this.lastActivity > idleMs && t - this.loadedAt > idleMs && !pageHidden()) {
      this.reloadWhenServerUp('idle');
    }
  }
}
