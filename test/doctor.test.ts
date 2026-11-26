import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyIPv4,
  collectLanAddresses,
  nextSteps,
  parseFirewallFlag,
  parseFirewallGlobal,
  primaryAddress,
  relativeTimeKo,
  tabletUrl,
  type DoctorFacts,
} from '../src/host/doctor-logic.js';

const e = (address: string, internal = false, family: string | number = 'IPv4') => ({ family, address, internal });

test('classifyIPv4 ranges', () => {
  assert.equal(classifyIPv4('192.168.0.5'), 'private');
  assert.equal(classifyIPv4('10.1.2.3'), 'private');
  assert.equal(classifyIPv4('172.16.0.1'), 'private');
  assert.equal(classifyIPv4('172.32.0.1'), 'public');
  assert.equal(classifyIPv4('169.254.9.9'), 'link-local');
  assert.equal(classifyIPv4('100.100.1.1'), 'cgnat');
  assert.equal(classifyIPv4('8.8.8.8'), 'public');
  assert.equal(classifyIPv4('nonsense'), 'public');
});

test('collectLanAddresses: skips loopback/IPv6, ranks real private interfaces first', () => {
  const list = collectLanAddresses({
    lo0: [e('127.0.0.1', true)],
    utun3: [e('100.101.102.103')],
    en0: [e('192.168.0.20'), e('fe80::1', false, 'IPv6')],
    bridge100: [e('192.168.64.1')],
    en5: [e('169.254.1.2')],
  });
  assert.deepEqual(
    list.map((a) => a.address),
    ['192.168.0.20', '192.168.64.1', '100.101.102.103', '169.254.1.2'],
  );
  assert.equal(primaryAddress(list)!.address, '192.168.0.20');
  assert.equal(tabletUrl('192.168.0.20', 8787), 'http://192.168.0.20:8787/');
});

test('primaryAddress prefers non-link-local, handles empty', () => {
  assert.equal(primaryAddress([]), null);
  const only = collectLanAddresses({ en0: [e('169.254.1.2')] });
  assert.equal(primaryAddress(only)!.address, '169.254.1.2');
});

test('parseFirewallGlobal', () => {
  assert.deepEqual(parseFirewallGlobal('Firewall is enabled. (State = 1)'), { state: 'on', blockAll: false });
  assert.deepEqual(parseFirewallGlobal('Firewall is disabled. (State = 0)'), { state: 'off', blockAll: false });
  assert.deepEqual(parseFirewallGlobal('Firewall is on, blocking all incoming connections. (State = 2)'), { state: 'on', blockAll: true });
  assert.equal(parseFirewallGlobal('').state, 'unknown');
  assert.equal(parseFirewallGlobal('Firewall is disabled.').state, 'off');
});

test('parseFirewallFlag', () => {
  assert.equal(parseFirewallFlag('Stealth mode enabled'), true);
  assert.equal(parseFirewallFlag('Stealth mode disabled'), false);
  assert.equal(parseFirewallFlag('???'), null);
});

test('relativeTimeKo', () => {
  const now = 1_000_000_000_000;
  assert.equal(relativeTimeKo(now - 5_000, now), '방금');
  assert.equal(relativeTimeKo(now - 5 * 60_000, now), '5분 전');
  assert.equal(relativeTimeKo(now - 3 * 3_600_000, now), '3시간 전');
  assert.equal(relativeTimeKo(now - 4 * 86_400_000, now), '4일 전');
  assert.equal(relativeTimeKo(now + 5000, now), '방금');
  assert.equal(relativeTimeKo(NaN, now), '알 수 없음');
});

function facts(over: Partial<DoctorFacts> = {}): DoctorFacts {
  return {
    port: 8787,
    bindHost: '0.0.0.0',
    addresses: collectLanAddresses({ en0: [e('192.168.0.20')] }),
    listeningLoopback: true,
    listeningOn: { '192.168.0.20': true },
    firewall: { state: 'off', blockAll: false, stealth: false },
    api: 'ok',
    deviceCount: 1,
    connections: 1,
    build: 'abc',
    ...over,
  };
}

test('nextSteps: server down says to start it', () => {
  const s = nextSteps(facts({ listeningLoopback: false, listeningOn: { '192.168.0.20': false }, api: 'down', deviceCount: null }));
  assert.match(s[0]!, /npm start/);
});

