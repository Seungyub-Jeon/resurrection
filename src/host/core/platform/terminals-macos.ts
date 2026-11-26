/*
 * Terminal control for macOS, addressed by TTY: iTerm2, Terminal.app, Ghostty, tmux.
 *
 * STATUS: tmux is exercised against a private tmux server in the tests. iTerm2 and
 * Terminal.app were confirmed on real hardware on 2026-11-22; Ghostty (1.4.0) was
 * confirmed by hand on a Mac on 2026-11-23 (locate, input text, enter/escape/tab/arrows/ctrl-c).
 * Ghostty has an AppleScript dictionary with a per-terminal `tty` since 1.3-ish; older
 * versions answer with a script error and are treated as "not found".
 * The app paths are covered in the tests by an injected fake AppleScript runner
 * (`MacTerminalOptions.runAppleScript` / `appRunning`), never by a real terminal.
 *
 * All user-provided values (TTY, text) reach AppleScript through argv and
 * reach tmux as separate argv entries; nothing is spliced into source or a shell.
 */
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { runAppleScript as defaultRunAppleScript } from './applescript.js';
import { exec } from './exec.js';
import { PlatformError, type TerminalCallOptions, type TerminalControl, type TerminalKey, type TerminalLocation, type TerminalTarget, type TerminalWriteOptions } from './types.js';

const ITERM_ID = 'com.googlecode.iterm2';
const TERMINAL_ID = 'com.apple.Terminal';
const GHOSTTY_ID = 'com.mitchellh.ghostty';

export interface MacTerminalOptions {
  /** Extra global tmux arguments, e.g. ['-L', 'socket-name'] (used by tests). */
  tmuxArgs?: string[];
  /** Explicit tmux binary; otherwise searched in PATH and common prefixes. */
  tmuxPath?: string | null;
  /** Also look in iTerm2 / Terminal.app via AppleScript (default true; tests turn it off). */
  apps?: boolean;
  /** AppleScript runner (default: /usr/bin/osascript). Tests inject a fake so no real terminal is touched. */
  runAppleScript?: (source: string, timeoutMs: number, args: string[], signal?: AbortSignal) => Promise<string>;
  /** Is the app with this bundle id running? Default: an AppleScript probe through `runAppleScript`. */
  appRunning?: (bundleId: string, signal?: AbortSignal) => Promise<boolean>;
}

export function normalizeTty(tty: string): string {
  if (typeof tty !== 'string') throw new PlatformError('invalid-argument', 'TTY 값이 올바르지 않습니다.');
  const t = tty.trim();
  const full = t.startsWith('/dev/') ? t : '/dev/' + t;
  if (!/^\/dev\/tty[A-Za-z0-9]{1,10}$/.test(full)) {
    throw new PlatformError('invalid-argument', `TTY 값이 올바르지 않습니다: ${tty}`);
  }
  return full;
}

function findTmux(explicit: string | null | undefined): string | null {
  if (explicit !== undefined) return explicit;
  const dirs = (process.env.PATH ?? '').split(delimiter).concat(['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin']);
  for (const d of dirs) {
    if (!d) continue;
    const p = join(d, 'tmux');
    if (existsSync(p)) return p;
  }
  return null;
}

const TMUX_KEYS: Record<TerminalKey, string> = {
  'ctrl-c': 'C-c',
  escape: 'Escape',
  enter: 'Enter',
  tab: 'Tab',
  up: 'Up',
  down: 'Down',
};

// One script per app; `op` selects the action. Returns "ok" or "missing".
const ITERM_SCRIPT = `
on run argv
  set op to item 1 of argv
  set targetTty to item 2 of argv
  tell application id "${ITERM_ID}"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if (tty of s) is targetTty then
            if op is "focus" then
              try
                if miniaturized of w then set miniaturized of w to false
              end try
              select w
              select t
              select s
              activate
              -- 'activate' alone leaves a hidden (Cmd+H) app hidden on some systems; LaunchServices unhides it.
              try
                do shell script "/usr/bin/open -b ${ITERM_ID}"
              end try
            else if op is "text" then
              tell s to write text (item 3 of argv) newline ((item 4 of argv) is "1")
            else if op is "key" then
              set k to item 3 of argv
              if k is "ctrl-c" then
                set payload to (character id 3)
              else if k is "escape" then
                set payload to (character id 27)
              else if k is "enter" then
                set payload to (character id 13)
              else if k is "tab" then
                set payload to (character id 9)
              else if k is "up" then
                set payload to (character id 27) & "[A"
              else if k is "down" then
                set payload to (character id 27) & "[B"
              else
                error "unknown key"
              end if
              tell s to write text payload newline false
            end if
            return "ok"
          end if
        end repeat
      end repeat
    end repeat
  end tell
  return "missing"
end run
`;

