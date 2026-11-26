/*
 * Background service worker. Connection logic lives in lib/hub.js, the
 * self-reload decision in lib/reload.js and what the badge/popup show in
 * lib/view.js; this wires them to chrome.*.
 *
 * The media token lives in chrome.storage.local, which this worker restricts to
 * trusted contexts (the worker, the options page and the popup) so content
 * scripts cannot read it. Only this worker reads it: the pages ask for status
 * and send commands, and never receive the token back.
 *
 * Self-reload: when the server's hello names a wantVersion (or it closes with
 * 4426), and on every keep-alive tick, the worker reads manifest.json and the
 * files it names from disk. If the disk holds a different, complete version it
 * calls chrome.runtime.reload() (within the limits of lib/reload.js); otherwise
 * it reports {"t":"stale"} to the server and shows "!" on the toolbar icon.
 *
 * Open tabs: after an install, an update, a reload or the extension being turned off and on,
 * YouTube tabs that were already open get the content scripts injected again (sweep below,
 * lib/sweep.js); a video tab that cannot be reached is reported so the tablet says to reload it.
 *
 * Diagnostics: the hub keeps a small record of why it was away (lib/hub.js, saved here as
 * `linkDiag` in chrome.storage.local) and tells the server on the next connection. This
 * worker adds how the run began (onStartup / onInstalled / just woke up), why a reload waited
 * and that it is about to reload itself.
 */
/* global importScripts, RZHub, RZReload, RZView, RZSweep */
importScripts('lib/hub.js', 'lib/reload.js', 'lib/view.js', 'lib/sweep.js');

