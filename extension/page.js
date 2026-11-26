/*
 * MAIN-world content script (youtube.com). Loaded after lib/captions.js and
 * lib/agent.js. It shares the page's JavaScript world, so nothing here is
 * secret: the per-load nonce only pairs this script with its own bridge
 * (bridge.js) and rejects stray or stale messages. Trust is enforced further
 * in: the bridge and the service worker validate every message, and commands
 * only flow from the service worker toward the page.
 *
 * After an extension update or reload, the service worker injects these files
 * again into tabs that were already open (background.js, sweep). A newer copy
 * replaces the running one: it calls the old copy's stop (window.__rzPage, 0.3.4
 * and later), which takes the old agent out of the page, and announces itself
 * with `gen` so the new bridge pairs with it and not with the old one. A copy
 * from 0.3.3 or older has no stop: it keeps running unseen (its messages carry
 * no `gen`, so no bridge listens to them) until the tab is reloaded.
 *
 * BUILD is this file's extension version (a test keeps it equal to
 * manifest.json): the service worker reads it from the page to tell a current
 * copy from an old one.
 */
(function () {
  'use strict';
  var BUILD = '0.3.4';
  var GEN = 2;
  var prev = window.__rzPage;
  // 0.3.3 and older marked the page with __rzPageLoaded only (and cannot be stopped).
  var legacy = window.__rzPageLoaded === true && !(prev && prev.gen);
  if (prev && typeof prev.stop === 'function') {
    try {
      prev.stop();
    } catch (e) { /* the old copy is gone either way */ }
  }

  var buf = new Uint8Array(16);
  window.crypto.getRandomValues(buf);
  var nonce = '';
  for (var i = 0; i < buf.length; i++) nonce += (buf[i] < 16 ? '0' : '') + buf[i].toString(16);
  var ORIGIN = window.location.origin;
  var stopped = false;

  function post(msg) {
    if (stopped) return;
    msg.src = 'rz-page';
    msg.nonce = nonce;
    msg.gen = GEN;
    try {
      window.postMessage(msg, ORIGIN);
    } catch (e) { /* never break the page */ }
  }

  var agent = window.RZAgent.create({
    window: window,
    document: document,
    captions: window.RZCaptions,
    fetch: window.fetch.bind(window),
    emit: post,
    now: function () { return Date.now(); },
    setTimeout: function (f, ms) { return window.setTimeout(f, ms); },
    clearTimeout: function (h) { return window.clearTimeout(h); },
    setInterval: function (f, ms) { return window.setInterval(f, ms); },
    clearInterval: function (h) { return window.clearInterval(h); },
  });

  function onMessage(e) {
    if (e.source !== window || e.origin !== ORIGIN) return;
    var d = e.data;
    if (!d || d.src !== 'rz-bridge') return;
    if (d.type === 'hello') {
      post({ type: 'ready', build: BUILD, legacy: legacy });
      return;
    }
    if (d.nonce !== nonce) return;
    if (d.type === 'resync') {
      agent.resync();
    } else if (d.type === 'cmd' && typeof d.cmd === 'string') {
      agent.handle(d.cmd, d.args).then(function (r) {
        post({ type: 'result', id: d.id, ok: r.ok === true, error: r.error });
      });
    }
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    window.removeEventListener('message', onMessage);
    agent.stop();
  }

  window.addEventListener('message', onMessage);
  try {
    // Configurable, so the next copy can take the place; not enumerable, so the page does not trip over it.
    Object.defineProperty(window, '__rzPage', { value: { gen: GEN, build: BUILD, stop: stop }, configurable: true, enumerable: false, writable: false });
  } catch (e) { /* a page that froze window: the old copy (if any) is stopped anyway */ }
  try {
    if (!legacy && window.__rzPageLoaded !== true) Object.defineProperty(window, '__rzPageLoaded', { value: true });
  } catch (e) { /* only for older copies' sake */ }

  post({ type: 'ready', build: BUILD, legacy: legacy });
  agent.start();
})();
