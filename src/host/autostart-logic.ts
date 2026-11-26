/*
 * Pure logic for `npm run autostart` (no I/O): the launchd property list,
 * parsing `launchctl print`, the install/uninstall plans and the one-line
 * summary `npm run doctor` shows. autostart.ts runs the plans.
 */
import { dirname, join } from 'node:path';

/** launchd label; deliberately free of personal names. */
export const LABEL = 'app.resurrection.server';

export const STD_PATH = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];

export interface PlistInput {
  label: string;
  /** Absolute path of the node binary (process.execPath at install time). */
  nodePath: string;
  /** Project folder (contains dist/src/host/main.js). */
  projectDir: string;
  /** Resurrection home (~/.resurrection); logs go to <home>/logs/. */
  rzHome: string;
  /** Set only when the user runs with a non-default RESURRECTION_HOME. */
  rzHomeEnv?: string;
}

export function escapeXml(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}

export function mainScript(projectDir: string): string {
  return join(projectDir, 'dist', 'src', 'host', 'main.js');
}

export function logPaths(rzHome: string): { dir: string; out: string; err: string } {
  const dir = join(rzHome, 'logs');
  return { dir, out: join(dir, 'launchd.out.log'), err: join(dir, 'launchd.err.log') };
}

export function plistPath(launchAgentsDir: string, label: string): string {
  return join(launchAgentsDir, `${label}.plist`);
}

/** PATH for the service: the node binary's folder first, then the standard locations. */
export function servicePath(nodePath: string): string {
  const parts = [dirname(nodePath), ...STD_PATH];
  return parts.filter((p, i) => parts.indexOf(p) === i).join(':');
}

export function buildPlist(i: PlistInput): string {
  const s = (v: string) => `<string>${escapeXml(v)}</string>`;
  const logs = logPaths(i.rzHome);
  const env: Array<[string, string]> = [['PATH', servicePath(i.nodePath)]];
  if (i.rzHomeEnv) env.push(['RESURRECTION_HOME', i.rzHomeEnv]);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by \`npm run autostart -- install\` (Resurrection). Remove with \`npm run autostart -- uninstall\`. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  ${s(i.label)}
  <key>ProgramArguments</key>
  <array>
    ${s(i.nodePath)}
    ${s(mainScript(i.projectDir))}
  </array>
  <key>WorkingDirectory</key>
  ${s(i.projectDir)}
  <key>EnvironmentVariables</key>
  <dict>
${env.map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    ${s(v)}`).join('\n')}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  ${s(logs.out)}
  <key>StandardErrorPath</key>
  ${s(logs.err)}
