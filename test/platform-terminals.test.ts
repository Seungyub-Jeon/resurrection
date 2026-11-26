import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createMacTerminals, type MacTerminalOptions } from '../src/host/core/platform/terminals-macos.js';
import { PlatformError, type TerminalKey } from '../src/host/core/platform/types.js';

// Everything here goes through a FAKE AppleScript runner: no real terminal app is ever contacted.
const ITERM = 'com.googlecode.iterm2';
const TERM = 'com.apple.Terminal';
const GHOSTTY = 'com.mitchellh.ghostty';
const TTY = '/dev/ttys004';

type App = 'iterm2' | 'terminal' | 'ghostty' | 'system-events';
type Call = { app: App; op: string; args: string[]; source: string };

function appOf(source: string): App {
  if (source.includes(`application id "${ITERM}"`)) return 'iterm2';
  if (source.includes(`application id "${TERM}"`)) return 'terminal';
  if (source.includes(`application id "${GHOSTTY}"`)) return 'ghostty';
  if (source.includes('System Events')) return 'system-events';
  throw new Error('unexpected script');
}

/** `owns`: which apps hold the TTY. `running`: bundle ids that are up. `fail`: apps whose scripts throw. */
function fake(o: { owns?: App[]; running?: string[]; fail?: { [app: string]: Error } } = {}) {
  const calls: Call[] = [];
  const probes: string[] = [];
  const running = new Set(o.running ?? [ITERM, TERM, GHOSTTY]);
  const opts: MacTerminalOptions = {
    tmuxPath: null,
    appRunning: async (id) => {
      probes.push(id);
      return running.has(id);
    },
    runAppleScript: async (source, _timeout, args) => {
      const app = appOf(source);
      calls.push({ app, op: args[0]!, args: args.slice(1), source });
      const err = o.fail?.[app];
      if (err) throw err;
      if (app === 'system-events') return 'ok';
      return (o.owns ?? [app]).includes(app) ? 'ok' : 'missing';
    },
  };
  return { term: createMacTerminals(opts), calls, probes };
}

describe('terminal locate across apps', () => {
  for (const app of ['iterm2', 'terminal', 'ghostty'] as const) {
    test(`finds a session in ${app}`, async () => {
      const f = fake({ owns: [app] });
      const loc = await f.term.locate({ tty: 'ttys004' });
      assert.deepEqual(loc, { kind: app, tty: TTY });
      const mine = f.calls.find((c) => c.app === app)!;
      assert.deepEqual([mine.op, mine.args], ['locate', [TTY]], 'TTY normalized to /dev/…');
    });
  }

  test('an app that is not running is skipped without running its script', async () => {
    const f = fake({ owns: ['ghostty'], running: [GHOSTTY] });
    const loc = await f.term.locate({ tty: TTY });
    assert.equal(loc?.kind, 'ghostty');
    assert.deepEqual(f.probes, [ITERM, TERM, GHOSTTY]);
    assert.deepEqual(f.calls.map((c) => c.app), ['ghostty']);
  });

  test('one app timing out or refusing does not hide a session in the next app', async () => {
    const f = fake({ owns: ['ghostty'], fail: { iterm2: new PlatformError('timeout', 'x'), terminal: new PlatformError('automation-denied', 'y') } });
    const loc = await f.term.locate({ tty: TTY });
    assert.equal(loc?.kind, 'ghostty');
    assert.deepEqual(f.calls.map((c) => c.app), ['iterm2', 'terminal', 'ghostty']);
  });

  test('nothing found but an app failed: the first error is thrown', async () => {
    const first = new PlatformError('timeout', 'first');
    const f = fake({ owns: [], fail: { iterm2: first, ghostty: new PlatformError('script-error', 'second') } });
    await assert.rejects(f.term.locate({ tty: TTY }), (e: unknown) => e === first);
  });

  test('nothing found and no errors: null; nothing running: null without scripts', async () => {
    assert.equal(await fake({ owns: [] }).term.locate({ tty: TTY }), null);
    const f = fake({ running: [] });
    assert.equal(await f.term.locate({ tty: TTY }), null);
    assert.equal(f.calls.length, 0);
  });

  test('a bad TTY is refused before any script runs', async () => {
    const f = fake();
    for (const bad of ['/dev/../etc/passwd', 'ttys1; rm', '', '/dev/disk0']) {
      await assert.rejects(f.term.locate({ tty: bad }), (e: unknown) => e instanceof PlatformError && e.code === 'invalid-argument');
    }
    await assert.rejects(f.term.sendText({ tty: 'nope!' }, 'x'), (e: unknown) => e instanceof PlatformError && e.code === 'invalid-argument');
    assert.equal(f.calls.length, 0);
    assert.equal(f.probes.length, 0);
  });

  test('a TTY nobody owns: focus / sendText / sendKey say not-found', async () => {
    const f = fake({ owns: [] });
    const nf = (e: unknown) => e instanceof PlatformError && e.code === 'not-found';
    await assert.rejects(f.term.focus({ tty: TTY }), nf);
    await assert.rejects(f.term.sendText({ tty: TTY }, 'hi'), nf);
    await assert.rejects(f.term.sendKey({ tty: TTY }, 'enter'), nf);
  });
});

