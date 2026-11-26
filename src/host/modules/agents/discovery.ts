/*
 * Codex / AGY terminal discovery (pure). The engine runs `ps` and `lsof` every reconcile tick and
 * hands the results here; this file decides which open CLI windows get a row of their own
 * (`terminal:<agent>:<pid>`), which hook session a window may be focused for, and which hook
 * sessions count as "seen in a terminal".
 *
 * Why this is careful: a Codex window backed by the shared app-server daemon sends hooks from the
 * daemon, so its hook carries no terminal identity (no pid, no TTY). Nothing outside Codex says
 * which window runs which conversation. The folder alone is not evidence: another window, or a
 * Codex conversation in the desktop app, can be in the same folder. The rules below only ever
 * attach a window to a conversation when the process table leaves exactly one possibility, and
 * they prefer "no focus button" over "the wrong window".
 */
import type { Session } from './model.js';

export type DiscoveredAgent = 'codex' | 'agy';

/** One CLI process found in a terminal, as remembered between discovery runs. */
export interface KnownProc {
  pid: number;
  agent: DiscoveredAgent;
  /** `/dev/ttysNNN` */
  tty: string;
  /** Current folder from `lsof -d cwd`; carried over from the last run when a lookup misses. */
  cwd: string | null;
  /** Approximate start time (ms), from `etime` the first time the process was seen. */
  start: number;
  /** Consecutive runs whose `lsof` did not report this process's folder. */
  misses: number;
}

/** A process may miss this many `lsof` lookups in a row before its folder is treated as unknown. */
export const CWD_MISS_LIMIT = 3;
/** `etime` has whole seconds, so a start time is only known to about a second. */
export const START_SLACK_MS = 1000;

interface PsRow {
  parent: number;
  elapsedSec: number;
  tty: string;
  command: string;
}

/** `ps -o etime=`: `[[dd-]hh:]mm:ss` → seconds, or null. */
export function parseEtime(s: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s.trim());
  if (!m) return null;
  return Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

/** Parse `ps -x -o pid=,ppid=,etime=,tty=,comm=` (comm last: it may contain spaces). */
export function parsePs(stdout: string): Map<number, PsRow> {
  const out = new Map<number, PsRow>();
  for (const line of stdout.split('\n')) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!row) continue;
    const elapsedSec = parseEtime(row[3]!);
    if (elapsedSec === null) continue;
    out.set(Number(row[1]), { parent: Number(row[2]), elapsedSec, tty: row[4]!, command: row[5]!.trim().split('/').pop()! });
  }
  return out;
}

const SHELL = /^-?(?:zsh|bash|fish|sh)$/;

/**
 * Interactive `codex` / `agy` processes: on a real terminal and started from a shell on that same
 * terminal. A Codex installed with npm runs `node …/codex.js`, which starts the native `codex` as
 * its child, so for Codex a `node` parent whose own parent is such a shell is accepted too.
 */
export function agentProcesses(rows: Map<number, PsRow>): Array<{ pid: number; agent: DiscoveredAgent; tty: string; elapsedSec: number }> {
  const out: Array<{ pid: number; agent: DiscoveredAgent; tty: string; elapsedSec: number }> = [];
  const onShell = (pid: number, tty: string) => {
    const p = rows.get(pid);
    return !!p && p.tty === tty && SHELL.test(p.command);
  };
  for (const [pid, p] of rows) {
    if (p.command !== 'codex' && p.command !== 'agy') continue;
    if (!/^ttys\d+$/.test(p.tty)) continue;
    const parent = rows.get(p.parent);
    const ok =
      onShell(p.parent, p.tty) ||
      (p.command === 'codex' && !!parent && parent.command === 'node' && parent.tty === p.tty && onShell(parent.parent, p.tty));
    if (ok) out.push({ pid, agent: p.command, tty: '/dev/' + p.tty, elapsedSec: p.elapsedSec });
  }
  return out;
}

export interface DiscoveryInput {
  /** This run's processes (alive, folder known or carried over, or null when unknown). */
  current: Map<number, KnownProc>;
  /** The previous successful run's processes (may include ones that have exited since). */
  previous: Map<number, KnownProc>;
  /** When the previous successful run took its snapshot (null = none yet). */
  previousAt: number | null;
  /** Codex / AGY hook sessions (not `terminal:` rows). Their focus fields are updated in place. */
  sessions: Session[];
}

const sameGroup = (p: KnownProc, s: Session) => p.agent === s.agent && p.cwd !== null && p.cwd === s.cwd;
const startedBefore = (p: KnownProc, s: Session) => p.start <= s.startedAt + START_SLACK_MS;
const byStart = (a: KnownProc, b: KnownProc) => a.start - b.start || a.pid - b.pid;

