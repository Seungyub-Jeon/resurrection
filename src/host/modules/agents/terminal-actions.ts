/*
 * Tablet actions that touch a session's terminal: focus, interrupt, canned prompts
 * and photo delivery. Every action re-checks that the agent is still there before it
 * types anything, because typed text plus Enter would otherwise run as a shell command.
 */
import { logSafe } from '../../core/log.js';
import type { ExecResult } from '../../core/platform/types.js';
import type { AgentKind, Session } from './model.js';
import { terminalPath, type PhotoKind } from './photo.js';
import { findViewer, type ViewerResult } from './viewer.js';
import { ActionError, AGENT_LABEL, BG_MANY_VIEWERS, BG_NO_TYPING, BG_NO_VIEWER, PhotoRefused, SESSION_BUSY, SESSION_GONE, type ActionResult, type EngineConfig, type EngineDeps, type PhotoDelivery } from './types.js';
import type { PhotoStat } from './view.js';

const FOCUS_COOLDOWN_MS = 1500;
/** How often the card's "attached terminal" is looked up again for a background session. */
const VIEWER_REFRESH_MS = 30_000;
const LATE ='시간이 지나 취소했습니다 — 글자를 보내지 않았습니다. 다시 시도하세요.';

export class TerminalActions {
  private focusBusy = false;
  private focusAt = new Map<string, number>();
  private photoStats = new Map<string, PhotoStat>();
  /** Sessions with a terminal write in flight: a second request is refused at once instead of queueing behind it. */
  private writing = new Set<string>();
  /** Background sessions with a viewer lookup in flight. */
  private viewerBusy = new Set<string>();

  /**
   * `deps` is held by reference (tests swap `exec` / `copyImage` after construction).
   * `changed` is called when something visible changed (a photo went in).
   * `ownPids` names processes that run a conversation of their own (never a background session's viewer).
   */
  constructor(
    private sessions: Map<string, Session>,
    private deps: EngineDeps,
    private cfg: EngineConfig,
    private changed: () => void,
    private ownPids: () => Set<number> = () => new Set(),
  ) {}

  photoStat(key: string): PhotoStat | undefined {
    return this.photoStats.get(key);
  }

  /** The session is gone: forget its photo counter. */
  forget(key: string): void {
    this.photoStats.delete(key);
  }

  // ---------------------------------------------------------------- background sessions

  /** Look up the terminal showing a background session and remember it for the card. */
  private async lookViewer(s: Session, signal?: AbortSignal): Promise<ViewerResult> {
    const pid = s.terminal.pid;
    if (!pid) return { kind: 'no-daemon' };
    const r = await findViewer(this.deps.exec, { pid, cwd: s.cwd, exclude: this.ownPids(), signal });
    if (r.kind === 'error') return r; // keep what the card showed
    const next = r.kind === 'found' ? { tty: r.tty, count: 1 } : { tty: null, count: r.kind === 'many' ? r.count : 0 };
    if (this.sessions.get(s.key) === s) {
      const prev = s.viewer;
      s.viewer = { ...next, at: this.deps.now() };
      if (!prev || prev.tty !== next.tty || prev.count !== next.count) this.changed();
    }
    return r;
  }

  /** Called from the engine's tick: keep the card's "attached terminal" roughly current, one lookup at a time. */
  refreshViewers(): void {
    if (this.viewerBusy.size > 0) return;
    const now = this.deps.now();
    for (const s of this.sessions.values()) {
      if (s.background !== true || !s.terminal.pid || !s.terminal.tty) continue;
      if (!s.worked && !this.cfg.includeBackground) continue; // not on the wall
      if (s.viewer && now - s.viewer.at < VIEWER_REFRESH_MS) continue;
      this.viewerBusy.add(s.key);
      // a failing lookup is retried at the next round, not every second
      s.viewer = s.viewer ? { ...s.viewer, at: now } : { tty: null, count: -1, at: now };
      this.lookViewer(s)
        .catch(() => undefined)
        .finally(() => this.viewerBusy.delete(s.key));
      return;
    }
  }

