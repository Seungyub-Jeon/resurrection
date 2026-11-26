import { exec } from './exec.js';
import { PlatformError } from './types.js';

export const OSASCRIPT = '/usr/bin/osascript';

/**
 * Run AppleScript source via stdin (`osascript - arg…`). `args` reach the
 * script's `on run argv` handler as strings, so callers never splice
 * untrusted text into the source.
 */
export async function runAppleScript(source: string, timeoutMs = 8000, args: string[] = [], language: 'AppleScript' | 'JavaScript' = 'AppleScript', signal?: AbortSignal): Promise<string> {
  const argv = language === 'JavaScript' ? ['-l', 'JavaScript', '-', ...args] : ['-', ...args];
  const r = await exec(OSASCRIPT, argv, { timeoutMs, input: source, signal });
  if (r.code !== 0) throw mapAppleScriptError(r.stderr);
  return r.stdout.replace(/\n$/, '');
}

/**
 * Translate osascript stderr ("…execution error: <text> (<number>)") into a
 * typed PlatformError with a Korean, user-actionable message.
 */
export function mapAppleScriptError(stderr: string): PlatformError {
  const text = stderr.trim();
  const m = /\((-?\d+)\)\s*$/.exec(text);
  const num = m ? Number(m[1]) : NaN;
  const lower = text.toLowerCase();
  if (num === -1743 || lower.includes('not authorized to send apple events') || lower.includes('not allowed to send apple events')) {
    return new PlatformError(
      'automation-denied',
      '자동화 권한이 없습니다. 시스템 설정 > 개인정보 보호 및 보안 > 자동화에서, Resurrection을 실행한 앱(터미널 등)이 대상 앱을 제어하도록 허용하세요.',
      text,
    );
  }
  if (num === -1719 || num === -25211 || lower.includes('assistive access') || lower.includes('not allowed to send keystrokes')) {
    return new PlatformError(
      'accessibility-denied',
      '손쉬운 사용 권한이 없습니다. 시스템 설정 > 개인정보 보호 및 보안 > 손쉬운 사용에서, Resurrection을 실행한 앱을 허용하세요.',
      text,
    );
  }
  if (num === -600 || num === -10810 || lower.includes("application isn't running")) {
    return new PlatformError('app-not-running', '대상 앱이 실행 중이 아닙니다.', text);
  }
  if (num === -1712) {
    return new PlatformError('timeout', '대상 앱이 제때 응답하지 않았습니다.', text);
  }
  return new PlatformError('script-error', 'AppleScript 실행에 실패했습니다.', text);
}
