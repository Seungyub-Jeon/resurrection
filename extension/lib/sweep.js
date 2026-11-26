/*
 * Which open YouTube tabs need the content scripts injected again, and what to inject.
 * Pure decisions, no chrome.* (background.js wires them up; the tests call them under Node).
 *
 * Why: Chrome puts content scripts only into pages that load after the extension did.
 * A tab that was open before an install, an update, a reload (the extension's own or
 * chrome://extensions) or turning the extension off and on has no working bridge, or
 * still runs the page script of an older build. Seen in a real Chrome (159, temporary
 * profile): off and on again fires no onInstalled, so injecting only from onInstalled
 * left such tabs dead while the extension showed "connected".
 *
 * A tab is fine when its bridge is connected and a page script answered it. Otherwise:
 *   - bridge connected, no page script answering: inject the MAIN-world files;
 *   - no bridge: ask the page which page script it has (window.__rzPage.build, 'legacy'
 *     for 0.3.3 and older, '' for none); inject the MAIN-world files unless it is this
 *     build (page.js stops an older copy), then the bridge.
 * A video tab that is still not fine after GIVE_UP_AFTER tries counts as unreached; the
 * server is told, and the tablet and the Mac say to reload that tab.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.RZSweep = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var SETTLE_TAB_MS = 3000; // a bridge that just connected gets this long to report its page script
  var GIVE_UP_AFTER = 2; // failed tries on a video tab before it counts as unreached

  function isVideoUrl(u) {
    return /^https:\/\/www\.youtube\.com\/(watch\b|shorts\/|live\/)/.test(String(u || ''));
  }

  /** The manifest's content scripts split by world: {main: [...files], iso: [...files]}. */
  function scriptGroups(contentScripts) {
    var main = [];
    var iso = [];
    (contentScripts || []).forEach(function (c) {
      var to = c && c.world === 'MAIN' ? main : iso;
      ((c && c.js) || []).forEach(function (f) {
        if (to.indexOf(f) < 0) to.push(f);
      });
    });
    return { main: main, iso: iso };
  }

  /**
   * One pass over the open YouTube tabs.
   *   tabs      [{id, url, discarded}] from chrome.tabs.query
   *   live      {tabId: {page, since}} tabs whose bridge is connected (hub.liveTabs())
   *   attempts  {tabId: failed tries so far} from the previous pass (not modified)
   *   now       ms
   * Returns {fix: [{tabId, bridge}], attempts, unreached}: `bridge` says the tab already has
   * a connected bridge (inject the page script only).
   */
  function plan(i) {
    var live = i.live || {};
    var prev = i.attempts || {};
    var attempts = {};
    var fix = [];
    var unreached = 0;
    (i.tabs || []).forEach(function (t) {
      if (!t || typeof t.id !== 'number' || t.id < 0) return;
      var l = live[t.id];
      var n = prev[t.id] || 0;
      if (l && l.page) n = 0;
      // A discarded tab loads again (content scripts and all) when it is shown; a bridge that just
      // connected may still be waiting for its page script.
      else if (t.discarded || (l && i.now - l.since < SETTLE_TAB_MS)) { /* wait */ }
      else {
        n++;
        fix.push({ tabId: t.id, bridge: !!l });
      }
      attempts[t.id] = n;
      if (n > GIVE_UP_AFTER && isVideoUrl(t.url)) unreached++;
    });
    return { fix: fix, attempts: attempts, unreached: unreached };
  }

  /**
   * What to inject into a tab. `bridge`: a bridge is connected. `build`: what the page has
   * (only asked when there is no bridge). Returns a list of 'main' / 'iso' in order.
   */
  function steps(bridge, build, running) {
    if (bridge) return ['main'];
    return build === running ? ['iso'] : ['main', 'iso'];
  }

  return { plan: plan, steps: steps, scriptGroups: scriptGroups, isVideoUrl: isVideoUrl, SETTLE_TAB_MS: SETTLE_TAB_MS, GIVE_UP_AFTER: GIVE_UP_AFTER };
});
