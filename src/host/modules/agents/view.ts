/*
 * Pure projections from engine state to what is published: session cards, request
 * cards, the ordered wall, and the attention items. No I/O, no mutation.
 */
import type { Attention } from '../../core/types.js';
import type { Session } from './model.js';
import { holdReasonText } from './policy.js';
import { AGENT_LABEL, BG_NO_TYPING_SHORT, type EngineConfig, type Pending, type RequestView, type SessionView } from './types.js';

export interface PhotoStat {
  count: number;
  at: number;
}

export function sessionView(s: Session, pending: Pending[], photo: PhotoStat | undefined): SessionView {
  const reqs = pending.filter((p) => p.sessionKey === s.key);
  const tty = s.terminal.tty;
  const discovered = s.key.startsWith('terminal:');
  const photoTarget = !discovered && (!!tty || (s.agent === 'codex' && !s.limited));
  const why: { [k: string]: string } = {};
  if (!tty) {
    why.focus = why.interrupt = why.send = s.limited ? '연결 정보가 없어 터미널을 알 수 없습니다.' : '터미널을 알 수 없습니다.';
    if (s.agent === 'codex' && !s.limited) {
      why.focus = why.interrupt = why.send = '이 Codex 작업 창의 터미널을 확인할 수 없습니다. 터미널 조작을 쓰려면 맥에서 codex --no-daemon으로 새 작업 창을 여세요.';
    }
    if (s.focusTerminal) delete why.focus;
  }
  const active = s.status === 'working' || s.status === 'waiting';
  if (tty && !active) why.interrupt = '작업 중이 아닙니다.';
  if (discovered) why.send = why.interrupt = '작업 창에서 활동을 한 번 받은 뒤 사용할 수 있습니다.';
  const permWait = s.status === 'waiting' && s.waitingFor === 'permission';
  if (tty && permWait) why.send = '권한 요청에 먼저 답하세요.';
  if (permWait) why.photo = '권한 요청에 먼저 답하세요.';
  else if (!photoTarget) why.photo = s.limited ? '연결 정보가 없어 터미널을 알 수 없습니다.' : '터미널을 알 수 없어 사진을 넣을 수 없습니다.';
  // A daemon session: the window can be brought forward (when a terminal showing it is found), but
  // nothing is typed (see viewer.ts). A photo still goes to the clipboard.
  const bg = s.background === true;
  if (tty && bg) {
    why.send = BG_NO_TYPING_SHORT;
    if (active) why.interrupt = BG_NO_TYPING_SHORT;
  }
  const approvable = reqs.some((p) => p.held && !!p.responder);
  if (!approvable && reqs.length) why.approve = reqs[0]!.note || '터미널에서 답하세요.';
  if (!approvable && !reqs.length && permWait) {
    why.approve = s.agent === 'agy' ? holdReasonText('agy-display-only', 'agy') : '이 요청의 내용은 받지 못했습니다. 터미널에서 답하세요.';
  }
  return {
    key: s.key,
    agent: s.agent,
    project: s.project,
    name: s.name,
    cwd: s.cwd,
    status: s.status,
    waitingFor: s.waitingFor,
    waitingText: s.waitingText,
    tool: s.tool,
    toolDetail: s.toolDetail,
    message: s.message,
    prompt: s.prompt,
    error: s.error,
    startedAt: s.startedAt,
    statusSince: s.statusSince,
    updatedAt: s.updatedAt,
    subagents: s.subagents,
    limited: s.limited,
    contextPct: s.contextPct,
    terminal: tty
      ? bg
        ? { tty, program: null, tmux: false, background: true, viewer: s.viewer?.tty ?? null, viewers: s.viewer ? s.viewer.count : -1 }
        : { tty, program: s.terminal.program, tmux: !!(s.terminal.tmux || s.terminal.tmuxPane) }
      : null,
    can: { focus: !!tty || !!s.focusTerminal, interrupt: !!tty && active && !bg && !discovered, send: !!tty && !permWait && !bg && !discovered, approve: approvable, photo: photoTarget && !permWait },
    why,
    requests: reqs.length,
    photos: photo ? photo.count : 0,
    lastPhotoAt: photo ? photo.at : null,
  };
}

export function requestViews(pending: Pending[], sessions: Map<string, Session>): RequestView[] {
  return pending.map((p) => {
    const s = sessions.get(p.sessionKey);
    return {
      id: p.id,
      sessionKey: p.sessionKey,
      agent: p.agent,
      project: s?.project ?? '',
      tool: p.tool,
      toolDetail: p.toolDetail,
      fields: p.fields,
      truncated: p.truncated,
      subagent: p.subagent,
      agentType: p.agentType,
      createdAt: p.createdAt,
      actionable: p.held && !!p.responder,
      expiresAt: p.held ? p.createdAt + p.limitMs : null,
      note: p.note,
    };
  });
}

/**
 * Fixed places: cards stay in session start order so a position can be memorised; a state change
 * recolours the card where it is. Only a permission request (which must be read and answered)
 * jumps to the front, oldest first, and returns to its place afterwards.
 */
export function orderSessions(sessions: Iterable<Session>): Session[] {
  const perm = (s: Session) => (s.status === 'waiting' && s.waitingFor === 'permission' ? 0 : 1);
  return [...sessions].sort(
    (a, b) =>
      perm(a) - perm(b) ||
      (perm(a) === 0 ? a.statusSince - b.statusSince : a.startedAt - b.startedAt) ||
      (a.key < b.key ? -1 : 1),
  );
}

/**
 * Headless runs (no terminal, e.g. `claude -p` spawned by a pipeline) come and go every few
 * seconds and cannot be focused or answered; keep them off the wall unless they wait on the user.
 * The same goes for idle daemon-started background sessions (see `Session.background`).
 */
export function visibleSessions(list: Session[], pending: Pending[], cfg: EngineConfig): Session[] {
  return list.filter((s) => {
    if (s.key.startsWith('terminal:')) return true;
    if (s.status === 'waiting' || pending.some((p) => p.sessionKey === s.key)) return true;
    // Background sessions the Claude Code daemon starts (they get a pty, so they pass the terminal
    // test) stay off the wall until they do something. A terminal the user opened shows at once.
    if (s.background === true && !s.worked && !cfg.includeBackground) return false;
    return cfg.includeHeadless || !!s.terminal.tty || !!s.focusTerminal || s.terminalSeen === true;
  });
}

/** One urgent attention item per waiting session, naming the project. */
export function attentionItems(list: Session[], pending: Pending[]): Map<string, Attention> {
  const items = new Map<string, Attention>();
  for (const s of list) {
    if (s.status !== 'waiting') continue;
    const first = pending.find((p) => p.sessionKey === s.key);
    const label = AGENT_LABEL[s.agent];
    const title = s.waitingFor === 'permission' ? `${s.project} · 승인 대기` : `${s.project} · 입력 대기`;
    const detail = first ? `${label} · ${first.tool}${first.toolDetail ? ': ' + first.toolDetail : ''}` : `${label}${s.waitingText ? ' · ' + s.waitingText : ''}`;
    items.set(s.key, { title, detail, surface: 'agents', level: 'urgent' });
  }
  return items;
}
