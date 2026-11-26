/*
 * A Claude Code background (daemon) session and the terminal that shows it: finding that terminal
 * from a fake process table (`ps`) and a fake socket table (`lsof -U`), and what the tablet actions
 * do with it (bring the window forward: yes; type: never). All values are made up; nothing here
 * runs a real `ps`, `lsof` or terminal.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { AgentsEngine, DEFAULT_ENGINE_CONFIG, type AgentsState } from '../src/host/modules/agents/engine.js';
import { emptyTerminal } from '../src/host/modules/agents/model.js';
import { sessionView } from '../src/host/modules/agents/view.js';
import { controlClients, daemonControlSocket, findViewer, parseLsofUnix } from '../src/host/modules/agents/viewer.js';
import type { ExecResult, TerminalControl } from '../src/host/core/platform/types.js';
import { waitUntil } from './helpers.js';

const DIR = '/tmp/cc-daemon-999/abcd1234';
const CONTROL = `${DIR}/control.sock`;

interface Proc {
  ppid: number;
  tty: string; // '??' = none
  command: string;
  cwd?: string;
}

/** A fake Mac: processes plus UNIX sockets (`sockets`: pid → [addr, name]). */
function world() {
  const procs = new Map<number, Proc>();
  const sockets: Array<{ pid: number; addr: string; name: string }> = [];
  const calls: string[][] = [];
  let failLsof = false;
  const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '' });
  const exec = async (cmd: string, args: string[]): Promise<ExecResult> => {
    calls.push([cmd, ...args]);
    if (cmd === '/bin/ps') {
      const pids = args.at(-1)!.split(',').map(Number);
      const fmt = args[args.indexOf('-o') + 1];
      const lines: string[] = [];
      for (const pid of pids) {
        const p = procs.get(pid);
        if (!p) continue;
        if (fmt === 'ppid=') lines.push(String(p.ppid));
        else if (fmt === 'command=') lines.push(p.command);
        else if (fmt === 'tty=') lines.push(p.tty);
        else lines.push(`${String(pid).padStart(6)} ${p.tty} ${p.command}`);
      }
      return { code: lines.length ? 0 : 1, stdout: lines.join('\n') + (lines.length ? '\n' : ''), stderr: '' };
    }
    if (cmd === '/usr/sbin/lsof') {
      if (failLsof) throw new Error('lsof timed out');
      if (args.includes('cwd')) {
        const pids = args[args.indexOf('-p') + 1]!.split(',').map(Number);
        return ok(pids.filter((p) => procs.get(p)?.cwd).map((p) => `p${p}\nfcwd\nn${procs.get(p)!.cwd}\n`).join(''));
      }
      let out = '';
      let last = 0;
      sockets.forEach((s, i) => {
        if (s.pid !== last) out += `p${s.pid}\n`;
        last = s.pid;
        out += `f${10 + i}\nd${s.addr}\nn${s.name}\n`;
      });
      return ok(out);
    }
    return ok('[]'); // claude agents --json
  };
  return {
    procs,
    sockets,
    calls,
    exec,
    failLsof(v: boolean) {
      failLsof = v;
    },
    /** A daemon (pid 500) hosting background session `id` (host 600, session process `pid`). */
    daemon(pid = 610, id = 'aaaa1111') {
      procs.set(500, { ppid: 1, tty: '??', command: `/fake/bin/claude daemon run --origin transient` });
      procs.set(600, { ppid: 1, tty: '??', command: `/fake/ClaudeCode.app/Contents/MacOS/claude --bg-pty-host ${DIR}/pty/${id}.sock 132 31 -- /fake/versions/9.9.9 --session-id ${id}` });
      procs.set(pid, { ppid: 600, tty: 'ttys905', command: `/fake/versions/9.9.9 --session-id ${id} --fork-session --resume /fake/projects/orig.jsonl`, cwd: '/w/alpha' });
      sockets.push({ pid: 500, addr: '0xd0', name: CONTROL }); // listening
    },
    /** A terminal claude process attached to the daemon (an accepted connection on the daemon side). */
    viewer(pid: number, tty: string, cwd = '/w/alpha', command = 'claude --dangerously-skip-permissions') {
      procs.set(pid, { ppid: 1, tty, command, cwd });
      const server = `0xs${pid}`;
      sockets.push({ pid: 500, addr: server, name: `/private${CONTROL}` });
      sockets.push({ pid, addr: `0xc${pid}`, name: `->${server}` });
    },
  };
}

