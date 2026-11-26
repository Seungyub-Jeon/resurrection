import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  autostartSummary,
  buildPlist,
  LABEL,
  parseLaunchctlPrint,
  planInstall,
  planUninstall,
  plistMainPath,
  plistNodePath,
  plainStatus,
  servicePath,
  type AutostartStatus,
} from '../src/host/autostart-logic.js';
import { readAutostartStatus, runAutostart, type AutostartDeps } from '../src/host/autostart.js';
import { nextSteps, type DoctorFacts } from '../src/host/doctor-logic.js';
import { tempDir } from './helpers.js';

const NODE = '/Users/u/.local/share/mise/installs/node/22.23.5/bin/node';
const PRINT_RUNNING = `gui/501/app.resurrection.server = {
\tactive count = 1
\tpath = /Users/u/Library/LaunchAgents/app.resurrection.server.plist
\ttype = LaunchAgent
\tstate = running

\tprogram = ${NODE}
\targuments = {
\t\t${NODE}
\t\t/p/dist/src/host/main.js
\t}

\tpid = 4242
\timmediate reason = speculative
\tlast exit code = (never exited)
\tendpoints = {
\t\tpid = 1
\t}
}
`;

describe('plist', () => {
  const xml = buildPlist({ label: LABEL, nodePath: NODE, projectDir: '/Users/u/Project/A & B', rzHome: '/Users/u/.resurrection' });

  test('has the launchd keys the server needs', () => {
    assert.match(xml, /<key>Label<\/key>\s*<string>app\.resurrection\.server<\/string>/);
    assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(xml, /<key>KeepAlive<\/key>\s*<true\/>/);
    assert.match(xml, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
    assert.ok(xml.includes('<string>/Users/u/Project/A &amp; B/dist/src/host/main.js</string>'), 'escaped');
    assert.ok(xml.includes('<string>/Users/u/.resurrection/logs/launchd.out.log</string>'));
    assert.ok(xml.includes('<string>/Users/u/.resurrection/logs/launchd.err.log</string>'));
    assert.ok(xml.includes(`<string>${servicePath(NODE)}</string>`));
    assert.doesNotMatch(xml, /RESURRECTION_HOME/, 'only when the user set it');
    assert.doesNotMatch(xml, /\/Users\/(?!u\/)/, 'no home folder but the given one');
  });

  test('PATH starts with the node folder and has the standard paths once', () => {
    assert.equal(servicePath(NODE), '/Users/u/.local/share/mise/installs/node/22.23.5/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin');
    assert.equal(servicePath('/usr/local/bin/node'), '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin');
  });

  test('RESURRECTION_HOME is carried when set; node path reads back', () => {
    const x = buildPlist({ label: LABEL, nodePath: '/a<b>/node', projectDir: '/p', rzHome: '/h', rzHomeEnv: '/h' });
    assert.match(x, /<key>RESURRECTION_HOME<\/key>\s*<string>\/h<\/string>/);
    assert.equal(plistNodePath(x), '/a<b>/node');
    assert.equal(plistNodePath(xml), NODE);
    assert.equal(plistNodePath('<plist/>'), null);
    assert.equal(plistMainPath(x), '/p/dist/src/host/main.js');
    assert.equal(plistMainPath('<plist/>'), null);
  });
});

describe('launchctl print parsing', () => {
  test('running service', () => {
    assert.deepEqual(parseLaunchctlPrint(PRINT_RUNNING), { state: 'running', pid: 4242, lastExitCode: null });
  });
  test('stopped service with an exit code', () => {
    const out = 'x = {\n\tstate = not running\n\tlast exit code = 78: EX_CONFIG\n}\n';
    assert.deepEqual(parseLaunchctlPrint(out), { state: 'not running', pid: null, lastExitCode: 78 });
    assert.deepEqual(parseLaunchctlPrint(''), { state: null, pid: null, lastExitCode: null });
  });
});

describe('plans', () => {
  const plist = { label: LABEL, nodePath: NODE, projectDir: '/p', rzHome: '/h' };
  test('install updates an existing registration, then bootstraps', () => {
    const steps = planInstall({
      uid: 501,
      launchAgentsDir: '/LA',
      plist,
      current: { label: LABEL, loaded: true, plistExists: true },
    });
    assert.deepEqual(
      steps.map((s) => s.kind + ':' + ('target' in s ? s.target : 'path' in s ? s.path : '')),
      [
        `bootout:gui/501/${LABEL}`,
        'mkdir:/h/logs',
        'mkdir:/LA',
        `write:/LA/${LABEL}.plist`,
        `bootstrap:/LA/${LABEL}.plist`,
      ],
    );
  });
  test('fresh install has no bootout; uninstall boots out and removes the plist', () => {
    const steps = planInstall({ uid: 501, launchAgentsDir: '/LA', plist, current: { label: LABEL, loaded: false, plistExists: false } });
    assert.equal(steps.filter((s) => s.kind === 'bootout' || s.kind === 'remove').length, 0);
    const un = planUninstall(501, '/LA', { label: LABEL, loaded: true, plistExists: true });
    assert.deepEqual(
      un.map((s) => s.kind),
      ['bootout', 'remove'],
    );
  });
});

describe('summary and doctor', () => {
  const st = (o: Partial<AutostartStatus>): AutostartStatus => ({
    platform: 'darwin',
    label: LABEL,
    plistPath: '/LA/x.plist',
    plistExists: true,
    loaded: true,
    info: { state: 'running', pid: 9, lastExitCode: null },
    plistNode: NODE,
    currentNode: NODE,
    logs: { out: '/o', err: '/e' },
    ...o,
  });
  test('one line per situation', () => {
    assert.equal(autostartSummary(st({})), '자동 시작: 실행 중, pid 9');
    assert.match(autostartSummary(st({ loaded: false, plistExists: false, info: null })), /등록 안 됨 \(npm run autostart -- install\)/);
    assert.match(autostartSummary(st({ currentNode: '/new/node' })), /node 경로가 지금 node와 다름/);
    assert.match(autostartSummary(st({ info: { state: 'not running', pid: null, lastExitCode: 1 } })), /실행 중 아님, 마지막 종료 코드 1/);
    assert.match(autostartSummary(st({ platform: 'linux' })), /macOS에서만/);
    assert.match(autostartSummary(null), /macOS에서만/);
  });
  test('doctor next steps mention node mismatch', () => {
    const facts: DoctorFacts = {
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
    assert.ok(!nextSteps(facts).some((s) => s.includes('autostart')), 'no autostart facts, no line');
    assert.ok(nextSteps({ ...facts, autostart: { loaded: true, nodeMismatch: true } }).some((s) => s.includes('node 경로')));
    const down = nextSteps({ ...facts, listeningLoopback: false, autostart: { loaded: true, nodeMismatch: false } });
    assert.match(down[0]!, /autostart -- status/);
    assert.ok(nextSteps({ ...facts, autostart: { loaded: true, nodeMismatch: false, folderMismatch: true } }).some((s) => s.includes('다른 폴더의 Resurrection')));
  });
  test('a job registered from another repository folder is reported (status, doctor line)', () => {
    const moved = st({ plistMain: '/old/dist/src/host/main.js', currentMain: '/new/dist/src/host/main.js' });
    assert.match(autostartSummary(moved), /저장소 폴더가 지금 폴더와 다름/);
    assert.ok(plainStatus(moved).next.some((l) => l.includes('/old/dist/src/host/main.js') && l.includes('npm run autostart -- install')));
    const same = st({ plistMain: '/p/dist/src/host/main.js', currentMain: '/p/dist/src/host/main.js' });
    assert.doesNotMatch(autostartSummary(same), /저장소 폴더/);
    assert.ok(!plainStatus(same).next.some((l) => l.includes('다른 폴더')));
  });
});

describe('runAutostart with a fake launchctl and temp folders', () => {
  let root: string;
  let calls: string[][];
  let loadedSet: Set<string>;
  let out: string[];
  let deps: AutostartDeps;

  beforeEach(() => {
    root = tempDir('rz-autostart-');
    calls = [];
    loadedSet = new Set();
    out = [];
    const projectDir = join(root, 'project');
    mkdirSync(join(projectDir, 'dist', 'src', 'host'), { recursive: true });
    writeFileSync(join(projectDir, 'dist', 'src', 'host', 'main.js'), '');
    deps = {
      platform: 'darwin',
      uid: 501,
      launchAgentsDir: join(root, 'LaunchAgents'),
      projectDir,
      nodePath: NODE,
      rzHome: join(root, 'rzhome'),
      userHome: join(root, 'user'),
      currentPort: 8787,
      launchctl: async (args) => {
        calls.push(args);
        const label = (args[1] ?? '').split('/')[2] ?? '';
        if (args[0] === 'print') return loadedSet.has(label) ? { code: 0, stdout: PRINT_RUNNING, stderr: '' } : { code: 113, stdout: '', stderr: 'Could not find service' };
        if (args[0] === 'bootout') {
          const had = loadedSet.delete(label);
          return { code: had ? 0 : 3, stdout: '', stderr: '' };
        }
        if (args[0] === 'bootstrap') {
          const xml = readFileSync(args[2]!, 'utf8');
          loadedSet.add(/<key>Label<\/key>\s*<string>([^<]+)</.exec(xml)![1]!);
          return { code: 0, stdout: '', stderr: '' };
        }
        return { code: 1, stdout: '', stderr: 'unexpected' };
      },
      sleep: async () => undefined,
      out: (s) => out.push(s),
      err: (s) => out.push('ERR ' + s),
    };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test('install registers the label', async () => {
    assert.equal(await runAutostart(['install'], deps), 0);
    const p = join(deps.launchAgentsDir, `${LABEL}.plist`);
    assert.equal(plistNodePath(readFileSync(p, 'utf8')), NODE);
    assert.equal(statSync(p).mode & 0o777, 0o644);
    assert.ok(existsSync(join(deps.rzHome, 'logs')), 'log folder created before bootstrap');
    assert.ok(loadedSet.has(LABEL));
    const bootstrapIdx = calls.findIndex((c) => c[0] === 'bootstrap');
    assert.deepEqual(calls[bootstrapIdx], ['bootstrap', 'gui/501', p]);
    assert.ok(out.some((l) => l.includes('켜져 있음')), out.join('\n'));
  });

  test('install again updates (bootout then bootstrap)', async () => {
    await runAutostart(['install'], deps);
    calls = [];
    assert.equal(await runAutostart(['install'], deps), 0);
    const kinds = calls.filter((c) => c[0] !== 'print').map((c) => c[0] + ' ' + c[1]);
    assert.deepEqual(kinds, [`bootout gui/501/${LABEL}`, 'bootstrap gui/501']);
  });

  test('--dry-run runs nothing and writes nothing', async () => {
    assert.equal(await runAutostart(['install', '--dry-run'], deps), 0);
    assert.deepEqual(calls, [], 'launchctl never called');
    assert.equal(existsSync(deps.launchAgentsDir), false);
    assert.equal(existsSync(join(deps.rzHome, 'logs')), false);
    const plain = out.join('\n');
    assert.match(plain, /맥에 로그인하면 Resurrection이 저절로 켜지도록 파일 1개를 씁니다\(.*app\.resurrection\.server\.plist\)\. 이미 등록된 것이 있으면 새것으로 바꿉니다\./);
    assert.match(plain, /아직 아무것도 바꾸지 않았습니다/);
    assert.doesNotMatch(plain, /launchctl|<key>/, 'commands and the plist only with --verbose');
    out = [];
    assert.equal(await runAutostart(['install', '--dry-run', '--verbose'], deps), 0);
    assert.deepEqual(calls, []);
    const text = out.join('\n');
    assert.match(text, /launchctl bootstrap gui\/501 /);
    assert.match(text, /\(등록되어 있으면\) launchctl bootout gui\/501\/app\.resurrection\.server/);
    assert.match(text, /<key>KeepAlive<\/key>/);
    calls = [];
    assert.equal(await runAutostart(['uninstall', '--dry-run'], deps), 0);
    assert.deepEqual(calls, []);
  });

  test('install stops when the build is missing', async () => {
    rmSync(join(deps.projectDir, 'dist'), { recursive: true });
    assert.equal(await runAutostart(['install'], deps), 1);
    assert.ok(out.some((l) => l.includes('npm run build')));
    assert.equal(calls.filter((c) => c[0] !== 'print').length, 0);
  });

  test('non-macOS exits kindly without touching anything', async () => {
    assert.equal(await runAutostart(['install'], { ...deps, platform: 'linux' }), 1);
    assert.ok(out.some((l) => l.includes('macOS')));
    assert.deepEqual(calls, []);
  });

  test('status reports a stale node path', async () => {
    await runAutostart(['install'], deps);
    const s = await readAutostartStatus({ ...deps, nodePath: '/new/node' });
    assert.equal(s.loaded, true);
    assert.equal(s.info!.pid, 4242);
    assert.equal(s.plistNode, NODE);
    out = [];
    assert.equal(await runAutostart(['status'], { ...deps, nodePath: '/new/node' }), 0);
    assert.ok(out.some((l) => l.includes('켜져 있음')), out.join('\n'));
    assert.ok(out.some((l) => l.includes('등록할 때의 Node와 지금 Node가 다릅니다')));
    assert.ok(!out.some((l) => /라벨|plist|pid|종료 코드/.test(l) && !l.includes('--verbose')), 'jargon only with --verbose');
    out = [];
    assert.equal(await runAutostart(['status', '--verbose'], { ...deps, nodePath: '/new/node' }), 0);
    assert.ok(out.some((l) => l.includes('지금 node(/new/node)와 다릅니다')));
    assert.ok(out.some((l) => l.includes('라벨: app.resurrection.server')));
  });

  test('uninstall removes the registration', async () => {
    await runAutostart(['install'], deps);
    assert.equal(await runAutostart(['uninstall'], deps), 0);
    assert.equal(loadedSet.size, 0);
    assert.equal(existsSync(join(deps.launchAgentsDir, `${LABEL}.plist`)), false);
    out = [];
    assert.equal(await runAutostart(['uninstall'], deps), 0);
    assert.ok(out.some((l) => l.includes('등록되어 있지 않습니다')));
  });

  test('unknown subcommand prints usage', async () => {
    assert.equal(await runAutostart([], deps), 2);
    assert.equal(await runAutostart(['frobnicate'], deps), 2);
  });

  test('--help explains every subcommand with examples, exit 0, no launchctl', async () => {
    assert.equal(await runAutostart(['--help'], deps), 0);
    assert.equal(await runAutostart(['status', '-h'], deps), 0);
    const text = out.join('\n');
    assert.match(text, /install/);
    assert.match(text, /예:/);
    assert.deepEqual(calls, []);
  });

  test('status shows the home and port the job runs with, and flags a different home or port', async () => {
    // Plist without RESURRECTION_HOME → <userHome>/.resurrection, port from that home's config.
    await runAutostart(['install'], deps);
    mkdirSync(join(root, 'user', '.resurrection'), { recursive: true });
    writeFileSync(join(root, 'user', '.resurrection', 'config.json'), JSON.stringify({ port: 9001 }));
    const s = await readAutostartStatus(deps);
    assert.deepEqual(s.target, { home: join(root, 'user', '.resurrection'), port: 9001, portSource: 'config' });
    out = [];
    await runAutostart(['status'], deps);
    assert.ok(out.some((l) => l.includes('지금 이 명령이 보는 홈') && l.includes(deps.rzHome)), 'different home flagged without --verbose');
    out = [];
    await runAutostart(['status', '--verbose'], deps);
    assert.ok(out.some((l) => l.includes(`자동 시작 항목의 홈: ${join(root, 'user', '.resurrection')}, 포트 9001`)), out.join('\n'));

    // Plist with RESURRECTION_HOME = the current home; the job's live runtime.json gives its real port.
    const withEnv = { ...deps, rzHomeEnv: deps.rzHome };
    await runAutostart(['install'], withEnv);
    mkdirSync(deps.rzHome, { recursive: true });
    writeFileSync(join(deps.rzHome, 'runtime.json'), JSON.stringify({ pid: process.pid, port: 8800, startedAt: 1 }));
    // The fake launchctl reports pid 4242; ours is process.pid, so runtime.json is not the job's: config/default port.
    const s2 = await readAutostartStatus(withEnv);
    assert.equal(s2.target!.home, deps.rzHome);
    assert.equal(s2.target!.portSource, 'default');
    out = [];
    await runAutostart(['status'], { ...withEnv, currentPort: 8800 });
    assert.ok(out.some((l) => l.includes('지금 보는 주소 끝 숫자(8800)와 다릅니다')), out.join('\n'));
  });

  test('status shows the logs where the job writes them, not under this command\'s home', async () => {
    // Installed with RESURRECTION_HOME=/elsewhere; the status runs with another home.
    await runAutostart(['install'], { ...deps, rzHome: join(root, 'elsewhere'), rzHomeEnv: join(root, 'elsewhere') });
    out = [];
    await runAutostart(['status'], deps);
    const text = out.join('\n');
    assert.ok(text.includes(`기록: ${join(root, 'elsewhere', 'logs', 'launchd.out.log')}`), text);
    assert.ok(!text.includes(join(deps.rzHome, 'logs')), 'not the current home');
  });

  test('not registered: one line and what to do', async () => {
    await runAutostart(['status'], deps);
    const text = out.join('\n');
    assert.match(text, /자동 시작: 등록 안 됨/);
    assert.match(text, /켜려면: npm run autostart -- install/);
    assert.doesNotMatch(text, /plist|라벨/);
  });
});
