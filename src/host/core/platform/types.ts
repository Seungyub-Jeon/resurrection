/*
 * OS automation adapter (ARCHITECTURE §9).
 */

export interface ExecOptions {
  /** Kill the child after this many ms (default 10 000). */
  timeoutMs?: number;
  /** Written to the child's stdin, which is then closed. */
  input?: string;
  /** Extra environment variables. */
  env?: { [k: string]: string };
  /** Working directory. */
  cwd?: string;
  /** Abort: the child is killed and the call rejects with a `timeout` PlatformError. */
  signal?: AbortSignal;
}

export interface ExecResult {
  /** Exit code; -1 when the process was killed by a signal. */
  code: number;
  stdout: string;
  stderr: string;
}

/** Identifies a terminal session by the TTY of a process running in it, e.g. '/dev/ttys004' or 'ttys004'. */
export interface TerminalTarget {
  tty: string;
}

/** Where a TTY lives. `tmux` locations also carry the outer client's location when it could be resolved. */
export type TerminalLocation =
  | { kind: 'iterm2'; tty: string }
  | { kind: 'ghostty'; tty: string }
  | { kind: 'terminal'; tty: string }
  | { kind: 'tmux'; tty: string; pane: string; session: string; clientTty: string | null; outer: TerminalLocation | null };

export type TerminalKey = 'ctrl-c' | 'escape' | 'enter' | 'tab' | 'up' | 'down';

/**
 * Every terminal call may carry an AbortSignal (the caller's deadline). The backend stops starting new
 * steps once it fires, kills a running osascript/tmux child, and — for writes — gives up right before the
 * first byte is typed, so a request that already timed out for the user can never arrive late.
 */
export interface TerminalCallOptions {
  signal?: AbortSignal;
}

export interface TerminalWriteOptions extends TerminalCallOptions {
  /**
   * Awaited after the session was located and immediately before the first write. Throwing aborts the write
   * (the caller re-checks here that the agent behind the terminal is still alive).
   */
  beforeWrite?: () => Promise<void>;
}

export interface TerminalControl {
  /** Find which terminal hosts this TTY; null when none of the supported terminals does. */
  locate(target: TerminalTarget, opts?: TerminalCallOptions): Promise<TerminalLocation | null>;
  /** Bring the window/tab/session/pane that owns the TTY to the front. */
  focus(target: TerminalTarget, opts?: TerminalCallOptions): Promise<void>;
  /**
   * Type literal text into the session. `newline` (default false) appends Return.
   * `background: true` forbids any focus change: a backend that can only type into
   * the frontmost window (Terminal.app without a newline) throws `unsupported` instead.
   */
  sendText(target: TerminalTarget, text: string, opts?: TerminalWriteOptions & { newline?: boolean; background?: boolean }): Promise<void>;
  /** Send a single key. */
  sendKey(target: TerminalTarget, key: TerminalKey, opts?: TerminalWriteOptions): Promise<void>;
}

export interface Platform {
  /** 'darwin', 'linux', … */
  readonly name: string;
  frontmostApp(): Promise<{ bundleId: string; name: string } | null>;
  /**
   * Run AppleScript through /usr/bin/osascript. `args` are delivered to the
   * script's `on run argv` handler — never interpolate untrusted text into `source`.
   */
  runAppleScript?(source: string, timeoutMs?: number, args?: string[], signal?: AbortSignal): Promise<string>;
  /** Run a program with an argument array (never through a shell). Non-zero exit codes resolve. */
  exec(cmd: string, args: string[], opts?: ExecOptions): Promise<ExecResult>;
  terminals: TerminalControl;
}

export type PlatformErrorCode =
  | 'unsupported' // not implemented on this OS
  | 'automation-denied' // macOS Automation (Apple Events) permission missing (-1743)
  | 'accessibility-denied' // macOS Accessibility permission missing (System Events keystrokes)
  | 'app-not-running' // the target application is not running
  | 'not-found' // e.g. no terminal session owns the TTY
  | 'timeout'
  | 'spawn-failed'
  | 'script-error'
  | 'invalid-argument';

/** Typed error thrown by every Platform method. `message` is user-facing (Korean). */
export class PlatformError extends Error {
  readonly code: PlatformErrorCode;
  readonly detail?: string;
  constructor(code: PlatformErrorCode, message: string, detail?: string) {
    super(message);
    this.name = 'PlatformError';
    this.code = code;
    this.detail = detail;
  }
}
