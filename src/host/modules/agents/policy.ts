/*
 * Permission hold policy and decision payloads (RESEARCH §3 "대기 정책").
 *
 *  - Claude main session: the terminal prompt is shown while the hook waits and
 *    the first answer wins, so holding is harmless. Hold while a tablet is
 *    connected or was connected recently, up to `holdMs` (default 570 s, under Claude's 600 s timeout).
 *  - Claude subagent and Codex: the terminal prompt only appears after the hook
 *    returns, so holding hides it. Do not hold, unless "away mode" is on; then
 *    hold briefly (`awayHoldMs`, default 90 s).
 *  - agy: never hold (no permission hook; display only).
 *  - No connected tablet, or the module is stopping: never hold.
 *  - `tabletApprove` (config) gates all of the above: false = the tablet only watches, never answers
 *    (the hook goes straight to the terminal); 'away-only' = answers only while away mode is on.
 */
import type { AgentKind } from './model.js';

export interface HoldInput {
  agent: AgentKind;
  subagent: boolean;
  tablets: number;
  /** A tablet was connected within the last few minutes. */
  tabletRecently?: boolean;
  away: boolean;
  stopping: boolean;
  /** May a tablet answer permission requests? Default false (see tabletApproveSetting). */
  tabletApprove?: boolean | 'away-only';
}

export interface HoldConfig {
  holdMs: number;
  awayHoldMs: number;
}

export type HoldReason = 'main-session' | 'away-mode' | 'no-tablet' | 'stopping' | 'agy-display-only' | 'terminal-first' | 'approve-off' | 'approve-away-only';

export interface HoldDecision {
  hold: boolean;
  limitMs: number;
  reason: HoldReason;
}

/**
 * The `modules.agents.tabletApprove` setting as the engine uses it: only `true` and `'away-only'` turn
 * tablet answers on; anything else (missing, false, a typo) leaves the tablet watching only.
 */
export function tabletApproveSetting(v: unknown): boolean | 'away-only' {
  return v === true ? true : v === 'away-only' ? 'away-only' : false;
}

export const DEFAULT_HOLD: HoldConfig = { holdMs: 570_000, awayHoldMs: 90_000 };

export function decideHold(i: HoldInput, cfg: HoldConfig = DEFAULT_HOLD): HoldDecision {
  if (i.stopping) return { hold: false, limitMs: 0, reason: 'stopping' };
  if (i.agent === 'agy') return { hold: false, limitMs: 0, reason: 'agy-display-only' };
  const approve = tabletApproveSetting(i.tabletApprove);
  if (approve === false) return { hold: false, limitMs: 0, reason: 'approve-off' };
  if (approve === 'away-only' && !i.away) return { hold: false, limitMs: 0, reason: 'approve-away-only' };
  if (i.agent === 'claude' && !i.subagent) {
    // Harmless to hold: the terminal prompt stays usable. Keep holding through short tablet
    // absences (page reload, Safari in the background) so the tablet can still answer on return.
    if (i.tablets > 0 || i.tabletRecently) return { hold: true, limitMs: cfg.holdMs, reason: 'main-session' };
    return { hold: false, limitMs: 0, reason: 'no-tablet' };
  }
  // Claude subagent or Codex: holding hides the terminal prompt.
  if (!i.away) return { hold: false, limitMs: 0, reason: 'terminal-first' };
  if (i.tablets <= 0) return { hold: false, limitMs: 0, reason: 'no-tablet' };
  return { hold: true, limitMs: cfg.awayHoldMs, reason: 'away-mode' };
}

/** Shown (and returned by approve/deny) when `tabletApprove` is false. */
export const TABLET_APPROVE_OFF = 'Resurrection은 태블릿 승인을 꺼 두었습니다. 터미널에서 답하세요.';
/** Shown when `tabletApprove` is 'away-only' and away mode is off. */
export const TABLET_APPROVE_AWAY_ONLY = '태블릿 승인은 자리 비움 모드를 켰을 때만 됩니다. 터미널에서 답하세요.';

/** Korean explanation shown on a card the tablet cannot answer. */
export function holdReasonText(r: HoldReason, agent: AgentKind): string {
  switch (r) {
    case 'main-session':
    case 'away-mode':
      return '';
    case 'no-tablet':
      return '요청이 왔을 때 연결된 태블릿이 없어 터미널로 넘겼습니다.';
    case 'stopping':
      return 'Resurrection이 멈추는 중이라 터미널로 넘겼습니다.';
    case 'approve-off':
      return TABLET_APPROVE_OFF;
    case 'approve-away-only':
      return TABLET_APPROVE_AWAY_ONLY;
    case 'agy-display-only':
      return 'Antigravity는 태블릿 승인을 지원하지 않습니다. 터미널에서 답하세요.';
    case 'terminal-first':
      return agent === 'codex'
        ? 'Codex는 기다리면 터미널 프롬프트가 사라지므로 터미널에서 답합니다. 자리 비움 모드를 켜면 태블릿에서 답할 수 있습니다.'
        : '서브에이전트 요청은 기다리면 터미널 프롬프트가 사라지므로 터미널에서 답합니다. 자리 비움 모드를 켜면 태블릿에서 답할 수 있습니다.';
  }
}

export type Decision = { behavior: 'allow' } | { behavior: 'deny'; message?: string };

export const DENY_MESSAGE_MAX = 300;

/**
 * The only things a tablet can tell an agent when it denies a request. The tablet sends the INDEX of one
 * of these; the text never travels from the tablet, so whoever holds a tablet's cookie cannot use the deny
 * button to give an agent instructions of their own. The labels are published in the state (`denyPresets`)
 * and are what the tablet shows.
 */
export const DENY_PRESETS: ReadonlyArray<{ label: string; message: string }> = [
  { label: '다른 방법으로', message: '이 방법은 허용하지 않습니다. 다른 방법을 제안해 주세요.' },
  { label: '멈추고 기다려', message: '여기서 멈추고 제 지시를 기다려 주세요.' },
];

/**
 * Hook stdout for a decision. Claude Code and Codex share the documented shape:
 *   {"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}
 *   {"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"…"}}}
 * agy has no permission hook, so it never gets one (null).
 */
export function decisionPayload(agent: AgentKind, d: Decision): Record<string, unknown> | null {
  if (agent === 'agy') return null;
  const decision: Record<string, unknown> = { behavior: d.behavior };
  if (d.behavior === 'deny' && d.message) decision.message = d.message.slice(0, DENY_MESSAGE_MAX);
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
}
