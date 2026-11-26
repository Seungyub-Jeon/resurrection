/*
 * `claude agents --json` parsing (read-only command).
 *
 * Observed on 2.1.330 (this Mac): a JSON array whose interactive entries carry
 * {pid, cwd, kind:'interactive', startedAt, sessionId, name, status:'busy'|'waiting'|'idle', waitingFor?}
 * and whose background entries carry {id, cwd, kind:'background', sessionId, name, state:'blocked'|…}
 * without a pid. The shape is undocumented, so everything here is tolerant:
 * unknown fields are ignored, an object wrapper ({agents|sessions: […]}) is
 * accepted, and entries without a session id are dropped.
 */

export type PolledStatus = 'working' | 'waiting' | 'idle' | 'unknown';

export interface PolledSession {
  sessionId: string;
  pid: number | null;
  cwd: string | null;
  name: string | null;
  kind: string | null;
  status: PolledStatus;
  waitingFor: string | null;
  startedAt: number | null;
}

export function normalizeStatus(raw: unknown): PolledStatus {
  if (typeof raw !== 'string') return 'unknown';
  const s = raw.toLowerCase();
  if (s === 'busy' || s === 'running' || s === 'working' || s === 'active') return 'working';
  if (s === 'waiting' || s === 'blocked' || s === 'needs_input' || s === 'awaiting_input' || s === 'permission') return 'waiting';
  if (s === 'idle' || s === 'done' || s === 'ready' || s === 'completed') return 'idle';
  return 'unknown';
}

function s(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}

function describeWaiting(v: unknown): string | null {
  if (typeof v === 'string') return v || null;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return s(o.tool) ?? s(o.toolName) ?? s(o.type) ?? s(o.kind) ?? s(o.message) ?? 'waiting';
  }
  return v === true ? 'waiting' : null;
}

/** Parse stdout of `claude agents --json`. Throws on non-JSON; returns [] for unexpected shapes. */
export function parseClaudeAgents(stdout: string): PolledSession[] {
  const text = stdout.trim();
  if (!text) return [];
  const data = JSON.parse(text) as unknown;
  let list: unknown[] = [];
  if (Array.isArray(data)) list = data;
  else if (data && typeof data === 'object') {
    const o = data as Record<string, unknown>;
    const inner = o.agents ?? o.sessions ?? o.items;
    if (Array.isArray(inner)) list = inner;
  }
  const out: PolledSession[] = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const o = e as Record<string, unknown>;
    const sessionId = s(o.sessionId) ?? s(o.session_id);
    if (!sessionId) continue;
    const pidRaw = o.pid;
    const pid = typeof pidRaw === 'number' && Number.isInteger(pidRaw) && pidRaw > 1 ? pidRaw : typeof pidRaw === 'string' && /^\d+$/.test(pidRaw) ? Number(pidRaw) : null;
    const waitingFor = describeWaiting(o.waitingFor ?? o.waiting_for);
    let status = normalizeStatus(o.status ?? o.state);
    if (waitingFor && status !== 'idle') status = 'waiting';
    out.push({
      sessionId,
      pid,
      cwd: s(o.cwd),
      name: s(o.name),
      kind: s(o.kind),
      status,
      waitingFor,
      startedAt: typeof o.startedAt === 'number' ? o.startedAt : null,
    });
  }
  return out;
}

/** True when the process exists (EPERM still means it exists). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
