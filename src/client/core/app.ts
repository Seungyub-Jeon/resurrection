/*
 * Client composition root: store + transport + shell + watchdog + burn-in.
 * Surfaces must be registered (imported) before boot() is called.
 */
import type { DirectorState, ServerMsg } from '../../shared/protocol';
import { BurnIn } from './burnin';
import { byId } from './dom';
import { now } from './env';
import { watchGlobalActivity } from './input';
import { Shell } from './shell';
import { Theme } from './theme';
import { reportError, setReporter } from './report';
import { Store } from './store';
import type { ActCallback } from './surfaces';
import { Transport } from './transport';
import { Watchdog } from './watchdog';

var ACT_TIMEOUT = 15000;

export function boot(): void {
  var html = document.documentElement;
  var pageBuild = html.getAttribute('data-build') || 'missing';
  var idleReload = Number(html.getAttribute('data-idle-reload'));
  if (!(idleReload >= 0)) idleReload = 60;

  var store = new Store();
  var pending: { [id: string]: { cb: ActCallback | undefined; timer: any } } = {};
  var seq = 0;
  var serverOffset = 0;

  function settle(id: string, err: Error | null, result?: any): void {
    var p = pending[id];
    if (!p) return;
    delete pending[id];
    clearTimeout(p.timer);
    if (p.cb) {
      try {
        p.cb(err, result);
      } catch (e) {
        if (window.console) console.error('act callback failed', e);
      }
    }
  }

  function failAll(reason: string): void {
    for (var id in pending) if (Object.prototype.hasOwnProperty.call(pending, id)) settle(id, new Error(reason));
  }

  var transport: Transport = new Transport({
    message: function (msg: ServerMsg) {
      switch (msg.t) {
        case 'hello':
          serverOffset = msg.serverTime - now();
          watchdog.checkBuild(msg.build);
          break;
        case 'state':
          store.applyState(msg.rev, msg.slices);
          transport.setRev(store.rev);
          shell.announceView(true);
          break;
        case 'patch':
          store.applyPatch(msg.rev, msg.slice, msg.value);
          transport.setRev(store.rev);
          if (msg.slice === 'system.clock' && msg.value && typeof (msg.value as any).serverTime === 'number') {
            serverOffset = (msg.value as any).serverTime - now();
          }
          break;
        case 'ack':
          settle(msg.id, msg.ok ? null : new Error(msg.error || '실패'), msg.result);
          break;
        default:
          break;
      }
    },
    state: function (s, mode) {
      shell.setConnection(s, mode);
      if (s !== 'online') failAll('연결이 끊겼습니다');
    },
    unauthorized: function () {
      // The server will render the "not paired" page.
      watchdog.reloadWhenServerUp('unauthorized');
    },
  });

  function act(module: string, name: string, args: any, cb?: ActCallback): void {
    var id = 'a' + ++seq;
    var sent = transport.send({ t: 'act', id: id, module: module, name: name, args: args });
    if (!sent) {
      if (cb) cb(new Error('연결되어 있지 않습니다'));
      return;
    }
    pending[id] = {
      cb: cb,
      timer: setTimeout(function () {
        settle(id, new Error('응답 시간 초과'));
      }, ACT_TIMEOUT),
    };
  }

  var root = byId('app')!;
  var theme = new Theme({
    serverNow: function () {
      return now() + serverOffset;
    },
    tzOffsetMin: function () {
      var sys = store.get('system');
      return sys ? sys.tzOffsetMin : undefined;
    },
  });
  var shell = new Shell(root, {
    store: store,
    act: act,
    serverNow: function () {
      return now() + serverOffset;
    },
    sendView: function (surface, visible) {
      transport.send({ t: 'view', surface: surface, visible: visible });
    },
    requestReload: function (reason) {
      watchdog.reloadWhenServerUp(reason);
    },
    reconnect: function () {
      transport.resync();
    },
    theme: theme,
    pauseBurnIn: function (on) {
      if (burnIn) burnIn.pauseShift(on);
    },
  });

  var watchdog = new Watchdog({
    transport: transport,
    pageBuild: pageBuild,
    idleReloadMinutes: idleReload,
    setStale: function (stale) {
      shell.setStale(stale);
    },
    beforeReload: function () {
      shell.saveStay();
    },
    onVisible: function (visible) {
      shell.announceView(visible);
    },
  });

  var burnIn: BurnIn | null = new BurnIn({
    frame: shell.frameElement(),
    dimmer: shell.dimmerElement(),
    urgent: function () {
      var d = store.get('director') as DirectorState | undefined;
      if (!d || !d.attention) return false;
      for (var i = 0; i < d.attention.length; i++) if (d.attention[i].level === 'urgent') return true;
      return false;
    },
  });

  watchGlobalActivity();
  setReporter(function (level, msg, stack) {
    transport.send({ t: 'log', level: level, msg: msg, stack: stack });
  });
  // Safety net: any uncaught error is reported to the host terminal and the current surface is rebuilt
  window.addEventListener(
    'error',
    function (ev: any) {
      reportError(String(ev && ev.message ? ev.message : 'error') + (ev && ev.filename ? ' @' + String(ev.filename).split('/').pop() + ':' + ev.lineno : ''), ev && ev.error && ev.error.stack);
      shell.recover('error');
    },
    false,
  );
  transport.start();

  var bootEl = byId('boot');
  if (bootEl && bootEl.parentNode) bootEl.parentNode.removeChild(bootEl);
  (window as any).__rzBooted = true;
}
