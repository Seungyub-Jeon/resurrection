/*
 * Options page: shows the connection state and starts a connection. It never
 * reads or receives the media token: every action is a message to the service
 * worker, which alone holds the token (background.js, lib/hub.js). The state
 * line and the one suggested action come from lib/view.js, like the popup.
 */
/* global RZView */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var autoAsked = false;
  var portShown = false;
  var action = null;

  function say(text, bad) {
    $('msg').textContent = text || '';
    $('msg').className = 'msg' + (bad ? ' bad' : '');
  }

  function send(msg, cb) {
    chrome.runtime.sendMessage(msg, function (r) {
      if (chrome.runtime.lastError) return cb && cb(null);
      if (cb) cb(r);
    });
  }

  function portValue() {
    return parseInt($('port').value, 10);
  }

  function noWorker() {
    $('dot').className = 'dot';
    $('state').textContent = '확장 프로그램을 다시 불러와야 합니다.';
    $('detail').textContent = 'Chrome 주소창에 chrome://extensions 를 입력하고 맨 위 [업데이트]를 누르세요.';
    $('pending').hidden = true;
    $('action').hidden = true;
  }

  function render(s) {
    var link = s.link || { state: 'idle' };
    var v = RZView.view(s);
    if (!portShown && s.port > 0) {
      $('port').value = s.port; // the stored number (8787 unless it was changed)
      portShown = true;
    }
    $('dot').className = 'dot ' + v.key;
    $('state').textContent = v.title;
    $('pending').hidden = !v.code;
    $('code').textContent = v.code || '';
    $('detail').textContent = v.code ? '' : v.detail;
    // The card's own button: everything but "연결 요청" (that one is below) and "맥 관리 화면 열기"
    // (shown with the digits while waiting).
    action = v.action === 'link' || (v.action === 'console' && v.key !== 'stale') ? null : v.action;
    if (v.key === 'connected') action = null;
    $('action').hidden = !action;
    $('action').textContent = action ? RZView.ACTION_LABEL[action] : '';
    $('action').className = action ? 'primary' : '';

    var connected = s.state === 'connected' || (s.hasToken && v.key !== 'unauthorized' && v.key !== 'pending');
    $('connect').hidden = connected || !!v.code;
    $('linked').hidden = !s.hasToken;
    $('enabled').checked = s.enabled !== false;
    $('version').textContent = '버전 ' + (s.running || s.version || '');

    var ul = $('tabs');
    ul.textContent = '';
    if (s.state === 'connected') {
      s.tabs.forEach(function (t) {
        var li = document.createElement('li');
        li.textContent = (t.playing ? '재생 중 · ' : '') + (t.ad ? '광고 · ' : '') + (t.title || '(제목 없음)') + (t.captions ? ' · 자막 ' + t.captions + (t.captionPath ? ' (' + t.captionPath + ')' : '') : '') + (t.captionError ? ' · ' + t.captionError : '');
        ul.appendChild(li);
      });
    }

    // A fresh install opens this page: ask right away (8787 unless changed), once.
    if (!autoAsked && !s.hasToken && s.state === 'unconfigured' && link.state === 'idle') {
      autoAsked = true;
      requestLink();
    }
  }

  function refresh() {
    send({ type: 'status' }, function (s) {
      if (!s) return noWorker();
      render(s);
    });
  }

  function requestLink() {
    var port = portValue();
    if (!(port > 0 && port < 65536)) return say('주소 끝 숫자는 1~65535 사이여야 합니다.', true);
    say('');
    send({ type: 'link', port: port }, function (s) {
      if (s) render(s);
    });
  }

  $('link').addEventListener('click', requestLink);
  $('console').addEventListener('click', function () {
    send({ type: 'console' });
  });
  $('apply').addEventListener('click', function () {
    var text = $('paste').value;
    send({ type: 'code', text: text }, function (r) {
      if (!r) return noWorker();
      if (!r.ok) return say(r.error, true);
      $('paste').value = '';
      say('연결 코드를 저장했습니다. 연결하는 중…');
      refresh();
    });
  });
  $('action').addEventListener('click', function () {
    if (action === 'retry') send({ type: 'retry' }, refresh);
    else if (action === 'enable') send({ type: 'enable', on: true }, refresh);
    else if (action === 'console') send({ type: 'console' });
    else if (action === 'reload') {
      send({ type: 'reload' }, function (r) {
        if (r && !r.ok) say('지금은 다시 불러올 수 없습니다. 맥에서 저장소 업데이트(git pull)가 끝났는지 확인한 뒤 다시 누르세요.', true);
      });
    }
  });
  $('enabled').addEventListener('change', function () {
    send({ type: 'enable', on: $('enabled').checked }, refresh);
  });
  $('forget').addEventListener('click', function () {
    if (!window.confirm('이 Chrome의 연결 정보를 지울까요? 다시 쓰려면 연결 요청을 다시 해야 합니다.')) return;
    autoAsked = true;
    send({ type: 'forget' }, function () {
      say('연결을 끊었습니다.');
      refresh();
    });
  });

  refresh();
  // Polling also keeps the service worker awake while a link request waits for "허용".
  setInterval(refresh, 1500);
})();
