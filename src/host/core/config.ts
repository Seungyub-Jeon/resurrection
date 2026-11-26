/*
 * Home directory and config.json (ARCHITECTURE §10).
 *
 * <home>/config.json     user settings (created with defaults if missing)
 * <home>/devices.json    paired devices (token hashes only)
 * <home>/local-secret    secret for the /local zone, mode 600
 * <home>/data/<module>/  per-module data
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PORT } from '../../shared/protocol.js';

export interface HostConfig {
  /** Listen port. */
  port: number;
  /** Listen address. '0.0.0.0' so the tablet on the LAN can reach it. */
  host: string;
  /**
   * Host modules to start, in key order, mapped to their settings
   * (`modules.<id>` becomes ModuleContext.config). `false` disables an entry.
   */
  modules: { [id: string]: unknown };
  /** Extra Origins accepted besides the server's own (e.g. 'chrome-extension://<id>'). */
  allowedOrigins: string[];
  /**
   * Extra Host names the tablet may use besides this Mac's own addresses, localhost
   * and <hostname>.local (e.g. a Tailscale MagicDNS name). Others are refused (DNS rebinding).
   */
  allowedHosts: string[];
  /** Tablet reloads itself after this many idle minutes (0 disables). */
  idleReloadMinutes: number;
  /** Pairing code lifetime. */
  pairingCodeMinutes: number;
  /**
   * Open the Mac-side pairing page (/console/pair) in the default browser when
   * the server starts (main.ts only): always, only with no paired device, or never.
   */
  openPairPageOnStart: OpenPairPageMode;
}

export type OpenPairPageMode = 'always' | 'unpaired' | 'never';
export const OPEN_PAIR_PAGE_MODES: readonly OpenPairPageMode[] = ['always', 'unpaired', 'never'];

export const DEFAULT_CONFIG: HostConfig = {
  port: DEFAULT_PORT,
  host: '0.0.0.0',
  modules: { system: {}, agents: {}, media: {} },
  // The Watch extension's origin: its manifest pins a key, so the id is stable (extension/README.md).
  allowedOrigins: ['chrome-extension://gnpkoffmpfkoegcpniiekcanadjpimlm'],
  allowedHosts: [],
  idleReloadMinutes: 60,
  pairingCodeMinutes: 5,
  openPairPageOnStart: 'always',
};

export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.RESURRECTION_HOME;
  if (fromEnv && fromEnv.trim()) return fromEnv;
  return join(homedir(), '.resurrection');
}

export interface HomePaths {
  home: string;
  config: string;
  devices: string;
  localSecret: string;
  data: string;
}

export function homePaths(home: string): HomePaths {
  return {
    home,
    config: join(home, 'config.json'),
    devices: join(home, 'devices.json'),
    localSecret: join(home, 'local-secret'),
    data: join(home, 'data'),
  };
}

/** Create the home layout (mode 700) if needed. */
export function ensureHome(home: string): HomePaths {
  const p = homePaths(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(p.data, { recursive: true, mode: 0o700 });
  return p;
}

/** Load config.json merged over defaults; writes the defaults file if absent. */
export function loadConfig(p: HomePaths): HostConfig {
  if (!existsSync(p.config)) {
    writeJsonAtomic(p.config, DEFAULT_CONFIG, 0o600);
    return structuredClone(DEFAULT_CONFIG);
  }
  return mergeConfig(parseConfigFile(p.config));
}

/** What is wrong with a config.json, in words a person can act on. */
export interface ConfigProblem {
  /** 1-based line of the mistake, when known. */
  line: number | null;
  reason: string;
  fix: string;
}

/** config.json exists but cannot be read or is not JSON (`npm start` stops with this; doctor explains it). */
export class ConfigFileError extends Error {
  constructor(
    readonly file: string,
    readonly problem: ConfigProblem,
  ) {
    super(configProblemLines(file, problem).join(' '));
    this.name = 'ConfigFileError';
  }
}

/** Read and parse config.json; throws ConfigFileError (never a bare SyntaxError). */
export function parseConfigFile(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new ConfigFileError(file, { line: null, reason: `파일을 열 수 없습니다(${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`, fix: '파일의 권한을 확인하세요.' });
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new ConfigFileError(file, explainConfigError(text, (err as Error).message));
  }
}

const GENERIC_FIX = '따옴표는 곧은 큰따옴표(")만, 항목 사이에는 쉼표, 마지막 항목 뒤에는 쉼표 없이 쓰세요.';
const CURLY = /[\u201c\u201d\u2018\u2019]/;

function lineAt(text: string, index: number): number {
  return text.slice(0, Math.max(0, index)).split('\n').length;
}

function columnAt(text: string, index: number): number {
  return index - text.lastIndexOf('\n', index - 1);
}

