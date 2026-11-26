/*
 * Pure logic for `npm run doctor` (no I/O, so it is unit-testable):
 * classify the Mac's network addresses, build tablet URLs, parse the macOS
 * application-firewall output, format relative times, describe the Chrome
 * extension and coding-agent connections, and derive next steps.
 */
import { lastLinkText } from './core/ext-log.js';
import { configProblemLines, type ConfigProblem } from './core/config.js';
import { tabletApproveSetting } from './modules/agents/policy.js';

export type AddrKind = 'private' | 'cgnat' | 'link-local' | 'public';

export interface LanAddress {
  iface: string;
  address: string;
  kind: AddrKind;
}

export interface IfaceEntry {
  family: string | number;
  address: string;
  internal: boolean;
}

export function classifyIPv4(ip: string): AddrKind {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  if (!m) return 'public';
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 10) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 169 && b === 254) return 'link-local';
  if (a === 100 && b >= 64 && b <= 127) return 'cgnat';
  return 'public';
}

/** Interfaces that are almost never the Wi-Fi/Ethernet the tablet is on. */
export function looksVirtual(iface: string): boolean {
  return /^(utun|awdl|llw|bridge|vmenet|vboxnet|vmnet|docker|veth|gif|stf|ap)\d*/i.test(iface);
}

/**
 * Non-loopback IPv4 addresses, most likely tablet-reachable first: private
 * ranges on real interfaces, then other private, VPN-ish (CGNAT), public and
 * link-local last. Stable for equal ranks.
 */
export function collectLanAddresses(ifs: { [name: string]: IfaceEntry[] | undefined }): LanAddress[] {
  const out: LanAddress[] = [];
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] ?? []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal) out.push({ iface: name, address: a.address, kind: classifyIPv4(a.address) });
    }
  }
  const rank = (x: LanAddress) => {
    if (x.kind === 'link-local') return 20;
    const virt = looksVirtual(x.iface) ? 10 : 0;
    const k = x.kind === 'private' ? 0 : x.kind === 'cgnat' ? 2 : 3;
    return virt + k;
  };
  return out
    .map((x, i) => ({ x, i }))
    .sort((p, q) => rank(p.x) - rank(q.x) || p.i - q.i)
    .map((p) => p.x);
}

/** The note printed after an address in the list ('' for a plain Wi-Fi/Ethernet address). */
export function addressNote(kind: AddrKind): string {
  if (kind === 'link-local') return ' (자동 할당, 쓸 수 없음)';
  if (kind === 'cgnat') return ' (VPN 주소, 태블릿에서는 보통 안 됨)';
  if (kind === 'public') return ' (공인 주소)';
  return '';
}

/** What the running server says about the Chrome extension (`ext` in /local/core/status). */
export interface ExtFacts {
  state?: string;
  version?: string;
  staleVersion?: string;
  wantVersion?: string;
  pendingCode?: string;
  available?: boolean;
  /** Connections ever approved and not revoked. */
  tokens?: number;
  /** state 'none': the last connection that closed since the server started. */
  last?: { version?: string; openedAt?: number; closedAt?: number; code?: number; why?: string };
}

/** The second line for "Chrome 확장 프로그램" when nothing is connected: when it was last here and why it went ('' if unknown). */
export function extensionLastLine(ext: ExtFacts | null | undefined, now: number = Date.now()): string {
  if (!ext || typeof ext !== 'object' || ext.state === 'connected') return '';
  return lastLinkText(ext.last, now);
}

/**
 * One line for the "Chrome 확장 프로그램" item. `ext` is null when the server could not
 * be asked (down, other home…) and undefined when it answered without the field (older server).
 */