describe('terminal actions per app', () => {
  const last = (f: ReturnType<typeof fake>) => f.calls[f.calls.length - 1]!;

  test('focus passes op "focus" and the TTY to the owning app', async () => {
    for (const app of ['iterm2', 'terminal', 'ghostty'] as const) {
      const f = fake({ owns: [app] });
      await f.term.focus({ tty: TTY });
      assert.deepEqual([last(f).app, last(f).op, last(f).args], [app, 'focus', [TTY]]);
    }
  });

  test('sendText: iTerm2 and Ghostty get text + newline flag; Terminal.app uses "command" with a newline', async () => {
    for (const app of ['iterm2', 'ghostty'] as const) {
      const f = fake({ owns: [app] });
      await f.term.sendText({ tty: TTY }, 'hello "x" $(y)', { newline: true });
      assert.deepEqual([last(f).app, last(f).op, last(f).args], [app, 'text', [TTY, 'hello "x" $(y)', '1']]);
      await f.term.sendText({ tty: TTY }, 'abc ', { newline: false, background: true });
      assert.deepEqual([last(f).app, last(f).op, last(f).args], [app, 'text', [TTY, 'abc ', '0']]);
      await f.term.sendText({ tty: TTY }, 'abc');
      assert.equal(last(f).args[2], '0', 'newline defaults to off');
    }
    const t = fake({ owns: ['terminal'] });
    await t.term.sendText({ tty: TTY }, 'ls', { newline: true });
    assert.deepEqual([last(t).app, last(t).op, last(t).args], ['terminal', 'command', [TTY, 'ls']]);
  });

  test('Terminal.app: no newline + background is unsupported and runs nothing beyond locating', async () => {
    const f = fake({ owns: ['terminal'] });
    await assert.rejects(f.term.sendText({ tty: TTY }, 'abc ', { newline: false, background: true }), (e: unknown) => e instanceof PlatformError && e.code === 'unsupported');
    assert.ok(f.calls.every((c) => c.op === 'locate'), 'nothing was typed or focused');
  });

  test('Terminal.app: no newline without background focuses first, then types through System Events', async () => {
    const f = fake({ owns: ['terminal'] });
    await f.term.sendText({ tty: TTY }, 'abc');
    const tail = f.calls.slice(-2);
    assert.deepEqual([tail[0]!.app, tail[0]!.op], ['terminal', 'focus']);
    assert.deepEqual([tail[1]!.app, tail[1]!.op, tail[1]!.args], ['system-events', 'text', ['abc']]);
  });

  test('sendKey passes the generic key name to iTerm2 and Ghostty; Terminal.app focuses then keystrokes', async () => {
    const keys: TerminalKey[] = ['ctrl-c', 'escape', 'enter', 'tab', 'up', 'down'];
    for (const app of ['iterm2', 'ghostty'] as const) {
      const f = fake({ owns: [app] });
      for (const k of keys) {
        await f.term.sendKey({ tty: TTY }, k);
        assert.deepEqual([last(f).app, last(f).op, last(f).args], [app, 'key', [TTY, k]]);
      }
    }
    const t = fake({ owns: ['terminal'] });
    await t.term.sendKey({ tty: TTY }, 'up');
    const tail = t.calls.slice(-2);
    assert.deepEqual([tail[0]!.op, tail[1]!.app, tail[1]!.op, tail[1]!.args], ['focus', 'system-events', 'key', ['up']]);
    await assert.rejects(t.term.sendKey({ tty: TTY }, 'f13' as TerminalKey), (e: unknown) => e instanceof PlatformError && e.code === 'invalid-argument');
  });

  test('Ghostty script uses Ghostty key names and sends ctrl-c as "c" with control', async () => {
    const f = fake({ owns: ['ghostty'] });
    await f.term.locate({ tty: TTY });
    const src = f.calls.find((c) => c.app === 'ghostty')!.source;
    assert.match(src, /send key "arrowUp"/);
    assert.match(src, /send key "arrowDown"/);
    assert.match(src, /send key "enter"/);
    assert.match(src, /send key "escape"/);
    assert.match(src, /send key "tab"/);
    assert.match(src, /send key "c" modifiers "control"/);
    assert.doesNotMatch(src, /send key "up"|send key "down"/);
  });

  test('a script that answers "missing" after locating means the session vanished', async () => {
    let n = 0;
    const term = createMacTerminals({
      tmuxPath: null,
      appRunning: async (id) => id === GHOSTTY,
      runAppleScript: async (_s, _t, args) => (args[0] === 'locate' ? 'ok' : (n++, 'missing')),
    });
    await assert.rejects(term.sendText({ tty: TTY }, 'x'), (e: unknown) => e instanceof PlatformError && e.code === 'not-found');
    assert.equal(n, 1);
  });
});
