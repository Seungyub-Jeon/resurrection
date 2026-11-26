/*
 * Session model and the per-agent hook state machine (RESEARCH §3).
 *
 * Pure functions: `applyHook` takes the current session (or null) and one hook
 * event and returns what changed. The engine owns timers, holds and I/O.
 */
import { basename } from 'node:path';

export type AgentKind = 'claude' | 'codex' | 'agy';
export const AGENT_KINDS: readonly AgentKind[] = ['claude', 'codex', 'agy'];

export type SessionStatus = 'working' | 'waiting' | 'done' | 'error' | 'idle';
export type WaitingFor = 'permission' | 'input' | null;

/** Terminal identity captured by the bridge (headers) or found from a PID. */
export interface TerminalIdentity {
  tty: string | null;
  pid: number | null;
  program: string | null;
  itermSession: string | null;
  termSession: string | null;
  tmux: string | null;
  tmuxPane: string | null;
}

export interface Session {
  key: string; // `${agent}:${sessionId}`
  agent: AgentKind;
  sessionId: string;
  /** The main session's current folder (follows a `cd`; subagent hooks never change it). */
  cwd: string | null;
  /** The card's name: the session's own project folder (see `root`), not its current folder. */
  project: string;
  /**
   * The folder `project` is named after, with a `.claude/worktrees/<name>` tail cut off.
   * Set once from the most trusted source seen so far (`rootRank`) and then kept, so a `cd`,
   * a worktree or a subagent working elsewhere does not rename the card.
   */
  root: string | null;
  /** 0 none, 1 a subagent's folder (fallback), 2 the main session's first folder, 3 `claude agents --json`. */
  rootRank: number;
  /**
   * Started by the Claude Code daemon (a background session under `--bg-pty-host`), not in a terminal
   * the user opened. null = not known yet.
   */
  background: boolean | null;
  /**
   * For a background session: the terminal last found showing it (see viewer.ts). `count` is how
   * many candidates were found (0 none, >1 could not tell them apart); `tty` is set when exactly one.
   * null = not looked yet.
   */
  viewer: { tty: string | null; count: number; at: number } | null;
  /**
   * Codex / AGY without terminal identity: the one CLI window the process table ties to this
   * conversation (see discovery.ts for the evidence required). Used for window focus only.
   */
  focusTerminal?: { pid: number; tty: string };
  /** discovery.ts has made its one-time focus decision for this session. */
  focusChecked?: boolean;
  /** Counted against an open CLI window in its folder (discovery.ts); shown on the wall, no focus. */
  terminalSeen?: boolean;
  /** Has ever been working or waiting (a prompt, a tool, a request). */
  worked: boolean;
  /** `claude agents --json` has listed it at least once. */
  polled: boolean;
  name: string | null;
  status: SessionStatus;
  waitingFor: WaitingFor;
  /** Free text for waiting(input) or a poll-reported waitingFor. */
  waitingText: string | null;
  tool: string | null;
  toolDetail: string | null;
  message: string | null;
  prompt: string | null;
  error: string | null;
  startedAt: number;
  updatedAt: number;
  statusSince: number;
  /** Last time a hook arrived for this session (0 = never: poll-only). */
  lastHookAt: number;
  /** Active subagents (SubagentStart without SubagentStop). */
  subagents: number;
  /** Seen only through `claude agents --json`: no hook data. */
  limited: boolean;
  terminal: TerminalIdentity;
  contextPct: number | null;
  /** Number of consecutive reconcile polls that did not list this session. */
  missingPolls: number;
}

export interface HookInput {
  agent: AgentKind;
  event: string;
  payload: Record<string, unknown>;
  terminal: TerminalIdentity;
  now: number;
}

/** What a hook asks the engine to do besides updating the session. */
export interface HookEffect {
  session: Session | null;
  /** The session ended: remove it (and release its holds). */
  remove?: boolean;
  /** A permission request to open (PermissionRequest). */
  permission?: { tool: string; input: unknown; subagent: boolean; agentType: string | null };
  /** Pending permission requests of this session are resolved elsewhere. */
  resolvePending?: 'tool-ran' | 'denied' | 'stopped' | 'prompt' | 'interrupted';
  /** Event not understood; nothing changed. */
  ignored?: boolean;
}