export function extensionLine(ext: ExtFacts | null | undefined, port: number): string {
  const page = `맥 관리 화면(localhost:${port})`;
  if (ext === null) return 'Resurrection에 물어볼 수 없어 확인하지 못했습니다.';
  if (ext === undefined || typeof ext !== 'object') return 'Resurrection은 확장 프로그램 상태를 알려 주지 않습니다(Resurrection이 이 명령보다 오래됨). Resurrection을 다시 시작하세요.';
  if (ext.available === false) return 'Resurrection의 영상 기능(media 모듈)이 꺼져 있어 연결할 수 없습니다.';
  const want = ext.wantVersion || '';
  if (ext.state === 'connected') {
    const v = ext.version || '';
    const fresh = v && want ? (v === want ? '(최신)' : `(저장소에는 ${want})`) : '';
    return `연결됨${v ? ` ${v}` : ''}${fresh}`;
  }
  if (ext.state === 'stale') return `옛 버전${ext.staleVersion && ext.staleVersion !== '?' ? ` ${ext.staleVersion}` : ''}이 연결을 시도함 → Chrome 주소창에 chrome://extensions 를 열고 맨 위 [업데이트]`;
  if (ext.state === 'pending') return `연결 허용을 기다리는 중${ext.pendingCode ? `(숫자 ${ext.pendingCode})` : ''} → ${page}에서 [허용]`;
  if ((ext.tokens ?? 0) > 0) return `지금은 연결되어 있지 않음(Chrome이 꺼져 있거나 확장 프로그램이 꺼져 있음) → Chrome을 켜고 chrome://extensions 에서 확인`;
  return `연결된 적 없음 → ${page}의 안내`;
}

/** One coding agent's hook state, as read from its configuration file. */
export interface AgentHookFacts {
  label: string;
  /** 'installed' all events point at this repository's bridge; 'partial' some, or an old path. */
  state: 'installed' | 'partial' | 'none' | 'no-agent' | 'unreadable';
}

/** One line for the "코딩 에이전트 연결" item. */
export function agentHookLine(a: AgentHookFacts): string {
  const fix = 'npm run hooks -- install --apply';
  if (a.state === 'installed') return `${a.label} 연결됨`;
  if (a.state === 'partial') return `${a.label} 일부만 연결됨(빠진 이벤트나 옛 경로) → ${fix}`;
  if (a.state === 'none') return `${a.label} 안 됨 → ${fix}`;
  if (a.state === 'unreadable') return `${a.label} 설정 파일을 읽지 못했습니다 → npm run hooks -- status 로 확인`;
  return `${a.label}가 이 맥에 없는 것 같습니다(설정 폴더 없음)`;
}

/**
 * Lines for "태블릿 승인" under the coding-agent item, from `modules.agents` in config.json
 * (`agents` is that raw value; `configFile` is how to name the file to the reader). Empty when the
 * agents module is turned off.
 */
export function tabletApproveLines(agents: unknown, configFile: string, unreadable = false): string[] {
  // A config.json that cannot be read says nothing about the setting (a running Resurrection keeps what it read at start).
  if (unreadable) return ['태블릿 승인: 알 수 없음(설정 파일을 읽지 못했습니다. 아래 [7]을 보세요)'];
  if (agents === false) return [];
  const raw = agents && typeof agents === 'object' ? (agents as { tabletApprove?: unknown }).tabletApprove : undefined;
  const mode = tabletApproveSetting(raw);
  if (mode === true) return ['태블릿 승인: 켜짐(태블릿에서 승인·거부할 수 있음)'];
  if (mode === 'away-only') return ['태블릿 승인: 자리 비움 모드일 때만'];
  return [
    '태블릿 승인: 꺼짐(태블릿은 권한 요청을 보기만 하고, 답은 터미널에서)',
    `  켜려면 ${configFile} 의 modules.agents.tabletApprove 를 true 로 바꾸고 Resurrection을 다시 시작하세요.`,
  ];
}

export function tabletUrl(address: string, port: number): string {
  return `http://${address}:${port}/`;
}

/** The address a person should type first: best-ranked one that is not link-local. */
export function primaryAddress(addrs: LanAddress[]): LanAddress | null {
  return addrs.find((a) => a.kind !== 'link-local') ?? addrs[0] ?? null;
}

export type FirewallState = 'on' | 'off' | 'unknown';

export interface FirewallInfo {
  state: FirewallState;
  blockAll: boolean | null;
  stealth: boolean | null;
}

/**
 * Parse `socketfilterfw --getglobalstate` output, e.g.
 * "Firewall is enabled. (State = 1)" / "Firewall is disabled. (State = 0)" /
 * "Firewall is on, blocking all incoming connections. (State = 2)".
 */