describe('viewer lookup (pure parts)', () => {
  test('control socket from the pty host command line', () => {
    assert.equal(daemonControlSocket(`claude --bg-pty-host ${DIR}/pty/aaaa1111.sock 132 31 -- /x`), CONTROL);
    assert.equal(daemonControlSocket(`claude --bg-pty-host=${DIR}/pty/aaaa1111.sock 132 31`), CONTROL);
    assert.equal(daemonControlSocket(`claude bg-pty-host --bg-pty-host ${DIR}/spare/x.pty.sock 200 50`), null, 'a spare is not a session');
    assert.equal(daemonControlSocket('-zsh'), null);
  });

  test('lsof parsing and the clients of the control socket', () => {
    const e = parseLsofUnix(`p500\nf9\nd0xAA\nn${CONTROL}\nf10\nd0xBB\nn/private${CONTROL}\np77\nf4\nd0xCC\nn->0xbb\nf5\nd0xDD\nn->0x99\n`);
    assert.equal(e.length, 4);
    assert.deepEqual(controlClients(e, CONTROL), [77]);
  });
});

describe('findViewer', () => {
  test('one attached terminal: found', async () => {
    const w = world();
    w.daemon();
    w.viewer(700, 'ttys900');
    assert.deepEqual(await findViewer(w.exec, { pid: 610, cwd: '/w/alpha', exclude: new Set() }), { kind: 'found', pid: 700, tty: '/dev/ttys900' });
  });

  test('nothing attached / the original terminal is gone: none', async () => {
    const w = world();
    w.daemon();
    assert.deepEqual(await findViewer(w.exec, { pid: 610, cwd: null, exclude: new Set() }), { kind: 'none' });
    // a process connected without a TTY (our own `claude agents --json` poll) is not a viewer
    w.viewer(701, '??', '/w/alpha', '/fake/bin/claude agents --json');
    assert.deepEqual(await findViewer(w.exec, { pid: 610, cwd: null, exclude: new Set() }), { kind: 'none' });
  });

  test('a terminal running a conversation of its own is not a viewer', async () => {
    const w = world();
    w.daemon();
    w.viewer(700, 'ttys900');
    assert.deepEqual(await findViewer(w.exec, { pid: 610, cwd: null, exclude: new Set([700]) }), { kind: 'none' });
  });

  test('several: the one in the session folder, else "many"', async () => {
    const w = world();
    w.daemon();
    w.viewer(700, 'ttys900', '/w/alpha');
    w.viewer(702, 'ttys902', '/w/other', 'claude agents');
    assert.deepEqual(await findViewer(w.exec, { pid: 610, cwd: '/w/alpha', exclude: new Set() }), { kind: 'found', pid: 700, tty: '/dev/ttys900' });
    w.procs.get(702)!.cwd = '/w/alpha';
    assert.deepEqual(await findViewer(w.exec, { pid: 610, cwd: '/w/alpha', exclude: new Set() }), { kind: 'many', count: 2 });
  });

  test('not under a daemon pty host / lsof failing', async () => {
    const w = world();
    w.procs.set(42, { ppid: 41, tty: 'ttys001', command: 'claude' });
    w.procs.set(41, { ppid: 40, tty: 'ttys001', command: '-zsh' });
    assert.deepEqual(await findViewer(w.exec, { pid: 42, cwd: null, exclude: new Set() }), { kind: 'no-daemon' });
    w.daemon();
    w.failLsof(true);
    const r = await findViewer(w.exec, { pid: 610, cwd: null, exclude: new Set() });
    assert.equal(r.kind, 'error');
  });
});

// ------------------------------------------------------------------ engine

function engine(w: ReturnType<typeof world>) {
  let state: AgentsState | null = null;
  const terminal: string[][] = [];
  const clipboard: string[] = [];
  const alive = new Set<number>([610]);
  const terminals: TerminalControl = {
    locate: async () => null,
    focus: async (t) => void terminal.push(['focus', t.tty]),
    sendText: async (t, text) => void terminal.push(['text', t.tty, text]),
    sendKey: async (t, k) => void terminal.push(['key', t.tty, k]),
  };
  const eng = new AgentsEngine(
    {
      now: () => Date.now(),
      log: { debug() {}, info() {}, warn() {}, error() {} },
      setState: (v) => (state = structuredClone(v)),
      setRequests: () => undefined,
      setUsage: () => undefined,
      hint: () => undefined,
      attention: () => undefined,
      clients: () => [],
      terminals,
      exec: w.exec,
      pidAlive: (pid) => alive.has(pid),
      audit: () => undefined,
      saveSettings: () => undefined,
      copyImage: async (p) => void clipboard.push(p),
    },
    { ...DEFAULT_ENGINE_CONFIG, claudeBin: '/fake/claude' },
  );
  const hook = (event: string, payload: Record<string, unknown> = {}) =>
    eng.hook('claude', event, { session_id: 'BG', cwd: '/w/alpha', ...payload }, { ...emptyTerminal(), tty: '/dev/ttys905', pid: 610 }, null);
  return { eng, state: () => state!, terminal, clipboard, hook };
}

/** A working background session whose launcher lookup has finished. */
async function bgSession(w: ReturnType<typeof world>) {
  const e = engine(w);
  e.hook('UserPromptSubmit', { prompt: '일해' });
  await waitUntil(() => e.eng.snapshot().sessions[0]?.background === true, 5000);
  return e;
}