/**
 * Update each session's `focusTerminal` / `focusChecked` / `terminalSeen` and return the processes
 * that keep a row of their own. Returns true in `changed` when any session field moved.
 *
 * Focus rule (a window is attached to a conversation only with evidence):
 *  - Decided once per session, at the first run after its first hook, and never revisited.
 *  - The candidates are the processes of that agent in that folder that started before that
 *    first hook, taken from this run and from the run just before the hook (so a window that was
 *    open then and has been closed since still counts as a possibility).
 *  - Attach only when there is exactly one candidate, it is still alive, and no other session
 *    holds it. No earlier snapshot, or a process whose folder is unknown, means no attachment.
 *  - A later terminal-less session of the same agent in the same folder withdraws an earlier
 *    session's attachment for good and gets none itself: the window could belong to either.
 *  - The attachment ends when that process exits or leaves the folder.
 *
 * Display rule (one physical window is shown once):
 *  - A process that is a session's own terminal (hook pid) or attached for focus has no row.
 *  - Terminal-less, unattached sessions are matched to the remaining processes of their agent and
 *    folder, newest first hook first; a session can only match a process that started before its
 *    first hook, and takes the newest such one (a window is usually opened just before its first
 *    prompt, and this order matches as many sessions as possible). A matched session counts as seen
 *    in a terminal (`terminalSeen`, shown on the wall) and that process has no row. This match is
 *    for counting only, never for focus. Processes left over — at least the windows opened after
 *    every such conversation began — keep their `terminal:` row.
 */
export function resolveDiscovery(input: DiscoveryInput): { rows: KnownProc[]; changed: boolean } {
  const { current, previous, previousAt, sessions } = input;
  let changed = false;
  const own = new Set<number>();
  const loose: Session[] = [];
  for (const s of sessions) {
    if (s.terminal.pid || s.terminal.tty) {
      if (s.terminal.pid) own.add(s.terminal.pid);
      if (s.focusTerminal || s.terminalSeen) changed = true;
      s.focusTerminal = undefined;
      s.terminalSeen = false;
      continue;
    }
    loose.push(s);
  }
  loose.sort((a, b) => a.startedAt - b.startedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  // Attachments end when the process exits, leaves the folder or turns out to be someone's own terminal.
  for (const s of loose) {
    const f = s.focusTerminal;
    if (!f) continue;
    const p = current.get(f.pid);
    if (!p || !sameGroup(p, s) || own.has(f.pid)) {
      s.focusTerminal = undefined;
      changed = true;
    }
  }

  const unknownCwd = new Set<string>();
  for (const p of current.values()) if (p.cwd === null) unknownCwd.add(p.agent);
  for (const s of loose) {
    if (s.focusChecked) continue;
    s.focusChecked = true;
    // A newcomer makes every earlier attachment in its folder ambiguous, its own included.
    let ambiguous = false;
    for (const o of loose) {
      if (o !== s && o.focusTerminal && o.agent === s.agent && o.cwd === s.cwd && o.startedAt <= s.startedAt) {
        o.focusTerminal = undefined;
        ambiguous = changed = true;
      }
    }
    if (ambiguous || !s.cwd || previousAt === null || previousAt > s.startedAt || unknownCwd.has(s.agent)) continue;
    const candidates = new Map<number, KnownProc>();
    for (const p of [...previous.values(), ...current.values()]) {
      if (sameGroup(p, s) && startedBefore(p, s)) candidates.set(p.pid, p);
    }
    if (candidates.size !== 1) continue;
    const pid = [...candidates.keys()][0]!;
    const p = current.get(pid);
    if (!p || own.has(pid) || loose.some((o) => o.focusTerminal?.pid === pid)) continue;
    s.focusTerminal = { pid, tty: p.tty };
    changed = true;
  }

  const taken = new Set<number>(own);
  for (const s of loose) if (s.focusTerminal) taken.add(s.focusTerminal.pid);
  const free = [...current.values()].filter((p) => p.cwd !== null && !taken.has(p.pid)).sort(byStart);
  for (const s of [...loose].reverse()) {
    let seen = false;
    if (!s.focusTerminal) {
      let i = -1;
      for (let j = free.length - 1; j >= 0 && i < 0; j--) if (sameGroup(free[j]!, s) && startedBefore(free[j]!, s)) i = j;
      if (i >= 0) {
        free.splice(i, 1);
        seen = true;
      }
    }
    if (!!s.terminalSeen !== seen) changed = true;
    s.terminalSeen = seen;
  }
  return { rows: free, changed };
}