export function parseFirewallGlobal(out: string): { state: FirewallState; blockAll: boolean } {
  const s = out.toLowerCase();
  const st = /state\s*=\s*(\d)/.exec(s);
  if (st) {
    const n = Number(st[1]);
    if (n === 0) return { state: 'off', blockAll: false };
    return { state: 'on', blockAll: n === 2 };
  }
  if (/disabled|is off/.test(s)) return { state: 'off', blockAll: false };
  if (/enabled|is on/.test(s)) return { state: 'on', blockAll: /block(ing)? all/.test(s) };
  return { state: 'unknown', blockAll: false };
}

/** Parse the boolean-ish output of `--getstealthmode` / `--getblockall`. */
export function parseFirewallFlag(out: string): boolean | null {
  const s = out.toLowerCase();
  if (/\b(is )?(enabled|on)\b/.test(s) && !/\bdisabled\b/.test(s)) return true;
  if (/\b(disabled|off)\b/.test(s)) return false;
  return null;
}

/** "방금", "3분 전", "2시간 전", "5일 전". */
export function relativeTimeKo(ms: number, now: number): string {
  const d = now - ms;
  if (!isFinite(d)) return '알 수 없음';
  if (d < 0) return '방금';
  const sec = Math.floor(d / 1000);
  if (sec < 45) return '방금';
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}분 전`;
  const hr = Math.round(min / 60);
  if (hr < 48) return `${hr}시간 전`;
  return `${Math.round(hr / 24)}일 전`;
}

export interface DoctorFacts {
  port: number;
  /** config.host ('0.0.0.0', '127.0.0.1', …). */
  bindHost: string;
  addresses: LanAddress[];
  /** Something accepted a TCP connection on 127.0.0.1:port. */
  listeningLoopback: boolean;
  /** Per LAN address: did connecting to it from this Mac succeed. */
  listeningOn: { [address: string]: boolean };
  firewall: FirewallInfo | null;
  /**
   * Local API outcome: 'ok', 'no-secret', 'down', 'rejected' (our server refused us),
   * 'other-home' (a Resurrection server with another secret), 'old-server' (too old for
   * signed requests), 'not-resurrection' (answered without any proof).
   */
  api: 'ok' | 'no-secret' | 'rejected' | 'down' | 'other-home' | 'old-server' | 'not-resurrection';
  /** Where the port came from (doctor shows it; next steps use it). */
  portSource?: 'flag' | 'runtime' | 'config' | 'default';
  /** The launchd job runs with another home (true) or another port (false = same home, other port). */
  autostartElsewhere?: { home: boolean; port: boolean } | null;
  deviceCount: number | null;
  connections: number | null;
  build: string | null;
  /** config.json exists but could not be read (shown first in the next steps). */
  configProblem?: { file: string; problem: ConfigProblem } | null;
  /** launchd auto-start (macOS); omitted/null when unknown. */
  autostart?: { loaded: boolean; nodeMismatch: boolean; folderMismatch?: boolean } | null;
}

/** Plain-language next steps, most important first. Always at least one line. */
export function nextSteps(f: DoctorFacts): string[] {
  const steps: string[] = [];
  const primary = primaryAddress(f.addresses);
  if (f.configProblem) {
    const [what, fix] = configProblemLines(f.configProblem.file, f.configProblem.problem);
    steps.push(`${what} ${fix} 고치기 전에는 Resurrection을 새로 켤 수 없습니다(자동 시작 포함).`);
  }
  if (!f.listeningLoopback) {
    if (f.autostart?.loaded) steps.push('자동 시작은 등록되어 있지만 Resurrection이 응답하지 않습니다. npm run autostart -- status 로 마지막 종료 코드와 로그 위치를 확인하세요.');
    else steps.push(`Resurrection이 실행 중이 아닙니다. 터미널에서 npm start 를 실행하세요. (다른 프로그램이 이 포트(${f.port})를 쓰고 있다면 --port 로 바꾸세요)`);
  } else if (f.api === 'other-home') {
    steps.push(`포트 ${f.port}의 Resurrection은 다른 홈 폴더(RESURRECTION_HOME)로 실행 중입니다. 그 Resurrection을 띄운 홈으로 이 명령을 실행하거나, Resurrection을 이 홈으로 다시 시작하세요.`);
  } else if (f.api === 'old-server') {
    steps.push(`포트 ${f.port}의 Resurrection이 이 명령보다 오래된 버전입니다. Resurrection을 다시 시작하세요(npm start, 자동 시작이면 npm run autostart -- install). 그 전까지 코딩 에이전트 연결은 권한 결정을 받지 않습니다.`);
  } else if (f.api === 'not-resurrection') {
    steps.push(`포트 ${f.port}에서 응답하는 프로그램은 Resurrection이라는 증명을 내놓지 않았습니다. 다른 프로그램이 이 포트를 쓰고 있습니다. 그 프로그램을 끄거나 config.json 의 port 를 바꾸세요.`);
  } else if (f.api === 'rejected') {
    steps.push(`포트 ${f.port}의 Resurrection이 이 명령의 요청을 거절했습니다. Resurrection 로그를 확인하세요.`);
  }
  if (f.autostartElsewhere?.home) {
    steps.push('자동 시작 항목이 지금과 다른 홈 폴더를 씁니다. 쓰려는 RESURRECTION_HOME 으로 npm run autostart -- install 을 다시 실행하세요.');
  } else if (f.autostartElsewhere?.port) {
    steps.push('자동 시작으로 켠 Resurrection의 포트와 지금 보는 포트가 다릅니다. Resurrection이 둘 떠 있지 않은지 확인하세요(npm run autostart -- status).');
  }
  if (f.autostart?.nodeMismatch) {
    steps.push('자동 시작에 적힌 node 경로가 지금 쓰는 node와 다릅니다. npm run autostart -- install 로 갱신하세요.');
  }
  if (f.autostart?.folderMismatch) {
    steps.push('자동 시작은 다른 폴더의 Resurrection을 켭니다(저장소 폴더를 옮겼거나 복사했을 때). 이 폴더를 쓰려면 여기서 npm run autostart -- install 로 다시 등록하세요.');
  }
  if (f.addresses.length === 0) {
    steps.push('이 맥에 LAN 주소가 없습니다. Wi-Fi 또는 이더넷에 연결되어 있는지 확인하세요.');
  } else if (primary && primary.kind === 'link-local') {
    steps.push('DHCP로 받은 주소가 없습니다(169.254.x.x). 공유기에 제대로 연결되었는지 확인하세요.');
  } else if (primary && (looksVirtual(primary.iface) || primary.kind === 'cgnat')) {
    steps.push(`가장 앞선 주소(${primary.address}, ${primary.iface})가 VPN이나 가상 인터페이스일 수 있습니다. 태블릿과 같은 Wi-Fi의 주소를 쓰세요.`);
  }
  if (f.listeningLoopback && f.bindHost !== '0.0.0.0' && f.bindHost !== '::' && f.bindHost !== '') {
    steps.push(`설정의 host 가 "${f.bindHost}" 입니다. 태블릿에서 접속하려면 config.json 의 host 를 "0.0.0.0" 으로 두세요.`);
  } else if (f.listeningLoopback && f.addresses.length && f.addresses.every((a) => f.listeningOn[a.address] === false)) {
    steps.push('Resurrection이 LAN 주소에서 응답하지 않습니다. Resurrection을 --host 0.0.0.0 으로 실행했는지 확인하세요.');
  }
  if (f.firewall) {
    if (f.firewall.blockAll) steps.push('방화벽이 "모든 수신 연결 차단" 상태입니다. 시스템 설정 > 네트워크 > 방화벽 > 옵션에서 해제하세요.');
    else if (f.firewall.state === 'on') steps.push('방화벽이 켜져 있습니다. node 의 수신 연결을 허용하는지 확인하세요(허용 창이 떴다면 "허용"). 확인용으로만 잠시 꺼 보는 것도 방법입니다. 이 명령은 설정을 바꾸지 않습니다.');
  }
  if (f.listeningLoopback && f.api === 'ok' && f.deviceCount === 0) {
    steps.push(`연결된 태블릿이 없습니다. 이 맥의 브라우저 주소창에 이 주소를 입력하면 맥 관리 화면에 QR이 나옵니다: localhost:${f.port} (터미널에서는 npm run pair). 태블릿 카메라로 찍으세요.`);
  }
  steps.push('주소는 열리는데 안 되는 경우: 맥과 태블릿이 같은 공유기·같은 Wi-Fi(게스트 네트워크가 아닌)에 있는지, 공유기의 "AP 격리/클라이언트 격리"가 꺼져 있는지 확인하세요.');
  return steps;
}
