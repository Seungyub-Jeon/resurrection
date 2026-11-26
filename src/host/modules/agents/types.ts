/*
 * Shared shapes of the agents engine: slice views, injected dependencies, config,
 * the pending permission request and the action errors. Types and constants only.
 */
import type { Attention, DeviceInfo, Logger, SurfaceHint, TerminalControl } from '../../core/types.js';
import type { ExecOptions, ExecResult } from '../../core/platform/types.js';
import type { AgentKind, InputField, SessionStatus } from './model.js';
import type { HoldConfig } from './policy.js';
import type { UsageState } from './usage.js';
import type { PhotoKind } from './photo.js';

// ------------------------------------------------------------------ public shapes (slices)

export interface SessionView {
  key: string;
  agent: AgentKind;
  project: string;
  name: string | null;
  cwd: string | null;
  status: SessionStatus;
  waitingFor: 'permission' | 'input' | null;
  waitingText: string | null;
  tool: string | null;
  toolDetail: string | null;
  message: string | null;
  prompt: string | null;
  error: string | null;
  startedAt: number;
  statusSince: number;
  updatedAt: number;
  subagents: number;
  limited: boolean;
  contextPct: number | null;
  /**
   * `background`: a Claude Code daemon session (its own TTY belongs to no terminal app). Then
   * `viewer` is the TTY of the terminal found showing it (or null) and `viewers` how many were found
   * (-1 not looked yet, 0 none, >1 could not tell them apart).
   */
  terminal: { tty: string; program: string | null; tmux: boolean; background?: boolean; viewer?: string | null; viewers?: number } | null;
  can: { focus: boolean; interrupt: boolean; send: boolean; approve: boolean; photo: boolean };
  /** Why an action is unavailable (Korean), keyed by action. */
  why: { [action: string]: string };
  requests: number;
  /** Photos delivered to this session from a tablet, and when the last one went in (ms). */
  photos: number;
  lastPhotoAt: number | null;
}

export interface AgentsState {
  sessions: SessionView[];
  /** Sessions hidden from the wall because they have no terminal (headless runs). */
  headless: number;
  away: boolean;
  tablets: number;
  prompts: string[];
  /** Labels of the fixed deny messages; a deny sends the index (`preset`) of one. */
  denyPresets: string[];
  reconcile: { enabled: boolean; ok: boolean; error: string | null; at: number | null };
  hooks: { [agent: string]: number | null };
  /** The `modules.agents.tabletApprove` setting, so the tablet can explain what away mode does. */
  tabletApprove: 'off' | 'on' | 'away-only';
}

export interface RequestView {
  id: string;
  sessionKey: string;
  agent: AgentKind;
  project: string;
  tool: string;
  toolDetail: string | null;
  /** The FULL tool input, one entry per top-level field; strings verbatim, other values as pretty JSON. */
  fields: InputField[];
  truncated: boolean;
  subagent: boolean;
  agentType: string | null;
  createdAt: number;
  actionable: boolean;
  expiresAt: number | null;
  note: string;
}

// ------------------------------------------------------------------ deps / config

export interface HookResponder {
  /** Answer the bridge: a decision payload (200) or null for "no decision" (204). */
  send(body: Record<string, unknown> | null): void;
}

export interface EngineDeps {
  now(): number;
  log: Logger;
  setState(v: AgentsState): void;
  setRequests(v: RequestView[]): void;
  setUsage(v: UsageState): void;
  hint(h: SurfaceHint | null): void;
  attention(key: string, a: Attention | null): void;
  clients(): DeviceInfo[];
  terminals: TerminalControl;
  exec(cmd: string, args: string[], opts?: ExecOptions): Promise<ExecResult>;
  pidAlive(pid: number): boolean;
  audit(entry: Record<string, unknown>): void;
  saveSettings(s: { away: boolean }): void;
  /** Put an image file on the Mac clipboard (photo fallback). Absent = no clipboard. */
  copyImage?(path: string, kind: PhotoKind): Promise<void>;
}

