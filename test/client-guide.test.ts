import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentGuide, agentGuideFor, agentStatus, awayHint, awayToast, extGuide, extGuideForSettings, extState, extWord, localAddress, runs } from '../src/client/core/guide-text.js';
import { keyLabel, noSessionText } from '../src/client/surfaces/agents/model.js';

// The "what to do on the Mac" wording and its state rules (src/client/core/guide-text.ts): pure, no DOM.

const ext = (o: object) => ({ connected: false, tab: null, ext: { wantVersion: '0.2.0', ...o } });

test('state: the host ext field wins; without it connected decides (old host)', () => {
  assert.equal(extState(null), 'none');
  assert.equal(extState({ connected: false }), 'none');
  assert.equal(extState({ connected: true }), 'connected');
  assert.equal(extState(ext({ state: 'stale' })), 'stale');
  assert.equal(extState(ext({ state: 'pending' })), 'pending');
  assert.equal(extState({ connected: true, ext: { state: 'none' } }), 'none');
  assert.equal(extState({ connected: false, ext: { state: 'connected' } }), 'connected');
  assert.equal(extState({ connected: true, ext: { state: 'bogus' } }), 'connected');
  assert.equal(extState({ connected: true, ext: 'x' }), 'connected');
});

test('address: the host port, else the page port, else plain localhost; never anything odd', () => {
  assert.equal(localAddress({ ext: { port: 8787 } }, '9999'), 'localhost:8787');
  assert.equal(localAddress({}, '54321'), 'localhost:54321');
  assert.equal(localAddress(null, ''), 'localhost');
  assert.equal(localAddress({ ext: { port: 'x' } }, 'abc'), 'localhost');
  assert.equal(localAddress({ ext: { port: 0 } }, '8787'), 'localhost:8787');
});

test('none: three numbered steps, the address, the auto-update line', () => {
  const g = extGuide({ connected: false, tab: null }, '8787');
  assert.equal(g.mode, 'none');
  assert.equal(g.title, '맥의 Chrome이 연결되어 있지 않습니다');
  assert.equal(g.lead, 'Chrome을 껐다면 다시 켜세요. 처음이라면 맥에서:');
  assert.equal(g.steps.length, 3);
  assert.match(g.steps[0]!, /`localhost:8787`/);
  assert.match(g.steps[1]!, /Chrome 확장 프로그램/);
  assert.match(g.steps[2]!, /\[허용\]/);
  assert.equal(g.foot, '연결되면 이 화면이 저절로 바뀝니다.');
  assert.equal(g.code, '');
});

test('stale: chrome://extensions, the [업데이트] button, then [허용]; versions only when both are known', () => {
  const g = extGuide(ext({ state: 'stale', staleVersion: '0.1.0' }), '8787');
  assert.equal(g.mode, 'stale');
  assert.equal(g.title, '맥의 Chrome 확장 프로그램이 옛 버전입니다');
  assert.match(g.steps[0]!, /`chrome:\/\/extensions`/);
  assert.match(g.steps[1]!, /\[업데이트\]/);
  assert.match(g.steps[2]!, /\[허용\]/);
  assert.match(g.lead, /지금 0\.1\.0 → 필요 0\.2\.0/);
  assert.equal(extGuide(ext({ state: 'stale', wantVersion: '' }), '').lead, '맥에서 하세요');
});

test('pending: the big number, the explanation, the address', () => {
  const g = extGuide(ext({ state: 'pending', pendingCode: '4821', port: 8787 }), '1');
  assert.equal(g.mode, 'pending');
  assert.equal(g.title, '맥 화면에서 [허용]을 눌러 주세요');
  assert.equal(g.code, '4821');
  assert.deepEqual(g.steps, []);
  assert.match(g.notes[0]!, /같은 숫자가 보이면 \[허용\]을 누릅니다/);
  assert.match(g.notes[1]!, /`localhost:8787`/);
  // no code yet: no big number, same words
  assert.equal(extGuide(ext({ state: 'pending' }), '8787').code, '');
});

test('connected: the remote with a video, a note without one', () => {
  assert.equal(extGuide({ connected: true, tab: { key: 'a' } }, '8787').mode, 'ok');
  assert.equal(extGuide(ext({ state: 'connected' }), '8787').mode, 'novideo');
  const g = extGuide({ connected: true, tab: null }, '8787');
  assert.equal(g.title, '재생 중인 영상이 없습니다');
  assert.match(g.notes[0]!, /^맥의 Chrome에서/);
});

