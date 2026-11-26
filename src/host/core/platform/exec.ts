import { spawn } from 'node:child_process';
import { PlatformError, type ExecOptions, type ExecResult } from './types.js';

const MAX_OUTPUT = 4 * 1024 * 1024;

/**
 * Spawn `cmd` with an argument array. Never uses a shell, so arguments are
 * passed verbatim. Resolves with the exit code (non-zero is not an error);
 * rejects with PlatformError on spawn failure or timeout.
 */
export function exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) {
    return Promise.reject(new PlatformError('invalid-argument', '실행 인자는 문자열 배열이어야 합니다.'));
  }
  const signal = opts.signal;
  if (signal?.aborted) return Promise.reject(abortError(cmd));
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, {
        shell: false,
        cwd: opts.cwd,
        env: opts.env ? { ...process.env, ...opts.env } : process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(new PlatformError('spawn-failed', `프로그램을 실행하지 못했습니다: ${cmd}`, String(err)));
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    let timedOut = false;
    let aborted = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const kill = () => {
      child.kill('SIGTERM');
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 1000).unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      kill();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      if (stdout.length < MAX_OUTPUT) stdout += d;
    });
    child.stderr.on('data', (d: string) => {
      if (stderr.length < MAX_OUTPUT) stderr += d;
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      finish(() => reject(new PlatformError('spawn-failed', `프로그램을 실행하지 못했습니다: ${cmd}`, err.code ?? String(err))));
    });
    child.on('close', (code, signal) => {
      finish(() => {
        if (aborted) {
          reject(abortError(cmd));
        } else if (timedOut) {
          reject(new PlatformError('timeout', `시간 초과로 중단했습니다 (${timeoutMs}ms): ${cmd}`, stderr));
        } else {
          resolve({ code: code ?? (signal ? -1 : 0), stdout, stderr });
        }
      });
    });
    child.stdin.on('error', () => {
      /* child may exit before reading stdin */
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

function abortError(cmd: string): PlatformError {
  return new PlatformError('timeout', `마감 시간이 지나 취소했습니다: ${cmd}`);
}
