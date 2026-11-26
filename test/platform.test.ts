import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { mapAppleScriptError } from '../src/host/core/platform/applescript.js';
import { exec } from '../src/host/core/platform/exec.js';
import { parseLsappinfo } from '../src/host/core/platform/macos.js';
import { createMacTerminals, normalizeTty } from '../src/host/core/platform/terminals-macos.js';
import { PlatformError } from '../src/host/core/platform/types.js';
import { createUnsupportedPlatform } from '../src/host/core/platform/unsupported.js';

test('exec passes arguments verbatim (no shell)', async () => {
  const r = await exec('/bin/echo', ['$(whoami)', '; rm -rf /', '`id`']);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '$(whoami) ; rm -rf / `id`\n');
});

test('exec: stdin, non-zero exit resolves, timeout and spawn errors reject typed', async () => {
  assert.equal((await exec('/bin/cat', [], { input: 'hello' })).stdout, 'hello');
  assert.equal((await exec('/bin/sh', ['-c', 'exit 3'])).code, 3);
  await assert.rejects(exec('/bin/sleep', ['5'], { timeoutMs: 100 }), (e: unknown) => e instanceof PlatformError && e.code === 'timeout');
  await assert.rejects(exec('/nonexistent/binary', []), (e: unknown) => e instanceof PlatformError && e.code === 'spawn-failed');
});

test('AppleScript errors map to typed errors', () => {
  const denied = mapAppleScriptError('15:42: execution error: Not authorized to send Apple events to iTerm2. (-1743)');
  assert.equal(denied.code, 'automation-denied');
  assert.match(denied.message, /자동화 권한/);
  assert.equal(mapAppleScriptError('execution error: System Events got an error: osascript is not allowed assistive access. (-1719)').code, 'accessibility-denied');
  assert.equal(mapAppleScriptError("execution error: Application isn't running. (-600)").code, 'app-not-running');
  assert.equal(mapAppleScriptError('execution error: whatever (-2700)').code, 'script-error');
});

test('lsappinfo output parsing', () => {
  assert.deepEqual(parseLsappinfo('"CFBundleIdentifier"="com.googlecode.iterm2"\n"LSDisplayName"="iTerm2"\n'), { bundleId: 'com.googlecode.iterm2', name: 'iTerm2' });
  assert.equal(parseLsappinfo(''), null);
});

test('unsupported platform throws a typed error', async () => {
  const p = createUnsupportedPlatform('linux');
  await assert.rejects(p.frontmostApp(), (e: unknown) => e instanceof PlatformError && e.code === 'unsupported');
  await assert.rejects(p.terminals.focus({ tty: 'ttys001' }), (e: unknown) => e instanceof PlatformError && e.code === 'unsupported');
});

test('tty validation', () => {
  assert.equal(normalizeTty('ttys004'), '/dev/ttys004');
  assert.equal(normalizeTty('/dev/ttys004'), '/dev/ttys004');
  assert.throws(() => normalizeTty('/dev/../etc/passwd'));
  assert.throws(() => normalizeTty('ttys1; rm'));
});

// Exercises the tmux path against a PRIVATE tmux server (own socket), never the user's.
const tmuxBin = ['/opt/local/bin/tmux', '/opt/homebrew/bin/tmux', '/usr/local/bin/tmux'].find((p) => existsSync(p));
test('terminals: tmux locate / sendText / sendKey on a private tmux server', { skip: !tmuxBin && 'tmux not installed' }, async () => {
  const sock = `rz-test-${process.pid}`;
  const tm = (...a: string[]) => execFileSync(tmuxBin!, ['-L', sock, '-f', '/dev/null', ...a], { encoding: 'utf8' });
  tm('new-session', '-d', '-s', 'rz', '-x', '80', '-y', '20', 'cat');
  try {
    const paneTty = tm('display-message', '-p', '-t', 'rz', '#{pane_tty}').trim();
    const term = createMacTerminals({ tmuxArgs: ['-L', sock, '-f', '/dev/null'], tmuxPath: tmuxBin!, apps: false });
    const loc = await term.locate({ tty: paneTty });
    assert.equal(loc?.kind, 'tmux');
    assert.equal(loc && loc.kind === 'tmux' && loc.session, 'rz');
    await term.sendText({ tty: paneTty }, '-x $(echo no) "quoted"', { newline: true });
    await new Promise((r) => setTimeout(r, 300));
    const screen = tm('capture-pane', '-p', '-t', 'rz');
    assert.match(screen, /-x \$\(echo no\) "quoted"/, 'text arrives literally');
    await term.sendKey({ tty: paneTty }, 'ctrl-c'); // kills `cat`, ending the session
    await new Promise((r) => setTimeout(r, 300));
    assert.throws(() => tm('has-session', '-t', 'rz'), 'ctrl-c reached the pane');
    assert.equal(await term.locate({ tty: '/dev/ttys999' }), null);
  } finally {
    try {
      tm('kill-server');
    } catch {
      /* already gone */
    }
  }
});
