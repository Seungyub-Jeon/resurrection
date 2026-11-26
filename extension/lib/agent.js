/*
 * Page agent: observes the YouTube player and executes commands. Runs in the
 * page's MAIN world (page.js wires it up) and, with fake objects, under Node in
 * the tests. It never opens a connection to the local server: it only talks to
 * youtube.com (its own timedtext requests) and hands messages to `env.emit`.
 *
 * Everything touching YouTube's DOM or player internals goes through safe():
 * YouTube changes these without notice, and a throw here must never reach the
 * page. Assumptions about YouTube internals are unverified until tried on the real site.
 *
 * Emits (env.emit):
 *   {type:'meta', meta}                         identity, chapters, capability flags
 *   {type:'tick', s}                            transport state
 *   {type:'captions', c, lines?}                caption state (+ lines when they changed)
 *   {type:'gone'}                               no video in this tab any more
 *
 * stop() takes it out of the page completely: timers, listeners and the observer go, the
 * fetch/XHR wrappers it installed turn into plain pass-throughs (they cannot be unwrapped
 * safely: the page may have wrapped them again since) and nothing is emitted any more. A
 * newer copy injected after an extension update stops the old one this way (page.js).
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.RZAgent = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var CAPTURE_WAIT_MS = 2500; // how long to wait for the player's own timedtext request before the direct fallback
  var POLL_MS = 1000;
  var CHAPTER_RETRY_MS = [1500, 4000, 9000, 18000, 40000];
  var RATE_MIN = 0.25;
  var RATE_MAX = 2;

  function safe(fn, fallback) {
    try {
      var v = fn();
      return v === undefined ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }

  function clamp(n, lo, hi) {
    return Math.min(Math.max(n, lo), hi);
  }

  function round3(n) {
    return Math.round(n * 1000) / 1000;
  }

  function isTimedTextUrl(url) {
    return typeof url === 'string' && /\/api\/timedtext\b/.test(url);
  }

  function parseTimeLabel(s) {
    var m = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/.exec(String(s).replace(/^\s+|\s+$/g, ''));
    if (!m) return null;
    return (m[1] ? parseInt(m[1], 10) * 3600 : 0) + parseInt(m[2], 10) * 60 + parseInt(m[3], 10);
  }

  /** Chapters from a description, using YouTube's own rules: starts at 0:00, at least 3, each >= 10 s. */
  function chaptersFromDescription(text) {
    if (typeof text !== 'string') return [];
    var out = [];
    var lines = text.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var m = /^\s*[\(\[]?((?:\d{1,2}:)?\d{1,2}:\d{2})[\)\]]?\s*[-–—:|.]?\s*(.+?)\s*$/.exec(lines[i]);
      if (!m) continue;
      var t = parseTimeLabel(m[1]);
      if (t === null) continue;
      out.push({ t: t, title: m[2].slice(0, 120) });
    }
    if (out.length < 3 || out[0].t !== 0) return [];
    for (var k = 1; k < out.length; k++) if (out[k].t - out[k - 1].t < 10) return [];
    return out;
  }

  function create(env) {
    var win = env.window;
    var doc = env.document;
    var captions = env.captions;
    var rawFetch = env.fetch || (win && win.fetch ? win.fetch.bind(win) : null);
    var timers = { set: env.setTimeout, clear: env.clearTimeout, setI: env.setInterval, clearI: env.clearInterval };
    var now = env.now || function () { return Date.now(); };

    var started = false;
    var dead = false; // stopped for good: a newer copy took over (page.js)
    var unhook = []; // undo for window listeners and the observer
    var video = null;
    var videoBound = null; // element listeners are attached to
    var unbind = [];
    var pollTimer = null;
    var tickTimer = null;
    var loopTimer = null;
    var cur = null; // current video: {id, startedAt, contentDur, lastPos, chapters, chaptersFrom, chapterTry, ...}
    var lastIdentity = null;
    var lastMetaJson = '';
    var lastTickJson = '';
    var lastCapJson = '';
    var cap = null;
    var earlyUrls = {};
    var ownUrls = {};
    var loop = null;
    var gone = true;
    var epoch = 0; // bumps on every video change; stale async results are dropped

    function emit(m) {
      if (!dead) env.emit(m);
    }

    // ------------------------------------------------------------ locating things

    function isShorts() {
      return /^\/shorts\//.test(safe(function () { return win.location.pathname; }, '') || '');
    }

    function getPlayer() {
      return safe(function () {
        // YouTube keeps the other player in the DOM after in-page navigation: on a Shorts page the Shorts player wins.
        if (isShorts()) return doc.querySelector('#shorts-player') || doc.getElementById('movie_player') || null;
        return doc.getElementById('movie_player') || doc.querySelector('#shorts-player') || null;
      }, null);
    }

    function getVideo(player) {
      return safe(function () {
        if (!player) return null;
        return player.querySelector('video.html5-main-video') || player.querySelector('video');
      }, null);
    }

    function urlVideoId() {
      return safe(function () {
        var u = new URL(win.location.href);
        var v = u.searchParams.get('v');
        if (v) return v;
        var m = /^\/(?:shorts|live|embed)\/([\w-]{6,20})/.exec(u.pathname);
        return m ? m[1] : null;
      }, null);
    }

    function isAd(player) {
      return safe(function () {
        var c = player.classList;
        return !!(c && (c.contains('ad-showing') || c.contains('ad-interrupting')));
      }, false);
    }

    /**
     * YouTube's player keeps its own volume (0-100) and mute flag and writes them back onto the <video>
     * element whenever it re-applies its state (an ad starts or ends, a keyboard volume key, a format
     * switch...). A change made only on the <video> is not adopted and is undone at that moment, so
     * volume and mute go through the player when it offers these methods. (Checked on youtube.com,
     * 2026-11-24: setting video.volume/muted leaves getVolume()/isMuted() unchanged and is reverted.)
     */
    function volumeApi(player) {
      return safe(function () {
        return typeof player.getVolume === 'function' && typeof player.setVolume === 'function' &&
          typeof player.isMuted === 'function' && typeof player.mute === 'function' && typeof player.unMute === 'function';
      }, false);
    }

    /** The player's own volume as 0..1 and mute flag (what its volume bar shows), or null. */
    function playerVolume(player) {
      if (!volumeApi(player)) return null;
      return safe(function () {
        var v = Number(player.getVolume());
        if (!isFinite(v)) return null;
        return { volume: clamp(v / 100, 0, 1), muted: !!player.isMuted() };
      }, null);
    }

    function stripTitle(t) {
      return String(t || '').replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube\s*$/, '');
    }

    function textOf(sel) {
      return safe(function () {
        var el = doc.querySelector(sel);
        return el && el.textContent ? el.textContent.replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '') : '';
      }, '');
    }

    /** Identity of what is loaded now, or null when nothing (or an inconsistent mid-navigation state). */
    function identity(player) {
      var vd = safe(function () {
        return player.getVideoData ? player.getVideoData() : null;
      }, null) || {};
      var urlId = urlVideoId();
      var id = vd.video_id || urlId;
      if (!id) return null;
      // Mid-navigation: the URL already points elsewhere but the player still holds the old video.
      if (urlId && vd.video_id && urlId !== vd.video_id && /^\/watch/.test(safe(function () { return win.location.pathname; }, ''))) return null;
      var title = vd.title || stripTitle(safe(function () { return doc.title; }, ''));
      var channel = vd.author || textOf('#owner #channel-name a') || textOf('ytd-channel-name a');
      return { id: id, title: title, channel: channel, live: !!vd.isLive };
    }

    // ------------------------------------------------------------ captions

    function freshCap(id) {
      return { id: id, state: 'loading', path: null, lang: null, auto: false, translated: false, keys: {}, lines: null, linesDirty: false, waitTimer: null, bodies: {}, bodyWaiters: {} };
    }

    function playerCaptionsOn(player) {
      var v = safe(function () {
        return typeof player.isSubtitlesOn === 'function' ? !!player.isSubtitlesOn() : undefined;
      }, undefined);
      if (v !== undefined) return v;
      return safe(function () {
        var b = doc.querySelector('.ytp-subtitles-button');
        return !!b && b.getAttribute('aria-pressed') === 'true';
      }, false);
    }

    function captionTracks(player) {
      var resp = safe(function () {
        return player.getPlayerResponse ? player.getPlayerResponse() : null;
      }, null);
      if (!resp) return null; // API not available: unknown, not "none"
      var list = safe(function () {
        return resp.captions.playerCaptionsTracklistRenderer.captionTracks;
      }, null);
      return Array.isArray(list) ? list : [];
    }

    function chooseTrack(tracks, player) {
      var wanted = safe(function () {
        var t = player.getOption('captions', 'track');
        return t && t.languageCode ? t.languageCode : null;
      }, null);
      var pageLang = safe(function () {
        return String(doc.documentElement.lang || '').split('-')[0].toLowerCase();
      }, '');
      var best = null;
      var bestScore = -1;
      for (var i = 0; i < tracks.length; i++) {
        var t = tracks[i];
        if (!t || typeof t.baseUrl !== 'string') continue;
        var s = 0;
        if (wanted && t.languageCode === wanted) s += 8;
        if (t.kind !== 'asr') s += 3;
        if (pageLang && String(t.languageCode || '').split('-')[0].toLowerCase() === pageLang) s += 2;
        if (s > bestScore) {
          best = t;
          bestScore = s;
        }
      }
      return best;
    }

    function emitCaptions(player, withLines) {
      if (!cap) return;
      var c = { state: cap.state, path: cap.path, lang: cap.lang, auto: cap.auto, translated: cap.translated, on: player ? playerCaptionsOn(player) : false };
      var json = JSON.stringify(c);
      if (!withLines && json === lastCapJson && !cap.linesDirty) return;
      lastCapJson = json;
      var msg = { type: 'captions', c: c };
      if (cap.linesDirty && cap.lines) msg.lines = cap.lines;
      cap.linesDirty = false;
      emit(msg);
    }

    function applyLines(player, parsed, path, lang, auto, translated) {
      if (!parsed || !parsed.length) return false;
      cap.lines = parsed;
      cap.linesDirty = true;
      cap.state = 'ok';
      cap.path = path;
      cap.lang = lang || cap.lang;
      cap.auto = !!auto;
      cap.translated = !!translated;
      emitCaptions(player, true);
      return true;
    }

    function trackKey(u) {
      return [u.searchParams.get('v'), u.searchParams.get('lang'), u.searchParams.get('kind'), u.searchParams.get('tlang'), u.searchParams.get('name')].join('|');
    }

    /** The player asked for a caption track (hook or Resource Timing). */
    function onTimedTextUrl(url) {
      var u = safe(function () { return new URL(url, win.location.href); }, null);
      if (!u || ownUrls[url]) return;
      var vid = u.searchParams.get('v');
      var player = getPlayer();
      if (!cap || (vid && vid !== cap.id)) {
        if (vid) earlyUrls[vid] = url; // the player is ahead of our polling
        return;
      }
      if (player && isAd(player)) return;
      var key = trackKey(u);
      if (cap.keys[key] === 'ok' || cap.keys[key] === 'pending') return;
      cap.keys[key] = 'pending';
      fetchIntercepted(url, u, key, epoch);
    }

    function onTimedTextBody(url, text) {
      if (!cap || ownUrls[url]) return;
      var u = safe(function () { return new URL(url, win.location.href); }, null);
      if (!u) return;
      var key = trackKey(u);
      cap.bodies[key] = text;
      var w = cap.bodyWaiters[key];
      if (w) {
        delete cap.bodyWaiters[key];
        w(text);
      }
    }

    function waitBody(key, ms) {
      return new Promise(function (resolve) {
        if (cap.bodies[key] !== undefined) return resolve(cap.bodies[key]);
        var t = timers.set(function () {
          delete cap.bodyWaiters[key];
          resolve(null);
        }, ms);
        cap.bodyWaiters[key] = function (text) {
          timers.clear(t);
          resolve(text);
        };
      });
    }

    function fetchText(url) {
      ownUrls[url] = true;
      return rawFetch(url, { credentials: 'include' }).then(function (res) {
        if (!res.ok) return null;
        return res.text();
      }).then(function (t) {
        return t;
      }, function () {
        return null;
      });
    }

    function withFormat(u, fmt) {
      var c = new URL(u.toString());
      c.searchParams.set('fmt', fmt);
      return c.toString();
    }

    function fetchIntercepted(url, u, key, ep) {
      var kind = u.searchParams.get('kind');
      var lang = u.searchParams.get('lang');
      var translated = !!u.searchParams.get('tlang');
      var auto = kind === 'asr';
      var player = getPlayer();
      // (1) re-fetch the player's own request as json3
      fetchText(withFormat(u, 'json3')).then(function (text) {
        if (ep !== epoch || !cap) return null;
        var r = text ? safe(function () { return captions.fromText(text, { asr: auto }); }, null) : null;
        if (r && r.lines.length) {
          cap.keys[key] = 'ok';
          applyLines(getPlayer(), r.lines, 'intercept', lang, auto, translated);
          return true;
        }
        // (2) fall back to the body the player itself received
        return waitBody(key, 4000).then(function (body) {
          if (ep !== epoch || !cap) return null;
          var r2 = body ? safe(function () { return captions.fromText(body, { asr: auto }); }, null) : null;
          if (r2 && r2.lines.length) {
            cap.keys[key] = 'ok';
            applyLines(getPlayer(), r2.lines, 'intercept-body', lang, auto, translated);
            return true;
          }
          cap.keys[key] = 'failed';
          if (cap.state !== 'ok') {
            cap.state = 'failed';
            emitCaptions(player || getPlayer(), false);
          }
          return false;
        });
      });
    }

    /** No intercept arrived in time: try the track list's own URL, then give up visibly. */
    function directFallback(ep) {
      if (ep !== epoch || !cap || cap.state === 'ok') return;
      var player = getPlayer();
      if (!player) return;
      var tracks = captionTracks(player);
      if (tracks === null) {
        cap.state = 'failed';
        emitCaptions(player, false);
        return;
      }
      if (!tracks.length) {
        cap.state = 'none';
        emitCaptions(player, false);
        return;
      }
      var t = chooseTrack(tracks, player);
      if (!t) {
        cap.state = 'none';
        emitCaptions(player, false);
        return;
      }
      var u = safe(function () { return new URL(t.baseUrl, win.location.href); }, null);
      if (!u) return;
      fetchText(withFormat(u, 'json3')).then(function (text) {
        if (ep !== epoch || !cap || cap.state === 'ok') return;
        var auto = t.kind === 'asr';
        var r = text ? safe(function () { return captions.fromText(text, { asr: auto }); }, null) : null;
        if (r && r.lines.length) {
          cap.keys[trackKey(u)] = 'ok';
          applyLines(getPlayer(), r.lines, 'direct', t.languageCode, auto, false);
          return;
        }
        // Tracks exist but their URL is gated (pot token) or empty: the player has to ask for them itself.
        cap.state = playerCaptionsOn(getPlayer()) ? 'failed' : 'off';
        cap.lang = t.languageCode || null;
        cap.auto = auto;
        emitCaptions(getPlayer(), false);
      });
    }

    function scanResourceTiming(id) {
      safe(function () {
        var list = win.performance.getEntriesByType('resource');
        for (var i = list.length - 1; i >= 0; i--) {
          var n = list[i].name;
          if (isTimedTextUrl(n) && n.indexOf('v=' + id) >= 0) {
            onTimedTextUrl(n);
            return;
          }
        }
      }, null);
    }

    // ------------------------------------------------------------ chapters

    function chaptersFromDom() {
      return safe(function () {
        var items = doc.querySelectorAll('ytd-macro-markers-list-item-renderer');
        var out = [];
        for (var i = 0; i < items.length; i++) {
          var it = items[i];
          var title = it.querySelector('#details h4, h4');
          var time = it.querySelector('#time');
          if (!title || !time) continue;
          var t = parseTimeLabel(time.textContent);
          if (t === null) continue;
          out.push({ t: t, title: title.textContent.replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '').slice(0, 120) });
        }
        return out;
      }, []);
    }

    function findChapters(player) {
      var dom = chaptersFromDom();
      if (dom.length >= 2) return { list: dom, from: 'dom' };
      var desc = safe(function () {
        return player.getPlayerResponse().videoDetails.shortDescription;
      }, '');
      var d = chaptersFromDescription(desc);
      if (d.length) return { list: d, from: 'description' };
      return { list: [], from: null };
    }

    function maybeChapters(player) {
      if (!cur || cur.chaptersFrom || cur.chapterTry >= CHAPTER_RETRY_MS.length) return;
      if (now() - cur.startedAt < CHAPTER_RETRY_MS[cur.chapterTry]) return;
      cur.chapterTry++;
      var r = findChapters(player);
      if (r.list.length) {
        cur.chapters = r.list;
        cur.chaptersFrom = r.from;
      }
    }

    // ------------------------------------------------------------ state sampling

    function capabilities(player) {
      var tracks = cap ? captionTracks(player) : null;
      return {
        seek: true,
        rate: true,
        volume: true,
        captions: tracks === null ? true : tracks.length > 0 || playerCaptionsOn(player),
        chapters: !!(cur && cur.chapters.length),
        next: isShorts() || safe(function () { return typeof player.nextVideo === 'function' || !!doc.querySelector('.ytp-next-button'); }, false),
        prev: isShorts() || safe(function () { return typeof player.previousVideo === 'function' || !!doc.querySelector('.ytp-prev-button'); }, false),
        loop: true,
      };
    }

    function buildMeta(player) {
      var dur = cur.contentDur;
      return {
        videoId: cur.id,
        url: safe(function () { return win.location.href; }, ''),
        title: cur.title,
        channel: cur.channel,
        duration: dur,
        live: cur.live,
        chapters: cur.chapters,
        chaptersFrom: cur.chaptersFrom,
        can: capabilities(player),
      };
    }

    /** Refresh what we know about the content itself (never from an ad). */
    function refreshContent(player) {
      if (isAd(player) || !video) return;
      var d = video.duration;
      if (isFinite(d) && d > 0) cur.contentDur = round3(d);
      else if (d === Infinity) cur.live = true;
      cur.lastPos = video.currentTime;
    }

    function sample(player) {
      var ad = isAd(player);
      var v = video;
      refreshContent(player);
      // The player's volume, not the element's: YouTube scales the element by loudness normalisation.
      var pv = playerVolume(player);
      var s = {
        pos: round3(cur.lastPos || 0),
        playing: !!v && !v.paused && !v.ended,
        rate: v ? v.playbackRate : 1,
        volume: pv ? round3(pv.volume) : v ? v.volume : 1,
        muted: pv ? pv.muted : v ? !!v.muted : false,
        ad: ad,
        ended: !!v && !!v.ended && !ad,
        loop: !!loop,
      };
      return s;
    }

    function emitTick(force) {
      var player = getPlayer();
      if (!player || !cur || !video) return;
      var s = sample(player);
      var json = JSON.stringify(s);
      // while playing the position moves every second, so a tick is always news
      if (!force && json === lastTickJson && !s.playing) return;
      lastTickJson = json;
      emit({ type: 'tick', s: s });
    }

    function scheduleTick(ms) {
      if (tickTimer) return;
      tickTimer = timers.set(function () {
        tickTimer = null;
        emitTick(true);
      }, ms);
    }

    // ------------------------------------------------------------ video lifecycle

    function bindVideo(v) {
      unbindVideo();
      videoBound = v;
      var evs = ['play', 'pause', 'seeked', 'ratechange', 'volumechange', 'ended', 'playing', 'loadedmetadata', 'durationchange'];
      for (var i = 0; i < evs.length; i++) {
        (function (name) {
          var fn = function () {
            scheduleTick(name === 'volumechange' ? 150 : 40);
          };
          v.addEventListener(name, fn);
          unbind.push(function () { v.removeEventListener(name, fn); });
        })(evs[i]);
      }
    }

    function unbindVideo() {
      for (var i = 0; i < unbind.length; i++) safe(unbind[i], null);
      unbind = [];
      videoBound = null;
    }

    function dropVideo() {
      if (cap && cap.waitTimer) timers.clear(cap.waitTimer);
      cap = null;
      cur = null;
      lastIdentity = null;
      lastMetaJson = lastTickJson = lastCapJson = '';
      setLoop(null);
      epoch++;
      if (!gone) {
        gone = true;
        emit({ type: 'gone' });
      }
    }

    function startVideo(player, id) {
      epoch++;
      var ep = epoch;
      gone = false;
      if (cap && cap.waitTimer) timers.clear(cap.waitTimer);
      setLoop(null);
      cur = { id: id.id, title: id.title, channel: id.channel, live: id.live, startedAt: now(), contentDur: null, lastPos: 0, chapters: [], chaptersFrom: null, chapterTry: 0 };
      cap = freshCap(id.id);
      lastMetaJson = lastTickJson = lastCapJson = '';
      // The player may already have asked for captions (before we noticed the navigation).
      if (earlyUrls[id.id]) {
        var early = earlyUrls[id.id];
        delete earlyUrls[id.id];
        onTimedTextUrl(early);
      } else scanResourceTiming(id.id);
      emitCaptions(player, false);
      cap.waitTimer = timers.set(function () {
        if (cap) cap.waitTimer = null;
        directFallback(ep);
      }, CAPTURE_WAIT_MS);
    }

    function poll() {
      if (dead) return;
      var player = getPlayer();
      if (!player) {
        if (cur) dropVideo();
        return;
      }
      var v = getVideo(player);
      if (!v) {
        if (cur) dropVideo();
        return;
      }
      video = v;
      if (videoBound !== v) bindVideo(v);
      var ad = isAd(player);
      var id = ad && lastIdentity ? lastIdentity : identity(player);
      if (!id) return; // mid-navigation or not a video page: keep what we have until it settles
      if (!ad) lastIdentity = id;
      if (!cur || cur.id !== id.id) startVideo(player, id);
      else if (!ad) {
        cur.title = id.title || cur.title;
        cur.channel = id.channel || cur.channel;
        cur.live = cur.live || id.live;
      }
      if (!ad) maybeChapters(player);
      refreshContent(player);
      var meta = buildMeta(player);
      var mj = JSON.stringify(meta);
      if (mj !== lastMetaJson) {
        lastMetaJson = mj;
        emit({ type: 'meta', meta: meta });
      }
      emitCaptions(player, false);
      emitTick(false);
    }

    // ------------------------------------------------------------ loop

    function setLoop(l) {
      loop = l;
      if (loopTimer) {
        timers.clearI(loopTimer);
        loopTimer = null;
      }
      if (l) loopTimer = timers.setI(loopStep, 60);
    }

    function loopStep() {
      var player = getPlayer();
      if (!loop || !video || !player || isAd(player)) return;
      var t = video.currentTime;
      if (t >= loop.b - 0.02 && t < loop.b + 1.2) video.currentTime = loop.a;
      else if (t < loop.a - 1.5 || t >= loop.b + 1.2) {
        // the user moved away on the Mac: the loop is over
        setLoop(null);
        scheduleTick(20);
      }
    }

    // ------------------------------------------------------------ commands

    function click(sel) {
      return safe(function () {
        var el = doc.querySelector(sel);
        if (!el) return false;
        el.click();
        return true;
      }, false);
    }

    var SHORTS_NAV = {
      down: ['#navigation-button-down button', '#navigation-button-down', 'button[aria-label="Next video"]', 'button[aria-label="다음 동영상"]'],
      up: ['#navigation-button-up button', '#navigation-button-up', 'button[aria-label="Previous video"]', 'button[aria-label="이전 동영상"]'],
    };

    /**
     * Shorts feed: next = down, previous = up. Click the page's own arrow button; when none is found, send the
     * arrow key the feed listens for. A disabled button (the first Short has no "up") counts as handled.
     */
    function shortsNav(dir) {
      var sels = dir > 0 ? SHORTS_NAV.down : SHORTS_NAV.up;
      for (var i = 0; i < sels.length; i++) {
        var hit = safe(function () {
          var el = doc.querySelector(sels[i]);
          if (!el) return false;
          if (!el.disabled) el.click();
          return true;
        }, false);
        if (hit) return true;
      }
      return safe(function () {
        var KE = win.KeyboardEvent;
        if (typeof KE !== 'function') return false;
        var key = dir > 0 ? 'ArrowDown' : 'ArrowUp';
        var code = dir > 0 ? 40 : 38;
        var target = doc.querySelector('ytd-shorts') || doc.body || doc;
        target.dispatchEvent(new KE('keydown', { key: key, code: key, keyCode: code, which: code, bubbles: true, cancelable: true }));
        return true;
      }, false);
    }

    function seekTo(to) {
      var d = video.duration;
      var hi = isFinite(d) && d > 0 ? Math.max(0, d - 0.25) : safe(function () {
        var r = video.seekable;
        return r && r.length ? r.end(r.length - 1) : Infinity;
      }, Infinity);
      video.currentTime = clamp(to, 0, hi);
    }

    /**
     * Volume through YouTube's player (0..1 → 0..100). Raising it above zero also lifts the player's mute,
     * as the slider always has. True when the player took it; false means "use the <video>" (no API, a
     * throw, or the player did not end up where asked). One check, no repeated forcing.
     */
    function setPlayerVolume(player, vol) {
      if (!volumeApi(player)) return false;
      var want = Math.round(vol * 100);
      var took = safe(function () {
        if (want > 0 && player.isMuted()) player.unMute();
        player.setVolume(want);
        return Math.abs(Number(player.getVolume()) - want) <= 1 && (want === 0 || !player.isMuted());
      }, false);
      // The player applies its volume to the element itself; only an element left muted is put right.
      if (took && want > 0) safe(function () { if (video.muted) video.muted = false; }, null);
      return took;
    }

    function setPlayerMuted(player, on) {
      if (!volumeApi(player)) return false;
      var took = safe(function () {
        if (on) player.mute();
        else player.unMute();
        return !!player.isMuted() === on;
      }, false);
      if (took) safe(function () { if (!!video.muted !== on) video.muted = on; }, null);
      return took;
    }

    /**
     * YouTube's own controls (the mute button, M, the slider) also save the volume and mute flag under
     * 'yt-player-volume' in localStorage and sessionStorage, and every player it creates afterwards starts
     * from that record: the separate Shorts player on the way to /shorts/, a reload, a new tab. The player
     * API does not save it, so after the tablet unmuted, the next player came up muted again from an old
     * record. After a volume or mute command the player took, the record is written the way YouTube writes
     * it. Only then, never on a timer: a mute the user makes on the Mac is YouTube's own write and stays.
     * A record in a shape we do not recognise is left alone. (Checked on youtube.com, 2026-11-26.)
     */
    var VOLUME_KEY = 'yt-player-volume';
    var VOLUME_KEEP_MS = 30 * 24 * 3600 * 1000; // the expiry YouTube itself sets on the localStorage copy

    function volumeRecordOk(text) {
      if (text === null || text === undefined) return true; // nothing saved yet
      return safe(function () {
        var rec = JSON.parse(text);
        var d = JSON.parse(rec.data);
        return typeof d.volume === 'number' && typeof d.muted === 'boolean';
      }, false);
    }

    function rememberVolume(player) {
      var pv = playerVolume(player);
      if (!pv) return;
      var data = JSON.stringify({ volume: Math.round(pv.volume * 100), muted: pv.muted });
      var t = now();
      var stores = [
        [safe(function () { return win.localStorage; }, null), { data: data, expiration: t + VOLUME_KEEP_MS, creation: t }],
        [safe(function () { return win.sessionStorage; }, null), { data: data, creation: t }],
      ];
      for (var i = 0; i < stores.length; i++) {
        (function (store, rec) {
          safe(function () {
            if (!store || !volumeRecordOk(store.getItem(VOLUME_KEY))) return;
            store.setItem(VOLUME_KEY, JSON.stringify(rec));
          }, null);
        })(stores[i][0], stores[i][1]);
      }
    }

    function handle(cmd, args) {
      args = args || {};
      if (dead) return Promise.resolve({ ok: false, error: 'stopped' });
      var player = getPlayer();
      if (!player || !video || !cur) return Promise.resolve({ ok: false, error: 'no-video' });
      var ad = isAd(player);
      if (ad && (cmd === 'seek' || cmd === 'loop' || cmd === 'next' || cmd === 'prev')) return Promise.resolve({ ok: false, error: 'ad' });
      var ok = true;
      var error;
      try {
        switch (cmd) {
          case 'play': {
            var p = video.play();
            if (p && p.catch) p.catch(function () {});
            break;
          }
          case 'pause':
            video.pause();
            break;
          case 'seek':
            if (!isFinite(Number(args.to))) throw new Error('bad-args');
            seekTo(Number(args.to));
            break;
          case 'rate':
            if (!isFinite(Number(args.value))) throw new Error('bad-args');
            video.playbackRate = clamp(Number(args.value), RATE_MIN, RATE_MAX);
            break;
          case 'volume': {
            var vol = clamp(Number(args.value), 0, 1);
            if (!isFinite(vol)) throw new Error('bad-args');
            if (setPlayerVolume(player, vol)) rememberVolume(player);
            else {
              video.volume = vol;
              if (vol > 0) video.muted = false;
            }
            break;
          }
          case 'mute':
            if (setPlayerMuted(player, !!args.on)) rememberVolume(player);
            else video.muted = !!args.on;
            break;
          case 'captions': {
            var now_on = playerCaptionsOn(player);
            var want = typeof args.on === 'boolean' ? args.on : !now_on;
            if (want !== now_on) {
              var done = safe(function () {
                if (typeof player.toggleSubtitles === 'function') {
                  player.toggleSubtitles();
                  return true;
                }
                return false;
              }, false);
              if (!done && !click('.ytp-subtitles-button')) {
                ok = false;
                error = 'unsupported';
              }
            }
            break;
          }
          case 'loop':
            if (args.clear) setLoop(null);
            else if (isFinite(Number(args.a)) && isFinite(Number(args.b)) && Number(args.b) > Number(args.a)) setLoop({ a: Number(args.a), b: Number(args.b) });
            else throw new Error('bad-args');
            break;
          case 'next': {
            var okn = isShorts() ? shortsNav(1) : click('.ytp-next-button') || safe(function () {
              if (typeof player.nextVideo === 'function') {
                player.nextVideo();
                return true;
              }
              return false;
            }, false);
            if (!okn) {
              ok = false;
              error = 'unsupported';
            }
            break;
          }
          case 'prev': {
            var okp = isShorts() ? shortsNav(-1) : click('.ytp-prev-button') || safe(function () {
              if (typeof player.previousVideo === 'function') {
                player.previousVideo();
                return true;
              }
              return false;
            }, false);
            if (!okp) {
              ok = false;
              error = 'unsupported';
            }
            break;
          }
          default:
            ok = false;
            error = 'unknown-command';
        }
      } catch (e) {
        ok = false;
        error = e && e.message ? String(e.message).slice(0, 80) : 'failed';
      }
      scheduleTick(30);
      return Promise.resolve(ok ? { ok: true } : { ok: false, error: error });
    }

    // ------------------------------------------------------------ hooks

    function installHooks() {
      // fetch
      safe(function () {
        // Wrapped again even when an older copy's wrapper is there (its owner may be stopped).
        var orig = win.fetch;
        if (typeof orig !== 'function') return;
        var wrapped = function (input) {
          var p = orig.apply(this, arguments);
          if (dead) return p;
          try {
            var url = typeof input === 'string' ? input : input && input.url;
            if (isTimedTextUrl(url) && !ownUrls[url]) {
              onTimedTextUrl(url);
              p.then(function (res) {
                try {
                  res.clone().text().then(function (t) { onTimedTextBody(url, t); }, function () {});
                } catch (e) { /* body unavailable */ }
              }, function () {});
            }
          } catch (e) { /* never break the page */ }
          return p;
        };
        wrapped.__rz = true;
        win.fetch = wrapped;
      }, null);
      // XMLHttpRequest
      safe(function () {
        var proto = win.XMLHttpRequest && win.XMLHttpRequest.prototype;
        if (!proto || typeof proto.open !== 'function') return;
        var origOpen = proto.open;
        var open = function (method, url) {
          if (dead) return origOpen.apply(this, arguments);
          try {
            if (isTimedTextUrl(String(url)) && !ownUrls[String(url)]) {
              var u = String(url);
              onTimedTextUrl(u);
              this.addEventListener('load', function () {
                try {
                  if (typeof this.responseText === 'string') onTimedTextBody(u, this.responseText);
                } catch (e) { /* ignore */ }
              });
            }
          } catch (e) { /* never break the page */ }
          return origOpen.apply(this, arguments);
        };
        open.__rz = true;
        proto.open = open;
      }, null);
      // Resource Timing: sees requests that went out before our hook or that we missed
      safe(function () {
        var PO = win.PerformanceObserver;
        if (!PO) return;
        var po = new PO(function (list) {
          if (dead) return;
          var es = list.getEntries();
          for (var i = 0; i < es.length; i++) if (isTimedTextUrl(es[i].name)) onTimedTextUrl(es[i].name);
        });
        po.observe({ type: 'resource', buffered: true });
        unhook.push(function () { po.disconnect(); });
      }, null);
      // SPA navigation
      var onNav = function () {
        timers.set(poll, 50);
        timers.set(poll, 600);
      };
      var names = ['yt-navigate-start', 'yt-navigate-finish', 'yt-page-data-updated', 'popstate'];
      for (var i = 0; i < names.length; i++) {
        (function (name) {
          safe(function () {
            win.addEventListener(name, onNav);
            unhook.push(function () { win.removeEventListener(name, onNav); });
          }, null);
        })(names[i]);
      }
    }

    /** The relay lost its memory (service worker restarted): say everything again. */
    function resync() {
      if (dead) return;
      lastMetaJson = lastTickJson = lastCapJson = '';
      if (cap && cap.lines) cap.linesDirty = true;
      poll();
      if (cap) emitCaptions(getPlayer(), true);
    }

    function start() {
      if (started || dead) return;
      started = true;
      installHooks();
      pollTimer = timers.setI(poll, POLL_MS);
      poll();
    }

    /** Leave the page for good (a newer copy takes over): see the header. */
    function stop() {
      if (dead) return;
      dead = true;
      started = false;
      if (pollTimer) timers.clearI(pollTimer);
      if (tickTimer) timers.clear(tickTimer);
      if (cap && cap.waitTimer) timers.clear(cap.waitTimer);
      pollTimer = tickTimer = null;
      setLoop(null);
      unbindVideo();
      for (var i = 0; i < unhook.length; i++) safe(unhook[i], null);
      unhook = [];
      cap = null;
      cur = null;
      video = null;
    }

    return {
      start: start,
      stop: stop,
      stopped: function () {
        return dead;
      },
      poll: poll,
      handle: handle,
      resync: resync,
      onTimedTextUrl: onTimedTextUrl,
      onTimedTextBody: onTimedTextBody,
      state: function () {
        return { cur: cur, cap: cap && { state: cap.state, path: cap.path, lang: cap.lang, auto: cap.auto, lines: cap.lines && cap.lines.length }, loop: loop };
      },
    };
  }

  return { create: create, chaptersFromDescription: chaptersFromDescription, isTimedTextUrl: isTimedTextUrl, parseTimeLabel: parseTimeLabel };
});
