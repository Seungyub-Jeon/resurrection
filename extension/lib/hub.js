/*
 * The extension's relay hub. Runs in the background service worker (and under
 * Node in the tests, with fake chrome and a real WebSocket).
 *
 * It owns the ONE WebSocket to the Resurrection host
 *   ws://127.0.0.1:<port>/local/media/ext
 * and authenticates it in-band with the extension's media token (a credential
 * that opens /local/media/* on the host and nothing else):
 *
 *   hub → {"t":"auth","v":1,"id":"<token id>","nonce":"<32 random bytes, base64url>"}
 *   srv → {"t":"proof","v":1,"proof":"<base64url HMAC-SHA256(key = SHA-256(token), 'rz-media-server-v1:' + nonce)>"}
 *   hub → {"t":"token","token":"<id>.<secret>"}      only if the proof checks out
 *   srv → {"t":"ready","v":1}, then {"t":"hello",…} and the media frames
 *
 * The server's hello may carry `wantVersion` (the version in the repository's
 * extension/manifest.json). The hub hands it to `deps.onWant(version)`; the
 * service worker decides whether to reload itself (lib/reload.js) and, if it
 * does not, reports {"t":"stale","version":<running>,"disk":<on disk>} through
 * `sendStale`. A server that refuses our version closes with 4426 and reason
 * "want=<version>", which also goes to `deps.onWant`.
 *
 * Right after its hello the hub sends {"t":"diag","d":{…}} (0.3.2+; the hello says so with
 * "diag":1): how this worker run began (deps.boot(), known once deps.bootReady calls back),
 * when and how the previous connection ended, the failed attempts since (count, last kind,
 * longest pause between two) and why a self-reload waited. The record survives worker
 * restarts and reloads through deps.saveDiag / restoreDiag (chrome.storage.local). It holds
 * times, codes and versions only: never a title, a URL or the token.
 *
 * So the token never travels in a URL, and a program that grabbed the port while
 * the server was down gets nothing (it cannot compute the proof).
 *
 * Getting a token: `requestLink(port)` asks the host (POST /local/media/link) and
 * shows a four-digit code; the person presses "허용" on the Mac's Resurrection
 * page; the hub collects the token with its claim secret and saves it. Or
 * `applyCode('rzx1:<port>:<token>')` with a code copied from that page.
 *
 * It also keeps a heartbeat, reconnects with backoff, tracks every YouTube tab
 * that has a video, and routes host commands to the right tab. Content scripts
 * never connect to the host and never see the token; they only talk to this hub
 * through chrome.runtime ports.
 *
 * {"t":"reach","n":<count>} (0.3.4+) tells the server how many YouTube video tabs the
 * worker could not get a working page script into (setUnreached, from the sweep in
 * background.js); sent when it changes and again after every (re)connect when not 0.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.RZHub = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var PROTO = 2;
  var HEARTBEAT_MS = 20000; // < the service worker's 30 s idle limit
  var DEAD_AFTER_MS = 50000;
  var HANDSHAKE_MS = 8000;
  // A socket that never opens (no answer, no refusal) must not block reconnecting forever:
  // ensure() skips while a socket is CONNECTING, and the keep-alive alarm keeps the worker alive.
  var CONNECT_MS = 15000;
  var DIAG_SELF_RELOAD_MS = 5 * 60 * 1000;
  var BACKOFF_MIN = 1000;
  var BACKOFF_MAX = 30000;
  var LINK_POLL_MS = 1500;
  var PROOF_CONTEXT = 'rz-media-server-v1:';
  var TOKEN_RE = /^([0-9a-f]{8})\.[A-Za-z0-9_-]{43}$/;
  var CODE_RE = /^rzx1:(\d{1,5}):([0-9a-f]{8}\.[A-Za-z0-9_-]{43})$/;
  var CLOSE_UNAUTHORIZED = 4401;
  var CLOSE_REVOKED = 4403;
  var CLOSE_WANT_VERSION = 4426;
  var COMMANDS = { play: 1, pause: 1, seek: 1, rate: 1, volume: 1, mute: 1, captions: 1, loop: 1, next: 1, prev: 1 };
  var FROM_PAGE = { meta: 1, tick: 1, captions: 1, gone: 1, result: 1, page: 1 };
  var MAX_UNREACHED = 99;
  // The host's frame limit (src/host/modules/media/wire.ts MAX_FRAME_BYTES). A bigger frame
  // makes the host close the socket with 1009; resending it on every reconnect would loop.
  var MAX_FRAME_BYTES = 8 * 1024 * 1024;
  var BIG_FRAME = 512 * 1024;
  var CLOSE_TOO_BIG = 1009;
  var TOO_BIG = '자막이 너무 큽니다';

  function utf8Length(s) {
    if (s.length * 3 <= MAX_FRAME_BYTES) return s.length; // cannot exceed the limit: skip the count
    try {
      return new TextEncoder().encode(s).length;
    } catch (e) {
      return s.length * 3;
    }
  }

  function b64url(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function unb64url(text) {
    var s = String(text).replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = atob(s);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /** Resolves true when `proof` is the host's HMAC for this token and nonce (constant-time verify). */
  function verifyProof(subtle, token, nonce, proof) {
    var enc = new TextEncoder();
    var sig;
    try {
      if (typeof proof !== 'string' || proof.length > 100) return Promise.resolve(false);
      sig = unb64url(proof);
    } catch (e) {
      return Promise.resolve(false);
    }
    return subtle
      .digest('SHA-256', enc.encode(token))
      .then(function (raw) {
        return subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
      })
      .then(function (key) {
        return subtle.verify('HMAC', key, sig, enc.encode(PROOF_CONTEXT + nonce));
      })
      .catch(function () {
        return false;
      });
  }

  /** Parse a connection code copied from the Mac's Resurrection page. */
  function parseCode(text) {
    var m = CODE_RE.exec(String(text || '').replace(/\s+/g, ''));
    if (!m) return null;
    var port = parseInt(m[1], 10);
    if (!(port > 0 && port < 65536)) return null;
    return { port: port, token: m[2] };
  }

  function validPort(p) {
    return typeof p === 'number' && Number.isInteger(p) && p > 0 && p < 65536;
  }

  function create(deps) {
    var WS = deps.WebSocket;
    var tabs = {}; // tabId -> {port, meta, tick, captions, lines, title}
    var cfg = { port: 0, token: '', enabled: true };
    var ws = null;
    // unconfigured | connecting | authenticating | connected | disconnected | unauthorized | impostor
    var state = 'unconfigured';
    var lastError = null;
    var lastChange = deps.now();
    var openedOnce = false;
    var backoff = BACKOFF_MIN;
    var retryTimer = null;
    var heartbeat = null;
    var handshakeTimer = null;
    var lastRx = 0;
    var generation = 0;
    var lastBigTab = null; // tab whose captions went out in the last big frame
    var refusedToken = null; // the host refused this token (4401/4403): do not retry it on our own
    var link = { state: 'idle' }; // idle | requesting | pending | approved | gone | error
    var linkGen = 0;
    var linkTimer = null;
    var want = null; // version the server asked for on this connection (hello.wantVersion / 4426)
    var connectTimer = null;
    // Why the extension was away, kept across worker restarts and self-reloads (deps.saveDiag →
    // chrome.storage.local) and told to the server once per connection, right after the hello.
    // Times are this Mac's clock (ms). No titles, URLs or tokens ever go in here.
    var diag = blankDiag();
    var restored = false;
    var openedThisRun = false; // the first connection of this worker run reports how the run began
    // YouTube video tabs the worker could not get a working page script into (background.js sweep):
    // told to the server as {"t":"reach","n":…} so the tablet and the Mac can say "reload that tab".
    var unreached = 0;

    function blankDiag() {
      return { v: 1, openAt: 0, closeAt: 0, closeCode: 0, closeWhy: '', tries: 0, fail: '', failAt: 0, maxGap: 0, lastTryAt: 0, defer: null, wantAt: 0, reloadAt: 0, reloadFrom: '', reloadKind: '' };
    }

    function saveDiag() {
      if (!deps.saveDiag) return;
      try {
        deps.saveDiag(diagCopy());
      } catch (e) { /* diagnostics must never break the socket */ }
    }

    function diagCopy() {
      var o = {};
      for (var k in diag) o[k] = diag[k];
      if (diag.defer) o.defer = { why: diag.defer.why, n: diag.defer.n, first: diag.defer.first, last: diag.defer.last, want: diag.defer.want };
      return o;
    }

    function num(v) {
      return typeof v === 'number' && isFinite(v) && v >= 0 ? v : 0;
    }

    function str(v, max) {
      return typeof v === 'string' ? v.slice(0, max) : '';
    }

    /**
     * The {t:'diag'} payload (src/host/modules/media/wire.ts sanitizeDiag): how this run began,
     * how the previous connection ended, the failed attempts since and why a reload waited.
     */
    function diagReport(o) {
      var start = 'running';
      var from = '';
      if (o.firstOfRun) {
        var boot = deps.boot ? deps.boot() || {} : {};
        if (o.reloadAt && o.reloadKind === 'auto' && o.reloadFrom && o.reloadFrom !== deps.version && deps.now() - o.reloadAt < DIAG_SELF_RELOAD_MS) {
          start = 'self-reload';
          from = o.reloadFrom;
        } else {
          start = str(boot.start, 20);
          from = str(boot.from, 32);
        }
      }
      return {
        start: start,
        from: from,
        closeAt: o.closeAt,
        closeCode: o.closeCode,
        closeWhy: o.closeWhy,
        tries: o.tries,
        fail: o.fail,
        failAt: o.failAt,
        maxGap: o.maxGap,
        defer: o.defer,
        wantAt: o.wantAt,
        reloadAt: o.reloadAt,
      };
    }

    /** A failed connection attempt (never reached "ready"). */
    function noteFail(kind) {
      diag.tries++;
      diag.fail = kind;
      diag.failAt = deps.now();
      saveDiag();
    }

    function changed() {
      if (deps.onChange) {
        try {
          deps.onChange();
        } catch (e) { /* the badge is cosmetic */ }
      }
    }

    function setState(s, err) {
      state = s;
      if (err !== undefined) lastError = err;
      lastChange = deps.now();
      changed();
    }

    function setLink(l) {
      link = l;
      changed();
    }

    function wantVersion(v) {
      return typeof v === 'string' && /^\d{1,5}(\.\d{1,5}){0,3}$/.test(v) ? v : null;
    }

    function tellWant(v) {
      want = v;
      if (v && v !== deps.version && !diag.wantAt) {
        diag.wantAt = deps.now();
        saveDiag();
      }
      if (deps.onWant) {
        try {
          deps.onWant(v);
        } catch (e) { /* never break the socket */ }
      }
    }

    function validConfig() {
      return cfg.enabled !== false && validPort(cfg.port) && typeof cfg.token === 'string' && TOKEN_RE.test(cfg.token) && cfg.token !== refusedToken;
    }

    function wsSend(obj) {
      if (!ws || ws.readyState !== 1 || state !== 'connected') return false;
      try {
        ws.send(JSON.stringify(obj));
        return true;
      } catch (e) {
        return false;
      }
    }

    function rawSend(sock, obj) {
      try {
        sock.send(JSON.stringify(obj));
      } catch (e) {
        /* onclose follows */
      }
    }

    function clearTimers() {
      if (retryTimer) deps.clearTimeout(retryTimer);
      if (heartbeat) deps.clearInterval(heartbeat);
      if (handshakeTimer) deps.clearTimeout(handshakeTimer);
      if (connectTimer) deps.clearTimeout(connectTimer);
      retryTimer = heartbeat = handshakeTimer = connectTimer = null;
    }

    function closeSocket() {
      generation++;
      clearTimers();
      var s = ws;
      ws = null;
      if (s && state === 'connected') {
        // Our own close (new settings, "다시 시도", forget): its onclose is ignored, so note it here.
        diag.closeAt = deps.now();
        diag.closeCode = 1000;
        diag.closeWhy = 'reconfigure';
        diag.tries = 0;
        diag.lastTryAt = 0;
        saveDiag();
      }
      if (s) {
        try {
          s.close(1000, 'reconfigure');
        } catch (e) { /* already closed */ }
      }
    }

    /** Give up on a tab's caption lines: the host gets state 'failed' without lines, the options page the reason. */
    function dropLines(t, bytes) {
      t.lines = null;
      t.captionError = TOO_BIG;
      if (bytes && (!t.tooBigAt || bytes < t.tooBigAt)) t.tooBigAt = bytes;
      var c = {};
      for (var k in t.captions || {}) c[k] = t.captions[k];
      c.state = 'failed';
      t.captions = c;
    }

    /** Send a tab's caption state, with its stored lines when `withLines` (replay, or the page sent new lines). */
    function sendCaptions(tabId, t, withLines) {
      if (!ws || ws.readyState !== 1 || state !== 'connected' || !t.captions) return false;
      var m = { t: 'captions', tab: tabId, c: t.captions };
      if (withLines && t.lines) m.lines = t.lines;
      var s = JSON.stringify(m);
      if (m.lines) {
        var bytes = utf8Length(s);
        // Over the wire limit, or at least as big as a frame the host already refused: never send it.
        if (bytes > MAX_FRAME_BYTES || (t.tooBigAt && bytes >= t.tooBigAt)) {
          dropLines(t, bytes);
          return sendCaptions(tabId, t, false);
        }
        if (s.length > BIG_FRAME) lastBigTab = tabId;
      }
      try {
        ws.send(s);
        return true;
      } catch (e) {
        return false;
      }
    }

    function replay() {
      for (var id in tabs) {
        var t = tabs[id];
        if (t.meta) wsSend({ t: 'meta', tab: Number(id), meta: t.meta });
        if (t.captions) sendCaptions(Number(id), t, true);
        if (t.tick) wsSend({ t: 'tick', tab: Number(id), s: t.tick });
      }
    }

    /** The host proved itself and accepted our token: start the media session. */
    function onReady(sock, gen) {
      if (handshakeTimer) deps.clearTimeout(handshakeTimer);
      handshakeTimer = null;
      openedOnce = true;
      backoff = BACKOFF_MIN;
      setState('connected', null);
      wsSend({ t: 'hello', proto: PROTO, ext: { version: deps.version, id: deps.extId }, diag: 1 });
      // What this connection reports, then start a fresh record for the next time we are away.
      var outage = diagCopy();
      outage.firstOfRun = !openedThisRun;
      openedThisRun = true;
      var keepReload = diag.reloadAt && diag.reloadFrom === deps.version; // a reload that has not happened yet
      var fresh = blankDiag();
      fresh.openAt = deps.now();
      if (keepReload) {
        fresh.reloadAt = diag.reloadAt;
        fresh.reloadFrom = diag.reloadFrom;
        fresh.reloadKind = diag.reloadKind;
      }
      diag = fresh;
      saveDiag();
      var sent = false;
      var sendReport = function () {
        if (sent || gen !== generation) return;
        sent = true;
        wsSend({ t: 'diag', d: diagReport(outage) });
      };
      // How this worker run began is known only once onInstalled/onStartup fired (or did not).
      if (deps.bootReady) {
        try {
          deps.bootReady(sendReport);
        } catch (e) {
          sendReport();
        }
      } else sendReport();
      replay();
      if (unreached) wsSend({ t: 'reach', n: unreached });
      heartbeat = deps.setInterval(function () {
        if (gen !== generation) return;
        if (deps.now() - lastRx > DEAD_AFTER_MS) {
          sock.rzWhy = 'no-heartbeat';
          try {
            sock.close(4000, 'no heartbeat');
          } catch (e) { /* ignore */ }
          return;
        }
        wsSend({ t: 'ping' });
      }, HEARTBEAT_MS);
    }

    function connect() {
      closeSocket();
      if (!validConfig()) {
        if (state !== 'unauthorized') setState('unconfigured', null);
        return;
      }
      var gen = generation;
      var token = cfg.token;
      var port = cfg.port;
      var phase = 'proof'; // proof → verifying → ready → open
      var nonceBytes = new Uint8Array(32);
      deps.getRandomValues(nonceBytes);
      var nonce = b64url(nonceBytes);
      var opened = false;
      // The longest pause between two attempts while away: a worker that slept (its timers
      // died with it) until the keep-alive alarm woke it shows up here.
      var t0 = deps.now();
      var ref = Math.max(diag.lastTryAt, diag.closeAt);
      if (ref && ref >= diag.openAt && t0 >= ref) diag.maxGap = Math.max(diag.maxGap, t0 - ref);
      diag.lastTryAt = t0;
      saveDiag();
      setState('connecting');
      var sock;
      try {
        sock = new WS('ws://127.0.0.1:' + port + '/local/media/ext');
      } catch (e) {
        noteFail('refused');
        setState('disconnected', String(e && e.message ? e.message : e));
        scheduleRetry();
        return;
      }
      ws = sock;
      connectTimer = deps.setTimeout(function () {
        connectTimer = null;
        if (gen !== generation || opened) return;
        // Neither open nor refused: give up on this socket and try again with backoff.
        generation++;
        ws = null;
        try {
          sock.close();
        } catch (e) { /* ignore */ }
        noteFail('connect-timeout');
        setState('disconnected', unreachable(port));
        scheduleRetry();
      }, CONNECT_MS);
      sock.onopen = function () {
        if (gen !== generation) return;
        opened = true;
        if (connectTimer) deps.clearTimeout(connectTimer);
        connectTimer = null;
        lastRx = deps.now();
        setState('authenticating', null);
        rawSend(sock, { t: 'auth', v: 1, id: token.slice(0, 8), nonce: nonce });
        handshakeTimer = deps.setTimeout(function () {
          if (gen !== generation || phase === 'open') return;
          sock.rzWhy = 'handshake-timeout';
          try {
            sock.close(4000, 'handshake timeout');
          } catch (e) { /* ignore */ }
        }, HANDSHAKE_MS);
      };
      sock.onmessage = function (ev) {
        if (gen !== generation) return;
        lastRx = deps.now();
        var m;
        try {
          m = JSON.parse(String(ev.data));
        } catch (e) {
          return;
        }
        if (!m || typeof m !== 'object') return;
        if (phase === 'open') {
          if (m.t === 'cmd') onCommand(m);
          else if (m.t === 'hello') tellWant(wantVersion(m.wantVersion));
          return;
        }
        if (phase === 'proof' && m.t === 'proof') {
          phase = 'verifying';
          verifyProof(deps.subtle, token, nonce, m.proof).then(function (ok) {
            if (gen !== generation) return;
            if (!ok) {
              phase = 'failed';
              sock.rzWhy = 'bad-proof';
              setState('impostor', '주소 끝 숫자 ' + port + '에서 응답한 프로그램이 맥의 Resurrection임을 증명하지 못했습니다. 연결 정보는 보내지 않았습니다.');
              try {
                sock.close(4000, 'bad proof');
              } catch (e) { /* ignore */ }
              return;
            }
            phase = 'ready';
            rawSend(sock, { t: 'token', token: token });
          });
          return;
        }
        if (phase === 'ready' && m.t === 'ready') {
          phase = 'open';
          onReady(sock, gen);
        }
        // Anything else before the handshake finished is ignored; the host closes on a bad handshake.
      };
      var onEnd = function (ev) {
        if (gen !== generation) return;
        clearTimers();
        ws = null;
        var code = ev && typeof ev.code === 'number' ? ev.code : 0;
        if (phase === 'open') {
          // A connection that was up: remember when and how it ended (told on the next connect).
          var why = sock.rzWhy || 'peer';
          var keep = diag.reloadAt && diag.reloadFrom === deps.version;
          var d = blankDiag();
          d.openAt = diag.openAt;
          d.closeAt = deps.now();
          d.closeCode = code;
          d.closeWhy = why;
          d.defer = diag.defer;
          d.wantAt = diag.wantAt;
          if (keep) {
            d.reloadAt = diag.reloadAt;
            d.reloadFrom = diag.reloadFrom;
            d.reloadKind = diag.reloadKind;
          }
          diag = d;
          saveDiag();
        } else {
          noteFail(
            phase === 'failed' ? 'impostor' :
            code === CLOSE_UNAUTHORIZED || code === CLOSE_REVOKED ? 'unauthorized' :
            code === CLOSE_WANT_VERSION ? 'want' :
            sock.rzWhy === 'handshake-timeout' ? 'handshake-timeout' :
            opened ? 'dropped' : 'refused'
          );
        }
        if (phase === 'failed') {
          scheduleRetry(); // keep the impostor message; the real server may come back
          return;
        }
        if (code === CLOSE_UNAUTHORIZED || code === CLOSE_REVOKED) {
          refusedToken = token;
          setState('unauthorized', code === CLOSE_REVOKED ? '맥 관리 화면에서 이 Chrome의 연결을 해제했습니다. 다시 연결을 요청하세요.' : '맥의 Resurrection이 이 Chrome의 연결 정보를 모릅니다. 다시 연결을 요청하세요.');
          return; // no retry: only a new token (or "다시 시도") helps
        }
        var msg;
        if (code === CLOSE_WANT_VERSION) {
          // The server refuses this version. Retrying (with backoff) is harmless and picks up a
          // restarted server; the worker decides whether a reload helps.
          setState('disconnected', '맥의 Resurrection이 다른 버전의 Chrome 확장 프로그램을 기다립니다. 다시 불러와야 합니다.');
          tellWant(wantVersion(String(ev && ev.reason ? ev.reason : '').replace(/^want=/, '')));
          scheduleRetry();
          return;
        }
        if (code === CLOSE_TOO_BIG) {
          // The host refused a frame as too big: that was the last big caption frame. Drop those
          // lines so the reconnect's replay does not send it again (an endless reconnect loop).
          var big = lastBigTab !== null ? tabs[lastBigTab] : null;
          if (big && big.lines) dropLines(big, utf8Length(JSON.stringify(big.lines)));
          msg = TOO_BIG + ' — 맥의 Resurrection이 받지 않아 자막 없이 다시 연결합니다 (1009)';
        } else if (phase === 'open' && code !== 1006) {
          msg = '연결이 끊겼습니다 (' + code + ')';
        } else if (openedOnce || phase !== 'proof') {
          msg = '맥의 Resurrection과 연결이 끊겼습니다. 다시 연결하는 중입니다.';
        } else {
          msg = unreachable(port);
        }
        lastBigTab = null;
        setState('disconnected', msg);
        scheduleRetry();
      };
      sock.onclose = onEnd;
      sock.onerror = function () {
        /* onclose follows; the reason is not exposed to scripts */
      };
    }

    function unreachable(port) {
      return '맥의 Resurrection에 닿지 않습니다' + (port !== 8787 ? ' (주소 끝 숫자 ' + port + ')' : '') + '. 맥에서 Resurrection이 켜져 있는지 확인하세요.';
    }

    function scheduleRetry() {
      if (retryTimer || !validConfig()) return;
      var jitter = 0.8 + deps.random() * 0.4;
      var wait = Math.min(BACKOFF_MAX, backoff) * jitter;
      backoff = Math.min(BACKOFF_MAX, backoff * 2);
      retryTimer = deps.setTimeout(function () {
        retryTimer = null;
        connect();
      }, wait);
    }

    function onCommand(m) {
      var id = m.id;
      var reply = function (ok, error) {
        wsSend({ t: 'result', id: id, ok: ok, error: error });
      };
      if (typeof m.cmd !== 'string' || !COMMANDS[m.cmd]) return reply(false, 'unknown-command');
      var t = tabs[m.tab];
      if (!t || !t.port) return reply(false, 'no-tab');
      try {
        t.port.postMessage({ type: 'cmd', id: id, cmd: m.cmd, args: m.args && typeof m.args === 'object' ? m.args : {} });
      } catch (e) {
        reply(false, 'tab-unreachable');
      }
    }

    /** A content script connected (chrome.runtime.onConnect). */
    function onPort(port) {
      var sender = port.sender || {};
      var tabId = sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null;
      if (port.name !== 'rz-tab' || tabId === null) return;
      if (!/^https:\/\/([a-z0-9-]+\.)*youtube\.com\//.test(String(sender.url || sender.tab.url || ''))) return;
      var prev = tabs[tabId];
      if (prev && prev.port && prev.port !== port) {
        try { prev.port.disconnect(); } catch (e) { /* ignore */ }
      }
      var entry = (tabs[tabId] = {
        port: port,
        page: false, // a page script answered the bridge ({type:'page'})
        legacy: false, // ... and an unstoppable copy from 0.3.3 or older is still in that page
        since: deps.now(),
        meta: prev ? prev.meta : null,
        tick: prev ? prev.tick : null,
        captions: prev ? prev.captions : null,
        lines: prev ? prev.lines : null,
        captionError: prev ? prev.captionError : null,
        tooBigAt: prev ? prev.tooBigAt : 0,
      });
      port.onMessage.addListener(function (msg) {
        if (!msg || typeof msg !== 'object' || !FROM_PAGE[msg.type]) return;
        if (tabs[tabId] !== entry) return;
        if (msg.type === 'page') {
          entry.page = true;
          entry.legacy = msg.legacy === true;
          changed();
        } else if (msg.type === 'result') {
          wsSend({ t: 'result', id: msg.id, ok: msg.ok === true, error: typeof msg.error === 'string' ? msg.error.slice(0, 120) : undefined });
        } else if (msg.type === 'meta') {
          entry.meta = msg.meta;
          entry.title = msg.meta && msg.meta.title;
          wsSend({ t: 'meta', tab: tabId, meta: msg.meta });
        } else if (msg.type === 'tick') {
          entry.tick = msg.s;
          wsSend({ t: 'tick', tab: tabId, s: msg.s });
        } else if (msg.type === 'captions') {
          entry.captions = msg.c;
          if (msg.lines) {
            entry.lines = msg.lines;
            entry.captionError = null;
          }
          sendCaptions(tabId, entry, !!msg.lines);
        } else if (msg.type === 'gone') {
          entry.meta = entry.tick = entry.captions = entry.lines = null;
          wsSend({ t: 'gone', tab: tabId });
        }
      });
      port.onDisconnect.addListener(function () {
        if (tabs[tabId] !== entry) return;
        delete tabs[tabId];
        wsSend({ t: 'gone', tab: tabId });
      });
      // A reconnecting content script resends everything itself; replay what we still hold.
      if (entry.meta) wsSend({ t: 'meta', tab: tabId, meta: entry.meta });
    }

    function configure(next) {
      var token = typeof next.token === 'string' ? next.token.trim() : '';
      var changed = next.port !== cfg.port || token !== cfg.token || (next.enabled !== false) !== cfg.enabled;
      cfg = { port: next.port, token: token, enabled: next.enabled !== false };
      if (changed && token !== refusedToken) refusedToken = null;
      if (changed && state === 'unauthorized' && token !== refusedToken) setState('unconfigured', null);
      if (changed || !ws) {
        backoff = BACKOFF_MIN;
        connect();
      }
    }

    /** Called by the keep-alive alarm: reconnect if we are idle and should not be. */
    function ensure() {
      if (!validConfig()) return;
      if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
      if (retryTimer) return;
      connect();
    }

    /** The person pressed "다시 시도": forget a refusal and connect now. */
    function retry() {
      refusedToken = null;
      if (state === 'unauthorized') setState('unconfigured', null);
      backoff = BACKOFF_MIN;
      connect();
    }

    // ---------------------------------------------------------------- getting a token

    function stopLink() {
      linkGen++;
      if (linkTimer) deps.clearTimeout(linkTimer);
      linkTimer = null;
    }

    function linkFetch(port, path, body) {
      return deps.fetch('http://127.0.0.1:' + port + path, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      }).then(function (res) {
        return res.json().then(
          function (j) { return { status: res.status, body: j || {} }; },
          function () { return { status: res.status, body: {} }; }
        );
      });
    }

    function adopt(port, token) {
      if (!validPort(port) || !TOKEN_RE.test(token)) return false;
      refusedToken = null;
      if (state === 'unauthorized') setState('unconfigured', null);
      if (deps.save) deps.save({ port: port, token: token, enabled: true });
      configure({ port: port, token: token, enabled: true });
      return true;
    }

    /**
     * Ask the host at `port` for a token. The Mac's Resurrection page then shows the
     * request with the same four digits as `status().link.code`; "허용" there hands it over.
     */
    function requestLink(port) {
      stopLink();
      if (!validPort(port)) {
        setLink({ state: 'error', error: '주소 끝 숫자는 1~65535 사이여야 합니다.' });
        return;
      }
      var gen = linkGen;
      setLink({ state: 'requesting', port: port });
      linkFetch(port, '/local/media/link').then(
        function (r) {
          if (gen !== linkGen) return;
          if (r.status === 200 && typeof r.body.claim === 'string' && typeof r.body.code === 'string') {
            setLink({ state: 'pending', port: port, code: r.body.code, expiresAt: r.body.expiresAt, claim: r.body.claim });
            linkTimer = deps.setTimeout(pollLink, LINK_POLL_MS);
            return;
          }
          var why =
            r.status === 404 ? '맥의 Resurrection은 켜져 있지만 영상 기능(media)이 꺼져 있습니다.' :
            r.status === 429 ? '연결 요청이 너무 많습니다. 1분 뒤에 다시 시도하세요.' :
            r.status === 403 ? '맥의 Resurrection이 이 요청을 거부했습니다 (' + (r.body.error || '403') + ').' :
            '예상하지 못한 응답입니다 (' + r.status + ').';
          setLink({ state: 'error', port: port, error: why });
        },
        function () {
          if (gen !== linkGen) return;
          setLink({ state: 'error', port: port, error: unreachable(port) });
        }
      );
    }

    function pollLink() {
      linkTimer = null;
      var gen = linkGen;
      var l = link;
      if (l.state !== 'pending') return;
      linkFetch(l.port, '/local/media/link/claim', { claim: l.claim }).then(
        function (r) {
          if (gen !== linkGen) return;
          if (r.status === 200 && r.body.state === 'approved' && typeof r.body.token === 'string') {
            setLink(adopt(l.port, r.body.token) ? { state: 'approved', port: l.port } : { state: 'error', port: l.port, error: '맥의 Resurrection이 보낸 연결 정보의 형식이 맞지 않습니다.' });
            return;
          }
          if (r.status === 202) {
            linkTimer = deps.setTimeout(pollLink, LINK_POLL_MS);
            return;
          }
          setLink({ state: 'gone', port: l.port, error: '요청이 거절되었거나 시간이 지났습니다. 다시 요청하세요.' });
        },
        function () {
          if (gen !== linkGen) return;
          // The server may be restarting: keep asking until the request would have expired anyway.
          if (typeof l.expiresAt === 'number' && deps.now() > l.expiresAt) setLink({ state: 'gone', port: l.port, error: '요청 시간이 지났습니다. 다시 요청하세요.' });
          else linkTimer = deps.setTimeout(pollLink, LINK_POLL_MS * 2);
        }
      );
    }

    /** Use a connection code copied from the Mac's Resurrection page. */
    function applyCode(text) {
      var c = parseCode(text);
      if (!c) return { ok: false, error: '연결 코드의 형식이 맞지 않습니다. 맥 화면에서 다시 복사해 붙여 넣으세요.' };
      stopLink();
      setLink({ state: 'idle' });
      adopt(c.port, c.token);
      return { ok: true };
    }

    /** Forget the token (the background also clears storage). */
    function forget() {
      stopLink();
      setLink({ state: 'idle' });
      refusedToken = null;
      cfg = { port: cfg.port, token: '', enabled: cfg.enabled };
      closeSocket();
      setState('unconfigured', null);
    }

    function status() {
      var list = [];
      for (var id in tabs) {
        var t = tabs[id];
        if (t.meta) list.push({ tabId: Number(id), title: t.meta.title || '', playing: !!(t.tick && t.tick.playing), ad: !!(t.tick && t.tick.ad), captions: t.captions ? t.captions.state : null, captionPath: t.captions ? t.captions.path : null, captionError: t.captionError || null, legacy: !!t.legacy });
      }
      // Never the token itself: the options page only needs to know whether there is one.
      var l = { state: link.state, port: link.port || null, code: link.code || null, expiresAt: link.expiresAt || null, error: link.error || null };
      var connected = state === 'connected';
      return {
        state: state,
        error: lastError,
        since: lastChange,
        configured: validConfig(),
        hasToken: TOKEN_RE.test(cfg.token),
        tokenId: TOKEN_RE.test(cfg.token) ? cfg.token.slice(0, 8) : null,
        enabled: cfg.enabled,
        port: cfg.port,
        tabs: list,
        link: l,
        version: deps.version,
        want: connected || state === 'disconnected' ? want : null,
        unreached: unreached,
      };
    }

    /** Tabs with a live bridge: {tabId: {page, legacy, since}} (the worker's sweep skips those that work). */
    function liveTabs() {
      var out = {};
      for (var id in tabs) out[id] = { page: !!tabs[id].page, legacy: !!tabs[id].legacy, since: tabs[id].since };
      return out;
    }

    /** How many YouTube video tabs the worker could not reach; tells the server when it changes. */
    function setUnreached(n) {
      n = Math.max(0, Math.min(MAX_UNREACHED, Math.floor(Number(n) || 0)));
      if (n === unreached) return;
      unreached = n;
      wsSend({ t: 'reach', n: n });
      changed();
    }

    /** Tell the server this extension is out of date and could not reload itself. */
    function sendStale(running, disk) {
      return wsSend({ t: 'stale', version: String(running || '').slice(0, 32), disk: String(disk || '').slice(0, 32) });
    }

    /**
     * The worker started: take over what the previous run saved (call once, before configure).
     * A record that says "connected" means the previous run ended while connected (Chrome
     * stopped the worker, a reload, Chrome quit) without ever seeing the close.
     */
    function restoreDiag(saved) {
      if (restored) return;
      restored = true;
      if (!saved || typeof saved !== 'object' || saved.v !== 1) return;
      var d = blankDiag();
      ['openAt', 'closeAt', 'closeCode', 'tries', 'failAt', 'maxGap', 'lastTryAt', 'wantAt', 'reloadAt'].forEach(function (k) {
        d[k] = num(saved[k]);
      });
      d.closeWhy = str(saved.closeWhy, 24);
      d.fail = str(saved.fail, 24);
      d.reloadFrom = str(saved.reloadFrom, 32);
      d.reloadKind = str(saved.reloadKind, 8);
      var f = saved.defer;
      if (f && typeof f === 'object' && typeof f.why === 'string') d.defer = { why: str(f.why, 24), n: num(f.n), first: num(f.first), last: num(f.last), want: str(f.want, 32) };
      if (d.openAt && d.openAt > d.closeAt) {
        d.closeAt = 0;
        d.closeCode = 0;
        d.closeWhy = 'worker-ended';
      }
      // Diagnostics already gathered by this run (unlikely: restore comes first) stay on top.
      if (diag.tries) {
        d.tries += diag.tries;
        d.fail = diag.fail;
        d.failAt = diag.failAt;
        d.lastTryAt = diag.lastTryAt;
        d.maxGap = Math.max(d.maxGap, diag.maxGap);
      }
      diag = d;
      saveDiag();
    }

    /** The worker did not reload although the server asked for another version (lib/reload.js reason). */
    function noteDefer(why, wanted) {
      var now = deps.now();
      if (diag.defer && diag.defer.why === why) {
        diag.defer.n++;
        diag.defer.last = now;
        if (wanted) diag.defer.want = String(wanted).slice(0, 32);
      } else diag.defer = { why: String(why).slice(0, 24), n: 1, first: now, last: now, want: String(wanted || '').slice(0, 32) };
      saveDiag();
    }

    /** The worker is about to call chrome.runtime.reload(): returns the record to save first. */
    function noteReload(kind) {
      diag.reloadAt = deps.now();
      diag.reloadFrom = String(deps.version || '').slice(0, 32);
      diag.reloadKind = kind === 'manual' ? 'manual' : 'auto';
      return diagCopy();
    }

    return {
      restoreDiag: restoreDiag,
      noteDefer: noteDefer,
      noteReload: noteReload,
      diag: diagCopy,
      configure: configure,
      onPort: onPort,
      ensure: ensure,
      retry: retry,
      requestLink: requestLink,
      applyCode: applyCode,
      forget: forget,
      status: status,
      sendStale: sendStale,
      liveTabs: liveTabs,
      setUnreached: setUnreached,
      close: function () {
        stopLink();
        closeSocket();
      },
      _tabs: tabs,
    };
  }

  /** The Mac's console page on this Mac. Opened from the extension (chrome.tabs.create) it needs no ticket. */
  function consoleUrl(port) {
    return 'http://127.0.0.1:' + (validPort(port) ? port : 8787) + '/console';
  }

  return { create: create, PROTO: PROTO, parseCode: parseCode, verifyProof: verifyProof, consoleUrl: consoleUrl };
});
