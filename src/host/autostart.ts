/*
 * `npm run autostart -- install | uninstall | status [--dry-run]`
 *
 * Registers the server as a launchd LaunchAgent so it starts at login and is
 * restarted if it dies. Writes ~/Library/LaunchAgents/app.resurrection.server.plist
 * and runs `launchctl bootstrap gui/<uid>`. `--dry-run` prints the plist and the steps without running
 * launchctl or touching any file.
 *
 * All side effects go through AutostartDeps (launchctl runner, paths), so
 * tests use a fake runner and temp folders.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveHome } from './core/config.js';
import { loadConfigReadOnly } from './config-read.js';
import { choosePort, readRuntime } from './runtime.js';
import {
  autostartSummary,
  buildPlist,
  describeStep,
  isLoaded,
  LABEL,
  logPaths,
  mainScript,
  nodeMismatch,
  parseLaunchctlPrint,
  planInstall,
  dryRunSummary,
  plainStatus,
  planUninstall,
  plistEnvValue,
  plistMainPath,
  plistNodePath,
  plistPath,
  plistString,
  serviceTarget,
  targetLines,
  type AutostartStatus,
  type AutostartTarget,
  type LabelFacts,
  type PlistInput,
  type Step,
} from './autostart-logic.js';

export type LaunchctlRunner = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface AutostartDeps {
  platform: NodeJS.Platform;
  uid: number;
  launchAgentsDir: string;
  projectDir: string;
  nodePath: string;
  rzHome: string;
  /** RESURRECTION_HOME as set by the user (copied into the plist only when set). */
  rzHomeEnv?: string;
  /** The user's home folder; a plist without RESURRECTION_HOME runs with <userHome>/.resurrection. */
  userHome?: string;
  /** Port the current command is looking at (--port, else runtime.json, else config); for status comparisons. */
  currentPort?: number;
  launchctl: LaunchctlRunner;
  sleep: (ms: number) => Promise<void>;
  out: (s: string) => void;
  err: (s: string) => void;
}

const realLaunchctl: LaunchctlRunner = (args) =>
  new Promise((resolve) => {
    execFile('/bin/launchctl', args, { timeout: 15_000 }, (e, stdout, stderr) => {
      const c = e ? (e as { code?: unknown }).code : 0;
      resolve({ code: typeof c === 'number' ? c : e ? 127 : 0, stdout: String(stdout ?? ''), stderr: String(stderr || (e ? e.message : '')) });
    });
  });

export function defaultDeps(env: NodeJS.ProcessEnv = process.env): AutostartDeps {
  const fromEnv = env.RESURRECTION_HOME && env.RESURRECTION_HOME.trim() ? env.RESURRECTION_HOME : undefined;
  return {
    platform: process.platform,
    uid: typeof process.getuid === 'function' ? process.getuid() : -1,
    launchAgentsDir: join(homedir(), 'Library', 'LaunchAgents'),
    // dist/src/host/autostart.js → project root
    projectDir: fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, ''),
    nodePath: process.execPath,
    rzHome: resolveHome(env),
    rzHomeEnv: fromEnv,
    userHome: homedir(),
    launchctl: realLaunchctl,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    out: (s) => console.log(s),
    err: (s) => console.error(s),
  };
}

function plistInput(d: AutostartDeps): PlistInput {
  return { label: LABEL, nodePath: d.nodePath, projectDir: d.projectDir, rzHome: d.rzHome, rzHomeEnv: d.rzHomeEnv };
}

async function loaded(d: AutostartDeps, label: string): Promise<boolean> {
  return isLoaded((await d.launchctl(['print', serviceTarget(d.uid, label)])).code);
}

async function labelFacts(d: AutostartDeps, label: string, ask: boolean): Promise<LabelFacts> {
  return { label, loaded: ask ? await loaded(d, label) : null, plistExists: existsSync(plistPath(d.launchAgentsDir, label)) };
}

/** Read-only status (runs `launchctl print` only). Used by `status` and `npm run doctor`. */
export async function readAutostartStatus(d: AutostartDeps): Promise<AutostartStatus> {
  const path = plistPath(d.launchAgentsDir, LABEL);
  const logs = logPaths(d.rzHome);
  const base: AutostartStatus = {
    platform: d.platform,
    label: LABEL,
    plistPath: path,
    plistExists: existsSync(path),
    loaded: false,
    info: null,
    plistNode: null,
    currentNode: d.nodePath,
    plistMain: null,
    currentMain: mainScript(d.projectDir),
    logs: { out: logs.out, err: logs.err },
  };
  if (d.platform !== 'darwin') return base;
  if (base.plistExists) {
    try {
      const xml = readFileSync(path, 'utf8');
      base.plistNode = plistNodePath(xml);
      base.plistMain = plistMainPath(xml);
      // The job logs where its plist says, which is not this command's home when the homes differ.
      base.logs = { out: plistString(xml, 'StandardOutPath') ?? logs.out, err: plistString(xml, 'StandardErrorPath') ?? logs.err };
    } catch {
      /* unreadable plist: leave null */
    }
  }
  const pr = await d.launchctl(['print', serviceTarget(d.uid, LABEL)]);
  base.loaded = isLoaded(pr.code);
  if (base.loaded) base.info = parseLaunchctlPrint(pr.stdout);
  if (base.plistExists) base.target = jobTarget(d, path, base.info?.pid ?? null);
  return base;
}

