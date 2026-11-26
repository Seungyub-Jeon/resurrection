/*
 * Applying one `claude agents --json` poll to the session table: fill in names and pids,
 * notice interrupts and keyboard answers that fire no hook, drop vanished sessions and
 * add the ones we have no hook data for ("limited").
 */
import { newSession, setRoot, setStatus, type Session, type SessionStatus } from './model.js';
import type { PolledSession, PolledStatus } from './reconcile.js';
import type { EngineConfig, Pending } from './types.js';

/** What the poll needs from the engine. */
export interface PollHost {
  cfg: EngineConfig;
  sessions: Map<string, Session>;
  pending: Pending[];
  now(): number;
  pidAlive(pid: number): boolean;
  /** Drop a card whose prompt was answered at the keyboard. */
  retireAnswered(p: Pending): void;
  removeSession(key: string): void;
  lookupTty(s: Session): void;
  /** Find out (once) whether the Claude Code daemon started this session (`Session.background`). */
  lookupLauncher(s: Session): void;
}

/** Apply one poll result. `started` = when the poll began. */
export function applyPoll(host: PollHost, list: PolledSession[], started: number): void {
  const { cfg, sessions, pending } = host;
  const now = host.now();
  const byId = new Map<string, PolledSession>();
  for (const e of list) byId.set(e.sessionId, e);

  for (const s of [...sessions.values()]) {
    if (s.agent !== 'claude') continue;
    const e = byId.get(s.sessionId);
    if (!e) {
      s.missingPolls++;
      if (s.limited && s.missingPolls >= 2) host.removeSession(s.key);
      else if (!s.limited && s.missingPolls >= 3 && now - s.lastHookAt > 60_000 && ((s.polled && list.length > 0) || !s.terminal.pid || !host.pidAlive(s.terminal.pid))) {
        // Gone, or listed before and no longer: its process still lives but no longer runs this
        // conversation (moved to the background as a fork, or switched with /resume). Without
        // this a session cut off mid-turn would stay "working" for as long as the process lives.
        // An empty list proves nothing (no sessions, or an output shape we no longer understand).
        host.removeSession(s.key);
      }
      continue;
    }
    byId.delete(s.sessionId);
    s.missingPolls = 0;
    s.polled = true;
    if (e.kind === 'background') s.background = true;
    if (e.pid && s.terminal.pid !== e.pid) {
      s.terminal.pid = e.pid;
      if (!s.terminal.tty) host.lookupTty(s);
      host.lookupLauncher(s);
    }
    if (e.name) s.name = e.name;
    if (!s.cwd && e.cwd) s.cwd = e.cwd;
    if (e.cwd) setRoot(s, e.cwd, 3);
    if (s.limited) {
      applyPolledStatus(s, e, now);
      continue;
    }
    const quiet = started - s.lastHookAt; // time since the last hook when the poll began

    // Permission cards of the main session: answered at the keyboard?
    // Subagent requests are included: a long-running approved command sends no hook until it ends,
    // so the poll (session no longer 'waiting') is the only early sign it was answered at the keyboard.
    for (const p of pending.filter((x) => x.sessionKey === s.key)) {
      if (e.status === 'waiting') p.sawPollWaiting = true;
      else if (e.status !== 'unknown' && started > p.createdAt && (p.sawPollWaiting || (e.status === 'idle' && started - p.createdAt > 5000))) {
        host.retireAnswered(p);
        setStatus(s, e.status === 'idle' ? 'idle' : 'working', null, now);
      }
    }
    const hasPending = pending.some((x) => x.sessionKey === s.key);
    if (s.status === 'working' && e.status === 'idle' && quiet > 3000) {
      // Esc interrupt: no Stop hook fires.
      setStatus(s, 'idle', null, now);
      s.tool = s.toolDetail = null;
    } else if (s.status === 'waiting' && s.waitingFor === 'input' && e.status === 'working' && quiet > 1000) {
      setStatus(s, 'working', null, now);
    } else if (s.status === 'waiting' && s.waitingFor === 'permission' && !hasPending && e.status !== 'waiting' && e.status !== 'unknown' && quiet > 3000) {
      setStatus(s, e.status === 'idle' ? 'idle' : 'working', null, now);
    }
  }

  // Sessions we have no hook data for ("limited").
  for (const e of byId.values()) {
    if (!e.pid && !cfg.includeBackground) continue;
    const key = `claude:${e.sessionId}`;
    const s = newSession('claude', e.sessionId, e.startedAt ?? now);
    s.limited = true;
    s.polled = true;
    s.updatedAt = now;
    s.cwd = e.cwd;
    if (e.cwd) setRoot(s, e.cwd, 3);
    s.name = e.name;
    s.terminal.pid = e.pid;
    if (e.kind === 'background') s.background = true;
    applyPolledStatus(s, e, now);
    sessions.set(key, s);
    if (e.pid) {
      host.lookupTty(s);
      host.lookupLauncher(s);
    }
  }
}

function applyPolledStatus(s: Session, e: PolledSession, now: number): void {
  const map: Record<PolledStatus, SessionStatus> = { working: 'working', waiting: 'waiting', idle: 'idle', unknown: s.status };
  const st = map[e.status];
  const wf = st === 'waiting' ? (e.waitingFor && /perm|approv|tool|allow/i.test(e.waitingFor) ? 'permission' : 'input') : null;
  setStatus(s, st, wf, now);
  s.waitingText = st === 'waiting' ? e.waitingFor : null;
}
