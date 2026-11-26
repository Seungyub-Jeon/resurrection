import { format } from 'node:util';
import type { Logger } from './types.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

/*
 * Terminal-safe text. Tablets (`{t:'log'}`), hooks and the extension supply
 * strings that end up in the server terminal; an ESC/OSC sequence there can
 * recolour or retitle the terminal, and OSC 52 can even write the Mac
 * clipboard (iTerm2). Strip C0/C1 controls, DEL, the Unicode line/paragraph
 * separators and the bidi embedding/override/isolate marks.
 */
const UNSAFE_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
/** Same set minus \t and \n, for whole log lines that may carry a multi-line stack. */
const UNSAFE_KEEP_LINES_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/**
 * Make an untrusted value safe to interpolate into a single log line:
 * tabs/newlines (and U+2028/2029) become a space, every other control character is dropped,
 * and the result is cut to `max` characters when given.
 */
export function logSafe(v: unknown, max?: number): string {
  const s = String(v ?? '')
    .replace(/[\t\n\r\u2028\u2029]+/g, ' ')
    .replace(UNSAFE_RE, '');
  return max !== undefined ? s.slice(0, max) : s;
}

export interface LogSink {
  (level: Exclude<LogLevel, 'silent'>, scope: string, msg: string, rest: unknown[]): void;
}

const consoleSink: LogSink = (level, scope, msg, rest) => {
  // Local wall-clock time: people compare it with the clock on their screen.
  const d = new Date();
  const ts = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
  // Last line of defence: whatever a module interpolated or attached (an Error whose
  // message quotes a payload), nothing but \n and \t control characters reaches the terminal.
  const line = format(`${ts} ${level.toUpperCase().padEnd(5)} [${scope}] %s`, msg, ...rest).replace(UNSAFE_KEEP_LINES_RE, '');
  const out = level === 'error' || level === 'warn' ? console.error : console.log;
  out(line);
};

export function createLogger(scope: string, level: LogLevel = (process.env.RESURRECTION_LOG as LogLevel) || 'info', sink: LogSink = consoleSink): Logger & { child(scope: string): Logger } {
  const min = ORDER[level] ?? ORDER.info;
  const emit = (l: Exclude<LogLevel, 'silent'>) => (msg: string, ...rest: unknown[]) => {
    if (ORDER[l] >= min) sink(l, scope, msg, rest);
  };
  return {
    debug: emit('debug'),
    info: emit('info'),
    warn: emit('warn'),
    error: emit('error'),
    child: (s: string) => createLogger(`${scope}:${s}`, level, sink),
  };
}