/** Home and port the launchd job uses: the plist's RESURRECTION_HOME (else ~/.resurrection) and its port. */
function jobTarget(d: AutostartDeps, plist: string, jobPid: number | null): AutostartTarget | null {
  let xml: string;
  try {
    xml = readFileSync(plist, 'utf8');
  } catch {
    return null;
  }
  const home = plistEnvValue(xml, 'RESURRECTION_HOME') || join(d.userHome ?? homedir(), '.resurrection');
  const rt = readRuntime(home);
  if (rt && jobPid !== null && rt.pid === jobPid) return { home, port: rt.port, portSource: 'runtime' };
  const c = loadConfigReadOnly(home);
  return { home, port: c.config.port, portSource: c.exists ? 'config' : 'default' };
}

/** Wait until launchd has really dropped a label after bootout (bootstrap right after can fail with EIO). */
async function waitGone(d: AutostartDeps, label: string): Promise<void> {
  for (let i = 0; i < 30; i++) {
    if (!(await loaded(d, label))) return;
    await d.sleep(100);
  }
}

async function execute(d: AutostartDeps, steps: Step[]): Promise<boolean> {
  for (const s of steps) {
    if (s.kind === 'bootout') {
      const r = await d.launchctl(['bootout', s.target]);
      // 3/113 = not loaded: fine.
      if (r.code !== 0 && r.code !== 3 && r.code !== 113) d.err(`  경고: launchctl bootout ${s.target} 실패 (${r.code}): ${r.stderr.trim()}`);
      await waitGone(d, s.label);
    } else if (s.kind === 'remove') {
      rmSync(s.path, { force: true });
    } else if (s.kind === 'mkdir') {
      mkdirSync(s.path, { recursive: true });
    } else if (s.kind === 'write') {
      const tmp = `${s.path}.${process.pid}.tmp`;
      writeFileSync(tmp, s.content, { mode: 0o644 });
      renameSync(tmp, s.path);
    } else if (s.kind === 'bootstrap') {
      const r = await d.launchctl(['bootstrap', s.domain, s.path]);
      if (r.code !== 0) {
        d.err(`  등록하지 못했습니다: launchctl bootstrap ${s.domain} ${s.path} (${r.code}) ${r.stderr.trim()}`);
        return false;
      }
    }
  }
  return true;
}

function printStatus(d: AutostartDeps, s: AutostartStatus, verbose: boolean): void {
  const plain = plainStatus(s);
  const lines = targetLines(s.target, { home: d.rzHome, port: d.currentPort ?? choosePort(d.rzHome, undefined).port });
  d.out('');
  d.out(`  ${plain.line}`);
  // A job on another home or number is worth saying without --verbose (it explains "연결이 안 됨").
  if (!verbose) for (const l of lines.slice(1)) d.out(`  ${l}`);
  for (const l of plain.next) d.out(`  ${l}`);
  if (s.plistExists) d.out(`  기록: ${s.logs.out}`);
  if (verbose) {
    d.out('');
    d.out(`  ${autostartSummary(s)}`);
    d.out(`  라벨: ${s.label}`);
    d.out(`  plist: ${s.plistPath}${s.plistExists ? '' : ' (없음)'}`);
    if (s.loaded && s.info) {
      d.out(`  상태: ${s.info.state ?? '알 수 없음'}${s.info.pid ? `, pid ${s.info.pid}` : ''}`);
      d.out(`  마지막 종료 코드: ${s.info.lastExitCode ?? '없음(종료한 적 없음)'}`);
    }
    if (s.plistNode) d.out(`  plist의 node: ${s.plistNode}${nodeMismatch(s) ? `  ← 지금 node(${s.currentNode})와 다릅니다. npm run autostart -- install 로 갱신하세요.` : ''}`);
    for (const l of lines) d.out(`  ${l}`);
    d.out(`  로그: ${s.logs.out}`);
    d.out(`        ${s.logs.err}`);
  } else if (s.plistExists || s.loaded) d.out('  자세히(라벨, 실행 번호, 종료 코드): npm run autostart -- status --verbose');
  d.out('');
}

