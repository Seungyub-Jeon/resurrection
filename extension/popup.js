/*
 * Toolbar popup: one status line and the ONE thing to do now (lib/view.js picks
 * it). Like the options page it never sees the token: every action is a message
 * to the service worker.
 */
/* global RZView */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var current = null;

  function send(msg, cb) {
    chrome.runtime.sendMessage(msg, function (r) {
      if (chrome.runtime.lastError) return cb && cb(null);
      if (cb) cb(r);
    });
  }

  function render(s) {
    if (!s) {
      $('dot').className = 'dot';
      $('title').textContent = '확장 프로그램을 다시 불러와야 합니다';
      $('detail').textContent = 'Chrome 주소창에 chrome://extensions 를 입력하고 맨 위 [업데이트]를 누르세요.';
      $('main').hidden = true;
      return;
    }
    var v = RZView.view(s);
    current = v;
    $('dot').className = 'dot ' + v.key;
    $('title').textContent = v.title;
    $('code').hidden = !v.code;
    $('code').textContent = v.code || '';
    $('detail').textContent = v.detail;
    $('main').hidden = !v.action;
    $('main').textContent = v.action ? RZView.ACTION_LABEL[v.action] : '';
    $('version').textContent = '버전 ' + (s.running || s.version || '');
  }

  function refresh() {
    send({ type: 'status' }, render);
  }

  $('main').addEventListener('click', function () {
    if (!current || !current.action) return;
    $('msg').textContent = '';
    var a = current.action;
    if (a === 'link') send({ type: 'link' }, function (s) { if (s) render(s); });
    else if (a === 'console') send({ type: 'console' }, function () { window.close(); });
    else if (a === 'retry') send({ type: 'retry' }, refresh);
    else if (a === 'enable') send({ type: 'enable', on: true }, refresh);
    else if (a === 'reload') {
      $('main').disabled = true;
      send({ type: 'reload' }, function (r) {
        // On success the extension restarts and this popup closes by itself.
        $('main').disabled = false;
        if (r && !r.ok) $('msg').textContent = '지금은 다시 불러올 수 없습니다. 맥에서 저장소 업데이트(git pull)가 끝났는지 확인한 뒤 다시 누르세요.';
      });
    }
  });
  $('options').addEventListener('click', function (e) {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
    window.close();
  });

  refresh();
  setInterval(refresh, 1000);
})();