  sessionFor(args: unknown): Session {
    const a = (args && typeof args === 'object' ? args : {}) as { sessionKey?: unknown };
    if (typeof a.sessionKey !== 'string') throw new ActionError('작업 창이 지정되지 않았습니다.');
    const s = this.sessions.get(a.sessionKey);
    if (!s) throw new ActionError('작업 창이 이미 끝났습니다.');
    return s;
  }

  private ttyOf(s: Session): string {
    if (!s.terminal.tty) throw new ActionError('이 작업 창의 터미널을 알 수 없습니다. 코딩 에이전트를 연결한 뒤 새로 시작한 작업 창에서만 터미널 조작이 됩니다.');
    return s.terminal.tty;
  }

  /**
   * Right before typing into a session's terminal: is the agent still there? The 1 s tick
   * may be stale — if the agent exited a moment ago (or its TTY now belongs to a new
   * shell), typed text plus Enter would run as a shell command. Requires a known, live pid
   * whose controlling TTY (one `ps`, short timeout) is still the session's TTY. An empty
   * `ps` answer is not evidence either way; a failed or timed-out `ps` refuses.
   */
  private async ensureLive(s: Session, tty: string, signal?: AbortSignal, pid = s.terminal.pid): Promise<void> {
    if (signal?.aborted) throw new ActionError(LATE);
    if (!pid || !this.deps.pidAlive(pid)) throw new ActionError(SESSION_GONE);
    let r: ExecResult;
    try {
      r = await this.deps.exec('/bin/ps', ['-o', 'tty=', '-p', String(pid)], { timeoutMs: 1000, signal });
    } catch {
      if (signal?.aborted) throw new ActionError(LATE);
      throw new ActionError('작업 창의 터미널을 확인하지 못했습니다 — 터미널에서 확인하세요');
    }
    if (r.code !== 0) throw new ActionError(SESSION_GONE);
    const now = r.stdout.trim();
    if (now && '/dev/' + now !== tty) throw new ActionError('작업 창의 터미널이 바뀌었습니다 — 터미널에서 확인하세요');
  }

  /** The caller's deadline (the core's action timeout) joined with this engine's own terminal budget. */
  private deadline(outer?: AbortSignal): AbortSignal {
    const own = AbortSignal.timeout(this.cfg.terminalBudgetMs);
    return outer ? AbortSignal.any([outer, own]) : own;
  }

  /** One terminal write per session at a time. */
  private async exclusive<T>(key: string, busy: () => Error, fn: () => Promise<T>): Promise<T> {
    if (this.writing.has(key)) throw busy();
    this.writing.add(key);
    try {
      return await fn();
    } finally {
      this.writing.delete(key);
    }
  }

  private async platformCall(fn: () => Promise<void>, what: string): Promise<void> {
    try {
      await fn();
    } catch (err) {
      if (err instanceof ActionError) throw err;
      const e = err as { code?: string; message?: string };
      const tail =
        e.code === 'not-found'
          ? '터미널 창이나 탭을 찾지 못했습니다. 닫혔거나 지원하지 않는 터미널일 수 있습니다(지원: iTerm2, 터미널 앱, Ghostty, tmux). 맥에서 그 창을 직접 앞으로 가져오세요. VS Code 안의 터미널은 지원하지 않습니다.'
          : e.code === 'unsupported'
            ? '이 운영체제에서는 지원하지 않습니다.'
            : e.message || String(err);
      throw new ActionError(`${what}: ${tail}`);
    }
  }

