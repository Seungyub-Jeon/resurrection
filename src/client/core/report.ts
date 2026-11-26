/*
 * Client error reporting. Anything that throws on the tablet (and is invisible to us because Chrome on the Mac
 * behaves differently from Safari 12) is sent to the host as a `{t:'log'}` message and shows up in the server
 * terminal. Rate-limited and de-duplicated here as well as on the host; never throws.
 */
var sender: ((level: 'error' | 'warn', msg: string, stack?: string) => void) | null = null;
var recent: { [msg: string]: number } = {};
var windowStart = 0;
var count = 0;

export function setReporter(fn: (level: 'error' | 'warn', msg: string, stack?: string) => void): void {
  sender = fn;
}

var recoverHook: ((reason: string) => void) | null = null;

/** The shell registers its recovery here (reset holds + overlays, remount the current surface). */
export function setRecoverHook(fn: (reason: string) => void): void {
  recoverHook = fn;
}

/** Ask the shell to recover from an error that was already reported. Never throws. */
export function recoverNow(reason: string): void {
  try {
    if (recoverHook) recoverHook(reason);
  } catch (e) {
    /* recovery must never be the thing that breaks */
  }
}

export function reportError(msg: string, stack?: string, level?: 'error' | 'warn'): void {
  try {
    var now = new Date().getTime();
    if (now - windowStart > 60000) {
      windowStart = now;
      count = 0;
      recent = {};
    }
    if (recent[msg] || ++count > 20) return;
    recent[msg] = 1;
    if (window.console) console.error(msg, stack || '');
    if (sender) sender(level || 'error', msg.slice(0, 300), stack ? stack.slice(0, 400) : undefined);
  } catch (e) {
    /* reporting must never be the thing that breaks */
  }
}

/** Wrap a callback so an exception is reported, the shell recovers, and it is swallowed instead of killing the event handler. */
export function guard<T extends (...args: any[]) => any>(label: string, fn: T): T {
  return function (this: any) {
    try {
      return fn.apply(this, arguments as any);
    } catch (e) {
      reportError(label + ': ' + String(e && (e as any).message ? (e as any).message : e), e && (e as any).stack);
      recoverNow(label);
      return undefined;
    }
  } as any;
}