/** Where a strict JSON reader stops in `text`, and what it was reading there. */
interface JsonStop {
  index: number;
  /** value: a value was expected; key: a property name; colon; separator: ',' or the closing bracket; trailing: a
   *  closing bracket right after a ','; string: inside a string (bad character or no closing quote); end: text after the value. */
  kind: 'value' | 'key' | 'colon' | 'separator' | 'trailing' | 'string' | 'end';
  /** For kind 'string': where the string's opening quote is. */
  stringStart?: number;
}

/**
 * Walk `text` exactly as JSON.parse does and return where it first goes wrong (null when it is valid JSON). Because
 * everything before that point is valid JSON, whether a character sits inside a string is known exactly there: a curly
 * quote inside a legitimate string is never blamed. Pure.
 */
export function locateJsonError(text: string): JsonStop | null {
  const t = text;
  let i = 0;
  class Stop {
    constructor(readonly at: JsonStop) {}
  }
  const stop = (kind: JsonStop['kind'], stringStart?: number): never => {
    throw new Stop(stringStart === undefined ? { index: i, kind } : { index: i, kind, stringStart });
  };
  const ws = () => {
    while (i < t.length && (t[i] === ' ' || t[i] === '\t' || t[i] === '\n' || t[i] === '\r')) i++;
  };
  const str = () => {
    const start = i;
    i++;
    for (;;) {
      if (i >= t.length) stop('string', start);
      const c = t.charCodeAt(i);
      if (c === 34) {
        i++;
        return;
      }
      if (c < 0x20) stop('string', start);
      if (c === 92) {
        const e = t[i + 1];
        if (e === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(t.slice(i + 2, i + 6))) stop('string', start);
          i += 6;
        } else if (e !== undefined && '"\\/bfnrt'.includes(e)) i += 2;
        else stop('string', start);
      } else i++;
    }
  };
  const value = (): void => {
    ws();
    const c = t[i];
    if (c === '{') {
      i++;
      ws();
      if (t[i] === '}') {
        i++;
        return;
      }
      for (;;) {
        ws();
        if (t[i] !== '"') stop('key');
        str();
        ws();
        if (t[i] !== ':') stop('colon');
        i++;
        value();
        ws();
        if (t[i] === ',') {
          i++;
          ws();
          if (t[i] === '}') stop('trailing');
          continue;
        }
        if (t[i] === '}') {
          i++;
          return;
        }
        stop('separator');
      }
    }
    if (c === '[') {
      i++;
      ws();
      if (t[i] === ']') {
        i++;
        return;
      }
      for (;;) {
        value();
        ws();
        if (t[i] === ',') {
          i++;
          ws();
          if (t[i] === ']') stop('trailing');
          continue;
        }
        if (t[i] === ']') {
          i++;
          return;
        }
        stop('separator');
      }
    }
    if (c === '"') return str();
    const lit = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(t.slice(i, i + 400));
    if (!lit) stop('value');
    i += lit![0].length;
  };
  try {
    value();
    ws();
    if (i < t.length) stop('end');
    return null;
  } catch (e) {
    if (e instanceof Stop) return e.at;
    throw e;
  }
}

/**
 * Why JSON.parse refused `text` (its error `message` is the fallback for the line), with the line and the cause. A cause
 * is named only when the character where reading stopped shows it; otherwise the line and column with a general hint. Pure.
 */
