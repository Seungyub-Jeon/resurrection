/*
 * `npm run doctor` — read-only diagnosis for "the tablet can't connect".
 *
 * Prints the Mac's LAN addresses and the URL to open on the tablet, whether the
 * server is listening, the application-firewall state (readable without
 * privileges), the paired devices (via the running server's local API) and
 * launchd auto-start state (`launchctl print`, read-only) and
 * plain-language next steps. It changes nothing: it never writes a file, never
 * mints a pairing code and never touches a setting. Works with the server down.
 *
 * Also: the Chrome extension (state from the running server) and whether each
 * coding agent's hooks point at this repository (read-only look at their config).
 *
 * Flags: --port <n>   (default: the running server's runtime.json, else config.json, else 8787)
 *        --verbose    also print internals (pid, runtime.json, bind address, proof)
 */
import { existsSync, readFileSync } from 'node:fs';
import { networkInterfaces, hostname, homedir } from 'node:os';
import { connect } from 'node:net';
import { dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { homePaths, resolveHome } from './core/config.js';
import { loadConfigReadOnly } from './config-read.js';
import { defaultDeps as autostartDeps, readAutostartStatus } from './autostart.js';
import { autostartSummary, folderMismatch, nodeMismatch, targetLines, type AutostartStatus } from './autostart-logic.js';
import { localCall } from './local-client.js';
import { parseArgs as hookArgs } from './hooks.js';
import { plan } from './modules/agents/install.js';
import { choosePort, portSourceKo } from './runtime.js';
import {
  addressNote,
  agentHookLine,
  collectLanAddresses,
  extensionLastLine,
  extensionLine,
  nextSteps,
  parseFirewallFlag,
  parseFirewallGlobal,
  primaryAddress,
  relativeTimeKo,
  tabletApproveLines,
  tabletUrl,
  type AgentHookFacts,
  type DoctorFacts,
  type ExtFacts,
  type FirewallInfo,
} from './doctor-logic.js';

const FIREWALL_TOOL = '/usr/libexec/ApplicationFirewall/socketfilterfw';

function canConnect(host: string, port: number, timeoutMs = 1200): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host, port });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.on('connect', () => done(true));
    s.on('error', () => done(false));
  });
}

function run(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 3000 }, (err, stdout, stderr) => resolve(err ? null : `${stdout}${stderr}`));
  });
}

async function readFirewall(): Promise<FirewallInfo | null> {
  if (process.platform !== 'darwin' || !existsSync(FIREWALL_TOOL)) return null;
  const g = await run(FIREWALL_TOOL, ['--getglobalstate']);
  if (g === null) return null;
  const global = parseFirewallGlobal(g);
  const stealthOut = await run(FIREWALL_TOOL, ['--getstealthmode']);
  return { state: global.state, blockAll: global.blockAll, stealth: stealthOut === null ? null : parseFirewallFlag(stealthOut) };
}

/** Read each coding agent's hook config (never writes) and say whether ours is in place. */
function readAgentHooks(): AgentHookFacts[] {
  const a = hookArgs(['status']);
  const label: Record<string, string> = { claude: 'Claude Code', codex: 'Codex CLI', agy: 'Antigravity' };
  const out: AgentHookFacts[] = [];
  for (const agent of a.agents) {
    const { file, overridden } = a.paths[agent];
    const name = label[agent] ?? agent;
    if (!existsSync(file)) {
      // Only Claude Code is always listed; the others only when they are installed.
      if (agent === 'claude') out.push({ label: name, state: overridden || existsSync(dirname(file)) ? 'none' : 'no-agent' });
      else if (existsSync(dirname(file))) out.push({ label: name, state: 'none' });
      continue;
    }
    try {
      const text = readFileSync(file, 'utf8');
      const doc = text.trim() ? JSON.parse(text) : undefined;
      const p = plan(agent, doc, a.bridge);
      const keep = p.changes.filter((c) => c.kind === 'keep').length;
      const upd = p.changes.filter((c) => c.kind === 'update').length;
      out.push({ label: name, state: keep === p.changes.length ? 'installed' : keep || upd ? 'partial' : 'none' });
    } catch {
      out.push({ label: name, state: 'unreadable' });
    }
  }
  return out;
}

