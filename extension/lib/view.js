/*
 * What the toolbar badge, the popup and the options page show for a status
 * (pure; the tests call it under Node). The status is what the service worker
 * answers to {type:'status'}: the hub's status() plus `running` (the version
 * Chrome runs) and `check` (the last self-reload decision, lib/reload.js).
 *
 * view(s) → {
 *   key      short state name (also the CSS class of the dot)
 *   badge    '' (connected), '…' (waiting for "허용"), '!' (not connected / reload needed)
 *   color    badge colour
 *   title    one line for people
 *   detail   one or two sentences, may be ''
 *   code     the four digits to compare, while waiting for "허용"
 *   action   the ONE thing to do: 'link' | 'console' | 'reload' | 'retry' | 'enable' | null
 * }
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.RZView = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var YELLOW = '#F2B600';
  var ORANGE = '#E8710A';
  var UPDATE_HINT = 'Chrome 주소창에 chrome://extensions 를 입력하고 맨 위 [업데이트]를 눌러도 됩니다.';

  var ACTION_LABEL = {
    link: '연결 요청',
    console: '맥 관리 화면 열기',
    reload: '다시 불러오기',
    retry: '다시 시도',
    enable: '연결 켜기',
  };

  function stale(s, c) {
    var v = { key: 'stale', badge: '!', color: ORANGE, title: '다시 불러오기 필요', detail: '', code: null, action: 'reload' };
    if (c.reason === 'other-folder') {
      v.detail = '맥의 Resurrection은 ' + (s.want || '새') + ' 버전을 기다리는데, 이 Chrome 확장 프로그램(' + (s.running || '?') + ')은 다른 폴더에서 불러온 것 같습니다. Chrome 확장 프로그램 화면에서 이것을 삭제하고, 맥 관리 화면에서 복사한 extension 폴더를 다시 불러오세요.';
      v.action = 'console';
    } else if (c.reason === 'disk-broken' || c.reason === 'disk-incomplete') {
      v.detail = '맥에 있는 Chrome 확장 프로그램 파일이 아직 바뀌는 중이거나 빠져 있습니다. 업데이트를 마친 뒤 다시 불러오세요.';
    } else {
      v.detail = '새 버전(' + (c.disk || s.want || '?') + ')이 있습니다. 아래 버튼을 누르세요. ' + UPDATE_HINT;
    }
    return v;
  }

  function view(s) {
    s = s || {};
    var link = s.link || { state: 'idle' };
    var c = s.check || {};
    var pending = s.state !== 'connected' && (link.state === 'pending' || link.state === 'requesting');

    if (c.action === 'stale') return stale(s, c);
    if (!pending && s.enabled === false && s.hasToken) {
      return { key: 'off', badge: '!', color: ORANGE, title: '연결이 꺼져 있습니다', detail: '켜면 맥의 Resurrection에 다시 연결합니다.', code: null, action: 'enable' };
    }
    if (pending) {
      return {
        key: 'pending',
        badge: '…',
        color: YELLOW,
        title: link.state === 'requesting' ? '연결을 요청하는 중…' : '맥에서 허용을 기다리는 중',
        detail: link.code ? '맥 관리 화면에 같은 숫자가 보이면 [허용]을 누르세요.' : '',
        code: link.code || null,
        action: 'console',
      };
    }
    if (s.state === 'connected') {
      var n = (s.tabs || []).length;
      var detail = c.reason === 'server-old'
        ? '맥의 Resurrection을 다시 시작하면 새 버전이 적용됩니다.'
        : n ? '영상이 열린 유튜브 탭 ' + n + '개' : '유튜브 영상을 열면 태블릿에서 조작할 수 있습니다.';
      return { key: 'connected', badge: '', color: ORANGE, title: '연결됨', detail: detail, code: null, action: 'console' };
    }
    if (s.state === 'unauthorized') {
      return { key: 'unauthorized', badge: '!', color: ORANGE, title: '연결이 해제되었습니다', detail: s.error || '', code: null, action: 'link' };
    }
    if (s.state === 'unconfigured' || !s.state) {
      var why = link.state === 'error' || link.state === 'gone' ? link.error || '' : '';
      return { key: why ? 'error' : 'unconfigured', badge: '!', color: ORANGE, title: '아직 연결하지 않았습니다', detail: why || '[연결 요청]을 누르면 맥 화면에 허용 버튼이 나타납니다.', code: null, action: 'link' };
    }
    if (s.state === 'impostor') {
      return { key: 'impostor', badge: '!', color: ORANGE, title: '맥의 Resurrection을 확인하지 못했습니다', detail: s.error || '', code: null, action: 'retry' };
    }
    // connecting, authenticating, disconnected
    return {
      key: s.state === 'disconnected' ? 'disconnected' : 'connecting',
      badge: '!',
      color: ORANGE,
      title: s.state === 'disconnected' ? '연결되지 않았습니다' : '연결하는 중…',
      detail: s.error || '맥에서 Resurrection이 켜져 있는지 확인하세요.',
      code: null,
      action: 'retry',
    };
  }

  return { view: view, ACTION_LABEL: ACTION_LABEL, UPDATE_HINT: UPDATE_HINT };
});