</dict>
</plist>
`;
}

function unescapeXml(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" })[e as string]!);
}

/** First ProgramArguments entry (the node binary) of a plist, or null. */
export function plistNodePath(xml: string): string | null {
  const m = /<key>\s*ProgramArguments\s*<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(xml);
  return m ? unescapeXml(m[1]!.trim()) : null;
}

/** Second ProgramArguments entry (the main.js it runs, i.e. which repository folder), or null. */
export function plistMainPath(xml: string): string | null {
  const m = /<key>\s*ProgramArguments\s*<\/key>\s*<array>\s*<string>[^<]*<\/string>\s*<string>([^<]*)<\/string>/.exec(xml);
  return m ? unescapeXml(m[1]!.trim()) : null;
}

export interface LaunchctlInfo {
  state: string | null;
  pid: number | null;
  /** null when launchd reports "(never exited)" or nothing. */
  lastExitCode: number | null;
}

/**
 * Parse `launchctl print gui/<uid>/<label>` (only the service's own top-level
 * fields: lines indented by exactly one tab).
 */
export function parseLaunchctlPrint(out: string): LaunchctlInfo {
  const info: LaunchctlInfo = { state: null, pid: null, lastExitCode: null };
  for (const line of out.split('\n')) {
    const m = /^\t([a-z][a-z ]*?) = (.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!;
    const val = m[2]!.trim();
    if (key === 'state' && info.state === null) info.state = val;
    else if (key === 'pid' && info.pid === null && /^\d+$/.test(val)) info.pid = Number(val);
    else if (key === 'last exit code' && info.lastExitCode === null && /^-?\d+/.test(val)) info.lastExitCode = Number(/^-?\d+/.exec(val)![0]);
  }
  return info;
}

/** `launchctl print` exit status → loaded? (113 = "Could not find service"). */
export function isLoaded(code: number): boolean {
  return code === 0;
}

export function domainTarget(uid: number): string {
  return `gui/${uid}`;
}

export function serviceTarget(uid: number, label: string): string {
  return `gui/${uid}/${label}`;
}

// ------------------------------------------------------------------ plans

export type Step =
  | { kind: 'bootout'; label: string; target: string; why: string }
  | { kind: 'remove'; path: string; why: string }
  | { kind: 'mkdir'; path: string }
  | { kind: 'write'; path: string; content: string }
  | { kind: 'bootstrap'; domain: string; path: string };

export interface LabelFacts {
  label: string;
  /** null = unknown (dry run does not ask launchctl). */
  loaded: boolean | null;
  plistExists: boolean;
}

export interface InstallInput {
  uid: number;
  launchAgentsDir: string;
  plist: PlistInput;
  current: LabelFacts;
}

export function planInstall(i: InstallInput): Step[] {
  const steps: Step[] = [];
  if (i.current.loaded !== false) steps.push({ kind: 'bootout', label: i.current.label, target: serviceTarget(i.uid, i.current.label), why: 'update' });
  steps.push({ kind: 'mkdir', path: logPaths(i.plist.rzHome).dir });
  steps.push({ kind: 'mkdir', path: i.launchAgentsDir });
  const path = plistPath(i.launchAgentsDir, i.current.label);
  steps.push({ kind: 'write', path, content: buildPlist(i.plist) });
  steps.push({ kind: 'bootstrap', domain: domainTarget(i.uid), path });
  return steps;
}

export function planUninstall(uid: number, launchAgentsDir: string, current: LabelFacts): Step[] {
  const steps: Step[] = [];
  if (current.loaded !== false) steps.push({ kind: 'bootout', label: current.label, target: serviceTarget(uid, current.label), why: 'uninstall' });
  if (current.plistExists) steps.push({ kind: 'remove', path: plistPath(launchAgentsDir, current.label), why: 'uninstall' });
  return steps;
}

/** Shell-like rendering of a step for --dry-run (display only; nothing is run through a shell). */
export function describeStep(s: Step, dryUnknown: boolean): string {
  switch (s.kind) {
    case 'bootout':
      return `${dryUnknown ? '(등록되어 있으면) ' : ''}launchctl bootout ${s.target}`;
    case 'remove':
      return `rm ${s.path}`;
    case 'mkdir':
      return `mkdir -p ${s.path}`;
    case 'write':
      return `plist 쓰기: ${s.path}`;
    case 'bootstrap':
      return `launchctl bootstrap ${s.domain} ${s.path}`;
  }
}

// ------------------------------------------------------------------ status

export interface AutostartStatus {
  platform: NodeJS.Platform;
  label: string;
  plistPath: string;
  plistExists: boolean;
  loaded: boolean;
  info: LaunchctlInfo | null;
  /** Node binary named in the plist, if readable. */
  plistNode: string | null;
  currentNode: string;
  /** main.js named in the plist (which repository folder the job runs), if readable. */
  plistMain?: string | null;
  /** main.js of the folder this command runs from. */
  currentMain?: string;
  logs: { out: string; err: string };
  /** Home and port the job runs with (when the plist exists). */
  target?: AutostartTarget | null;
}

export function nodeMismatch(s: Pick<AutostartStatus, 'plistNode' | 'currentNode'>): boolean {
  return !!s.plistNode && s.plistNode !== s.currentNode;
}

/** The job runs Resurrection from another repository folder (moved or copied since install). */
export function folderMismatch(s: Pick<AutostartStatus, 'plistMain' | 'currentMain'>): boolean {
  return !!s.plistMain && !!s.currentMain && s.plistMain !== s.currentMain;
}

/** One line for `npm run doctor`. */
export function autostartSummary(s: AutostartStatus | null): string {
  if (!s || s.platform !== 'darwin') return '자동 시작: macOS에서만 지원합니다.';
  if (!s.loaded && !s.plistExists) return `자동 시작: 등록 안 됨 (npm run autostart -- install)`;
  const run = s.loaded ? (s.info?.pid ? `실행 중, pid ${s.info.pid}` : `등록됨, 실행 중 아님${s.info?.lastExitCode != null ? `, 마지막 종료 코드 ${s.info.lastExitCode}` : ''}`) : 'plist는 있으나 등록 안 됨';
  const node = nodeMismatch(s) ? ` · node 경로가 지금 node와 다름 → npm run autostart -- install 로 갱신` : '';
  const dir = folderMismatch(s) ? ` · 등록된 저장소 폴더가 지금 폴더와 다름 → 지금 폴더에서 npm run autostart -- install 로 갱신` : '';
  return `자동 시작: ${run}${node}${dir}`;
}

// ------------------------------------------------------------------ target home / port

/** A value from the plist's EnvironmentVariables dict, or null. */
export function plistEnvValue(xml: string, key: string): string | null {
  const env = /<key>\s*EnvironmentVariables\s*<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(xml);
  if (!env) return null;
  const re = /<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(env[1]!))) if (unescapeXml(m[1]!.trim()) === key) return unescapeXml(m[2]!);
  return null;
}

/** Which home and port the launchd job runs with. */
export interface AutostartTarget {
  home: string;
  port: number;
  /** 'runtime' = the job's own live runtime.json; otherwise the port it takes from that home's config. */
  portSource: 'runtime' | 'config' | 'default';
}

/**
 * Lines comparing the job's home/port with what this command is looking at.
 * Empty when there is nothing to compare (no plist).
 */
export function targetLines(t: AutostartTarget | null | undefined, now: { home: string; port: number }): string[] {
  if (!t) return [];
  const src = t.portSource === 'runtime' ? '실행 중' : t.portSource === 'config' ? 'config.json' : '기본값';
  const lines = [`자동 시작 항목의 홈: ${t.home}, 포트 ${t.port} (${src})`];
  if (t.home !== now.home) {
    lines.push(`  ← 지금 이 명령이 보는 홈(${now.home})과 다릅니다. 자동 시작된 Resurrection과 지금 명령이 서로 다른 설정·태블릿 목록을 씁니다.`);
    lines.push('    맞추려면: 쓰려는 RESURRECTION_HOME 으로 npm run autostart -- install 을 다시 실행하세요.');
  } else if (t.port !== now.port) {
    lines.push(`  ← 지금 보는 주소 끝 숫자(${now.port})와 다릅니다. --port 로 켠 다른 Resurrection이 있거나 설정이 바뀌었습니다. 둘이 함께 돌고 있지 않은지 확인하세요.`);
  }
  return lines;
}

// ------------------------------------------------------------------ people words

/** A top-level string value of the plist (e.g. StandardOutPath), or null. */
export function plistString(xml: string, key: string): string | null {
  const re = new RegExp(`<key>\\s*${key.replace(/[^A-Za-z]/g, '')}\\s*</key>\\s*<string>([^<]*)</string>`);
  const m = re.exec(xml);
  return m ? unescapeXml(m[1]!) : null;
}

/**
 * The status for people: one line ("켜져 있음 / 등록만 됨 / 등록 안 됨") and what to do next.
 * Label, plist, pid and exit codes are for --verbose (printed by autostart.ts).
 */
export function plainStatus(s: AutostartStatus): { line: string; next: string[] } {
  if (s.platform !== 'darwin') return { line: '자동 시작: macOS에서만 쓸 수 있습니다.', next: [] };
  const next: string[] = [];
  let line: string;
  if (s.loaded && s.info?.pid) line = '자동 시작: 켜져 있음 — 맥에 로그인하면 Resurrection이 저절로 켜지고, 지금도 실행 중입니다.';
  else if (s.loaded) {
    line = '자동 시작: 등록만 됨 — 등록은 되어 있지만 Resurrection이 지금 실행 중이 아닙니다(10초마다 다시 시도합니다).';
    next.push(`다음: 기록을 확인하세요${s.logs.err ? ` (${s.logs.err})` : ''}. 고친 뒤 npm run autostart -- install 로 다시 등록합니다.`);
  } else if (s.plistExists) {
    line = '자동 시작: 등록만 됨 — 설정 파일은 있지만 macOS에 등록되어 있지 않습니다.';
    next.push('다음: npm run autostart -- install');
  } else {
    line = '자동 시작: 등록 안 됨 — 맥에 로그인해도 Resurrection이 저절로 켜지지 않습니다.';
    next.push('켜려면: npm run autostart -- install');
  }
  if (nodeMismatch(s)) next.push('주의: 등록할 때의 Node와 지금 Node가 다릅니다. npm run autostart -- install 로 다시 등록하세요.');
  if (folderMismatch(s)) next.push(`주의: 자동 시작은 다른 폴더의 Resurrection을 켭니다(${s.plistMain}). 이 폴더를 쓰려면 여기서 npm run autostart -- install 로 다시 등록하세요.`);
  return { line, next };
}

/** What `install --dry-run` would do, in one or two sentences. */
export function dryRunSummary(plist: string, logDir: string): string[] {
  return [
    `맥에 로그인하면 Resurrection이 저절로 켜지도록 파일 1개를 씁니다(${plist}). 이미 등록된 것이 있으면 새것으로 바꿉니다.`,
    `Resurrection의 기록은 ${logDir} 에 남습니다.`,
  ];
}