export const LIMITS = {
  message: 280,
  prompt: 160,
  toolDetail: 160,
  error: 200,
};

// ------------------------------------------------------------------ helpers

export function str(v: unknown): string | null {
  return typeof v === 'string' && v.length ? v : null;
}

export function truncate(s: string | null, n: number): string | null {
  if (s === null) return null;
  const one = s.replace(/\s+/g, ' ').trim();
  if (!one) return null;
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

export function projectLabel(cwd: string | null): string {
  if (!cwd) return '(알 수 없음)';
  const trimmed = projectRoot(cwd);
  return basename(trimmed) || trimmed || '/';
}

/**
 * The project a folder belongs to: a Claude Code worktree (`<repo>/.claude/worktrees/<name>/…`,
 * made for isolated subagents or by EnterWorktree) counts as its repository.
 */
export function projectRoot(dir: string): string {
  const trimmed = dir.replace(/\/+$/, '');
  const m = /^(.+?)\/\.claude\/worktrees\/[^/]+(\/.*)?$/.exec(trimmed);
  return m ? m[1]! : trimmed;
}

/** Name the card after `dir` unless a source at least as trusted already named it. */
export function setRoot(s: Session, dir: string, rank: number): void {
  if (rank <= s.rootRank) return;
  s.root = projectRoot(dir);
  s.rootRank = rank;
  s.project = projectLabel(s.root);
}

/** Short one-line description of a tool call (command, file, pattern …). */
export function toolSummary(tool: string | null, input: unknown): string | null {
  if (!input || typeof input !== 'object') return null;
  const i = input as Record<string, unknown>;
  const pick =
    str(i.command) ??
    str(i.cmd) ??
    str(i.CommandLine) ??
    (Array.isArray(i.command) ? i.command.filter((x) => typeof x === 'string').join(' ') : null) ??
    str(i.file_path) ??
    str(i.path) ??
    str(i.notebook_path) ??
    str(i.url) ??
    str(i.pattern) ??
    str(i.query) ??
    str(i.description) ??
    str(i.prompt);
  return truncate(pick, LIMITS.toolDetail);
}

export interface InputField {
  /** Top-level field name ('' when the input is not an object). */
  key: string;
  /** Strings verbatim (real newlines); other values as pretty JSON. */
  text: string;
}

const FIELD_ORDER = ['command', 'cmd', 'CommandLine', 'file_path', 'path', 'notebook_path', 'url', 'pattern', 'old_string', 'new_string', 'content', 'edits', 'description'];

/** Readable, complete rendering of a tool input, capped at `max` characters in total. */
export function inputFields(input: unknown, max: number): { fields: InputField[]; truncated: boolean } {
  const json = (v: unknown) => {
    try {
      return JSON.stringify(v ?? null, null, 2) ?? 'null';
    } catch {
      return String(v);
    }
  };
  let raw: InputField[];
  if (typeof input === 'string') raw = [{ key: '', text: input }];
  else if (input && typeof input === 'object' && !Array.isArray(input)) {
    const o = input as Record<string, unknown>;
    const keys = Object.keys(o).sort((a, b) => {
      const ia = FIELD_ORDER.indexOf(a);
      const ib = FIELD_ORDER.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    raw = keys.map((k) => ({ key: k, text: typeof o[k] === 'string' ? (o[k] as string) : json(o[k]) }));
    if (!raw.length) raw = [{ key: '', text: '{}' }];
  } else raw = [{ key: '', text: json(input) }];
  let left = max;
  const fields: InputField[] = [];
  let truncated = false;
  for (const f of raw) {
    if (left <= 0) {
      truncated = true;
      break;
    }
    if (f.text.length > left) {
      fields.push({ key: f.key, text: f.text.slice(0, left) });
      truncated = true;
      left = 0;
    } else {
      fields.push(f);
      left -= f.text.length;
    }
  }
  return { fields, truncated };
}

export function sessionIdOf(agent: AgentKind, p: Record<string, unknown>): string | null {
  if (agent === 'agy') return str(p.conversationId) ?? str(p.conversation_id) ?? str(p.session_id) ?? str(p.sessionId);
  return str(p.session_id) ?? str(p.sessionId) ?? str(p.conversation_id) ?? str(p.thread_id);
}

export function cwdOf(agent: AgentKind, p: Record<string, unknown>): string | null {
  const direct = str(p.cwd);
  if (direct) return direct;
  const ws = p.workspacePaths ?? p.workspace_paths ?? p.workspaceRoots;
  if (Array.isArray(ws)) {
    const first = ws.find((x) => typeof x === 'string' && x);
    if (typeof first === 'string') return first.replace(/^file:\/\//, '');
  }
  return agent === 'agy' ? str(p.workspacePath) : null;
}

export function emptyTerminal(): TerminalIdentity {
  return { tty: null, pid: null, program: null, itermSession: null, termSession: null, tmux: null, tmuxPane: null };
}

export function newSession(agent: AgentKind, sessionId: string, now: number): Session {
  return {
    key: `${agent}:${sessionId}`,
    agent,
    sessionId,
    cwd: null,
    project: projectLabel(null),
    root: null,
    rootRank: 0,
    background: null,
    viewer: null,
    worked: false,
    polled: false,
    name: null,
    status: 'idle',
    waitingFor: null,
    waitingText: null,
    tool: null,
    toolDetail: null,
    message: null,
    prompt: null,
    error: null,
    startedAt: now,
    updatedAt: now,
    statusSince: now,
    lastHookAt: 0,
    subagents: 0,
    limited: false,
    terminal: emptyTerminal(),
    contextPct: null,
    missingPolls: 0,
  };
}

export function setStatus(s: Session, status: SessionStatus, waitingFor: WaitingFor, now: number): void {
  if (s.status !== status || s.waitingFor !== waitingFor) s.statusSince = now;
  if (status === 'working' || status === 'waiting') s.worked = true;
  s.status = status;
  s.waitingFor = status === 'waiting' ? waitingFor : null;
  if (status !== 'waiting') s.waitingText = null;
  if (status !== 'error') s.error = null;
}

/** Merge newly reported terminal identity; never erase known values with blanks. */
export function mergeTerminal(into: TerminalIdentity, from: TerminalIdentity): void {
  for (const k of Object.keys(from) as Array<keyof TerminalIdentity>) {
    const v = from[k];
    if (v !== null && v !== undefined && v !== '') (into as unknown as Record<string, unknown>)[k] = v;
  }
}

// ------------------------------------------------------------------ state machine

/**
 * Apply one hook event. Returns the (possibly new) session and side effects.
 * Unknown events are ignored (but still refresh terminal identity and cwd).
 */
export function applyHook(prev: Session | null, h: HookInput): HookEffect {
  const p = h.payload;
  const sid = sessionIdOf(h.agent, p);
  if (!sid) return { session: prev, ignored: true };
  const s = prev ?? newSession(h.agent, sid, h.now);
  // A subagent's hook carries its parent's session_id but its own folder (an isolated subagent
  // works in `.claude/worktrees/<name>`): it must not move or rename the parent's card.
  const subagent = !!str(p.agent_id);
  const cwd = cwdOf(h.agent, p);
  if (cwd) {
    if (subagent) setRoot(s, cwd, 1);
    else {
      s.cwd = cwd;
      setRoot(s, cwd, 2);
    }
  }
  mergeTerminal(s.terminal, h.terminal);
  s.limited = false;
  s.lastHookAt = h.now;
  s.updatedAt = h.now;
  s.missingPolls = 0;

  const fx: HookEffect = { session: s };
  const event = h.event;
  const tool = str(p.tool_name) ?? toolNameAgy(p);
  const toolInput = p.tool_input ?? toolInputAgy(p);

  switch (h.agent) {
    case 'claude':
      claude(s, event, p, subagent, tool, toolInput, h.now, fx);
      break;
    case 'codex':
      codex(s, event, p, tool, toolInput, h.now, fx);
      break;
    case 'agy':
      agy(s, event, p, tool, toolInput, h.now, fx);
      break;
  }
  return fx;
}

function startTool(s: Session, tool: string | null, input: unknown, now: number): void {
  setStatus(s, 'working', null, now);
  s.tool = tool;
  s.toolDetail = toolSummary(tool, input);
}

function claude(s: Session, event: string, p: Record<string, unknown>, subagent: boolean, tool: string | null, input: unknown, now: number, fx: HookEffect): void {
  switch (event) {
    case 'SessionStart':
      setStatus(s, 'idle', null, now);
      s.tool = s.toolDetail = null;
      if (str(p.source) === 'clear') s.message = null;
      break;
    case 'UserPromptSubmit':
      setStatus(s, 'working', null, now);
      s.prompt = truncate(cleanPrompt(str(p.prompt)), LIMITS.prompt);
      s.message = null;
      s.tool = s.toolDetail = null;
      fx.resolvePending = 'prompt';
      break;
    case 'PreToolUse':
      // A subagent's tool use must not clear a main-session wait.
      if (subagent && s.status === 'waiting') break;
      startTool(s, tool, input, now);
      break;
    case 'PermissionRequest':
      setStatus(s, 'waiting', 'permission', now);
      s.tool = tool;
      s.toolDetail = toolSummary(tool, input);
      fx.permission = { tool: tool ?? '(도구)', input, subagent, agentType: str(p.agent_type) };
      break;
    case 'PostToolUse':
    case 'PostToolUseFailure':
      fx.resolvePending = 'tool-ran';
      if (subagent && s.status === 'waiting') break;
      setStatus(s, 'working', null, now);
      s.tool = s.toolDetail = null;
      break;
    case 'PermissionDenied':
      fx.resolvePending = 'denied';
      if (!(subagent && s.status === 'waiting')) setStatus(s, 'working', null, now);
      break;
    case 'Notification': {
      const type = str(p.notification_type);
      const msg = truncate(str(p.message), LIMITS.message);
      if (type === 'idle_prompt' || type === 'elicitation_dialog' || type === 'elicitation_url_dialog' || type === 'agent_needs_input') {
        if (!(s.status === 'waiting' && s.waitingFor === 'permission')) {
          setStatus(s, 'waiting', 'input', now);
          s.waitingText = msg;
        }
      } else if (type === 'permission_prompt') {
        // PermissionRequest normally arrived first; this covers sessions whose
        // PermissionRequest hook is not installed.
        if (s.status !== 'waiting') {
          setStatus(s, 'waiting', 'permission', now);
          s.waitingText = msg;
        }
      }
      break;
    }
    case 'SubagentStart':
      s.subagents++;
      if (s.status !== 'waiting') setStatus(s, 'working', null, now);
      break;
    case 'SubagentStop':
      s.subagents = Math.max(0, s.subagents - 1);
      break;
    case 'Stop': {
      fx.resolvePending = 'stopped';
      const bg = p.background_tasks;
      const background = (Array.isArray(bg) && bg.length > 0) || s.subagents > 0;
      setStatus(s, background ? 'working' : 'done', null, now);
      s.tool = s.toolDetail = null;
      const last = truncate(str(p.last_assistant_message), LIMITS.message);
      if (last) s.message = last;
      break;
    }
    case 'StopFailure': {
      fx.resolvePending = 'stopped';
      setStatus(s, 'error', null, now);
      s.tool = s.toolDetail = null;
      s.error = truncate(str(p.last_assistant_message) ?? str(p.error_details) ?? str(p.error) ?? '오류', LIMITS.error);
      break;
    }
    case 'PreCompact':
      setStatus(s, 'working', null, now);
      s.tool = '컨텍스트 압축';
      s.toolDetail = null;
      break;
    case 'SessionEnd':
      fx.remove = true;
      break;
    default:
      fx.ignored = true;
  }
}

function codex(s: Session, event: string, p: Record<string, unknown>, tool: string | null, input: unknown, now: number, fx: HookEffect): void {
  switch (event) {
    case 'SessionStart':
      setStatus(s, 'idle', null, now);
      break;
    case 'UserPromptSubmit':
      setStatus(s, 'working', null, now);
      s.prompt = truncate(cleanPrompt(str(p.prompt)), LIMITS.prompt);
      s.message = null;
      s.tool = s.toolDetail = null;
      fx.resolvePending = 'prompt';
      break;
    case 'PreToolUse':
      startTool(s, tool, input, now);
      break;
    case 'PermissionRequest':
      setStatus(s, 'waiting', 'permission', now);
      s.tool = tool;
      s.toolDetail = toolSummary(tool, input);
      fx.permission = { tool: tool ?? '(도구)', input, subagent: false, agentType: null };
      break;
    case 'PostToolUse':
      fx.resolvePending = 'tool-ran';
      setStatus(s, 'working', null, now);
      s.tool = s.toolDetail = null;
      break;
    case 'SubagentStart':
      s.subagents++;
      if (s.status !== 'waiting') setStatus(s, 'working', null, now);
      break;
    case 'SubagentStop':
      s.subagents = Math.max(0, s.subagents - 1);
      break;
    case 'PreCompact':
      setStatus(s, 'working', null, now);
      s.tool = '컨텍스트 압축';
      s.toolDetail = null;
      break;
    case 'Interrupt':
      fx.resolvePending = 'interrupted';
      setStatus(s, 'idle', null, now);
      s.tool = s.toolDetail = null;
      break;
    case 'Stop': {
      fx.resolvePending = 'stopped';
      setStatus(s, 'done', null, now);
      s.tool = s.toolDetail = null;
      const last = truncate(str(p.last_assistant_message) ?? str(p.last_agent_message), LIMITS.message);
      if (last) s.message = last;
      break;
    }
    case 'SessionEnd':
      fx.remove = true;
      break;
    default:
      fx.ignored = true;
  }
}

function agy(s: Session, event: string, p: Record<string, unknown>, tool: string | null, input: unknown, now: number, fx: HookEffect): void {
  switch (event) {
    case 'SessionStart':
      setStatus(s, 'idle', null, now);
      break;
    case 'PreInvocation':
      setStatus(s, 'working', null, now);
      s.message = null;
      s.tool = s.toolDetail = null;
      break;
    case 'PreToolUse':
      startTool(s, tool, input, now);
      break;
    case 'PostToolUse':
      setStatus(s, 'working', null, now);
      s.tool = s.toolDetail = null;
      break;
    case 'PostInvocation':
      // One model invocation finished; the turn may continue. Stop decides "done".
      s.tool = s.toolDetail = null;
      break;
    case 'Stop': {
      const err = str(p.error) ?? (p.error && typeof p.error === 'object' ? str((p.error as Record<string, unknown>).message) : null);
      const reason = str(p.terminationReason) ?? str(p.termination_reason);
      s.tool = s.toolDetail = null;
      if (reason === 'USER_CANCELED') {
        setStatus(s, 'idle', null, now);
      } else if (err || (reason && /error|fail/i.test(reason))) {
        setStatus(s, 'error', null, now);
        s.error = truncate(err ?? reason, LIMITS.error);
      } else {
        setStatus(s, p.fullyIdle === false || p.continuationActive === true ? 'working' : 'done', null, now);
      }
      break;
    }
    default:
      fx.ignored = true;
  }
}

function toolNameAgy(p: Record<string, unknown>): string | null {
  const tc = p.toolCall ?? p.tool_call;
  if (tc && typeof tc === 'object') {
    const t = tc as Record<string, unknown>;
    return str(t.name) ?? str(t.toolName) ?? str(t.tool);
  }
  return null;
}

function toolInputAgy(p: Record<string, unknown>): unknown {
  const tc = p.toolCall ?? p.tool_call;
  if (tc && typeof tc === 'object') {
    const t = tc as Record<string, unknown>;
    return t.args ?? t.arguments ?? t.input ?? t.parameters ?? null;
  }
  return null;
}


/**
 * Prompts injected by the harness (background-task notices, reminders, pasted blocks) arrive as
 * machine markup. Show a short human label instead of raw tags and temp paths.
 */
export function cleanPrompt(raw: string | null): string | null {
  if (!raw) return raw;
  const t = raw.trim();
  if (/^<task-notification\b/.test(t)) {
    const m = /<summary>([\s\S]*?)<\/summary>/.exec(t);
    return '백그라운드 작업 알림' + (m && m[1]!.trim() ? ': ' + m[1]!.trim() : '');
  }
  const stripped = t
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ')
    .replace(/<\/?[a-z][a-z0-9_-]*(\s[^<>]*)?>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped || '(자동 입력)';
}
