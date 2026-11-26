/*
 * Should the extension reload itself? Pure decisions, no chrome.* (the service
 * worker wires them up in background.js; the tests call them under Node).
 *
 * Facts this rests on (Chrome 158, temporary profile):
 *   - Changing the files on disk does nothing until the extension is reloaded:
 *     a woken service worker still runs the old code.
 *   - chrome.runtime.reload() reads the new files, keeps chrome.storage.local
 *     (so the connection survives) and closes the extension's own tabs.
 *   - Reloading while manifest.json is broken DISABLES the extension, and it
 *     does not come back by itself. So we only reload when the manifest on disk
 *     parses and the files it names are there.
 *   - The running (old) extension can read the new manifest with
 *     fetch(chrome.runtime.getURL('manifest.json'), {cache: 'no-store'}).
 *
 * Limits: one automatic reload per target version every 10 minutes and at most
 * three per day, kept in chrome.storage.local as {target, at, n, since}. A
 * reload that does not "take" can therefore never loop.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.RZReload = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var WAIT_MS = 10 * 60 * 1000;
  var DAY_MS = 24 * 60 * 60 * 1000;
  var MAX_PER_DAY = 3;
  var VERSION_RE = /^\d{1,5}(\.\d{1,5}){0,3}$/;

  /** Chrome's version format: one to four dot-separated integers. */
  function validVersion(v) {
    return typeof v === 'string' && VERSION_RE.test(v);
  }

  /** -1, 0, 1 like a sort comparator ("0.10" > "0.9", "1.0" == "1"). */
  function compareVersions(a, b) {
    var x = String(a).split('.');
    var y = String(b).split('.');
    for (var i = 0; i < Math.max(x.length, y.length); i++) {
      var p = parseInt(x[i] || '0', 10);
      var q = parseInt(y[i] || '0', 10);
      if (p !== q) return p < q ? -1 : 1;
    }
    return 0;
  }

  /**
   * Read manifest.json text from disk. Returns {version, files} or null when the
   * JSON is broken or not something Chrome would load (reloading it would
   * disable the extension). `files` are the scripts and pages it names, which
   * must also exist and be non-empty before a reload.
   */
  function readManifest(text) {
    var m;
    try {
      m = JSON.parse(String(text));
    } catch (e) {
      return null;
    }
    if (!m || typeof m !== 'object' || m.manifest_version !== 3 || !validVersion(m.version)) return null;
    var sw = m.background && m.background.service_worker;
    if (typeof sw !== 'string' || !sw) return null;
    var files = [sw];
    var add = function (f) {
      if (typeof f === 'string' && f && files.indexOf(f) < 0) files.push(f);
    };
    (m.content_scripts || []).forEach(function (c) {
      (c && c.js ? c.js : []).forEach(add);
    });
    if (m.action && m.action.default_popup) add(m.action.default_popup);
    if (m.options_ui && m.options_ui.page) add(m.options_ui.page);
    return { version: m.version, files: files };
  }

  /** The server's "want=<version>" close reason (code 4426), or null. */
  function wantFromReason(reason) {
    var r = /^want=(\S{1,32})$/.exec(String(reason || ''));
    return r && validVersion(r[1]) ? r[1] : null;
  }

  /**
   * Decide what to do.
   *   running  version Chrome is running (chrome.runtime.getManifest().version)
   *   disk     version in manifest.json on disk, or null when it is broken/unreadable
   *   diskOk   every file the disk manifest names was fetched and is non-empty
   *   want     the version the server asked for (hello.wantVersion or close 4426), or null
   *   record   the last automatic reload {target, at, n, since}, or null
   *   now      ms
   *   manual   the person pressed "다시 불러오기" (no rate limit; safety checks still apply)
   *
   * Returns {action: 'reload' | 'stale' | 'none', reason, record?}
   *   reload  call chrome.runtime.reload() after saving `record`
   *   stale   do not reload; tell the server {"t":"stale"} and show "다시 불러오기 필요"
   *   none    nothing to do (reason says why, for the popup)
   *
   * Reasons: same, server-old, other-folder, disk-broken, disk-incomplete,
   * disk-mismatch, wait, limit, newer (reload), manual (reload).
   */
  function decide(i) {
    var running = i.running;
    var disk = validVersion(i.disk) ? i.disk : null;
    var want = validVersion(i.want) ? i.want : null;
    var wantsOther = !!want && want !== running;
    var diskSafe = !!disk && i.diskOk === true;

    if (i.manual) {
      if (!disk) return { action: 'stale', reason: 'disk-broken' };
      if (!diskSafe) return { action: 'stale', reason: 'disk-incomplete' };
      return { action: 'reload', reason: 'manual' };
    }

    if (!disk) return { action: wantsOther ? 'stale' : 'none', reason: 'disk-broken' };

    if (disk === running) {
      if (!want || want === running) return { action: 'none', reason: 'same' };
      // The server wants a NEWER version than the folder we were loaded from has: that folder
      // is not the server's repository (or was not updated). Reloading cannot help.
      if (compareVersions(want, running) > 0) return { action: 'stale', reason: 'other-folder' };
      // The server is older than us: it has not been restarted after an update.
      return { action: 'none', reason: 'server-old' };
    }

    // The disk differs from what is running.
    if (want && want !== disk) {
      // Disk was updated but the server still runs (and wants) the version we run: wait for it.
      if (want === running) return { action: 'none', reason: 'server-old' };
      return { action: 'stale', reason: 'disk-mismatch' };
    }
    if (!diskSafe) return { action: 'stale', reason: 'disk-incomplete' };

    var r = i.record && i.record.target === disk ? i.record : null;
    var now = i.now;
    var since = r && typeof r.since === 'number' && now - r.since < DAY_MS ? r.since : now;
    var n = r && since === r.since ? Number(r.n) || 0 : 0;
    if (r && typeof r.at === 'number' && now - r.at < WAIT_MS && now >= r.at) return { action: 'stale', reason: 'wait' };
    if (n >= MAX_PER_DAY) return { action: 'stale', reason: 'limit' };
    return { action: 'reload', reason: 'newer', record: { target: disk, at: now, n: n + 1, since: since } };
  }

  return {
    decide: decide,
    readManifest: readManifest,
    compareVersions: compareVersions,
    validVersion: validVersion,
    wantFromReason: wantFromReason,
    WAIT_MS: WAIT_MS,
    DAY_MS: DAY_MS,
    MAX_PER_DAY: MAX_PER_DAY,
  };
});