export interface EngineConfig extends HoldConfig {
  /** Path to `claude`, or null to disable reconciliation. */
  claudeBin: string | null;
  prompts: string[];
  /** Show background sessions: pid-less `claude agents` entries and idle daemon-started sessions. */
  includeBackground: boolean;
  /** Show sessions that have no terminal (headless `claude -p` runs spawned by scripts). */
  includeHeadless: boolean;
  /** Release holds when no tablet has been connected for this long. */
  noTabletGraceMs: number;
  /** How long after the last tablet disconnect a main-session request is still held for it. */
  tabletRecentMs: number;
  /** Max characters of tool input kept for display. */
  inputMaxChars: number;
  /** Remove sessions without hooks for this long (and with no live PID). */
  staleMs: number;
  /**
   * Longest a terminal write may take from start to the moment it types (locate, liveness checks, scripts).
   * Past it the request is abandoned and nothing is typed. Stays below the core's 30 s action timeout.
   */
  terminalBudgetMs: number;
  /**
   * May a tablet answer permission requests? false (default; view only: the card shows, the hook goes
   * straight to the terminal, approve/deny are refused) | true | 'away-only' (only while away mode is on).
   */
  tabletApprove: boolean | 'away-only';
}

/** Refusal when the agent behind a card is gone (nothing is typed). */
export const SESSION_GONE = '작업 창이 끝났습니다 — 터미널에서 확인하세요';

/**
 * Background (daemon) sessions: no typing at all. The terminal showing one may have gone back to
 * the agent list without anything outside Claude Code telling (see viewer.ts).
 */
export const BG_NO_TYPING = '이 작업 창은 Claude Code가 백그라운드에서 돌리고 있어 글자를 보내지 않습니다. 붙어 있는 터미널이 지금 이 작업 창을 보여 주는지 맥에서 확인할 수 없기 때문입니다. 터미널에서 직접 입력하세요.';
/** The same, short, for the card. */
export const BG_NO_TYPING_SHORT = '백그라운드 작업 창이라 글자를 보내지 않습니다. 터미널에서 직접 입력하세요.';
export const BG_NO_VIEWER = '이 작업 창은 Claude Code가 백그라운드에서 돌리고 있어 붙어 있는 터미널 창을 찾지 못했습니다. 맥의 터미널에서 claude agents를 열고 이 작업 창을 고르면 볼 수 있습니다.';
export const BG_MANY_VIEWERS = '이 작업 창은 Claude Code가 백그라운드에서 돌리고 있고, 붙어 있을 수 있는 터미널 창이 여러 개라 어느 창인지 알 수 없습니다. 맥에서 그 창을 직접 앞으로 가져오세요.';

/** Refusal while an earlier terminal write for the same session is still in flight. */
export const SESSION_BUSY = '이전 요청을 처리하는 중입니다.';

export const DEFAULT_PROMPTS = ['계속 진행해줘', '테스트를 돌려줘', '변경 사항을 커밋해줘'];

export const DEFAULT_ENGINE_CONFIG: EngineConfig = {
  holdMs: 570_000,
  awayHoldMs: 90_000,
  claudeBin: null,
  prompts: DEFAULT_PROMPTS,
  includeBackground: false,
  includeHeadless: false,
  noTabletGraceMs: 5_000,
  tabletRecentMs: 5 * 60_000,
  inputMaxChars: 256 * 1024,
  staleMs: 12 * 3600_000,
  terminalBudgetMs: 25_000,
  tabletApprove: false,
};

/** A permission request waiting on a tablet (or shown read-only when it cannot be held). */
export interface Pending {
  id: string;
  sessionKey: string;
  agent: AgentKind;
  tool: string;
  toolDetail: string | null;
  fields: InputField[];
  truncated: boolean;
  subagent: boolean;
  agentId: string | null;
  agentType: string | null;
  createdAt: number;
  held: boolean;
  limitMs: number;
  note: string;
  responder: HookResponder | null;
  /** The responder the route passed in (identifies the HTTP request). */
  source: HookResponder | null;
  timer: NodeJS.Timeout | null;
  sawPollWaiting: boolean;
}

export type ActionResult = { ok: true; [k: string]: unknown } | { ok: false; reason: string; message: string };

export class ActionError extends Error {}

/** A refused photo upload: HTTP status + machine reason + Korean message. */
export class PhotoRefused extends Error {
  constructor(
    public status: number,
    public reason: string,
    message: string,
  ) {
    super(message);
  }
}

export interface PhotoDelivery {
  delivered: 'typed' | 'clipboard';
  note?: string;
  project: string;
}

export const AGENT_LABEL: Record<AgentKind, string> = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
