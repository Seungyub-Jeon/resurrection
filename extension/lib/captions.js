/*
 * Caption parsing and normalisation (shared by the page script and the host tests).
 *
 * Plain ES2017 script, no dependencies. In the browser it defines `RZCaptions`
 * on the global object; under Node (extension/package.json says commonjs) it is
 * `module.exports`. The host test-suite loads this very file.
 *
 *   parse(text)                      -> {format, events} | null     json3, srv3/timedtext XML, transcript XML
 *   normalise(events, {asr})         -> [[startSec, endSec, text]]  sentence-like lines
 *   fromText(text, {asr})            -> {format, asr, lines} | null
 *
 * "events" are the neutral shape {s, d, segs:[{t, o}], app} in milliseconds.
 *
 * Why normalise: auto-generated YouTube captions are word-level and "roll":
 * the same words appear in several consecutive events (growing fragments,
 * two-row windows). Showing them raw makes "loop the last sentence" and
 * tap-to-seek meaningless, so we merge duplicates into one word stream and
 * cut it into lines on pauses, sentence punctuation, speaker changes and
 * length limits.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.RZCaptions = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DEFAULTS = {
    pauseMs: 800, // a silence this long ends a line
    maxChars: 84, // display width budget (CJK counts double)
    maxLineMs: 9000, // a line never spans more than this (once it has a few words)
    minWordsForPunctBreak: 3,
    maxLines: 20000,
  };

  // ------------------------------------------------------------------ entities / text helpers

  var NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

  function decodeEntities(s) {
    return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, function (m, e) {
      if (e.charAt(0) === '#') {
        var code = e.charAt(1) === 'x' || e.charAt(1) === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        if (!isFinite(code) || code <= 0 || code > 0x10ffff) return '';
        try {
          return String.fromCodePoint(code);
        } catch (err) {
          return '';
        }
      }
      var v = NAMED[e.toLowerCase()];
      return v === undefined ? m : v;
    });
  }

  function cleanText(s) {
    return String(s)
      .replace(/<[^>]*>/g, '')
      .replace(/[​‎‏﻿]/g, '')
      .replace(/ /g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^\s+|\s+$/g, '');
  }

  function isWide(code) {
    return (code >= 0x1100 && code <= 0x11ff) || (code >= 0x2e80 && code <= 0xd7af) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff00 && code <= 0xffef);
  }

  /** Display width: Hangul / CJK / full-width characters count twice. */
  function width(s) {
    var w = 0;
    for (var i = 0; i < s.length; i++) w += isWide(s.charCodeAt(i)) ? 2 : 1;
    return w;
  }

  function wordKey(s) {
    return s.toLowerCase().replace(/[\s.,!?;:'"()\[\]…。？！、-]+/g, '');
  }

  // ------------------------------------------------------------------ parsing

  function num(v) {
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  /** json3: {events:[{tStartMs, dDurationMs, segs:[{utf8, tOffsetMs}], aAppend}]}. */
  function parseJson3(input) {
    var obj = input;
    if (typeof input === 'string') {
      try {
        obj = JSON.parse(input);
      } catch (e) {
        return null;
      }
    }
    if (!obj || !Array.isArray(obj.events)) return null;
    var events = [];
    for (var i = 0; i < obj.events.length; i++) {
      var ev = obj.events[i];
      if (!ev || !Array.isArray(ev.segs)) continue;
      var s = num(ev.tStartMs);
      if (s === null) continue;
      var segs = [];
      for (var j = 0; j < ev.segs.length; j++) {
        var sg = ev.segs[j];
        if (!sg || typeof sg.utf8 !== 'string') continue;
        segs.push({ t: sg.utf8, o: sg.tOffsetMs === undefined ? null : num(sg.tOffsetMs) });
      }
      events.push({ s: s, d: num(ev.dDurationMs), segs: segs, app: ev.aAppend === 1 });
    }
    return { format: 'json3', events: events };
  }

  function attr(attrs, name) {
    var m = new RegExp('(?:^|\\s)' + name + '="([^"]*)"').exec(attrs);
    return m ? m[1] : null;
  }

  /** srv3 / timedtext XML: <p t d><s t>word</s></p>, or the older <text start dur>. */
  function parseXml(text) {
    var events = [];
    var m;
    var re = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
    while ((m = re.exec(text))) {
      var s = num(attr(m[1], 't'));
      if (s === null) continue;
      var segs = [];
      var inner = m[2];
      var sre = /<s\b([^>]*)>([\s\S]*?)<\/s>/g;
      var sm;
      var last = 0;
      var any = false;
      while ((sm = sre.exec(inner))) {
        any = true;
        var pre = inner.slice(last, sm.index).replace(/<[^>]*>/g, '');
        if (pre.trim()) segs.push({ t: decodeEntities(pre), o: null });
        var off = attr(sm[1], 't');
        segs.push({ t: decodeEntities(sm[2].replace(/<[^>]*>/g, '')), o: off === null ? 0 : num(off) });
        last = sre.lastIndex;
      }
      if (!any) {
        segs.push({ t: decodeEntities(inner.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '')), o: null });
      } else {
        var tail = inner.slice(last).replace(/<[^>]*>/g, '');
        if (tail.trim()) segs.push({ t: decodeEntities(tail), o: null });
      }
      events.push({ s: s, d: num(attr(m[1], 'd')), segs: segs, app: false });
    }
    if (events.length) return { format: 'srv3', events: events };
    var tre = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
    while ((m = tre.exec(text))) {
      var st = num(attr(m[1], 'start'));
      if (st === null) continue;
      var du = num(attr(m[1], 'dur'));
      events.push({ s: Math.round(st * 1000), d: du === null ? null : Math.round(du * 1000), segs: [{ t: decodeEntities(m[2].replace(/<[^>]*>/g, '')), o: null }], app: false });
    }
    return events.length ? { format: 'transcript', events: events } : null;
  }

  function parse(text) {
    if (typeof text !== 'string') return text && Array.isArray(text.events) ? parseJson3(text) : null;
    var head = text.replace(/^﻿/, '').replace(/^\s+/, '');
    if (!head) return null;
    if (head.charAt(0) === '{') return parseJson3(head);
    if (head.charAt(0) === '<') return parseXml(head);
    return null;
  }

  // ------------------------------------------------------------------ normalising

  function detectAsr(events) {
    for (var i = 0; i < events.length; i++) {
      if (events[i].app) return true;
      var segs = events[i].segs;
      for (var j = 0; j < segs.length; j++) if (segs[j].o !== null && segs[j].o !== 0) return true;
    }
    return false;
  }

  function round2(ms) {
    return Math.round(ms / 10) / 100;
  }

  function eventText(ev) {
    var t = '';
    for (var i = 0; i < ev.segs.length; i++) t += ev.segs[i].t;
    return cleanText(t.replace(/\r?\n/g, ' '));
  }

  /** Manual (human-made) captions: one line per cue, duplicates and growth folded. */
  function normaliseManual(events, o) {
    var out = [];
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      var text = eventText(ev);
      if (!text) continue;
      var start = ev.s;
      var end = ev.d !== null && ev.d > 0 ? ev.s + ev.d : null;
      var prev = out.length ? out[out.length - 1] : null;
      if (prev) {
        var overlapping = prev.e === null || start < prev.e + 50;
        if (text === prev.t && start - prev.s < 400) continue; // exact duplicate
        if (overlapping && text.indexOf(prev.t) === 0 && start - prev.s < 2500) {
          // the cue grew in place: keep the first start, take the longer text
          prev.t = text;
          if (end !== null) prev.e = Math.max(prev.e === null ? 0 : prev.e, end);
          continue;
        }
        if (prev.e === null || prev.e > start) prev.e = Math.max(prev.s + 300, start);
      }
      out.push({ s: start, e: end, t: text });
    }
    var lines = [];
    for (var k = 0; k < out.length && lines.length < o.maxLines; k++) {
      var l = out[k];
      var e = l.e;
      if (e === null) e = k + 1 < out.length ? out[k + 1].s : l.s + 2500;
      if (e <= l.s) e = l.s + 500;
      lines.push([round2(l.s), round2(e), l.t]);
    }
    return lines;
  }

  function splitWords(seg, evStart) {
    var parts = seg.t.replace(/\r?\n/g, ' ').split(/\s+/);
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var p = cleanText(parts[i]);
      if (p) out.push({ t: p, s: evStart + (seg.o === null ? 0 : seg.o), k: wordKey(p) });
    }
    return out;
  }

  function sameWord(a, b) {
    if (a.k !== b.k) return false;
    return Math.abs(a.s - b.s) <= 500;
  }

  /** Merge one event's words into the running stream, dropping what is already there. */
  function mergeWords(acc, add) {
    if (!add.length) return;
    if (!acc.length) {
      for (var z = 0; z < add.length; z++) acc.push(add[z]);
      return;
    }
    var maxK = Math.min(add.length, acc.length, 120);
    var k;
    // (1) tail of the stream == head of the new fragment (growing / scrolling window)
    for (k = maxK; k >= 1; k--) {
      var ok = true;
      for (var i = 0; i < k; i++) {
        if (!sameWord(acc[acc.length - k + i], add[i])) {
          ok = false;
          break;
        }
      }
      if (ok) {
        for (var j = k; j < add.length; j++) acc.push(add[j]);
        return;
      }
    }
    // (2) the whole fragment already sits inside the recent stream (repeat)
    var from = Math.max(0, acc.length - 160);
    for (var p = acc.length - add.length; p >= from; p--) {
      var inside = true;
      for (var q = 0; q < add.length; q++) {
        if (!sameWord(acc[p + q], add[q])) {
          inside = false;
          break;
        }
      }
      if (inside) return;
    }
    for (var n = 0; n < add.length; n++) acc.push(add[n]);
  }

  function wordDur(w) {
    var d = 220 + 70 * width(w.t) / 2;
    return d < 280 ? 280 : d > 1100 ? 1100 : d;
  }

  var TERMINAL = /[.!?…。？！]["')\]”’]*$/;

  /** Auto-generated captions: word stream, merged, cut into lines. */
  function normaliseAsr(events, o) {
    var acc = [];
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      var add = [];
      for (var j = 0; j < ev.segs.length; j++) {
        var ws = splitWords(ev.segs[j], ev.s);
        for (var w = 0; w < ws.length; w++) add.push(ws[w]);
      }
      mergeWords(acc, add);
    }
    // stable sort by start (events can arrive slightly out of order)
    var idx = [];
    for (var a = 0; a < acc.length; a++) idx.push(a);
    idx.sort(function (x, y) {
      return acc[x].s - acc[y].s || x - y;
    });
    var words = [];
    for (var b = 0; b < idx.length; b++) words.push(acc[idx[b]]);

    var lines = [];
    var cur = null;
    function flush() {
      if (!cur || !cur.words.length) {
        cur = null;
        return;
      }
      var lastW = cur.words[cur.words.length - 1];
      lines.push({ s: cur.words[0].s, e: lastW.s + wordDur(lastW), t: cur.words.map(function (x) { return x.t; }).join(' '), n: cur.words.length });
      cur = null;
    }
    for (var c = 0; c < words.length; c++) {
      var wd = words[c];
      if (cur) {
        var last = cur.words[cur.words.length - 1];
        var gap = wd.s - (last.s + wordDur(last));
        var brk = false;
        if (gap >= o.pauseMs) brk = true;
        else if (wd.t.indexOf('>>') === 0) brk = true;
        else if (cur.words.length >= o.minWordsForPunctBreak && TERMINAL.test(last.t)) brk = true;
        else if (cur.width + 1 + width(wd.t) > o.maxChars) brk = true;
        else if (cur.words.length >= 4 && wd.s - cur.words[0].s >= o.maxLineMs) brk = true;
        if (brk) flush();
      }
      if (!cur) cur = { words: [], width: 0 };
      cur.width += (cur.words.length ? 1 : 0) + width(wd.t);
      cur.words.push(wd);
    }
    flush();

    // fold fragments of one word into a close neighbour
    var merged = [];
    for (var m = 0; m < lines.length; m++) {
      var ln = lines[m];
      var pv = merged.length ? merged[merged.length - 1] : null;
      if (pv && ln.n <= 1 && ln.s - pv.e < 1200 && width(pv.t) + 1 + width(ln.t) <= o.maxChars) {
        pv.t += ' ' + ln.t;
        pv.e = ln.e;
        pv.n += ln.n;
      } else if (pv && pv.n <= 1 && ln.s - pv.e < 1200 && width(pv.t) + 1 + width(ln.t) <= o.maxChars) {
        ln.t = pv.t + ' ' + ln.t;
        ln.s = pv.s;
        ln.n += pv.n;
        merged[merged.length - 1] = ln;
      } else merged.push(ln);
    }
    var out = [];
    for (var r = 0; r < merged.length && out.length < o.maxLines; r++) {
      var l = merged[r];
      var next = r + 1 < merged.length ? merged[r + 1].s : Infinity;
      var end = Math.min(l.e, next);
      if (end <= l.s) end = l.s + 400;
      out.push([round2(l.s), round2(end), l.t]);
    }
    return out;
  }

  function normalise(events, opts) {
    var o = {};
    var k;
    for (k in DEFAULTS) o[k] = DEFAULTS[k];
    if (opts) for (k in opts) if (opts[k] !== undefined) o[k] = opts[k];
    if (!events || !events.length) return [];
    var asr = o.asr === undefined || o.asr === null ? detectAsr(events) : !!o.asr;
    return asr ? normaliseAsr(events, o) : normaliseManual(events, o);
  }

  function fromText(text, opts) {
    var p = parse(text);
    if (!p) return null;
    var asr = opts && opts.asr !== undefined && opts.asr !== null ? !!opts.asr : detectAsr(p.events);
    var o = {};
    if (opts) for (var k in opts) o[k] = opts[k];
    o.asr = asr;
    return { format: p.format, asr: asr, lines: normalise(p.events, o) };
  }

  return { parse: parse, parseJson3: parseJson3, parseXml: parseXml, normalise: normalise, fromText: fromText, detectAsr: detectAsr, cleanText: cleanText, width: width, DEFAULTS: DEFAULTS };
});