test('nextSteps: loopback-only host, firewall, no devices, no address', () => {
  assert.ok(nextSteps(facts({ bindHost: '127.0.0.1', listeningOn: { '192.168.0.20': false } })).some((x) => x.includes('0.0.0.0')));
  assert.ok(nextSteps(facts({ firewall: { state: 'on', blockAll: true, stealth: null } })).some((x) => x.includes('모든 수신 연결 차단')));
  assert.ok(nextSteps(facts({ firewall: { state: 'on', blockAll: false, stealth: null } })).some((x) => x.includes('방화벽이 켜져')));
  assert.ok(nextSteps(facts({ deviceCount: 0 })).some((x) => x.includes('npm run pair')));
  assert.ok(nextSteps(facts({ addresses: [], listeningOn: {} })).some((x) => x.includes('LAN 주소가 없습니다')));
  // always ends with the generic network advice
  assert.match(nextSteps(facts()).at(-1)!, /AP 격리/);
});

test('nextSteps: VPN-first address is flagged', () => {
  const addresses = collectLanAddresses({ utun3: [e('10.8.0.2')] });
  assert.ok(nextSteps(facts({ addresses, listeningOn: { '10.8.0.2': true } })).some((x) => x.includes('VPN')));
});

test('extensionLine: connected (latest or not), stale, pending, never, unknown', async () => {
  const { extensionLine } = await import('../src/host/doctor-logic.js');
  assert.equal(extensionLine({ state: 'connected', version: '0.2.0', wantVersion: '0.2.0' }, 8787), '연결됨 0.2.0(최신)');
  assert.equal(extensionLine({ state: 'connected', version: '0.2.0', wantVersion: '0.2.1' }, 8787), '연결됨 0.2.0(저장소에는 0.2.1)');
  assert.match(extensionLine({ state: 'stale', staleVersion: '0.1.0', wantVersion: '0.2.0' }, 8787), /^옛 버전 0\.1\.0이 연결을 시도함 → .*chrome:\/\/extensions .*맨 위 \[업데이트\]$/);
  assert.match(extensionLine({ state: 'pending', pendingCode: '4821' }, 8787), /숫자 4821.*맥 관리 화면\(localhost:8787\)에서 \[허용\]/);
  assert.equal(extensionLine({ state: 'none', tokens: 0 }, 8790), '연결된 적 없음 → 맥 관리 화면(localhost:8790)의 안내');
  assert.match(extensionLine({ state: 'none', tokens: 1 }, 8787), /지금은 연결되어 있지 않음/);
  assert.match(extensionLine({ state: 'none', available: false }, 8787), /media 모듈/);
  assert.match(extensionLine(null, 8787), /확인하지 못했습니다/);
  assert.match(extensionLine(undefined, 8787), /오래됨/);
});

test('agentHookLine and addressNote use plain words', async () => {
  const { agentHookLine, addressNote } = await import('../src/host/doctor-logic.js');
  assert.equal(agentHookLine({ label: 'Claude Code', state: 'installed' }), 'Claude Code 연결됨');
  assert.equal(agentHookLine({ label: 'Claude Code', state: 'none' }), 'Claude Code 안 됨 → npm run hooks -- install --apply');
  assert.match(agentHookLine({ label: 'Claude Code', state: 'partial' }), /일부만.*install --apply/);
  assert.equal(addressNote('cgnat'), ' (VPN 주소, 태블릿에서는 보통 안 됨)');
  assert.equal(addressNote('private'), '');
});

test('tabletApproveLines: on, away-only, off (the default) with how to turn it on', async () => {
  const { tabletApproveLines } = await import('../src/host/doctor-logic.js');
  const file = '~/.resurrection/config.json';
  assert.deepEqual(tabletApproveLines({ tabletApprove: true }, file), ['태블릿 승인: 켜짐(태블릿에서 승인·거부할 수 있음)']);
  assert.deepEqual(tabletApproveLines({ tabletApprove: 'away-only' }, file), ['태블릿 승인: 자리 비움 모드일 때만']);
  for (const agents of [{}, undefined, { tabletApprove: false }, { tabletApprove: 'yes' }]) {
    const lines = tabletApproveLines(agents, file);
    assert.equal(lines.length, 2);
    assert.match(lines[0]!, /^태블릿 승인: 꺼짐/);
    assert.equal(lines[1], '  켜려면 ~/.resurrection/config.json 의 modules.agents.tabletApprove 를 true 로 바꾸고 Resurrection을 다시 시작하세요.');
  }
  assert.deepEqual(tabletApproveLines(false, file), [], 'agents module turned off: nothing to say');
});