export function explainConfigError(text: string, message: string): ConfigProblem {
  if (!text.trim()) return { line: null, reason: '파일이 비어 있습니다', fix: '파일을 지우면 Resurrection이 다음에 켤 때 기본 설정으로 다시 만듭니다.' };
  const s = locateJsonError(text);
  if (!s) {
    const lc = /\(line (\d+) column (\d+)\)/.exec(message);
    return { line: lc ? Number(lc[1]) : null, reason: 'JSON 형식이 맞지 않습니다', fix: GENERIC_FIX };
  }
  const at = s.index;
  const ch = text[at] ?? '';
  const line = lineAt(text, at);
  if (at >= text.length || (s.kind !== 'end' && !text.slice(at).trim())) {
    if (s.kind === 'string') return { line: lineAt(text, s.stringStart!), reason: '큰따옴표(")로 연 글자가 닫히지 않았습니다', fix: '그 줄의 글자 끝에 곧은 큰따옴표(")를 넣으세요.' };
    return { line: null, reason: '파일이 중간에 끝났습니다(닫는 } 가 없습니다)', fix: '여는 { 와 닫는 } 의 짝을 맞추세요.' };
  }
  if (s.kind === 'string') {
    const open = s.stringStart!;
    if (CURLY.test(text.slice(open, at))) {
      return { line: lineAt(text, open), reason: '큰따옴표(")로 연 글자가 그 줄에서 닫히지 않았습니다', fix: '글자를 둥근 따옴표(” 또는 ’)로 닫았다면 곧은 큰따옴표(")로 바꾸세요. 텍스트 편집기의 "스마트 인용" 기능이 따옴표를 바꿔 놓을 수 있습니다.' };
    }
    if (ch === '\n' || ch === '\r') return { line: lineAt(text, open), reason: '큰따옴표(")로 연 글자가 그 줄에서 닫히지 않았습니다', fix: '그 줄의 글자 끝에 곧은 큰따옴표(")를 넣으세요.' };
    return { line, reason: `글자 안에 쓸 수 없는 문자가 있습니다(${columnAt(text, at)}번째 칸)`, fix: '역슬래시(\\)는 \\\\ 처럼 두 번 쓰세요.' };
  }
  if (CURLY.test(ch)) return { line, reason: '둥근 따옴표(“ ” 또는 ‘ ’)가 들어 있습니다', fix: '그 줄의 둥근 따옴표를 곧은 큰따옴표(")로 바꾸세요. 텍스트 편집기의 "스마트 인용" 기능이 따옴표를 바꿔 놓을 수 있습니다.' };
  if (ch === '/' && (text[at + 1] === '/' || text[at + 1] === '*')) return { line, reason: '주석(// 또는 /* */)이 들어 있습니다', fix: 'JSON에는 주석을 쓸 수 없습니다. 그 줄의 주석을 지우세요.' };
  if (ch === "'") return { line, reason: "작은따옴표(')를 썼습니다", fix: '이름과 글자는 큰따옴표(")로 감싸세요.' };
  if (s.kind === 'trailing') {
    const comma = text.lastIndexOf(',', at);
    return { line: lineAt(text, comma), reason: '마지막 항목 뒤에 쉼표가 있습니다', fix: '} 나 ] 바로 앞의 쉼표를 지우세요.' };
  }
  if (s.kind === 'separator' && (ch === '"' || ch === '{' || ch === '[' || /[tfn-]/.test(ch) || (/[0-9]/.test(ch) && !/[0-9]/.test(text[at - 1] ?? '')))) {
    return { line, reason: '항목 사이에 쉼표가 빠졌습니다', fix: '그 줄 바로 앞 항목의 끝에 쉼표(,)를 넣으세요.' };
  }
  return { line, reason: `JSON 형식이 맞지 않습니다(${columnAt(text, at)}번째 칸)`, fix: GENERIC_FIX };
}

/** Two lines for a person: which file, where and why; then how to fix it. */
export function configProblemLines(file: string, p: ConfigProblem): string[] {
  return [`설정 파일을 읽지 못했습니다: ${file}${p.line ? ` ${p.line}번째 줄` : ''} (${p.reason}).`, `고치는 법: ${p.fix}`];
}

export function mergeConfig(raw: unknown): HostConfig {
  const c = structuredClone(DEFAULT_CONFIG);
  if (!raw || typeof raw !== 'object') return c;
  const r = raw as Record<string, unknown>;
  if (typeof r.port === 'number' && Number.isInteger(r.port) && r.port >= 0 && r.port < 65536) c.port = r.port;
  if (typeof r.host === 'string' && r.host) c.host = r.host;
  if (r.modules && typeof r.modules === 'object') {
    if (Array.isArray(r.modules)) {
      // Tolerate a plain list of ids.
      c.modules = {};
      for (const id of r.modules) if (typeof id === 'string') c.modules[id] = {};
    } else {
      c.modules = r.modules as { [id: string]: unknown };
    }
  }
  if (Array.isArray(r.allowedOrigins)) c.allowedOrigins = r.allowedOrigins.filter((o): o is string => typeof o === 'string');
  if (Array.isArray(r.allowedHosts)) c.allowedHosts = r.allowedHosts.filter((o): o is string => typeof o === 'string' && o.length > 0 && o.length < 254);
  if (typeof r.idleReloadMinutes === 'number' && r.idleReloadMinutes >= 0) c.idleReloadMinutes = r.idleReloadMinutes;
  if (typeof r.pairingCodeMinutes === 'number' && r.pairingCodeMinutes > 0) c.pairingCodeMinutes = r.pairingCodeMinutes;
  if (typeof r.openPairPageOnStart === 'string' && (OPEN_PAIR_PAGE_MODES as readonly string[]).includes(r.openPairPageOnStart)) {
    c.openPairPageOnStart = r.openPairPageOnStart as OpenPairPageMode;
  }
  return c;
}

/**
 * Read the local secret, creating it (32 random bytes, hex) with mode 600 if
 * missing. Tightens the mode if someone loosened it.
 */
export function loadOrCreateLocalSecret(p: HomePaths): string {
  if (existsSync(p.localSecret)) {
    const mode = statSync(p.localSecret).mode & 0o777;
    if (mode !== 0o600) chmodSync(p.localSecret, 0o600);
    const s = readFileSync(p.localSecret, 'utf8').trim();
    if (s.length >= 32) return s;
  }
  const secret = randomBytes(32).toString('hex');
  writeFileSync(p.localSecret, secret + '\n', { mode: 0o600 });
  chmodSync(p.localSecret, 0o600);
  return secret;
}

export function writeJsonAtomic(file: string, value: unknown, mode = 0o600): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode });
  renameSync(tmp, file);
}