const TERMINAL_SCRIPT = `
on run argv
  set op to item 1 of argv
  set targetTty to item 2 of argv
  tell application id "${TERMINAL_ID}"
    repeat with w in windows
      repeat with t in tabs of w
        if (tty of t) is targetTty then
          if op is "focus" then
            try
              if miniaturized of w then set miniaturized of w to false
            end try
            set selected of t to true
            set index of w to 1
            activate
            try
              do shell script "/usr/bin/open -b ${TERMINAL_ID}"
            end try
          else if op is "command" then
            do script (item 3 of argv) in t
          end if
          return "ok"
        end if
      end repeat
    end repeat
  end tell
  return "missing"
end run
`;

// Ghostty addresses every surface (window, tab or split) as a `terminal` with a `tty`. `input text` arrives as
// a paste, so no window has to come forward. Key names are Ghostty's own ("arrowUp", not "up").
const GHOSTTY_SCRIPT = `
on run argv
  set op to item 1 of argv
  set targetTty to item 2 of argv
  tell application id "${GHOSTTY_ID}"
    repeat with t in terminals
      if (tty of t) is targetTty then
        if op is "focus" then
          focus t
          try
            do shell script "/usr/bin/open -b ${GHOSTTY_ID}"
          end try
        else if op is "text" then
          if (item 3 of argv) is not "" then input text (item 3 of argv) to t
          if (item 4 of argv) is "1" then send key "enter" to t
        else if op is "key" then
          set k to item 3 of argv
          if k is "ctrl-c" then
            send key "c" modifiers "control" to t
          else if k is "escape" then
            send key "escape" to t
          else if k is "enter" then
            send key "enter" to t
          else if k is "tab" then
            send key "tab" to t
          else if k is "up" then
            send key "arrowUp" to t
          else if k is "down" then
            send key "arrowDown" to t
          else
            error "unknown key"
          end if
        end if
        return "ok"
      end if
    end repeat
  end tell
  return "missing"
end run
`;

// Typing into the frontmost app needs Accessibility permission (System Events).
const KEYSTROKE_SCRIPT = `
on run argv
  set op to item 1 of argv
  tell application "System Events"
    if op is "text" then
      keystroke (item 2 of argv)
    else if op is "key" then
      set k to item 2 of argv
      if k is "ctrl-c" then
        keystroke "c" using control down
      else if k is "escape" then
        key code 53
      else if k is "enter" then
        key code 36
      else if k is "tab" then
        key code 48
      else if k is "up" then
        key code 126
      else if k is "down" then
        key code 125
      end if
    end if
  end tell
  return "ok"
end run
`;

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new PlatformError('timeout', '마감 시간이 지나 취소했습니다.');
}