const USAGE = `사용법: npm run autostart -- install | uninstall | status  [--dry-run] [--verbose]

  맥에 로그인하면 Resurrection이 저절로 켜지게 등록하거나 해제합니다(macOS launchd).
  꺼지면 10초 뒤 다시 켜집니다.

  install     등록합니다(이미 있으면 새것으로 바꿉니다). 지금의 Node 위치와 RESURRECTION_HOME 을 기록합니다.
  uninstall   해제하고 Resurrection도 멈춥니다.
  status      켜져 있음 / 등록만 됨 / 등록 안 됨, 그리고 다음에 할 일.
  --dry-run   아무것도 바꾸지 않고 무엇을 할지만 보여줍니다.
  --verbose   실행할 명령, 등록 파일(plist) 내용, 라벨, 실행 번호(pid), 종료 코드까지 자세히
  -h, --help  이 도움말

  예:
    npm run autostart -- status
    npm run autostart -- install --dry-run
    npm run autostart -- install`;

/** Runs the command; returns the process exit code. */
export async function runAutostart(argv: string[], d: AutostartDeps): Promise<number> {
  const cmd = argv.find((a) => !a.startsWith('-'));
  const dry = argv.includes('--dry-run');
  const verbose = argv.includes('--verbose') || argv.includes('-v');
  if (argv.includes('--help') || argv.includes('-h')) {
    d.out(USAGE);
    return 0;
  }
  if (cmd !== 'install' && cmd !== 'uninstall' && cmd !== 'status') {
    d.out(USAGE);
    return 2;
  }
  if (d.platform !== 'darwin') {
    d.out('자동 시작은 지금 macOS(launchd)에서만 지원합니다.');
    d.out('다른 운영체제에서는 로그인할 때 이 폴더에서 `npm start`가 실행되도록 직접 설정하세요.');
    return 1;
  }

  if (cmd === 'status') {
    printStatus(d, await readAutostartStatus(d), verbose);
    return 0;
  }

  if (cmd === 'install') {
    const script = mainScript(d.projectDir);
    if (!existsSync(script)) {
      d.err(`빌드 산출물이 없습니다: ${script}`);
      d.err('먼저 `npm run build`를 실행한 뒤 다시 시도하세요.');
      return 1;
    }
    const input = plistInput(d);
    // --dry-run never asks launchctl (strictly no side effects); bootouts are shown as conditional.
    const current = await labelFacts(d, LABEL, !dry);
    const steps = planInstall({ uid: d.uid, launchAgentsDir: d.launchAgentsDir, plist: input, current });
    if (dry) {
      d.out('');
      for (const l of dryRunSummary(plistPath(d.launchAgentsDir, LABEL), logPaths(d.rzHome).dir)) d.out(`  ${l}`);
      if (verbose) {
        d.out('');
        d.out('  실제로는 다음을 실행합니다:');
        for (const s of steps) d.out(`    ${describeStep(s, true)}`);
        d.out('');
        d.out(`  쓸 plist (${plistPath(d.launchAgentsDir, LABEL)}):`);
        d.out('');
        d.out(buildPlist(input));
      }
      d.out('');
      d.out('  아직 아무것도 바꾸지 않았습니다(--dry-run). 실제로 하려면: npm run autostart -- install');
      if (!verbose) d.out('  자세히(실행할 명령과 파일 내용): npm run autostart -- install --dry-run --verbose');
      return 0;
    }
    if (current.loaded) d.out('  이미 등록되어 있어 새것으로 바꿉니다.');
    if (!(await execute(d, steps))) return 1;
    d.out('  등록했습니다. 맥에 로그인하면 Resurrection이 저절로 켜지고, 꺼지면 10초 뒤 다시 켜집니다.');
    d.out('  이제 npm start 는 따로 하지 않습니다(같은 주소를 두고 부딪힙니다). 직접 켜려면 먼저 npm run autostart -- uninstall.');
    // Give launchd a moment so the status shows the pid.
    await d.sleep(500);
    printStatus(d, await readAutostartStatus(d), verbose);
    return 0;
  }

  // uninstall
  const current = await labelFacts(d, LABEL, !dry);
  const steps = planUninstall(d.uid, d.launchAgentsDir, current);
  if (dry) {
    d.out('');
    d.out(steps.length ? '  자동 시작을 해제하고, 등록 파일이 있으면 지웁니다. 실행 중인 Resurrection도 멈춥니다.' : '  할 일이 없습니다(자동 시작이 등록되어 있지 않습니다).');
    if (verbose) for (const s of steps) d.out(`    ${describeStep(s, true)}`);
    d.out('  아직 아무것도 바꾸지 않았습니다(--dry-run). 실제로 하려면: npm run autostart -- uninstall');
    d.out('');
    return 0;
  }
  if (!current.loaded && !current.plistExists) {
    d.out('  자동 시작이 등록되어 있지 않습니다.');
    return 0;
  }
  if (!(await execute(d, steps))) return 1;
  d.out('  자동 시작을 해제했습니다. Resurrection도 멈췄습니다. 필요하면 npm start 로 직접 켜세요.');
  return 0;
}

const invokedDirectly = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  void runAutostart(process.argv.slice(2), defaultDeps()).then((code) => process.exit(code));
}
