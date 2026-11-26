/*
 * AgentsEngine: sessions, permission holds, reconciliation, tablet actions.
 *
 * All I/O is injected (EngineDeps) so the tests can drive it with a fake clock,
 * a fake `claude agents --json` and a fake terminal controller. index.ts wires
 * it to the real ModuleContext. This file owns the state (sessions, pending
 * requests) and the permission holds; the rest lives next to it:
 *   types.ts            shapes, config defaults, errors
 *   view.ts             what is published (pure)
 *   poll.ts             applying a `claude agents --json` poll
 *   terminal-actions.ts focus / interrupt / canned prompts / photo delivery
 *   usage-tracker.ts    usage gauges
 *   discovery.ts        Codex / AGY windows found from the process table
 */
import { randomBytes } from 'node:crypto';
import type { DeviceInfo } from '../../core/types.js';
import { logSafe } from '../../core/log.js';
import { AGENT_KINDS, applyHook, inputFields, newSession, setRoot, setStatus, str, toolSummary, type AgentKind, type Session, type TerminalIdentity } from './model.js';
import { decideHold, decisionPayload, holdReasonText, DENY_MESSAGE_MAX, DENY_PRESETS, TABLET_APPROVE_AWAY_ONLY, TABLET_APPROVE_OFF, tabletApproveSetting } from './policy.js';
import { parseClaudeAgents, type PolledSession } from './reconcile.js';
import { applyPoll, type PollHost } from './poll.js';
import { TerminalActions } from './terminal-actions.js';
import { agentProcesses, CWD_MISS_LIMIT, parsePs, resolveDiscovery, type KnownProc } from './discovery.js';
import { UsageTracker } from './usage-tracker.js';
import { attentionItems, orderSessions, requestViews, sessionView, visibleSessions } from './view.js';
import {
  ActionError,
  DEFAULT_ENGINE_CONFIG,
  type ActionResult,
  type AgentsState,
  type EngineConfig,
  type EngineDeps,
  type HookResponder,
  type Pending,
  type PhotoDelivery,
} from './types.js';
import type { AgentUsage } from './usage.js';
import type { PhotoKind } from './photo.js';

// The engine's public surface, re-exported so importers keep using './engine.js'.
export { ActionError, AGENT_LABEL, DEFAULT_ENGINE_CONFIG, DEFAULT_PROMPTS, PhotoRefused } from './types.js';
export type { ActionResult, AgentsState, EngineConfig, EngineDeps, HookResponder, PhotoDelivery, RequestView, SessionView } from './types.js';

/** The command line of a Claude Code daemon process that hosts background sessions. */
export function isDaemonHost(command: string): boolean {
  return /(^|\s)(--bg-pty-host|bg-pty-host)(\s|=|$)/.test(command) || /(^|[\s/])claude\s+daemon(\s|$)/.test(command);
}

function rid(): string {
  return randomBytes(6).toString('hex');
}

export class AgentsEngine {
  private sessions = new Map<string, Session>();
  private pending: Pending[] = [];
  private away = false;
  private stopping = false;
  private lastHookByAgent: { [a: string]: number | null } = { claude: null, codex: null, agy: null };
  private reconcileState: AgentsState['reconcile'];
  private noTabletSince: number | null = null;
  private lastTabletAt: number | null = null;
  private reconcileBusy = false;
  private terminalDiscoveryBusy = false;
  /** Codex / AGY processes from the last successful discovery run, and when it ran. */
  private knownProcs = new Map<number, KnownProc>();
  private knownProcsAt: number | null = null;
  private ttyLookups = new Set<string>();
  /** Session key → the pid whose launcher was (or is being) looked up. */
  private launcherChecked = new Map<string, number>();
  private lastPublishedTablets = -1;
  /** Pids `claude agents --json` last listed as interactive sessions (they run a conversation of their own). */
  private interactivePids = new Set<number>();
  private attnKeys = new Set<string>();
  private usage: UsageTracker;
  private terminal: TerminalActions;
  private pollHost: PollHost;