  async focus(args: unknown, signal?: AbortSignal): Promise<ActionResult> {
    const s = this.sessionFor(args);
    const fallback = s.terminal.tty ? undefined : s.focusTerminal;
    const tty = fallback?.tty ?? this.ttyOf(s);
    // Impatient repeated taps would queue several activations that keep re-raising the window
    // seconds later (even after the user hid it). One at a time, and a short cooldown per terminal.
    const now = this.deps.now();
    const last = this.focusAt.get(tty);
    if (this.focusBusy || (last !== undefined && now - last < FOCUS_COOLDOWN_MS)) return { ok: true, skipped: true };
    this.focusBusy = true;
    this.focusAt.set(tty, now);
    try {
      const sig = this.deadline(signal);
      if (fallback || s.key.startsWith('terminal:')) await this.ensureLive(s, tty, sig, fallback?.pid ?? s.terminal.pid);
      let target = tty;
      if (s.background === true) {
        // Its own TTY belongs to the daemon: bring forward the terminal that shows it instead.
        const v = await this.lookViewer(s, sig);
        if (v.kind === 'found') target = v.tty;
        else if (v.kind === 'many') throw new ActionError(`터미널로 이동하지 못했습니다: ${BG_MANY_VIEWERS}`);
        else if (v.kind === 'error') throw new ActionError(`터미널로 이동하지 못했습니다: 붙어 있는 터미널을 확인하지 못했습니다 (${v.message.slice(0, 80)})`);
        else throw new ActionError(`터미널로 이동하지 못했습니다: ${BG_NO_VIEWER}`);
      }
      await this.platformCall(() => this.deps.terminals.focus({ tty: target }, { signal: sig }), '터미널로 이동하지 못했습니다');
    } finally {
      this.focusBusy = false;
    }
    return { ok: true };
  }

  async interrupt(args: unknown, signal?: AbortSignal): Promise<ActionResult> {
    const s = this.sessionFor(args);
    if (s.key.startsWith('terminal:')) throw new ActionError('작업 창에서 활동을 한 번 받은 뒤 사용할 수 있습니다.');
    const tty = this.ttyOf(s);
    if (s.status !== 'working' && s.status !== 'waiting') throw new ActionError('작업 중인 작업 창이 아닙니다.');
    if (s.background === true) throw new ActionError(BG_NO_TYPING);
    // A lone Esc is harmless in a shell, so only the free pid check here (no `ps` round trip).
    const alive = async () => {
      if (s.terminal.pid && !this.deps.pidAlive(s.terminal.pid)) throw new ActionError(SESSION_GONE);
    };
    await alive();
    const sig = this.deadline(signal);
    // Esc interrupts the current turn in Claude Code and Codex; Ctrl-C can exit them.
    await this.exclusive(
      s.key,
      () => new ActionError(SESSION_BUSY),
      () => this.platformCall(() => this.deps.terminals.sendKey({ tty }, 'escape', { signal: sig, beforeWrite: alive }), '중단 키를 보내지 못했습니다'),
    );
    return { ok: true };
  }

  async send(args: unknown, signal?: AbortSignal): Promise<ActionResult> {
    const s = this.sessionFor(args);
    if (s.key.startsWith('terminal:')) throw new ActionError('작업 창에서 활동을 한 번 받은 뒤 사용할 수 있습니다.');
    const a = args as { prompt?: unknown };
    const idx = typeof a.prompt === 'number' ? a.prompt : -1;
    const text = Number.isInteger(idx) && idx >= 0 && idx < this.cfg.prompts.length ? this.cfg.prompts[idx]! : null;
    if (!text) throw new ActionError('알 수 없는 프롬프트입니다.');
    const tty = this.ttyOf(s);
    if (s.background === true) throw new ActionError(BG_NO_TYPING);
    if (s.status === 'waiting' && s.waitingFor === 'permission') {
      throw new ActionError('권한 요청에 답하는 중에는 글자를 보내지 않습니다. 먼저 요청에 답하세요.');
    }
    const sig = this.deadline(signal);
    await this.exclusive(
      s.key,
      () => new ActionError(SESSION_BUSY),
      async () => {
        await this.ensureLive(s, tty, sig);
        // Locating can take seconds (an app that is waiting on a permission prompt): check again right before typing.
        const beforeWrite = () => this.ensureLive(s, tty, sig);
        await this.platformCall(() => this.deps.terminals.sendText({ tty }, text, { newline: true, signal: sig, beforeWrite }), '프롬프트를 보내지 못했습니다');
      },
    );
    return { ok: true };
  }

  // ---------------------------------------------------------------- photos