export function createMacTerminals(opts: MacTerminalOptions = {}): TerminalControl {
  const tmuxArgs = opts.tmuxArgs ?? [];
  const runScript = opts.runAppleScript ?? ((source, timeoutMs, args, signal) => defaultRunAppleScript(source, timeoutMs, args, 'AppleScript', signal));
  // Every script goes through here: nothing new starts once the caller's deadline has passed.
  const osa = (source: string, timeoutMs: number, args: string[], signal?: AbortSignal): Promise<string> => {
    try {
      throwIfAborted(signal);
    } catch (err) {
      return Promise.reject(err);
    }
    return runScript(source, timeoutMs, args, signal);
  };
  const appRunning =
    opts.appRunning ??
    (async (bundleId: string, signal?: AbortSignal): Promise<boolean> => {
      // `application id … is running` does not launch the app and needs no Automation permission.
      try {
        const out = await osa('on run argv\nreturn application id (item 1 of argv) is running\nend run', 4000, [bundleId], signal);
        return out.trim() === 'true';
      } catch {
        return false;
      }
    });
  let tmuxBin: string | null | undefined;
  const tmux = () => {
    if (tmuxBin === undefined) tmuxBin = findTmux(opts.tmuxPath);
    return tmuxBin;
  };

  async function runTmux(args: string[], signal?: AbortSignal): Promise<string> {
    const bin = tmux();
    if (!bin) throw new PlatformError('not-found', 'tmux를 찾을 수 없습니다.');
    throwIfAborted(signal);
    const r = await exec(bin, [...tmuxArgs, ...args], { timeoutMs: 4000, signal });
    if (r.code !== 0) throw new PlatformError('script-error', 'tmux 명령이 실패했습니다.', r.stderr.trim());
    return r.stdout;
  }

  async function locateTmux(tty: string, signal?: AbortSignal): Promise<TerminalLocation | null> {
    const bin = tmux();
    if (!bin) return null;
    throwIfAborted(signal);
    const r = await exec(bin, [...tmuxArgs, 'list-panes', '-a', '-F', '#{pane_id}\t#{pane_tty}\t#{session_name}'], { timeoutMs: 4000, signal }).catch(() => null);
    throwIfAborted(signal);
    if (!r || r.code !== 0) return null; // no tmux server running
    for (const line of r.stdout.split('\n')) {
      const [pane, paneTty, session] = line.split('\t');
      if (paneTty === tty && pane && session !== undefined) {
        let clientTty: string | null = null;
        const c = await exec(bin, [...tmuxArgs, 'list-clients', '-t', session, '-F', '#{client_activity}\t#{client_tty}'], { timeoutMs: 4000, signal }).catch(() => null);
        throwIfAborted(signal);
        if (c && c.code === 0) {
          const clients = c.stdout
            .split('\n')
            .filter(Boolean)
            .map((l) => l.split('\t'))
            .sort((a, b) => Number(b[0]) - Number(a[0]));
          if (clients[0] && clients[0][1]) clientTty = clients[0][1];
        }
        const outer = clientTty ? await locateApp(clientTty, signal) : null;
        return { kind: 'tmux', tty, pane, session, clientTty, outer };
      }
    }
    return null;
  }

  async function locateApp(tty: string, signal?: AbortSignal): Promise<TerminalLocation | null> {
    if (opts.apps === false) return null;
    // One app that hangs or refuses (a pending Automation prompt, an old version without a dictionary) must not
    // hide a session that lives in another app: try them all, and report the first failure only when none has it.
    const apps: Array<[string, string, 'iterm2' | 'terminal' | 'ghostty']> = [
      [ITERM_ID, ITERM_SCRIPT, 'iterm2'],
      [TERMINAL_ID, TERMINAL_SCRIPT, 'terminal'],
      [GHOSTTY_ID, GHOSTTY_SCRIPT, 'ghostty'],
    ];
    let firstError: unknown = null;
    for (const [id, script, kind] of apps) {
      throwIfAborted(signal);
      if (!(await appRunning(id, signal))) continue;
      try {
        const out = await osa(script, 8000, ['locate', tty], signal);
        if (out.trim() === 'ok') return { kind, tty };
      } catch (err) {
        if (signal?.aborted) throw err; // the deadline, not this app's fault: stop trying the others
        if (firstError === null) firstError = err;
      }
    }
    throwIfAborted(signal);
    if (firstError !== null) throw firstError;
    return null;
  }

  async function locate(target: TerminalTarget, o: TerminalCallOptions = {}): Promise<TerminalLocation | null> {
    const tty = normalizeTty(target.tty);
    return (await locateTmux(tty, o.signal)) ?? (await locateApp(tty, o.signal));
  }

  async function mustLocate(target: TerminalTarget, signal?: AbortSignal): Promise<TerminalLocation> {
    const loc = await locate(target, { signal });
    if (!loc) throw new PlatformError('not-found', `이 TTY를 가진 터미널 창을 찾지 못했습니다: ${target.tty}`);
    return loc;
  }

  async function focusLocation(loc: TerminalLocation, signal?: AbortSignal): Promise<void> {
    if (loc.kind === 'iterm2') {
      await expectOk(osa(ITERM_SCRIPT, 8000, ['focus', loc.tty], signal));
    } else if (loc.kind === 'terminal') {
      await expectOk(osa(TERMINAL_SCRIPT, 8000, ['focus', loc.tty], signal));
    } else if (loc.kind === 'ghostty') {
      await expectOk(osa(GHOSTTY_SCRIPT, 8000, ['focus', loc.tty], signal));
    } else {
      await runTmux(['select-window', '-t', loc.pane], signal);
      await runTmux(['select-pane', '-t', loc.pane], signal);
      if (loc.clientTty) {
        await runTmux(['switch-client', '-c', loc.clientTty, '-t', loc.pane], signal).catch((err) => {
          if (signal?.aborted) throw err;
        });
      }
      if (loc.outer) await focusLocation(loc.outer, signal);
    }
  }

  /** The last gate before anything is typed: the caller's deadline, its liveness re-check, the deadline again. */
  async function readyToWrite(o: TerminalWriteOptions): Promise<void> {
    throwIfAborted(o.signal);
    await o.beforeWrite?.();
    throwIfAborted(o.signal);
  }

  return {
    locate,
    async focus(target, o = {}) {
      await focusLocation(await mustLocate(target, o.signal), o.signal);
    },
    async sendText(target, text, o = {}) {
      if (typeof text !== 'string') throw new PlatformError('invalid-argument', '보낼 글자가 올바르지 않습니다.');
      const newline = o.newline === true;
      const signal = o.signal;
      const loc = await mustLocate(target, signal);
      if (loc.kind === 'terminal' && !newline && o.background) {
        // Terminal.app has no "type without Return" verb: only System Events keystrokes into the
        // frontmost window, which would raise it. The caller asked for no focus change.
        throw new PlatformError('unsupported', 'Terminal.app에는 창을 앞으로 가져오지 않고 줄바꿈 없이 글자를 넣는 방법이 없습니다.');
      }
      await readyToWrite(o);
      if (loc.kind === 'tmux') {
        if (text.length) await runTmux(['send-keys', '-t', loc.pane, '-l', '--', text], signal);
        // Text without its Enter would be worse than neither: once typing started, Return is not subject to the deadline.
        if (newline) await runTmux(['send-keys', '-t', loc.pane, 'Enter']);
      } else if (loc.kind === 'iterm2') {
        await expectOk(osa(ITERM_SCRIPT, 8000, ['text', loc.tty, text, newline ? '1' : '0'], signal));
      } else if (loc.kind === 'ghostty') {
        await expectOk(osa(GHOSTTY_SCRIPT, 8000, ['text', loc.tty, text, newline ? '1' : '0'], signal));
      } else if (newline) {
        // `do script` types the text and presses Return in that tab.
        await expectOk(osa(TERMINAL_SCRIPT, 8000, ['command', loc.tty, text], signal));
      } else {
        await focusLocation(loc, signal);
        await osa(KEYSTROKE_SCRIPT, 8000, ['text', text], signal);
      }
    },
    async sendKey(target, key, o = {}) {
      if (!Object.prototype.hasOwnProperty.call(TMUX_KEYS, key)) throw new PlatformError('invalid-argument', `알 수 없는 키입니다: ${String(key)}`);
      const signal = o.signal;
      const loc = await mustLocate(target, signal);
      await readyToWrite(o);
      if (loc.kind === 'tmux') {
        await runTmux(['send-keys', '-t', loc.pane, TMUX_KEYS[key]], signal);
      } else if (loc.kind === 'iterm2') {
        await expectOk(osa(ITERM_SCRIPT, 8000, ['key', loc.tty, key], signal));
      } else if (loc.kind === 'ghostty') {
        await expectOk(osa(GHOSTTY_SCRIPT, 8000, ['key', loc.tty, key], signal));
      } else {
        await focusLocation(loc, signal);
        await osa(KEYSTROKE_SCRIPT, 8000, ['key', key], signal);
      }
    },
  };
}

async function expectOk(p: Promise<string>): Promise<void> {
  const out = (await p).trim();
  if (out !== 'ok') throw new PlatformError('not-found', '터미널 창이 사라졌습니다.');
}