(function () {
  'use strict';
  var KEEPALIVE = 'rz-keepalive';
  var DEFAULT_PORT = 8787;
  var RECORD_KEY = 'reloadRecord';
  var SETTLE_MS = 1500; // read the disk twice this far apart: a half-written update must not count
  var RUNNING = chrome.runtime.getManifest().version;

  // Keep the token away from content scripts. Chrome 102+ has setAccessLevel; whether
  // the `local` area honours it depends on the Chrome version, so failure is not fatal
  // (our content scripts never touch chrome.storage either way).
  try {
    var p = chrome.storage.local.setAccessLevel && chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    if (p && p.catch) p.catch(function () { /* unsupported for this area */ });
  } catch (e) { /* unsupported for this area */ }

  var check = { action: 'none', reason: 'same', disk: null, at: 0 };
  var checking = null;
  var staleSent = '';
  var badgeTimer = null;

  // How this worker run began, for the diag frame (lib/hub.js): onStartup / onInstalled fire
  // shortly after this script ran, or not at all (the worker merely woke up again).
  var DIAG_KEY = 'linkDiag';
  var BOOT_WAIT_MS = 1500;
  var boot = { start: 'wake', from: '' };
  var bootKnown = false;
  var bootWaiters = [];
  var restoredDiag = false;
  function bootSettled() {
    if (bootKnown) return;
    bootKnown = true;
    var w = bootWaiters;
    bootWaiters = [];
    w.forEach(function (f) {
      try { f(); } catch (e) { /* ignore */ }
    });
  }
  self.setTimeout(bootSettled, BOOT_WAIT_MS);
  // Reasons lib/reload.js gives for not reloading (sent to the server as "why the reload waited").
  var DEFER_REASONS = { 'server-old': 1, wait: 1, limit: 1, 'disk-incomplete': 1, 'disk-mismatch': 1, 'disk-broken': 1, 'other-folder': 1 };

  var hub = RZHub.create({
    WebSocket: self.WebSocket,
    fetch: self.fetch.bind(self),
    subtle: self.crypto.subtle,
    getRandomValues: function (a) { return self.crypto.getRandomValues(a); },
    now: function () { return Date.now(); },
    random: function () { return Math.random(); },
    setTimeout: function (f, ms) { return self.setTimeout(f, ms); },
    clearTimeout: function (h) { return self.clearTimeout(h); },
    setInterval: function (f, ms) { return self.setInterval(f, ms); },
    clearInterval: function (h) { return self.clearInterval(h); },
    save: function (v) { chrome.storage.local.set({ port: v.port, token: v.token, enabled: v.enabled !== false }); },
    version: RUNNING,
    extId: chrome.runtime.id,
    onChange: scheduleBadge,
    onWant: function () {
      staleSent = ''; // a new hello or refusal: say it again if still stale
      runCheck(false);
    },
    saveDiag: function (d) {
      var o = {};
      o[DIAG_KEY] = d;
      chrome.storage.local.set(o);
    },
    boot: function () { return boot; },
    bootReady: function (f) {
      if (bootKnown) f();
      else bootWaiters.push(f);
    },
  });

  function status() {
    var s = hub.status();
    s.running = RUNNING;
    s.check = { action: check.action, reason: check.reason, disk: check.disk };
    return s;
  }

  // ---------------------------------------------------------------- badge

  function scheduleBadge() {
    if (badgeTimer) return;
    badgeTimer = self.setTimeout(function () {
      badgeTimer = null;
      updateBadge();
    }, 50);
  }

  function updateBadge() {
    var v = RZView.view(status());
    try {
      chrome.action.setBadgeText({ text: v.badge });
      if (v.badge) chrome.action.setBadgeBackgroundColor({ color: v.color });
      if (v.badge && chrome.action.setBadgeTextColor) chrome.action.setBadgeTextColor({ color: v.badge === '…' ? '#000000' : '#FFFFFF' });
      chrome.action.setTitle({ title: 'Resurrection Watch — ' + v.title });
    } catch (e) { /* cosmetic */ }
  }

  // ---------------------------------------------------------------- self-reload

  function fetchText(path) {
    return fetch(chrome.runtime.getURL(path), { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error(String(r.status));
      return r.text();
    });
  }

  /** {text, disk, ok}: the manifest on disk, its version (null if broken) and whether every file it names is there. */
  function readDisk() {
    return fetchText('manifest.json').then(
      function (text) {
        var m = RZReload.readManifest(text);
        if (!m) return { text: text, disk: null, ok: false };
        return Promise.all(
          m.files.map(function (f) {
            return fetchText(f).then(
              function (t) { return t.trim().length > 0; },
              function () { return false; }
            );
          })
        ).then(function (oks) {
          return { text: text, disk: m.version, ok: oks.every(Boolean) };
        });
      },
      function () {
        return { text: null, disk: null, ok: false };
      }
    );
  }

  /** Read twice, SETTLE_MS apart, when the disk differs from what runs; a changing disk is not ready. */
  function readSettled() {
    return readDisk().then(function (a) {
      if (a.disk === RUNNING && a.ok) return a;
      return new Promise(function (res) { self.setTimeout(res, SETTLE_MS); })
        .then(readDisk)
        .then(function (b) {
          if (a.text !== b.text) return { text: b.text, disk: b.disk, ok: false };
          return b;
        });
    });
  }

  function getRecord() {
    return new Promise(function (res) {
      chrome.storage.local.get([RECORD_KEY], function (v) {
        res(v && v[RECORD_KEY] && typeof v[RECORD_KEY] === 'object' ? v[RECORD_KEY] : null);
      });
    });
  }

  /**
   * Compare disk, running and wanted versions and act. `manual` = the person pressed
   * "다시 불러오기" (no rate limit, same safety checks). Resolves to the decision.
   */
  function runCheck(manual) {
    if (checking && !manual) return checking;
    var run = Promise.all([readSettled(), getRecord()]).then(function (r) {
      var disk = r[0];
      var d = RZReload.decide({ running: RUNNING, disk: disk.disk, diskOk: disk.ok, want: hub.status().want, record: r[1], now: Date.now(), manual: !!manual });
      check = { action: d.action, reason: d.reason, disk: disk.disk, at: Date.now() };
      if (d.action !== 'reload' && DEFER_REASONS[d.reason]) hub.noteDefer(d.reason, hub.status().want || '');
      if (d.action === 'reload') {
        var go = function () { chrome.runtime.reload(); };
        // Save the reload record and the diag record together, then reload: the next run
        // tells the server "reloaded myself from <this version>".
        var o = {};
        o[DIAG_KEY] = hub.noteReload(manual ? 'manual' : 'auto');
        if (d.record) o[RECORD_KEY] = d.record;
        chrome.storage.local.set(o, go);
      } else if (d.action === 'stale') {
        var key = RUNNING + '>' + (disk.disk || '');
        if (staleSent !== key && hub.sendStale(RUNNING, disk.disk || '')) staleSent = key;
      }
      scheduleBadge();
      return d;
    });
    run.then(function () { if (checking === run) checking = null; }, function () { if (checking === run) checking = null; });
    if (!manual) checking = run;
    return run;
  }

  // ---------------------------------------------------------------- page scripts in open tabs

  // Open YouTube tabs without a working bridge and page script get them injected (lib/sweep.js says
  // which and why). Runs on every start of this worker (at once after onInstalled, otherwise a few
  // seconds in so the bridges that are still alive reconnect first) and on every keep-alive tick.
  var SWEEP_FIRST_MS = 4000;
  var RECHECK_MS = 3500; // look again this soon after injecting
  var INJECT_TIMEOUT_MS = 5000; // a frozen tab may never answer
  var attempts = {}; // tabId -> consecutive failed tries
  var sweeping = false;
  var rechecks = 0;
  var recheckTimer = null;

  function withTimeout(p) {
    return new Promise(function (res, rej) {
      var t = self.setTimeout(function () { rej(new Error('timeout')); }, INJECT_TIMEOUT_MS);
      p.then(function (v) { self.clearTimeout(t); res(v); }, function (e) { self.clearTimeout(t); rej(e); });
    });
  }

  /** The page script build in a tab's page: its version, 'legacy' (0.3.3 and older) or '' (none). */
  function probe(tabId) {
    return withTimeout(chrome.scripting.executeScript({
      target: { tabId: tabId },
      world: 'MAIN',
      injectImmediately: true,
      func: function () {
        var p = window.__rzPage;
        if (p && p.gen === 2) return String(p.build || '?');
        return window.__rzPageLoaded === true ? 'legacy' : '';
      },
    })).then(function (r) {
      return r && r[0] && typeof r[0].result === 'string' ? r[0].result : '';
    });
  }

  function inject(tabId, world, files) {
    if (!files.length) return Promise.resolve();
    return withTimeout(chrome.scripting.executeScript({ target: { tabId: tabId }, files: files, world: world, injectImmediately: true }));
  }

  function fixTab(f, g) {
    var build = f.bridge ? Promise.resolve('') : probe(f.tabId);
    return build.then(function (b) {
      var chain = Promise.resolve();
      RZSweep.steps(f.bridge, b, RUNNING).forEach(function (s) {
        chain = chain.then(function () { return s === 'main' ? inject(f.tabId, 'MAIN', g.main) : inject(f.tabId, 'ISOLATED', g.iso); });
      });
      return chain;
    });
  }

  function sweep(why) {
    if (!chrome.scripting || !chrome.tabs || sweeping) return;
    sweeping = true;
    if (why !== 'recheck') rechecks = 0;
    chrome.tabs.query({ url: 'https://www.youtube.com/*' }, function (list) {
      var p = RZSweep.plan({ tabs: list || [], live: hub.liveTabs(), attempts: attempts, now: Date.now() });
      attempts = p.attempts;
      hub.setUnreached(p.unreached);
      var g = RZSweep.scriptGroups(chrome.runtime.getManifest().content_scripts);
      Promise.all(p.fix.map(function (f) {
        return fixTab(f, g).catch(function () { /* closed, not injectable or frozen: the next pass counts it */ });
      })).then(function () {
        sweeping = false;
        if (p.fix.length && rechecks <= RZSweep.GIVE_UP_AFTER && !recheckTimer) {
          rechecks++;
          recheckTimer = self.setTimeout(function () {
            recheckTimer = null;
            sweep('recheck');
          }, RECHECK_MS);
        }
      });
    });
  }

  // ---------------------------------------------------------------- wiring

  function load() {
    chrome.storage.local.get(['port', 'token', 'enabled', DIAG_KEY], function (v) {
      if (!restoredDiag) {
        restoredDiag = true;
        hub.restoreDiag(v && v[DIAG_KEY]);
      }
      var port = parseInt(v && v.port, 10);
      hub.configure({ port: isFinite(port) ? port : DEFAULT_PORT, token: v && typeof v.token === 'string' ? v.token : '', enabled: !(v && v.enabled === false) });
      scheduleBadge();
    });
  }

  function openConsole() {
    chrome.tabs.create({ url: RZHub.consoleUrl(hub.status().port || DEFAULT_PORT) });
  }

  chrome.runtime.onConnect.addListener(function (port) {
    hub.onPort(port);
  });
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area === 'local' && (changes.port || changes.token || changes.enabled)) load();
  });
  var OWN_PAGES = chrome.runtime.getURL('');
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    // Only the extension's own pages (options, popup) may ask. The options page opens in a tab,
    // so `sender.tab` cannot tell it from a content script; its URL can (content scripts report
    // the web page's URL).
    if (sender.id !== chrome.runtime.id || typeof sender.url !== 'string' || sender.url.indexOf(OWN_PAGES) !== 0 || !msg) return false;
    var port = parseInt(msg.port, 10);
    switch (msg.type) {
      case 'status':
        sendResponse(status());
        return false;
      case 'link':
        hub.requestLink(isFinite(port) ? port : hub.status().port || DEFAULT_PORT);
        sendResponse(status());
        return false;
      case 'code':
        sendResponse(hub.applyCode(msg.text));
        return false;
      case 'retry':
        hub.retry();
        sendResponse({ ok: true });
        return false;
      case 'enable':
        chrome.storage.local.set({ enabled: msg.on !== false });
        sendResponse({ ok: true });
        return false;
      case 'forget':
        hub.forget();
        chrome.storage.local.remove(['token'], function () { sendResponse({ ok: true }); });
        return true;
      case 'console':
        openConsole();
        sendResponse({ ok: true });
        return false;
      case 'reload':
        runCheck(true).then(function (d) { sendResponse({ ok: d.action === 'reload', reason: d.reason }); });
        return true;
      default:
        return false;
    }
  });
  // A sleeping worker is woken by the alarm, reconnects if the socket is gone and looks at the disk.
  chrome.alarms.create(KEEPALIVE, { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener(function (a) {
    if (a.name !== KEEPALIVE) return;
    hub.ensure();
    runCheck(false);
    sweep('alarm');
  });
  chrome.runtime.onInstalled.addListener(function (details) {
    // How this run began. A reload this extension did itself left a reloadRecord for this
    // version moments ago (0.3.1 and later write it), and the diag record says so too (0.3.2+).
    var prev = details.previousVersion && RZReload.validVersion(details.previousVersion) ? details.previousVersion : '';
    if (details.reason === 'install') {
      boot = { start: 'install', from: '' };
      bootSettled();
    } else if (details.reason === 'chrome_update') {
      boot = { start: 'chrome-update', from: '' };
      bootSettled();
    } else if (details.reason === 'update') {
      getRecord().then(function (r) {
        var self = r && r.target === RUNNING && typeof r.at === 'number' && Date.now() - r.at < 5 * 60 * 1000 && prev && prev !== RUNNING;
        boot = { start: self ? 'self-reload' : 'update', from: prev };
        bootSettled();
      }, bootSettled);
    }
    // Versions before 0.2 kept the server's master secret here. It is no longer used: drop it.
    chrome.storage.local.get(['secret', 'token'], function (v) {
      var hadSecret = !!(v && v.secret);
      if (hadSecret) chrome.storage.local.remove(['secret']);
      // First install, or an update that left no usable token: open the page that connects.
      if (details.reason === 'install' || (hadSecret && !(v && v.token))) chrome.runtime.openOptionsPage();
    });
    sweep('installed');
    load();
  });
  chrome.runtime.onStartup.addListener(function () {
    boot = { start: 'browser', from: '' };
    bootSettled();
    load();
  });
  load();
  updateBadge();
  runCheck(false);
  self.setTimeout(function () { sweep('start'); }, SWEEP_FIRST_MS);
})();