const HELP = `사용법: npm run doctor [-- --port <포트>] [-- --verbose]

  "태블릿이 접속이 안 돼요" 진단. 읽기 전용입니다: 파일·설정을 바꾸지 않고 연결 코드도 만들지 않습니다.
  이 맥의 LAN 주소와 태블릿에서 열 주소, Resurrection 응답 여부(그리고 그 Resurrection이 진짜 이 홈의
  Resurrection인지), 방화벽, 연결된 태블릿, Chrome 확장 프로그램, 코딩 에이전트 연결,
  자동 시작 상태와 다음에 할 일을 보여줍니다.

  --port <포트>    이 포트를 진단 (생략하면 실행 중인 Resurrection을 runtime.json 으로 찾고, 없으면 config.json)
  --verbose        내부 정보(pid, runtime.json, 듣는 주소 등)도 보여줌
  -h, --help       이 도움말

  예:
    npm run doctor
    npm run doctor -- --port 8798`;

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP);
    process.exit(0);
  }
  const pi = argv.indexOf('--port');
  const verbose = argv.includes('--verbose') || argv.includes('-v');
  const home = resolveHome();
  const paths = homePaths(home);
  const cfg = loadConfigReadOnly(home);
  const config = cfg.config;
  const flagPort = pi >= 0 ? Number(argv[pi + 1]) : undefined;
  if (flagPort !== undefined && (!Number.isInteger(flagPort) || flagPort <= 0 || flagPort > 65535)) {
    console.error('--port 값이 올바르지 않습니다.');
    process.exit(2);
  }
  const choice = choosePort(home, flagPort);
  const port = choice.port;
  const note = cfg.unreadable ? ' (설정 파일을 읽지 못해 기본값 사용)' : !cfg.exists && choice.source !== 'flag' && choice.source !== 'runtime' ? ' (설정 파일 없음, 기본값)' : '';
  const now = Date.now();
  const out = (s = '') => console.log(s);

  out('');
  out('  Resurrection 진단 (읽기 전용: 아무것도 바꾸지 않습니다)');
  out('');

  // 1. addresses
  const addresses = collectLanAddresses(networkInterfaces() as any);
  out(`  [1] 이 맥 (${hostname().replace(/\.local$/, '')})의 LAN 주소`);
  if (!addresses.length) out('      없음. Wi-Fi 또는 이더넷에 연결되어 있지 않습니다.');
  const primary = primaryAddress(addresses);
  for (const a of addresses) {
    const tag = a === primary ? '  <- 태블릿에서 이 주소를 여세요' : '';
    out(`      ${a.address.padEnd(15)} ${a.iface}${addressNote(a.kind)}${tag}`);
  }
  if (primary) out(`      태블릿 주소: ${tabletUrl(primary.address, port)}`);
  out('');

  // 2. listening
  const listeningLoopback = await canConnect('127.0.0.1', port);
  const listeningOn: { [a: string]: boolean } = {};
  for (const a of addresses) listeningOn[a.address] = await canConnect(a.address, port);
  out(verbose ? `  [2] Resurrection (포트 ${port}: ${portSourceKo(choice.source)}${note}, host ${config.host}, 홈 ${home})` : `  [2] Resurrection (포트 ${port}${note}, 폴더 ${home})`);
  if (choice.runtime) {
    const since = new Date(choice.runtime.startedAt).toLocaleString('ko-KR');
    out(verbose ? `      실행 중인 Resurrection: pid ${choice.runtime.pid}, 포트 ${choice.runtime.port}, ${since} 시작` : `      실행 중인 Resurrection: 포트 ${choice.runtime.port}, ${since} 시작`);
  } else if (choice.source !== 'flag') {
    out(verbose ? '      runtime.json 없음 (이 홈으로 실행 중인 Resurrection이 없거나, 이 기능보다 오래된 Resurrection입니다)' : '      이 폴더로 켜 둔 Resurrection이 없습니다.');
  }
  out(`      127.0.0.1:${port}  ${listeningLoopback ? '응답함' : '응답 없음 (Resurrection이 꺼져 있음)'}`);
  for (const a of addresses) out(`      ${a.address}:${port}  ${listeningOn[a.address] ? '응답함' : '응답 없음'}`);
  if (listeningLoopback) out('      (이 맥 안에서의 확인입니다. 공유기와 방화벽 너머의 도달 여부는 태블릿에서만 알 수 있습니다.)');
  let autostart: AutostartStatus | null = null;
  try {
    autostart = await readAutostartStatus(autostartDeps());
  } catch {
    autostart = null;
  }
  out(`      ${autostartSummary(autostart)}`);
  for (const l of targetLines(autostart?.target, { home, port })) out(`      ${l}`);
  out('');

  // 3. firewall
  const firewall = await readFirewall();
  out('  [3] macOS 방화벽');
  if (!firewall) out('      읽을 수 없음 (macOS가 아니거나 도구가 없습니다).');
  else {
    const label = firewall.state === 'on' ? (firewall.blockAll ? '켜짐, 모든 수신 연결 차단' : '켜짐') : firewall.state === 'off' ? '꺼짐' : '알 수 없음';
    out(`      상태: ${label}`);
    // Stealth mode only matters when on (the Mac ignores pings); "off" is just noise.
    if (firewall.stealth) out('      스텔스 모드: 켜짐');
  }
  out('');

  // 4. devices via the running server
  let api: DoctorFacts['api'] = 'down';
  let deviceCount: number | null = null;
  let connections: number | null = null;
  let build: string | null = null;
  let ext: ExtFacts | null | undefined = null;
  out('  [4] 연결된 태블릿');
  if (!listeningLoopback) {
    out('      Resurrection이 꺼져 있어 확인할 수 없습니다.');
  } else if (!existsSync(paths.localSecret)) {
    api = 'no-secret';
    out(`      연결 정보 파일이 없어 확인할 수 없습니다${verbose ? ` (${paths.localSecret})` : ''}.`);
  } else {
    const secret = readFileSync(paths.localSecret, 'utf8').trim();
    const st = await localCall({ port, secret, method: 'GET', path: '/local/core/status', timeoutMs: 3000 });
    if (st.kind === 'ok' && st.status === 200 && st.body && st.body.ok === true) {
      api = 'ok';
      if (verbose) out('      Resurrection이 이 홈의 연결 정보를 증명했습니다(진짜 이 홈의 Resurrection).');
      ext = st.body.ext && typeof st.body.ext === 'object' ? (st.body.ext as ExtFacts) : undefined;
      build = typeof st.body.build === 'string' ? st.body.build : null;
      connections = typeof st.body.connections === 'number' ? st.body.connections : null;
      const list = (Array.isArray(st.body.devices) ? st.body.devices : []) as Array<{ id: string; name: string; lastSeen: number; connected: boolean }>;
      deviceCount = list.length;
      if (!list.length) out('      없음.');
      for (const d of list) out(`      ${verbose ? `${d.id}  ` : ''}${String(d.name).padEnd(20)}  ${d.connected ? '지금 연결됨' : `연결 안 됨, 마지막 ${relativeTimeKo(d.lastSeen, now)}`}`);
      if (connections !== null) out(`      현재 연결 ${connections}개`);
      if (build === 'missing') out('      주의: 클라이언트가 빌드되지 않았습니다 (npm run build).');
    } else if (st.kind === 'other-home') {
      api = 'other-home';
      out(`      포트 ${port}의 Resurrection은 다른 폴더로 실행 중입니다. 지금 폴더: ${home}`);
    } else if (st.kind === 'old-server') {
      api = 'old-server';
      out(`      포트 ${port}의 Resurrection이 이 명령보다 오래된 버전입니다. Resurrection을 다시 시작하세요.`);
    } else if (st.kind === 'not-resurrection') {
      api = 'not-resurrection';
      out(`      포트 ${port}에서 응답한 프로그램이 Resurrection이라는 증명을 내놓지 않았습니다(HTTP ${st.status}).`);
    } else if (st.kind === 'down') {
      api = 'down';
      out('      Resurrection이 응답하지 않습니다.');
    } else {
      api = 'rejected';
      out(`      Resurrection에서 기기 목록을 받지 못했습니다: ${st.kind === 'ok' ? `HTTP ${st.status}` : st.kind === 'timeout' ? '시간 초과' : st.message}`);
    }
  }
  out('');

  // 5. Chrome extension (as the running server sees it)
  out('  [5] Chrome 확장 프로그램');
  out(`      ${extensionLine(api === 'ok' ? ext : null, port)}`);
  const lastExt = api === 'ok' ? extensionLastLine(ext, now) : '';
  if (lastExt) out(`      ${lastExt}`);
  out('');

  // 6. coding agents (read-only look at their hook configuration)
  out('  [6] 코딩 에이전트 연결');
  let agents: AgentHookFacts[] = [];
  try {
    agents = readAgentHooks();
  } catch {
    agents = [];
  }
  if (!agents.length) out('      확인할 수 없습니다.');
  for (const a of agents) out(`      ${agentHookLine(a)}`);
  const userHome = homedir();
  const configShown = paths.config.startsWith(userHome + '/') ? '~' + paths.config.slice(userHome.length) : paths.config;
  for (const l of tabletApproveLines(config.modules.agents, configShown, cfg.unreadable)) out(`      ${l}`);
  out('');

  // 7. next steps
  const facts: DoctorFacts = {
    port,
    bindHost: config.host,
    addresses,
    listeningLoopback,
    listeningOn,
    firewall,
    api,
    deviceCount,
    connections,
    build,
    autostart: autostart && autostart.platform === 'darwin' ? { loaded: autostart.loaded, nodeMismatch: nodeMismatch(autostart), folderMismatch: folderMismatch(autostart) } : null,
    portSource: choice.source,
    configProblem: cfg.problem ? { file: configShown, problem: cfg.problem } : null,
    autostartElsewhere: autostart?.target ? { home: autostart.target.home !== home, port: autostart.target.home === home && autostart.target.port !== port } : null,
  };
  out('  [7] 다음 단계');
  nextSteps(facts).forEach((s, i) => out(`      ${i + 1}. ${s}`));
  out('');
}

void main();