  constructor(
    private deps: EngineDeps,
    private cfg: EngineConfig = DEFAULT_ENGINE_CONFIG,
    settings: { away?: boolean } = {},
  ) {
    this.away = settings.away === true;
    this.reconcileState = { enabled: !!cfg.claudeBin, ok: true, error: null, at: null };
    this.usage = new UsageTracker(() => this.deps.now(), (v) => this.deps.setUsage(v));
    this.terminal = new TerminalActions(this.sessions, deps, cfg, () => this.publish(), () => this.ownPids());
    this.pollHost = {
      cfg,
      sessions: this.sessions,
      pending: this.pending,
      now: () => this.deps.now(),
      pidAlive: (pid) => this.deps.pidAlive(pid),
      retireAnswered: (p) => this.retire(p, 'answered-elsewhere'),
      removeSession: (key) => this.removeSession(key),
      lookupTty: (s) => this.lookupTty(s),
      lookupLauncher: (s) => this.lookupLauncher(s),
    };
    this.publish();
    this.usage.publish();
  }

  // ---------------------------------------------------------------- hooks

  /**
   * Ingest one hook. `responder` is given only when the bridge waits for an
   * answer (PermissionRequest); it is always answered exactly once.
   */
  hook(agent: AgentKind, event: string, payload: Record<string, unknown>, terminal: TerminalIdentity, responder: HookResponder | null): void {
    const now = this.deps.now();
    let answered = false;
    const answerOnce = (body: Record<string, unknown> | null) => {
      if (answered || !responder) return;
      answered = true;
      responder.send(body);
    };
    try {
      if (!AGENT_KINDS.includes(agent)) return;
      this.lastHookByAgent[agent] = now;
      const sid = str(payload.session_id) ?? str(payload.sessionId) ?? str(payload.conversationId);
      const key = sid ? `${agent}:${sid}` : null;
      const prev = key ? (this.sessions.get(key) ?? null) : null;
      const fx = applyHook(prev, { agent, event, payload, terminal, now });
      const s = fx.session;
      if (!s) return;
      if (fx.remove) {
        this.removeSession(s.key);
        return;
      }
      this.sessions.set(s.key, s);
      if (!s.terminal.tty && s.terminal.pid) this.lookupTty(s);
      this.lookupLauncher(s);

      if (fx.resolvePending) {
        const agentId = str(payload.agent_id);
        const tool = str(payload.tool_name);
        if (fx.resolvePending === 'tool-ran' || fx.resolvePending === 'denied') {
          const hit = this.pending.find((p) => p.sessionKey === s.key && p.agentId === agentId && (!tool || p.tool === tool));
          if (hit) this.retire(hit, 'answered-elsewhere');
        } else {
          for (const p of this.pending.filter((x) => x.sessionKey === s.key && x.agentId === null)) this.retire(p, 'answered-elsewhere');
        }
      }

      if (fx.permission) {
        const holdIn = { agent, subagent: fx.permission.subagent, tablets: this.tabletCount(), tabletRecently: this.tabletRecently(now), away: this.away, stopping: this.stopping, tabletApprove: this.cfg.tabletApprove };
        const d = decideHold(holdIn, this.cfg);
        const { fields, truncated } = inputFields(fx.permission.input, this.cfg.inputMaxChars);
        const p: Pending = {
          id: rid(),
          sessionKey: s.key,
          agent,
          tool: fx.permission.tool,
          toolDetail: toolSummary(fx.permission.tool, fx.permission.input),
          fields,
          truncated,
          subagent: fx.permission.subagent,
          agentId: str(payload.agent_id),
          agentType: fx.permission.agentType,
          createdAt: now,
          held: d.hold && !!responder,
          limitMs: d.limitMs,
          note: holdReasonText(d.reason, agent),
          responder: null,
          source: responder,
          timer: null,
          sawPollWaiting: false,
        };
        if (p.held) {
          p.responder = { send: answerOnce };
          p.timer = setTimeout(() => this.release(p, 'timeout'), d.limitMs);
          p.timer.unref?.();
        }
        this.pending.push(p);
      }
    } catch (err) {
      this.deps.log.warn(`훅 처리 실패 (${agent} ${event}): ${logSafe((err as Error).message, 300)}`);
    } finally {
      // Ordinary events and non-held permission requests: answer at once.
      if (!this.pending.some((p) => p.responder && p.responder.send === answerOnce)) answerOnce(null);
      this.publish();
    }
  }

