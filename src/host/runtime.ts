/*
 * <home>/runtime.json — "which server is running for this home, and on which port".
 *
 * main.ts writes it once the server listens (mode 600) and removes it on exit;
 * `npm run pair|devices|revoke|doctor`, `npm run autostart -- status` and the hook
 * bridge read it when no --port is given, so a server started with --port is
 * still found. A file whose pid is no longer alive (crash, SIGKILL) is stale and
 * ignored.
 */
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfigReadOnly } from './config-read.js';
import { writeJsonAtomic } from './core/config.js';

export interface RuntimeInfo {
  pid: number;
  port: number;
  host: string;
  home: string;
  startedAt: number;
}

export function runtimePath(home: string): string {
  return join(home, 'runtime.json');
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function writeRuntime(home: string, info: RuntimeInfo): void {
  writeJsonAtomic(runtimePath(home), info, 0o600);
}

/** Remove runtime.json if it still describes `pid` (a newer server may have replaced it). */
export function removeRuntime(home: string, pid: number): void {
  try {
    const cur = parseRuntime(readFileSync(runtimePath(home), 'utf8'));
    if (cur && cur.pid !== pid) return;
    unlinkSync(runtimePath(home));
  } catch {
    /* already gone */
  }
}

export function parseRuntime(text: string): RuntimeInfo | null {
  try {
    const r = JSON.parse(text);
    if (!r || typeof r !== 'object') return null;
    if (!Number.isInteger(r.pid) || !Number.isInteger(r.port) || r.port <= 0 || r.port > 65535) return null;
    return { pid: r.pid, port: r.port, host: typeof r.host === 'string' ? r.host : '', home: typeof r.home === 'string' ? r.home : '', startedAt: typeof r.startedAt === 'number' ? r.startedAt : 0 };
  } catch {
    return null;
  }
}

/** runtime.json of a live server, or null (missing, unreadable or stale). */
export function readRuntime(home: string, alive: (pid: number) => boolean = pidAlive): RuntimeInfo | null {
  const p = runtimePath(home);
  if (!existsSync(p)) return null;
  let info: RuntimeInfo | null;
  try {
    info = parseRuntime(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
  return info && alive(info.pid) ? info : null;
}

export type PortSource = 'flag' | 'runtime' | 'config' | 'default';

export interface PortChoice {
  port: number;
  source: PortSource;
  runtime: RuntimeInfo | null;
}

/**
 * The port a helper command should talk to: --port, else the live server's
 * runtime.json, else config.json, else the default. Never writes anything.
 */
export function choosePort(home: string, flagPort: number | undefined, alive: (pid: number) => boolean = pidAlive): PortChoice {
  const runtime = readRuntime(home, alive);
  if (flagPort !== undefined) return { port: flagPort, source: 'flag', runtime };
  if (runtime) return { port: runtime.port, source: 'runtime', runtime };
  const c = loadConfigReadOnly(home);
  return { port: c.config.port, source: c.exists ? 'config' : 'default', runtime: null };
}

/** Words for where the port came from ("--port", "실행 중인 서버(runtime.json)", …). */
export function portSourceKo(s: PortSource): string {
  return s === 'flag' ? '--port' : s === 'runtime' ? '실행 중인 Resurrection의 runtime.json' : s === 'config' ? 'config.json' : '기본값';
}