describe('background session actions', () => {
  test('터미널로 이동 goes to the attached terminal; the card names it', async () => {
    const w = world();
    w.daemon();
    w.viewer(700, 'ttys900');
    const e = await bgSession(w);
    assert.deepEqual(await e.eng.focus({ sessionKey: 'claude:BG' }), { ok: true });
    assert.deepEqual(e.terminal, [['focus', '/dev/ttys900']], 'the viewer, not the daemon pty');
    const t = e.state().sessions[0]!.terminal!;
    assert.equal(t.background, true);
    assert.equal(t.viewer, '/dev/ttys900');
    assert.equal(t.viewers, 1);
  });

  test('no attached terminal: a message for this case, nothing raised', async () => {
    const w = world();
    w.daemon();
    const e = await bgSession(w);
    await assert.rejects(e.eng.focus({ sessionKey: 'claude:BG' }), /백그라운드에서 돌리고 있어 붙어 있는 터미널 창을 찾지 못했습니다/);
    assert.deepEqual(e.terminal, []);
    assert.equal(e.state().sessions[0]!.terminal!.viewers, 0);
  });

  test('the original terminal died: not found any more', async () => {
    const w = world();
    w.daemon();
    w.viewer(700, 'ttys900');
    const e = await bgSession(w);
    await e.eng.focus({ sessionKey: 'claude:BG' });
    // its process exits: its socket is gone from lsof
    w.procs.delete(700);
    w.sockets.splice(0, w.sockets.length, ...w.sockets.filter((s) => s.pid !== 700 && s.addr !== '0xs700'));
    await new Promise((r) => setTimeout(r, 1600)); // focus cooldown
    await assert.rejects(e.eng.focus({ sessionKey: 'claude:BG' }), /찾지 못했습니다/);
    assert.equal(e.state().sessions[0]!.terminal!.viewer, null);
  });

  test('two candidates that the folder does not separate: refused, nothing raised', async () => {
    const w = world();
    w.daemon();
    w.viewer(700, 'ttys900');
    w.viewer(702, 'ttys902');
    const e = await bgSession(w);
    await assert.rejects(e.eng.focus({ sessionKey: 'claude:BG' }), /여러 개라 어느 창인지 알 수 없습니다/);
    assert.deepEqual(e.terminal, []);
  });

  test('typing is never done for a background session, even with a terminal found', async () => {
    const w = world();
    w.daemon();
    w.viewer(700, 'ttys900');
    const e = await bgSession(w);
    await assert.rejects(e.eng.send({ sessionKey: 'claude:BG', prompt: 0 }), /글자를 보내지 않습니다/);
    await assert.rejects(e.eng.interrupt({ sessionKey: 'claude:BG' }), /글자를 보내지 않습니다/);
    const r = await e.eng.deliverPhoto('claude:BG', '/fake/inbox/p.jpg', 'jpeg');
    assert.equal(r.delivered, 'clipboard');
    assert.match(r.note!, /백그라운드 작업 창/);
    assert.deepEqual(e.clipboard, ['/fake/inbox/p.jpg']);
    assert.deepEqual(e.terminal, [], 'not one key reached any terminal');
    const v = e.state().sessions[0]!;
    assert.equal(v.can.send, false);
    assert.equal(v.can.interrupt, false);
    assert.equal(v.can.focus, true);
    assert.equal(v.can.photo, true, 'the photo still goes to the clipboard');
    assert.match(v.why.send!, /백그라운드/);
  });

  test('the card looks the terminal up by itself (tick), once per round', async () => {
    const w = world();
    w.daemon();
    w.viewer(700, 'ttys900');
    const e = await bgSession(w);
    assert.equal(e.state().sessions[0]!.terminal!.viewers, -1, 'not looked yet');
    e.eng.tick();
    await waitUntil(() => e.state().sessions[0]!.terminal!.viewer === '/dev/ttys900', 5000);
    const n = w.calls.filter((c) => c[0] === '/usr/sbin/lsof').length;
    e.eng.tick();
    e.eng.tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(w.calls.filter((c) => c[0] === '/usr/sbin/lsof').length, n, 'not again within the round');
  });
});

test('sessionView: a terminal session keeps its own label fields', () => {
  const s = {
    key: 'claude:X', agent: 'claude', sessionId: 'X', cwd: '/w', project: 'w', root: '/w', rootRank: 2, background: false, viewer: null, worked: true, polled: false,
    name: null, status: 'working', waitingFor: null, waitingText: null, tool: null, toolDetail: null, message: null, prompt: null, error: null,
    startedAt: 0, updatedAt: 0, statusSince: 0, lastHookAt: 0, subagents: 0, limited: false,
    terminal: { ...emptyTerminal(), tty: '/dev/ttys001', pid: 1, program: 'ghostty' }, contextPct: null, missingPolls: 0,
  } as const;
  const v = sessionView(structuredClone(s) as any, [], undefined);
  assert.deepEqual(v.terminal, { tty: '/dev/ttys001', program: 'ghostty', tmux: false });
  assert.equal(v.can.send, true);
});