  /**
   * The bridge closed its request before we answered: the agent killed the hook
   * (prompt answered at the keyboard) or curl gave up. Retire the card.
   */
  callerGone(source: HookResponder): void {
    const p = this.pending.find((x) => x.source === source && x.responder);
    if (!p) return;
    p.responder = null; // nobody left to answer
    this.retire(p, 'caller-gone');
    this.publish();
  }

  // ---------------------------------------------------------------- usage

  ingestStatusLine(payload: unknown): void {
    const d = this.usage.ingestStatusLine(payload);
    if (d.sessionId) {
      const s = this.sessions.get(`claude:${d.sessionId}`);
      if (s && d.contextPct !== null && s.contextPct !== d.contextPct) {
        s.contextPct = d.contextPct;
        this.publish();
      }
    }
  }

  restoreUsage(saved: unknown): void {
    this.usage.restore(saved);
  }

  setCodexUsage(u: AgentUsage | null): void {
    this.usage.setCodex(u);
  }

  // ---------------------------------------------------------------- holds

  /** Stop holding: answer "no decision" so the agent's own prompt handles it. The card stays (informational). */
  private release(p: Pending, why: 'timeout' | 'no-tablet' | 'stopping' | 'away-off'): void {
    if (p.timer) clearTimeout(p.timer);
    p.timer = null;
    const r = p.responder;
    p.responder = null;
    p.held = false;
    p.note =
      why === 'timeout'
        ? '대기 시간이 다 되어 터미널로 넘겼습니다. 터미널에서 답하세요.'
        : why === 'no-tablet'
          ? '태블릿 연결이 끊겨 터미널로 넘겼습니다. 터미널에서 답하세요.'
          : why === 'away-off'
            ? '자리 비움 모드를 꺼서 터미널로 넘겼습니다. 터미널에서 답하세요.'
            : holdReasonText('stopping', p.agent);
    if (r) r.send(null);
    this.publish();
  }

  /** Remove a card: answered elsewhere / session gone. Releases a hold with "no decision". */
  private retire(p: Pending, why: 'answered-elsewhere' | 'caller-gone' | 'session-gone'): void {
    if (p.timer) clearTimeout(p.timer);
    p.timer = null;
    const r = p.responder;
    p.responder = null;
    const i = this.pending.indexOf(p);
    if (i >= 0) this.pending.splice(i, 1);
    if (r) r.send(null);
    const s = this.sessions.get(p.sessionKey);
    if (s && s.status === 'waiting' && s.waitingFor === 'permission' && !this.pending.some((x) => x.sessionKey === s.key)) {
      if (why !== 'session-gone') setStatus(s, 'working', null, this.deps.now());
    }
  }

  private tabletCount(): number {
    try {
      return this.deps.clients().length;
    } catch {
      return 0;
    }
  }

  private tabletRecently(now: number): boolean {
    return this.lastTabletAt !== null && now - this.lastTabletAt < this.cfg.tabletRecentMs;
  }

  private requestOrLate(id: unknown): { p: Pending } | { late: ActionResult } {
    if (typeof id !== 'string') throw new ActionError('요청 id가 필요합니다.');
    const p = this.pending.find((x) => x.id === id);
    if (!p) return { late: { ok: false, reason: 'late', message: '이미 처리되었거나 사라진 요청입니다.' } };
    if (!p.held || !p.responder) return { late: { ok: false, reason: 'not-actionable', message: p.note || '이 요청은 터미널에서 답해야 합니다.' } };
    return { p };
  }