  /** Check before the upload is read: the session exists, has a terminal and is not answering a permission prompt. */
  photoTarget(sessionKey: string): { project: string; agent: AgentKind } {
    const s = this.sessions.get(sessionKey);
    if (!s) throw new PhotoRefused(404, 'no-session', '작업 창이 이미 끝났습니다.');
    if (s.key.startsWith('terminal:') || (!s.terminal.tty && (s.agent !== 'codex' || s.limited))) {
      throw new PhotoRefused(409, 'no-terminal', '이 작업 창의 터미널을 알 수 없어 사진을 넣을 수 없습니다.');
    }
    if (s.status === 'waiting' && s.waitingFor === 'permission') throw new PhotoRefused(409, 'permission-pending', '권한 요청에 먼저 답하세요. 그동안 글자를 넣으면 프롬프트에 입력될 수 있습니다.');
    if (this.writing.has(sessionKey)) throw new PhotoRefused(409, 'busy', SESSION_BUSY);
    return { project: s.project, agent: s.agent };
  }

  /**
   * Put a saved photo into the session: type its (escaped) path plus one space into the
   * terminal WITHOUT Return and without raising any window. Where that is impossible
   * (Terminal.app, terminal gone, session ended meanwhile) the image itself goes on the
   * clipboard instead. Throws PhotoRefused only when both fail.
   */
  async deliverPhoto(sessionKey: string, filePath: string, kind: PhotoKind): Promise<PhotoDelivery> {
    const s = this.sessions.get(sessionKey);
    const project = s?.project ?? '';
    if (s && this.writing.has(sessionKey)) throw new PhotoRefused(409, 'busy', SESSION_BUSY);
    if (s) this.writing.add(sessionKey);
    try {
      return await this.deliverPhotoLocked(sessionKey, s, project, filePath, kind);
    } finally {
      if (s) this.writing.delete(sessionKey);
    }
  }

  private async deliverPhotoLocked(sessionKey: string, s: Session | undefined, project: string, filePath: string, kind: PhotoKind): Promise<PhotoDelivery> {
    let note: string | undefined;
    let delivered: PhotoDelivery['delivered'];
    try {
      if (!s) throw new ActionError('작업 창이 끝났습니다');
      const tty = s.terminal.tty;
      if (!tty) throw new ActionError('터미널을 알 수 없습니다');
      if (s.status === 'waiting' && s.waitingFor === 'permission') throw new ActionError('권한 요청이 떠 있습니다');
      // A daemon session: the terminal showing it may be on the agent list instead (see viewer.ts).
      if (s.background === true) throw new ActionError('백그라운드 작업 창이라 터미널에 글자를 넣지 않았습니다');
      if (/[\r\n]/.test(filePath)) throw new ActionError('경로에 줄바꿈이 있습니다');
      const sig = this.deadline();
      await this.ensureLive(s, tty, sig); // refused → the clipboard below
      await this.deps.terminals.sendText({ tty }, terminalPath(filePath) + ' ', { newline: false, background: true, signal: sig, beforeWrite: () => this.ensureLive(s, tty, sig) });
      delivered = 'typed';
      if (s.agent !== 'claude') note = `${AGENT_LABEL[s.agent]}가 경로를 이미지로 읽는지는 확인되지 않았습니다`;
    } catch (err) {
      const why = (err as Error).message || String(err);
      if (!this.deps.copyImage) throw new PhotoRefused(500, 'not-delivered', `사진은 저장했지만 터미널에 넣지 못했습니다: ${why}`);
      try {
        await this.deps.copyImage(filePath, kind);
      } catch (err2) {
        throw new PhotoRefused(500, 'not-delivered', `사진은 저장했지만 터미널에도 클립보드에도 넣지 못했습니다: ${(err2 as Error).message || String(err2)}`);
      }
      delivered = 'clipboard';
      note = why;
      this.deps.log.info(`사진을 클립보드로 보냈습니다 (${logSafe(why, 300)})`);
    }
    if (s && this.sessions.get(sessionKey) === s) {
      const prev = this.photoStats.get(sessionKey);
      this.photoStats.set(sessionKey, { count: (prev?.count ?? 0) + 1, at: this.deps.now() });
      this.changed();
    }
    return note ? { delivered, note, project } : { delivered, project };
  }
}
