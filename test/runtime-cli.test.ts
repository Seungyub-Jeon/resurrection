/*
 * runtime.json discovery, the proven local client and the helper commands
 * (`npm run pair|devices|revoke|doctor`) against real loopback servers in temp homes.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { plistEnvValue, targetLines } from '../src/host/autostart-logic.js';
import { nextSteps, type DoctorFacts } from '../src/host/doctor-logic.js';
import { classify, explainFailure, localCall } from '../src/host/local-client.js';
import { proofFor } from '../src/host/core/local-proof.js';
import { choosePort, parseRuntime, pidAlive, readRuntime, removeRuntime, runtimePath, writeRuntime } from '../src/host/runtime.js';
import { startServer, tempDir, type TestServer } from './helpers.js';

const CLI = fileURLToPath(new URL('../src/host/cli.js', import.meta.url));
const DOCTOR = fileURLToPath(new URL('../src/host/doctor.js', import.meta.url));

function run(script: string, args: string[], env: Record<string, string>): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [script, ...args], { env: { PATH: process.env.PATH ?? '', HOME: '/nonexistent-home-for-test', RESURRECTION_NO_OPEN: '1', ...env } });
    let out = '';
    let err = '';
    c.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    c.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    c.on('close', (code) => resolve({ code, out, err }));
  });
}

describe('runtime.json', () => {
  let home: string;
  before(() => (home = tempDir('rz-runtime-')));
  after(() => rmSync(home, { recursive: true, force: true }));

  test('written 0600, read back while the pid lives, ignored when stale, removed only by its owner', () => {
    writeRuntime(home, { pid: process.pid, port: 8798, host: '0.0.0.0', home, startedAt: 5 });
    assert.equal(statSync(runtimePath(home)).mode & 0o777, 0o600);
    assert.deepEqual(readRuntime(home), { pid: process.pid, port: 8798, host: '0.0.0.0', home, startedAt: 5 });
    assert.equal(readRuntime(home, () => false), null, 'dead pid → stale');
    removeRuntime(home, process.pid + 1);
    assert.ok(existsSync(runtimePath(home)), 'another pid does not remove it');
    removeRuntime(home, process.pid);
    assert.ok(!existsSync(runtimePath(home)));
    assert.equal(parseRuntime('{"pid":1,"port":99999}'), null);
    assert.equal(parseRuntime('nope'), null);
    assert.equal(pidAlive(process.pid), true);
    assert.equal(pidAlive(0), false);
  });

  test('choosePort: --port, else live runtime.json, else config.json, else default', () => {
    assert.deepEqual(choosePort(home, undefined).source, 'default');
    writeFileSync(join(home, 'config.json'), JSON.stringify({ port: 9100 }));
    assert.deepEqual([choosePort(home, undefined).port, choosePort(home, undefined).source], [9100, 'config']);
    writeRuntime(home, { pid: process.pid, port: 8798, host: '', home, startedAt: 0 });
    assert.deepEqual([choosePort(home, undefined).port, choosePort(home, undefined).source], [8798, 'runtime']);
    assert.deepEqual([choosePort(home, 1234).port, choosePort(home, 1234).source], [1234, 'flag']);
    assert.equal(choosePort(home, undefined, () => false).source, 'config', 'stale runtime ignored');
    removeRuntime(home, process.pid);
  });
});

describe('local client classification', () => {
  const S = 'a'.repeat(64);
  const n = 'f'.repeat(32);
  test('proof → ok; wrong proof → other home; no proof → not ours or an old server', () => {
    const body = Buffer.from('{"ok":true}');
    assert.equal(classify(S, n, 200, body, proofFor(S, n, 200, body)).kind, 'ok');
    assert.equal(classify(S, n, 200, body, proofFor('b'.repeat(64), n, 200, body)).kind, 'other-home');
    assert.equal(classify(S, n, 200, body, undefined).kind, 'not-resurrection');
    assert.equal(classify(S, n, 401, Buffer.from('{"ok":false,"error":"local secret required"}'), undefined).kind, 'old-server');
  });
  test('explanations say what is wrong and what to do', () => {
    const c = { port: 8798, source: 'runtime' as const, runtime: null };
    assert.match(explainFailure({ kind: 'down' }, c, '/h').join('\n'), /Resurrection이 꺼져 있습니다[\s\S]*npm start/);
    assert.match(explainFailure({ kind: 'down' }, { ...c, source: 'flag' }, '/h').join('\n'), /--port 값이/);
    assert.match(explainFailure({ kind: 'other-home', status: 403 }, c, '/h').join('\n'), /다른 홈 폴더[\s\S]*RESURRECTION_HOME/);
    assert.match(explainFailure({ kind: 'not-resurrection', status: 200 }, c, '/h').join('\n'), /증명을 내놓지 않았습니다[\s\S]*npm run doctor/);
    assert.match(explainFailure({ kind: 'old-server', status: 401 }, c, '/h').join('\n'), /오래된 버전[\s\S]*다시 시작/);
    for (const k of ['down', 'other-home', 'not-resurrection'] as const) {
      assert.doesNotMatch(explainFailure(k === 'down' ? { kind: k } : { kind: k, status: 1 }, c, '/h').join('\n'), /\{"ok"/, 'no raw JSON');
    }
  });
});

describe('helper commands find the running server and explain failures', () => {
  let t: TestServer;
  before(async () => {
    t = await startServer();
    // What main.ts does once listening: helper commands find the server without --port.
    writeRuntime(t.home, { pid: process.pid, port: t.port, host: '127.0.0.1', home: t.home, startedAt: Date.now() });
  });
  after(() => t.close());

  test('devices without --port uses runtime.json (config.json names another port)', async () => {
    writeFileSync(join(t.home, 'config.json'), JSON.stringify({ port: 1 }));
    const r = await run(CLI, ['devices'], { RESURRECTION_HOME: t.home });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /연결된 태블릿이 없습니다/);
  });

  test('pair piped (not a terminal): no code or QR on stdout, page not opened (NO_OPEN), code minted for the terminal hint', async () => {
    const r = await run(CLI, ['pair'], { RESURRECTION_HOME: t.home });
    assert.equal(r.code, 0, r.err);
    const code = t.server.activePairingCode();
    assert.ok(code, 'a code exists (NO_OPEN means terminal-only pairing)');
    assert.ok(!r.out.includes(code!.code), 'the code is not written to a pipe/log');
    assert.match(r.out, /터미널에서 npm run pair/);
  });

  test('revoke unknown id: plain words and the next command', async () => {
    const r = await run(CLI, ['revoke', 'nope'], { RESURRECTION_HOME: t.home });
    assert.equal(r.code, 1);
    assert.match(r.err, /그런 태블릿이 없습니다: nope/);
    assert.match(r.err, /npm run devices/);
  });

  test('a home with another secret: "different home", never raw JSON', async () => {
    const other = tempDir('rz-other-home-');
    try {
      writeFileSync(join(other, 'local-secret'), 'c'.repeat(64) + '\n', { mode: 0o600 });
      const r = await run(CLI, ['devices', '--port', String(t.port)], { RESURRECTION_HOME: other });
      assert.equal(r.code, 1);
      assert.match(r.err, /다른 홈 폴더로 실행 중/);
      assert.doesNotMatch(r.err, /\{"ok"/);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  test('server down and a foreign program on the port are told apart', async () => {
    const other = tempDir('rz-down-home-');
    const foreign = createHttp((_q, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true,"devices":[]}'));
    await new Promise<void>((r) => foreign.listen(0, '127.0.0.1', () => r()));
    const fport = (foreign.address() as AddressInfo).port;
    try {
      writeFileSync(join(other, 'local-secret'), t.server.localSecret + '\n', { mode: 0o600 });
      writeFileSync(join(other, 'config.json'), JSON.stringify({ port: 1 }));
      const down = await run(CLI, ['devices'], { RESURRECTION_HOME: other });
      assert.equal(down.code, 1);
      assert.match(down.err, /Resurrection이 꺼져 있습니다/);
      const f = await run(CLI, ['devices', '--port', String(fport)], { RESURRECTION_HOME: other });
      assert.equal(f.code, 1);
      assert.match(f.err, /증명을 내놓지 않았습니다/, 'a 200 without proof is not believed');
    } finally {
      foreign.close();
      rmSync(other, { recursive: true, force: true });
    }
  });

  test('--help for each command, exit 0', async () => {
    for (const c of ['pair', 'devices', 'revoke', 'status']) {
      const r = await run(CLI, [c, '--help'], { RESURRECTION_HOME: t.home });
      assert.equal(r.code, 0);
      assert.match(r.out, /사용법/);
      assert.match(r.out, /예:/);
    }
    const d = await run(DOCTOR, ['--help'], { RESURRECTION_HOME: t.home });
    assert.equal(d.code, 0);
    assert.match(d.out, /읽기 전용/);
    // pair --help names the address of the running Resurrection, not always 8787
    const p = await run(CLI, ['pair', '--help'], { RESURRECTION_HOME: t.home });
    assert.match(p.out, new RegExp(`localhost:${t.port} \\(지금 켜져 있는 Resurrection의 주소\\)`));
    assert.doesNotMatch(p.out, /\{\{ADDR\}\}/);
    const empty = tempDir('rz-help-');
    try {
      const q = await run(CLI, ['pair', '--help'], { RESURRECTION_HOME: empty });
      assert.match(q.out, /localhost:8787 \(기본 포트/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test('doctor finds the server via runtime.json and says it proved the secret (--verbose)', async () => {
    const r = await run(DOCTOR, ['--verbose'], { RESURRECTION_HOME: t.home });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, new RegExp(`포트 ${t.port}: 실행 중인 Resurrection의 runtime.json`));
    assert.match(r.out, /연결 정보를 증명했습니다/);
  });

  test('doctor in plain words: no internals, the extension and coding-agent items', async () => {
    const settings = join(t.home, 'claude-settings.json');
    writeFileSync(settings, '{}');
    const r = await run(DOCTOR, [], { RESURRECTION_HOME: t.home, RESURRECTION_CLAUDE_SETTINGS: settings });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, new RegExp(`\\[2\\] Resurrection \\(포트 ${t.port}`));
    assert.doesNotMatch(r.out, /runtime\.json|Resurrection: pid|연결 정보|, host /, 'internals only with --verbose');
    assert.doesNotMatch(r.out, /스텔스 모드: 꺼짐/);
    // The test server runs without the media module; extensionLine() is unit-tested in doctor.test.ts.
    assert.match(r.out, /\[5\] Chrome 확장 프로그램\n\s+Resurrection의 영상 기능\(media 모듈\)이 꺼져 있어/);
    assert.match(r.out, /\[6\] 코딩 에이전트 연결\n\s+Claude Code 안 됨 → npm run hooks -- install --apply/);
    assert.match(r.out, /\[7\] 다음 단계/);
  });

  test('status: signed GET /local/<module>/status, proven JSON only (replaces curl with the secret header)', async () => {
    const r = await run(CLI, ['status'], { RESURRECTION_HOME: t.home });
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out).port, t.port);
    const off = await run(CLI, ['status', 'nosuch'], { RESURRECTION_HOME: t.home });
    assert.equal(off.code, 1);
    assert.match(off.err, /꺼져 있거나/);
    assert.equal((await run(CLI, ['status', '../core'], { RESURRECTION_HOME: t.home })).code, 2);
  });

  test('localCall talks signed (no secret on the wire)', async () => {
    const r = await localCall({ port: t.port, secret: t.server.localSecret, method: 'GET', path: '/local/core/status' });
    assert.equal(r.kind, 'ok');
  });
});

test('doctor next steps for the new outcomes and an autostart job elsewhere', () => {
  const base: DoctorFacts = {
    port: 8787,
    bindHost: '0.0.0.0',
    addresses: [{ iface: 'en0', address: '192.168.0.2', kind: 'private' }],
    listeningLoopback: true,
    listeningOn: { '192.168.0.2': true },
    firewall: null,
    api: 'ok',
    deviceCount: 1,
    connections: 1,
    build: 'b',
  };
  assert.match(nextSteps({ ...base, api: 'other-home' })[0]!, /다른 홈 폴더/);
  assert.match(nextSteps({ ...base, api: 'old-server' })[0]!, /오래된 버전/);
  assert.match(nextSteps({ ...base, api: 'not-resurrection' })[0]!, /증명을 내놓지 않았습니다/);
  assert.ok(nextSteps({ ...base, autostartElsewhere: { home: true, port: false } }).some((s) => s.includes('다른 홈 폴더를 씁니다')));
  assert.ok(nextSteps({ ...base, autostartElsewhere: { home: false, port: true } }).some((s) => s.includes('포트와 지금 보는 포트가 다릅니다')));
});

test('plist environment and target lines', () => {
  const xml = `<plist><dict><key>EnvironmentVariables</key>\n<dict>\n<key>PATH</key>\n<string>/bin</string>\n<key>RESURRECTION_HOME</key>\n<string>/Users/a &amp; b/rz</string>\n</dict><key>RunAtLoad</key><true/></dict></plist>`;
  assert.equal(plistEnvValue(xml, 'RESURRECTION_HOME'), '/Users/a & b/rz');
  assert.equal(plistEnvValue(xml, 'NOPE'), null);
  assert.deepEqual(targetLines(null, { home: '/h', port: 1 }), []);
  assert.equal(targetLines({ home: '/h', port: 8787, portSource: 'config' }, { home: '/h', port: 8787 }).length, 1);
  assert.match(targetLines({ home: '/h', port: 8787, portSource: 'config' }, { home: '/x', port: 8787 }).join('\n'), /다릅니다/);
});