  /** Why the tablet may not answer right now, or null when it may (config `tabletApprove`). */
  private approveRefusal(): string | null {
    const approve = tabletApproveSetting(this.cfg.tabletApprove);
    if (approve === false) return TABLET_APPROVE_OFF;
    if (approve === 'away-only' && !this.away) return TABLET_APPROVE_AWAY_ONLY;
    return null;
  }

  decide(args: unknown, who: DeviceInfo, behavior: 'allow' | 'deny'): ActionResult {
    const refusal = this.approveRefusal();
    if (refusal) return { ok: false, reason: 'not-actionable', message: refusal };
    const a = (args && typeof args === 'object' ? args : {}) as { requestId?: unknown; message?: unknown; preset?: unknown };
    // Free text from a tablet is never passed on to an agent: only the index of a fixed message is accepted.
    if (a.message !== undefined) return { ok: false, reason: 'bad-request', message: '거부 문구는 정해 둔 문구의 번호(preset)로만 보낼 수 있습니다.' };
    let message = '';
    if (a.preset !== undefined) {
      const i = a.preset;
      if (behavior !== 'deny' || typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= DENY_PRESETS.length) {
        return { ok: false, reason: 'bad-request', message: '정해 둔 거부 문구가 아닙니다.' };
      }
      message = DENY_PRESETS[i]!.message.slice(0, DENY_MESSAGE_MAX);
    }
    const found = this.requestOrLate(a.requestId);
    if ('late' in found) return found.late;
    const p = found.p;
    const body = decisionPayload(p.agent, behavior === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: message || undefined });
    const s = this.sessions.get(p.sessionKey);
    this.deps.audit({
      ts: new Date(this.deps.now()).toISOString(),
      device: { id: who?.id ?? null, name: who?.name ?? null },
      agent: p.agent,
      session: s?.sessionId ?? p.sessionKey,
      project: s?.project ?? null,
      cwd: s?.cwd ?? null,
      subagent: p.subagent,
      tool: p.tool,
      detail: p.toolDetail,
      decision: behavior,
      ...(message ? { message } : {}),
    });
    const r = p.responder!;
    p.responder = null;
    if (p.timer) clearTimeout(p.timer);
    p.timer = null;
    this.pending.splice(this.pending.indexOf(p), 1);
    r.send(body);
    if (s && !this.pending.some((x) => x.sessionKey === s.key)) setStatus(s, 'working', null, this.deps.now());
    this.publish();
    return { ok: true };
  }

  setAway(args: unknown): ActionResult {
    const a = (args && typeof args === 'object' ? args : {}) as { on?: unknown };
    if (typeof a.on !== 'boolean') throw new ActionError('on 값(true/false)이 필요합니다.');
    this.away = a.on;
    try {
      this.deps.saveSettings({ away: this.away });
    } catch (err) {
      this.deps.log.warn(`설정 저장 실패: ${(err as Error).message}`);
    }
    if (!this.away) {
      // Holds that exist only because of away mode hide the terminal prompt: give it back.
      // With tabletApprove 'away-only' every hold exists only because of away mode.
      const all = this.cfg.tabletApprove === 'away-only';
      for (const p of this.pending.filter((x) => x.held && (all || x.agent === 'codex' || x.subagent))) this.release(p, 'away-off');
    }
    this.publish();
    return { ok: true, away: this.away };
  }

  // ---------------------------------------------------------------- periodic

  /** Called every second or so: tablet presence, PID liveness, staleness. */
  tick(): void {
    const now = this.deps.now();
    let changed = false;
    const tablets = this.tabletCount();
    if (tablets === 0) {
      if (this.noTabletSince === null) this.noTabletSince = now;
      // Main-session holds survive a short absence (the terminal prompt is usable meanwhile);
      // subagent/Codex holds hide the prompt, so they are released after the short grace.
      const since = now - this.noTabletSince;
      if (since >= this.cfg.noTabletGraceMs) {
        for (const p of this.pending.filter((x) => x.held && (since >= this.cfg.tabletRecentMs || x.subagent || x.agent !== 'claude'))) {
          this.release(p, 'no-tablet');
          changed = true;
        }
      }
    } else {
      this.noTabletSince = null;
      this.lastTabletAt = now;
    }

    for (const s of [...this.sessions.values()]) {
      if (s.terminal.pid && !this.deps.pidAlive(s.terminal.pid)) {
        this.removeSession(s.key);
        changed = true;
        continue;
      }
      const last = Math.max(s.lastHookAt, s.updatedAt);
      if (!s.terminal.pid && now - last > this.cfg.staleMs) {
        this.removeSession(s.key);
        changed = true;
      }
    }
    if (changed || this.lastPublishedTablets !== tablets) this.publish();
    this.terminal.refreshViewers();
  }

  /** Poll `claude agents --json` once (no-op when disabled or already running). */
  async reconcile(): Promise<void> {
    if (!this.cfg.claudeBin || this.reconcileBusy || this.stopping) return;
    this.reconcileBusy = true;
    const started = this.deps.now();
    try {
      const r = await this.deps.exec(this.cfg.claudeBin, ['agents', '--json'], { timeoutMs: 5000 });
      if (r.code !== 0) throw new Error(`종료 코드 ${r.code}${r.stderr.trim() ? ': ' + r.stderr.trim().slice(0, 120) : ''}`);
      const list = parseClaudeAgents(r.stdout);
      this.applyPoll(list, started);
      this.reconcileState = { enabled: true, ok: true, error: null, at: this.deps.now() };
    } catch (err) {
      const msg = (err as Error).message || String(err);
      if (this.reconcileState.ok) this.deps.log.warn(`claude agents --json 실패: ${msg}`);
      this.reconcileState = { enabled: true, ok: false, error: `claude agents 확인 실패: ${msg.slice(0, 160)}`, at: this.deps.now() };
    } finally {
      this.reconcileBusy = false;
      this.publish();
    }
  }

  /** Apply one poll result (exported for tests). `started` = when the poll began. */
  applyPoll(list: PolledSession[], started: number): void {
    this.interactivePids = new Set(list.filter((e) => e.kind === 'interactive' && e.pid).map((e) => e.pid!));
    applyPoll(this.pollHost, list, started);
  }

  /**
   * Find interactive Codex / AGY windows even before they have sent a hook (rules: discovery.ts).
   * A failed `ps`, or an `lsof` that fails outright, changes nothing. A process whose folder one
   * `lsof` run misses keeps its last known folder for a few runs (`CWD_MISS_LIMIT`); a row goes away
   * when its process exits.
   */
  async discoverTerminals(): Promise<void> {
    if (this.terminalDiscoveryBusy || this.stopping) return;
    this.terminalDiscoveryBusy = true;
    try {
      const at = this.deps.now();
      const ps = await this.deps.exec('/bin/ps', ['-x', '-o', 'pid=,ppid=,etime=,tty=,comm='], { timeoutMs: 2000 });
      if (ps.code !== 0 || this.stopping) return;
      const found = agentProcesses(parsePs(ps.stdout)).filter((p) => this.deps.pidAlive(p.pid));
      const paths = new Map<number, string>();
      if (found.length) {
        const lsof = await this.deps.exec('/usr/sbin/lsof', ['-a', '-p', found.map((p) => p.pid).join(','), '-d', 'cwd', '-Fpn'], { timeoutMs: 2000 });
        if (lsof.code > 1 || this.stopping) return;
        let pid = 0;
        for (const line of lsof.stdout.split('\n')) {
          if (line.startsWith('p')) pid = Number(line.slice(1));
          if (line.startsWith('n/')) paths.set(pid, line.slice(1));
        }
      }
      const current = new Map<number, KnownProc>();
      for (const p of found) {
        const before = this.knownProcs.get(p.pid);
        const same = before && before.agent === p.agent && before.tty === p.tty ? before : undefined;
        const cwd = paths.get(p.pid);
        const misses = cwd ? 0 : (same?.misses ?? 0) + 1;
        current.set(p.pid, {
          pid: p.pid,
          agent: p.agent,
          tty: p.tty,
          cwd: cwd ?? (misses < CWD_MISS_LIMIT ? (same?.cwd ?? null) : null),
          start: same?.start ?? at - p.elapsedSec * 1000,
          misses,
        });
      }
      const hookSessions = [...this.sessions.values()].filter((s) => !s.key.startsWith('terminal:') && (s.agent === 'codex' || s.agent === 'agy'));
      const resolved = resolveDiscovery({ current, previous: this.knownProcs, previousAt: this.knownProcsAt, sessions: hookSessions });
      this.knownProcs = current;
      this.knownProcsAt = at;
      let changed = resolved.changed;
      const keep = new Set<string>();
      for (const p of resolved.rows) {
        const key = `terminal:${p.agent}:${p.pid}`;
        keep.add(key);
        if (this.sessions.get(key)?.cwd === p.cwd) continue;
        const session = newSession(p.agent, String(p.pid), at);
        session.key = key;
        session.cwd = p.cwd;
        session.limited = true;
        session.polled = true;
        session.terminal.pid = p.pid;
        session.terminal.tty = p.tty;
        setRoot(session, p.cwd!, 3);
        this.sessions.set(key, session);
        changed = true;
      }
      for (const key of [...this.sessions.keys()]) {
        if (!key.startsWith('terminal:') || keep.has(key)) continue;
        this.removeSession(key);
        changed = true;
      }
      if (changed) this.publish();
    } catch {
      // A transient process inspection failure is retried on the next tick.
    } finally {
      this.terminalDiscoveryBusy = false;
    }
  }

  /**
   * Processes known to run a conversation of their own, so they are not the terminal showing a
   * background session: the last poll's interactive entries, and terminal sessions with a recent hook.
   */
  private ownPids(): Set<number> {
    const out = new Set(this.interactivePids);
    const now = this.deps.now();
    for (const s of this.sessions.values()) {
      if (s.background !== true && s.terminal.pid && s.lastHookAt && now - s.lastHookAt < 120_000) out.add(s.terminal.pid);
    }
    return out;
  }

  private lookupTty(s: Session): void {
    const pid = s.terminal.pid;
    if (!pid || s.terminal.tty || this.ttyLookups.has(s.key)) return;
    this.ttyLookups.add(s.key);
    this.deps
      .exec('/bin/ps', ['-o', 'tty=', '-p', String(pid)], { timeoutMs: 2000 })
      .then((r) => {
        const t = r.stdout.trim();
        if (r.code === 0 && /^tty[A-Za-z0-9]{1,10}$/.test(t)) {
          const cur = this.sessions.get(s.key);
          if (cur && !cur.terminal.tty) {
            cur.terminal.tty = '/dev/' + t;
            this.publish();
          }
        }
      })
      .catch(() => undefined)
      .finally(() => this.ttyLookups.delete(s.key));
  }

  /**
   * Was this Claude session started by the Claude Code daemon rather than in a terminal the user
   * opened? Daemon sessions run under a `claude … --bg-pty-host …` process (which gives them a pty,
   * so they look like a terminal). Checked once per pid with two read-only `ps` calls; a failed
   * lookup leaves it unknown (shown, as before).
   */
  private lookupLauncher(s: Session): void {
    const pid = s.terminal.pid;
    if (s.agent !== 'claude' || !pid || s.background === true || this.launcherChecked.get(s.key) === pid) return;
    this.launcherChecked.set(s.key, pid);
    const ps = (args: string[]) => this.deps.exec('/bin/ps', args, { timeoutMs: 2000 }).then((r) => (r.code === 0 ? r.stdout.trim() : ''));
    ps(['-o', 'ppid=', '-p', String(pid)])
      .then((ppid) => (/^\d+$/.test(ppid) && Number(ppid) > 1 ? ps(['-ww', '-o', 'command=', '-p', ppid]) : null))
      .then((parent) => {
        if (parent === null) return;
        const cur = this.sessions.get(s.key);
        if (!cur || cur.terminal.pid !== pid || cur.background === true) return;
        const bg = isDaemonHost(parent);
        if (cur.background !== bg) {
          cur.background = bg;
          this.publish();
        }
      })
      .catch(() => undefined);
  }

  private removeSession(key: string): void {
    this.launcherChecked.delete(key);
    for (const p of this.pending.filter((x) => x.sessionKey === key)) this.retire(p, 'session-gone');
    this.sessions.delete(key);
    this.terminal.forget(key);
    this.deps.attention(key, null);
  }

  // ---------------------------------------------------------------- tablet actions

  focus(args: unknown, signal?: AbortSignal): Promise<ActionResult> {
    return this.terminal.focus(args, signal);
  }

  interrupt(args: unknown, signal?: AbortSignal): Promise<ActionResult> {
    return this.terminal.interrupt(args, signal);
  }

  send(args: unknown, signal?: AbortSignal): Promise<ActionResult> {
    return this.terminal.send(args, signal);
  }

  photoTarget(sessionKey: string): { project: string; agent: AgentKind } {
    return this.terminal.photoTarget(sessionKey);
  }

  deliverPhoto(sessionKey: string, filePath: string, kind: PhotoKind): Promise<PhotoDelivery> {
    return this.terminal.deliverPhoto(sessionKey, filePath, kind);
  }


  // ---------------------------------------------------------------- lifecycle

  /** Release every hold at once (module stopping). */
  stop(): void {
    this.stopping = true;
    for (const p of [...this.pending]) {
      if (p.held) this.release(p, 'stopping');
    }
  }

  isAway(): boolean {
    return this.away;
  }

  /** For tests. */
  snapshot(): { sessions: Session[]; pending: Array<Omit<Pending, 'responder' | 'source' | 'timer'> & { open: boolean }> } {
    return {
      sessions: [...this.sessions.values()].map((s) => structuredClone(s)),
      pending: this.pending.map(({ responder, source: _s, timer: _t, ...rest }) => ({ ...rest, open: !!responder })),
    };
  }

  // ---------------------------------------------------------------- publish

  publish(): void {
    const tablets = this.tabletCount();
    this.lastPublishedTablets = tablets;
    const list = orderSessions(this.sessions.values());
    const shown = visibleSessions(list, this.pending, this.cfg);
    const state: AgentsState = {
      sessions: shown.map((s) => sessionView(s, this.pending, this.terminal.photoStat(s.key))),
      headless: list.length - shown.length,
      away: this.away,
      tablets,
      prompts: this.cfg.prompts.slice(),
      denyPresets: DENY_PRESETS.map((p) => p.label),
      reconcile: { ...this.reconcileState },
      hooks: { ...this.lastHookByAgent },
      tabletApprove: approveWord(tabletApproveSetting(this.cfg.tabletApprove)),
    };
    this.deps.setState(state);
    this.deps.setRequests(requestViews(this.pending, this.sessions));

    const attention = attentionItems(list, this.pending);
    for (const [k, a] of attention) this.deps.attention(k, a);
    for (const k of this.attnKeys) if (!attention.has(k)) this.deps.attention(k, null);
    this.attnKeys = new Set(attention.keys());

    // Only a wait for the user's answer moves the tablet (a hint makes the director urgent); working or done does not.
    if (attention.size > 0) this.deps.hint({ surface: 'agents', priority: 90, reason: '에이전트가 기다리는 중' });
    else this.deps.hint(null);
  }
}

function approveWord(v: boolean | 'away-only'): AgentsState['tabletApprove'] {
  return v === true ? 'on' : v === 'away-only' ? 'away-only' : 'off';
}