test('hostile values never get through as markup runs or break the signature', () => {
  const g = extGuide(ext({ state: 'pending', pendingCode: '`12`\n34', port: 8787 }), '');
  assert.equal(g.code, '12 34');
  for (const s of [...g.notes, g.title]) assert.equal(runs(s).length % 2, 1);
  assert.notEqual(extGuide(ext({ state: 'pending', pendingCode: '1111' }), '').sig, extGuide(ext({ state: 'pending', pendingCode: '2222' }), '').sig);
});

test('no user-facing word of the old way is left', () => {
  const all = [extGuide(null, '8787'), extGuide(ext({ state: 'stale', staleVersion: '0.1.0' }), '8787'), extGuide(ext({ state: 'pending', pendingCode: '1' }), '8787'), extGuide({ connected: true }, ''), agentGuide()];
  for (const g of all) {
    const t = [g.title, g.lead, g.foot, ...g.steps, ...g.notes].join(' ');
    assert.doesNotMatch(t, /토큰|비밀값|포트|로컬|페어링|훅|세션|서버|README/);
  }
});

test('settings: the row word per state; an open panel for a connected extension says so', () => {
  assert.equal(extWord('connected'), '연결됨');
  assert.equal(extWord('stale'), '옛 버전');
  assert.equal(extWord('pending'), '허용 대기');
  assert.equal(extWord('none'), '연결 안 됨');
  assert.equal(extGuideForSettings({ connected: true, tab: null }, '1').title, '맥의 Chrome 확장 프로그램이 연결되어 있습니다');
  assert.equal(extGuideForSettings(null, '8787').mode, 'none');
});

test('coding agents: connected only when a window reports in full; facts otherwise', () => {
  assert.deepEqual(agentStatus(null), { word: '연결 확인 안 됨', detail: '작업 창 없음', connected: false });
  assert.deepEqual(agentStatus({ sessions: [{ limited: true }, { limited: true }] }), { word: '연결 확인 안 됨', detail: '작업 창 2개 간단히 보임', connected: false });
  assert.deepEqual(agentStatus({ sessions: [{ limited: true }, { limited: false }] }), { word: '연결됨', detail: '작업 창 2개 보임', connected: true });
  const g = agentGuide();
  assert.equal(g.title, '맥에서 코딩 에이전트를 연결하세요');
  assert.equal(g.steps[0], '맥 터미널에 이 명령을 입력합니다: `npm run hooks -- install --apply`');
  assert.equal(g.notes[0], '그 뒤 새로 연 Claude Code 작업 창이 여기에 나옵니다.');
  assert.equal(agentGuideFor({ sessions: [{ limited: false }] }).mode, 'ok');
  assert.equal(agentGuideFor({ sessions: [] }).steps.length, 1);
});

test('Agents HERO without windows says how to connect, with the command that really installs', () => {
  const t = noSessionText();
  assert.match(t, /^맥에서 코딩 에이전트를 연결하세요/);
  assert.match(t, /npm run hooks -- install --apply/);
  assert.doesNotMatch(t, /`/);
});

test('permission request labels: common tool-input keys in Korean, the rest as sent', () => {
  assert.equal(keyLabel('command'), '명령');
  assert.equal(keyLabel('description'), '설명');
  assert.equal(keyLabel('file_path'), '파일');
  assert.equal(keyLabel('weird_key'), 'weird_key');
  assert.equal(keyLabel('constructor'), 'constructor');
});

test('away mode: the line and toast follow the Mac tabletApprove setting (off or unknown: away mode does nothing)', () => {
  assert.match(awayHint(null), /꺼져 있어 쓰이지 않습니다/);
  assert.match(awayHint({ tabletApprove: 'off' }), /꺼져 있어 쓰이지 않습니다/);
  assert.match(awayHint({ tabletApprove: 'away-only' }), /켜 둔 동안만/);
  assert.match(awayHint({ tabletApprove: 'on' }), /서브에이전트·Codex/);
  assert.match(awayToast({ tabletApprove: 'off' }, true), /달라지는 것은 없습니다/);
  assert.match(awayToast({ tabletApprove: 'on' }, true), /Codex·서브에이전트/);
  assert.equal(awayToast({ tabletApprove: 'on' }, false), '자리 비움 모드: 꺼짐');
  // the Settings cell is one line: no wording longer than the one that always fitted
  for (const m of ['off', 'away-only', 'on']) assert.ok(awayHint({ tabletApprove: m }).length <= '켜면 서브에이전트·Codex 요청도 여기서 승인'.length, m);
});
