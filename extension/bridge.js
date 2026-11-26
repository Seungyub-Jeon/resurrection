/*
 * Isolated-world content script: relays between the page script (page.js, MAIN
 * world) and the background service worker. It holds no network access of its
 * own and never talks to the local server; it uses one runtime port to the
 * service worker, validates what the page sends and forwards only known message
 * types, tagged with the per-load nonce the page announced.
 *
 * It opens the port as soon as it loads and says {type:'page'} once a page
 * script (gen 2, 0.3.4+) answered, so the service worker can tell a tab that
 * has no working page script yet and inject one (background.js, sweep). When a
 * newer page script announces itself (after an extension update), the bridge
 * switches to it. Page scripts from 0.3.3 and older answer without `gen`: they
 * are ignored, because the service worker replaces them with a current one.
 *
 * Each extension run has its own isolated world: a bridge left over from a run
 * before an update is cut off from the service worker ("Extension context
 * invalidated") and stops by itself; a second copy in the same run does nothing.
 */
(function () {
  'use strict';
  if (window.__rzBridge) return;
  window.__rzBridge = true;
  var ORIGIN = window.location.origin;
  var FROM_PAGE = { meta: 1, tick: 1, captions: 1, gone: 1, result: 1 };
  var MAX_JSON = 6 * 1024 * 1024;
  var GEN = 2;
  var nonce = null;
  var legacy = false;
  var port = null;
  var dead = false;
  var retry = 0;

  function toPage(msg) {
    msg.src = 'rz-bridge';
    if (nonce) msg.nonce = nonce;
    try {
      window.postMessage(msg, ORIGIN);
    } catch (e) { /* ignore */ }
  }

  function toWorker(msg) {
    if (!port) return;
    try {
      port.postMessage(msg);
    } catch (err) { /* port closed; onDisconnect reconnects */ }
  }

  function connect() {
    if (dead || port) return;
    try {
      port = chrome.runtime.connect({ name: 'rz-tab' });
    } catch (e) {
      // "Extension context invalidated" after a reload/update: this script is orphaned.
      dead = true;
      return;
    }
    port.onMessage.addListener(function (msg) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'cmd' && typeof msg.cmd === 'string' && nonce) {
        toPage({ type: 'cmd', id: msg.id, cmd: msg.cmd, args: msg.args });
      }
    });
    port.onDisconnect.addListener(function () {
      port = null;
      if (dead) return;
      // An orphaned script's runtime has lost its id: stop instead of retrying forever.
      if (!chrome.runtime || !chrome.runtime.id) {
        dead = true;
        return;
      }
      retry = Math.min(retry + 1, 6);
      setTimeout(connect, 500 * retry);
    });
    retry = 0;
    if (nonce) {
      toWorker({ type: 'page', legacy: legacy });
      // A fresh service worker knows nothing: have the page say everything again.
      toPage({ type: 'resync' });
    }
  }

  window.addEventListener('message', function (e) {
    if (dead || e.source !== window || e.origin !== ORIGIN) return;
    var d = e.data;
    if (!d || d.src !== 'rz-page') return;
    if (d.type === 'ready') {
      if (d.gen !== GEN || typeof d.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(d.nonce)) return;
      if (d.nonce === nonce) return;
      // The first page script, or a newer one that replaced it: follow the latest.
      nonce = d.nonce;
      legacy = d.legacy === true;
      toWorker({ type: 'page', legacy: legacy });
      toPage({ type: 'resync' });
      return;
    }
    if (!nonce || d.nonce !== nonce || !FROM_PAGE[d.type] || !port) return;
    var out = { type: d.type };
    if (d.type === 'meta') out.meta = d.meta;
    else if (d.type === 'tick') out.s = d.s;
    else if (d.type === 'captions') {
      out.c = d.c;
      if (d.lines) out.lines = d.lines;
    } else if (d.type === 'result') {
      out.id = d.id;
      out.ok = d.ok === true;
      out.error = d.error;
    }
    try {
      if (d.type === 'captions' && d.lines && JSON.stringify(out).length > MAX_JSON) delete out.lines;
      port.postMessage(out);
    } catch (err) { /* port closed; onDisconnect reconnects */ }
  });

  connect();
  // The page script may have loaded first: ask it to announce itself.
  toPage({ type: 'hello' });
})();
