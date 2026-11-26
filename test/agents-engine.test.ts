import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { describe, test } from 'node:test';
import { AgentsEngine, DEFAULT_ENGINE_CONFIG, isDaemonHost, type AgentsState, type EngineConfig, type HookResponder, type RequestView } from '../src/host/modules/agents/engine.js';
import { engineConfig } from '../src/host/modules/agents/index.js';
import { DENY_PRESETS } from '../src/host/modules/agents/policy.js';
import { emptyTerminal, type AgentKind, type TerminalIdentity } from '../src/host/modules/agents/model.js';
import { createMacTerminals } from '../src/host/core/platform/terminals-macos.js';
import { PlatformError, type TerminalControl } from '../src/host/core/platform/types.js';
import type { DeviceInfo } from '../src/host/core/types.js';
import { waitUntil } from './helpers.js';

const TABLET: DeviceInfo = { id: 'dev1', name: 'iPad', transport: 'ws', view: null, connections: 1 };

interface Harness {
  eng: AgentsEngine;
  state(): AgentsState;
  requests(): RequestView[];
  attention: Map<string, any>;
  hints: any[];
  tablets: DeviceInfo[];
  alive: Set<number>;
  /** What the fake `ps -o tty= -p <pid>` prints per pid (default 'ttys009'). */
  ttyOf: Map<number, string>;
  /** The fake process table for the launcher lookup (`ps -o ppid=` / `ps -o command=`). */
  procs: Map<number, { ppid: number; command: string }>;
  audit: any[];
  calls: string[][];
  polled: { list: unknown[]; code: number; fail?: boolean };
  discovery: { ps: string; lsof: string; lsofCode: number };
  clock: { t: number };
  hook(agent: AgentKind, event: string, payload: Record<string, unknown>, opts?: { wait?: boolean; terminal?: Partial<TerminalIdentity> }): { answers: Array<Record<string, unknown> | null>; responder: HookResponder | null };
}

/** Most tests here exercise answering from the tablet, so the harness turns `tabletApprove` on (the shipped default is off). */
function harness(cfg: Partial<EngineConfig> = {}, terminals?: TerminalControl): Harness {
  let state: AgentsState | null = null;
  let requests: RequestView[] = [];
  const attention = new Map<string, any>();
  const hints: any[] = [];
  const tablets: DeviceInfo[] = [TABLET];
  const alive = new Set<number>([4242]);
  const ttyOf = new Map<number, string>();
  const procs = new Map<number, { ppid: number; command: string }>();
  const audit: any[] = [];
  const calls: string[][] = [];
  const polled = { list: [] as unknown[], code: 0, fail: false };
  const discovery = { ps: '', lsof: '', lsofCode: 0 };
  const clock = { t: 1_000_000 };
  const fakeTerminals: TerminalControl = terminals ?? {
    locate: async () => null,
    focus: async (t) => void calls.push(['focus', t.tty]),
    sendText: async (t, text, o) => void calls.push(['text', t.tty, text, String(!!o?.newline)]),
    sendKey: async (t, k) => void calls.push(['key', t.tty, k]),
  };
  const eng = new AgentsEngine(
    {
      now: () => clock.t,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      setState: (v) => (state = structuredClone(v)),
      setRequests: (v) => (requests = structuredClone(v)),
      setUsage: () => undefined,
      hint: (h) => hints.push(h),
      attention: (k, a) => (a ? attention.set(k, a) : attention.delete(k)),
      clients: () => tablets,
      terminals: fakeTerminals,
      exec: async (cmd, args) => {
        if (cmd === '/usr/sbin/lsof') return { code: discovery.lsofCode, stdout: discovery.lsof, stderr: '' };
        if (cmd === '/bin/ps') {
          if (args[0] === '-x') return { code: 0, stdout: discovery.ps, stderr: '' };
          calls.push(['ps', ...args]);
          const pid = Number(args.at(-1));
          if (args.includes('ppid=')) return { code: 0, stdout: procs.has(pid) ? `${procs.get(pid)!.ppid}\n` : '', stderr: '' };
          if (args.includes('command=')) return { code: 0, stdout: procs.has(pid) ? `${procs.get(pid)!.command}\n` : '', stderr: '' };
          return { code: 0, stdout: (ttyOf.get(Number(args.at(-1))) ?? 'ttys009') + '\n', stderr: '' };
        }
        if (polled.fail) throw new Error('spawn failed');
        calls.push(['exec', cmd, ...args]);
        return { code: polled.code, stdout: JSON.stringify(polled.list), stderr: '' };
      },
      pidAlive: (pid) => alive.has(pid),
      audit: (e) => audit.push(e),
      saveSettings: () => undefined,
    },
    { ...DEFAULT_ENGINE_CONFIG, claudeBin: '/fake/claude', holdMs: 60_000, awayHoldMs: 30_000, tabletApprove: true, ...cfg },
  );
  return {
    eng,
    discovery,
    state: () => state!,
    requests: () => requests,
    attention,
    hints,
    tablets,
    alive,
    ttyOf,
    procs,
    audit,
    calls,
    polled,
    clock,
    hook(agent, event, payload, opts = {}) {
      const answers: Array<Record<string, unknown> | null> = [];
      const responder = opts.wait ? { send: (b: Record<string, unknown> | null) => void answers.push(b) } : null;
      clock.t += 100;
      const base = agent === 'agy' ? { conversationId: 'S1', cwd: '/w/alpha' } : { session_id: 'S1', cwd: '/w/alpha' };
      const term = { ...emptyTerminal(), tty: '/dev/ttys004', pid: 4242, ...opts.terminal };
      // the fake process table: this pid's controlling terminal is the one the hook reported
      if (term.pid && term.tty && !ttyOf.has(term.pid)) ttyOf.set(term.pid, term.tty.slice('/dev/'.length));
      eng.hook(agent, event, { ...base, ...payload }, term, responder);
      return { answers, responder };
    },
  };
}

const PERM = { tool_name: 'Bash', tool_input: { command: 'rm -rf build && echo "$(whoami)"', description: 'clean' } };

describe('permission holds', () => {
  test('the state tells the tablet the tabletApprove setting (off by default, typos stay off)', () => {
    for (const [v, want] of [[true, 'on'], ['away-only', 'away-only'], [false, 'off'], ['yes', 'off'], [undefined, 'off']] as const) {
      const h = harness({ tabletApprove: v as any });
      h.eng.publish();
      assert.equal(h.state().tabletApprove, want, String(v));
    }
  });

  test('claude main session + tablet: held until the tablet approves; decision JSON returned; audit written', () => {
    const h = harness();
    const { answers } = h.hook('claude', 'PermissionRequest', PERM, { wait: true });
    assert.equal(answers.length, 0, 'held: no answer yet');
    const [req] = h.requests();
    assert.ok(req);
    assert.equal(req.actionable, true);
    assert.deepEqual(
      req.fields,
      [
        { key: 'command', text: PERM.tool_input.command },
        { key: 'description', text: 'clean' },
      ],
      'full input is published, strings verbatim',
    );
    assert.equal(h.state().sessions[0]!.status, 'waiting');
    assert.equal(h.attention.get('claude:S1').level, 'urgent');
    assert.match(h.attention.get('claude:S1').title, /alpha/);

    const r = h.eng.decide({ requestId: req.id }, TABLET, 'allow');
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(answers, [{ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }]);
    assert.equal(h.requests().length, 0);
    assert.equal(h.state().sessions[0]!.status, 'working');
    assert.equal(h.attention.size, 0);
    assert.equal(h.audit.length, 1);
    assert.equal(h.audit[0].decision, 'allow');
    assert.equal(h.audit[0].tool, 'Bash');
    assert.equal(h.audit[0].device.id, 'dev1');
    assert.equal(h.audit[0].session, 'S1');
  });

  test('a tablet can deny only with the index of a fixed message: free text, bad indexes and presets on allow are refused', () => {
    const h = harness();
    const { answers } = h.hook('claude', 'PermissionRequest', PERM, { wait: true });
    const id = h.requests()[0]!.id;
    const state = h.state() as AgentsState;
    assert.deepEqual(state.denyPresets, DENY_PRESETS.map((p) => p.label), 'the tablet is shown the labels of the server list');
    const bad = (args: Record<string, unknown>, behavior: 'allow' | 'deny' = 'deny') => {
      const r = h.eng.decide({ requestId: id, ...args }, TABLET, behavior) as any;
      assert.deepEqual([r.ok, r.reason], [false, 'bad-request'], JSON.stringify(args));
    };
    bad({ message: 'rm -rf the build folder and push to main' });
    bad({ message: DENY_PRESETS[0]!.message }); // even the text of a fixed message: only its number counts
    bad({ message: '' });
    bad({ preset: -1 });
    bad({ preset: DENY_PRESETS.length });
    bad({ preset: 0.5 });
    bad({ preset: '0' });
    bad({ preset: null });
    bad({ preset: 0 }, 'allow');
    bad({ message: 'ok', preset: 0 });
    assert.equal(answers.length, 0, 'nothing reached the agent');
    assert.equal(h.requests().length, 1, 'the request is still open');
    assert.equal(h.audit.length, 0);
    // The last preset works and the audit log records the fixed text.
    const last = DENY_PRESETS.length - 1;
    assert.deepEqual(h.eng.decide({ requestId: id, preset: last }, TABLET, 'deny'), { ok: true });
    assert.deepEqual(answers[0], { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: DENY_PRESETS[last]!.message } } });
    assert.equal(h.audit[0].message, DENY_PRESETS[last]!.message);
  });

  test('late and duplicate answers are ignored', () => {
    const h = harness();
    const { answers } = h.hook('claude', 'PermissionRequest', PERM, { wait: true });
    const id = h.requests()[0]!.id;
    assert.deepEqual(h.eng.decide({ requestId: id, preset: 0 }, TABLET, 'deny'), { ok: true });
    const dup = h.eng.decide({ requestId: id }, TABLET, 'allow');
    assert.equal(dup.ok, false);
    assert.equal((dup as any).reason, 'late');
    assert.equal(answers.length, 1, 'only the first answer reached the hook');
    assert.deepEqual(answers[0], { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: DENY_PRESETS[0]!.message } } });
    assert.equal(h.audit.length, 1);
    assert.equal((h.eng.decide({ requestId: 'nope' }, TABLET, 'allow') as any).reason, 'late');
  });

  test('answer after the request was resolved at the keyboard (PostToolUse) is ignored', () => {
    const h = harness();
    const { answers } = h.hook('claude', 'PermissionRequest', PERM, { wait: true });
    const id = h.requests()[0]!.id;
    h.hook('claude', 'PostToolUse', { tool_name: 'Bash' });
    assert.deepEqual(answers, [null], 'hold released with an empty response');
    assert.equal(h.requests().length, 0, 'card retired');
    assert.equal((h.eng.decide({ requestId: id }, TABLET, 'allow') as any).reason, 'late');
    assert.equal(h.audit.length, 0);
  });

  test('no connected tablet: released immediately, card is informational', () => {
    const h = harness();
    h.tablets.length = 0;
    const { answers } = h.hook('claude', 'PermissionRequest', PERM, { wait: true });
    assert.deepEqual(answers, [null]);
    assert.equal(h.requests()[0]!.actionable, false);
    assert.match(h.requests()[0]!.note, /태블릿이 없어/);
    assert.equal((h.eng.decide({ requestId: h.requests()[0]!.id }, TABLET, 'allow') as any).reason, 'not-actionable');
  });

  test('codex: not held by default; held briefly in away mode', () => {
    const h = harness();
    const a = h.hook('codex', 'PermissionRequest', PERM, { wait: true });
    assert.deepEqual(a.answers, [null], 'released at once');
    assert.equal(h.requests()[0]!.actionable, false);
    assert.match(h.requests()[0]!.note, /Codex/);
    h.eng.setAway({ on: true });
    const b = h.hook('codex', 'PermissionRequest', { ...PERM, session_id: 'S2' }, { wait: true });
    assert.equal(b.answers.length, 0, 'held in away mode');
    const req = h.requests().find((r) => r.sessionKey === 'codex:S2')!;
    assert.equal(req.actionable, true);
    assert.equal(req.expiresAt! - req.createdAt, 30_000, 'away hold limit');
    h.eng.setAway({ on: false });
    assert.deepEqual(b.answers, [null], 'turning away mode off gives the prompt back to the terminal');
  });

  test('claude subagent: not held unless away mode', () => {
    const h = harness();
    const a = h.hook('claude', 'PermissionRequest', { ...PERM, agent_id: 'sub1', agent_type: 'general' }, { wait: true });
    assert.deepEqual(a.answers, [null]);
    h.eng.setAway({ on: true });
    const b = h.hook('claude', 'PermissionRequest', { ...PERM, agent_id: 'sub2' }, { wait: true });
    assert.equal(b.answers.length, 0);
  });

  test('agy: never held (even in away mode)', () => {
    const h = harness();
    h.eng.setAway({ on: true });
    const a = h.hook('agy', 'PreToolUse', { toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }, { wait: true });
    assert.deepEqual(a.answers, [null]);
    assert.equal(h.requests().length, 0);
  });

  test('ordinary events answer at once with no decision', () => {
    const h = harness();
    const a = h.hook('claude', 'PreToolUse', { tool_name: 'Read' }, { wait: true });
    assert.deepEqual(a.answers, [null]);
  });

  test('hold limit: released with an empty response when the limit is reached', async () => {
    const h = harness({ holdMs: 80 });
    const { answers } = h.hook('claude', 'PermissionRequest', PERM, { wait: true });
    await waitUntil(() => answers.length > 0, 5000);
    assert.deepEqual(answers, [null]);
    assert.equal(h.requests()[0]!.actionable, false);
    assert.match(h.requests()[0]!.note, /대기 시간/);
  });

  test('tablet disconnects mid-hold: main session keeps holding through a short absence', () => {
    const h = harness({ noTabletGraceMs: 5000 });
    const { answers } = h.hook('claude', 'PermissionRequest', PERM, { wait: true });
    h.tablets.length = 0;
    h.eng.tick();
    h.clock.t += 6000;
    h.eng.tick();
    assert.equal(answers.length, 0, 'still held: the terminal prompt is usable meanwhile');
    h.clock.t += 5 * 60_000;
    h.eng.tick();
    assert.deepEqual(answers, [null]);
  });

  test('module stopping releases every hold', () => {
    const h = harness();
    const a = h.hook('claude', 'PermissionRequest', PERM, { wait: true });
    const b = h.hook('claude', 'PermissionRequest', { ...PERM, session_id: 'S2' }, { wait: true });
    h.eng.stop();
    assert.deepEqual(a.answers, [null]);
    assert.deepEqual(b.answers, [null]);
  });

  test('caller gone (agent killed the hook): card retired', () => {
    const h = harness();
    const { responder } = h.hook('claude', 'PermissionRequest', PERM, { wait: true });
    h.eng.callerGone(responder!);
    assert.equal(h.requests().length, 0);
    assert.equal(h.state().sessions[0]!.status, 'working');
  });

  test('SessionEnd removes the session and releases its hold', () => {
    const h = harness();
    const { answers } = h.hook('claude', 'PermissionRequest', PERM, { wait: true });
    h.hook('claude', 'SessionEnd', { reason: 'other' });
    assert.deepEqual(answers, [null]);
    assert.equal(h.state().sessions.length, 0);
    assert.equal(h.attention.size, 0);
  });
});

describe('reconciliation with claude agents --json', () => {
  test('prompt answered at the keyboard: hold released and card retired', async () => {
    const h = harness();
    const { answers } = h.hook('claude', 'PermissionRequest', PERM, { wait: true });
    h.clock.t += 500;
    h.polled.list = [{ pid: 4242, sessionId: 'S1', cwd: '/w/alpha', kind: 'interactive', status: 'waiting', waitingFor: 'Bash' }];
    await h.eng.reconcile();
    assert.equal(answers.length, 0, 'still waiting');
    h.clock.t += 2000;
    h.polled.list = [{ pid: 4242, sessionId: 'S1', cwd: '/w/alpha', kind: 'interactive', status: 'busy' }];
    await h.eng.reconcile();
    assert.deepEqual(answers, [null], 'released with an empty response');
    assert.equal(h.requests().length, 0, 'card retired');
    assert.equal(h.state().sessions[0]!.status, 'working');
    assert.equal(h.attention.size, 0);
  });

  test('a poll that has not seen the prompt yet does not release it', async () => {
    const h = harness();
    const { answers } = h.hook('claude', 'PermissionRequest', PERM, { wait: true });
    h.clock.t += 1000;
    h.polled.list = [{ pid: 4242, sessionId: 'S1', status: 'busy' }];
    await h.eng.reconcile();
    assert.equal(answers.length, 0);
    assert.equal(h.requests().length, 1);
  });

  test('Esc interrupt (no Stop hook): working → idle once hooks are quiet', async () => {
    const h = harness();
    h.hook('claude', 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'sleep 100' } });
    h.polled.list = [{ pid: 4242, sessionId: 'S1', status: 'idle' }];
    h.clock.t += 1000;
    await h.eng.reconcile();
    assert.equal(h.state().sessions[0]!.status, 'working', 'too soon after a hook');
    h.clock.t += 5000;
    await h.eng.reconcile();
    assert.equal(h.state().sessions[0]!.status, 'idle');
  });

  test('vanished PID removes the session', () => {
    const h = harness();
    h.hook('codex', 'UserPromptSubmit', { prompt: 'x' });
    assert.equal(h.state().sessions.length, 1);
    h.alive.delete(4242);
    h.eng.tick();
    assert.equal(h.state().sessions.length, 0);
  });

  test('sessions from before the hooks appear as limited, gain TTY from ps, vanish when gone', async () => {
    const h = harness();
    h.alive.add(777);
    h.polled.list = [
      { pid: 777, sessionId: 'OLD', cwd: '/w/legacy', kind: 'interactive', status: 'waiting', waitingFor: 'permission: Bash' },
      { id: 'bg', sessionId: 'BG', cwd: '/w/bg', kind: 'background', state: 'blocked' },
    ];
    await h.eng.reconcile();
    await waitUntil(() => h.state().sessions[0]?.terminal?.tty === '/dev/ttys009', 5000); // ps lookup
    const s = h.state().sessions;
    assert.equal(s.length, 1, 'background entry without pid is skipped by default');
    assert.equal(s[0]!.limited, true);
    assert.equal(s[0]!.project, 'legacy');
    assert.equal(s[0]!.status, 'waiting');
    assert.equal(s[0]!.waitingFor, 'permission');
    assert.equal(s[0]!.terminal?.tty, '/dev/ttys009');
    assert.equal(s[0]!.can.approve, false);
    assert.ok(s[0]!.why.approve);
    h.polled.list = [];
    await h.eng.reconcile();
    await h.eng.reconcile();
    assert.equal(h.state().sessions.length, 0);
  });

  test('hooked session merges with its poll entry (no duplicate)', async () => {
    const h = harness();
    h.hook('claude', 'UserPromptSubmit', { prompt: 'x' });
    h.polled.list = [{ pid: 4242, sessionId: 'S1', status: 'busy', name: 'alpha-a1' }];
    await h.eng.reconcile();
    assert.equal(h.state().sessions.length, 1);
    assert.equal(h.state().sessions[0]!.limited, false);
    assert.equal(h.state().sessions[0]!.name, 'alpha-a1');
  });

  test('a conversation moved to the background (forked) leaves its old terminal card instead of staying "working"', async () => {
    const h = harness();
    // the user's terminal session, mid-turn, listed by claude agents
    h.hook('claude', 'UserPromptSubmit', { session_id: 'ORIG', prompt: '계속' });
    h.hook('claude', 'PreToolUse', { session_id: 'ORIG', tool_name: 'Agent' });
    h.polled.list = [{ pid: 4242, sessionId: 'ORIG', cwd: '/w/alpha', kind: 'interactive', status: 'busy' }];
    await h.eng.reconcile();
    // Claude Code forks it into a daemon session; no Stop or SessionEnd reaches the old one, its process lives on
    h.alive.add(5151);
    h.hook('claude', 'SessionStart', { session_id: 'FORK', source: 'resume' }, { terminal: { tty: '/dev/ttys005', pid: 5151 } });
    h.hook('claude', 'UserPromptSubmit', { session_id: 'FORK', prompt: '계속' }, { terminal: { tty: '/dev/ttys005', pid: 5151 } });
    h.polled.list = [{ pid: 5151, id: 'fork', sessionId: 'FORK', cwd: '/w/alpha', kind: 'background', status: 'busy', state: 'working' }];
    for (let i = 0; i < 3; i++) {
      h.clock.t += 2000;
      await h.eng.reconcile();
    }
    assert.deepEqual(h.state().sessions.map((s) => s.key).sort(), ['claude:FORK', 'claude:ORIG'], 'not before a quiet minute');
    h.clock.t += 61_000;
    h.hook('claude', 'PostToolUse', { session_id: 'FORK', tool_name: 'Bash' }, { terminal: { tty: '/dev/ttys005', pid: 5151 } });
    await h.eng.reconcile();
    assert.deepEqual(h.state().sessions.map((s) => s.key), ['claude:FORK'], 'one line for the one conversation');
    assert.ok(h.alive.has(4242), 'removed although its process still lives');
  });

  test('a session never listed by claude agents is not dropped while its process lives (as before)', async () => {
    const h = harness();
    h.hook('claude', 'UserPromptSubmit', { prompt: 'x' });
    h.polled.list = [];
    for (let i = 0; i < 4; i++) {
      h.clock.t += 30_000;
      await h.eng.reconcile();
    }
    assert.equal(h.state().sessions.length, 1);
    // listed once, then an empty list (no sessions or an output shape we no longer read): proves nothing
    h.polled.list = [{ pid: 4242, sessionId: 'S1', status: 'busy' }];
    await h.eng.reconcile();
    h.polled.list = { renamed: [] } as unknown as unknown[];
    for (let i = 0; i < 4; i++) {
      h.clock.t += 30_000;
      await h.eng.reconcile();
    }
    assert.equal(h.state().sessions.length, 1);
  });

  test('daemon background session: hidden while it has done nothing, shown once it works; a terminal the user opened shows at once', async () => {
    const h = harness();
    // the user's own terminal: claude under a shell
    h.procs.set(4242, { ppid: 4000, command: 'claude' });
    h.procs.set(4000, { ppid: 3999, command: '-zsh' });
    h.hook('claude', 'SessionStart', { session_id: 'MINE', source: 'startup' });
    // a session the Claude Code daemon started: it has a pty, so it looks like a terminal
    h.alive.add(6161);
    h.procs.set(6161, { ppid: 6100, command: '/fake/versions/9.9.9 --session-id BG --agent claude' });
    h.procs.set(6100, { ppid: 6000, command: '/fake/ClaudeCode.app/Contents/MacOS/claude --bg-pty-host /tmp/fake/pty/BG.sock 132 31 -- /fake/versions/9.9.9' });
    h.hook('claude', 'SessionStart', { session_id: 'BG', source: 'startup' }, { terminal: { tty: '/dev/ttys006', pid: 6161 } });
    await waitUntil(() => h.state().headless === 1, 5000); // the ps lookups
    assert.deepEqual(h.state().sessions.map((s) => s.key), ['claude:MINE'], 'an idle new terminal session shows; the idle daemon one does not');
    assert.equal(h.state().headless, 1, 'counted as running in the background');
    h.hook('claude', 'UserPromptSubmit', { session_id: 'BG', prompt: '일해' }, { terminal: { tty: '/dev/ttys006', pid: 6161 } });
    assert.deepEqual(h.state().sessions.map((s) => s.key).sort(), ['claude:BG', 'claude:MINE'], 'shown as soon as it works');
    h.hook('claude', 'Stop', { session_id: 'BG' }, { terminal: { tty: '/dev/ttys006', pid: 6161 } });
    assert.equal(h.state().sessions.length, 2, 'stays after its turn ends');
    // includeBackground shows the idle ones too
    const all = harness({ includeBackground: true });
    all.alive.add(6161);
    for (const [k, v] of h.procs) all.procs.set(k, v);
    all.hook('claude', 'SessionStart', { session_id: 'BG' }, { terminal: { tty: '/dev/ttys006', pid: 6161 } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(all.state().sessions.length, 1);
  });

  test('claude agents marks a background entry with a pid; idle, it stays off the wall until it works', async () => {
    const h = harness();
    h.alive.add(7171);
    h.polled.list = [{ pid: 7171, id: 'b1', sessionId: 'B1', cwd: '/w/beta', kind: 'background', status: 'idle', state: 'idle' }];
    await h.eng.reconcile();
    assert.equal(h.state().sessions.length, 0);
    h.hook('claude', 'PermissionRequest', { session_id: 'B1', ...PERM }, { wait: true, terminal: { tty: '/dev/ttys007', pid: 7171 } });
    assert.equal(h.state().sessions.length, 1, 'a request always shows');
    assert.equal(h.state().sessions[0]!.project, 'beta');
  });

  test('isDaemonHost', () => {
    assert.equal(isDaemonHost('/x/ClaudeCode.app/Contents/MacOS/claude --bg-pty-host /tmp/s.sock 132 31 -- /x/versions/1'), true);
    assert.equal(isDaemonHost('claude bg-pty-host --bg-pty-host /tmp/spare.sock 200 50 -- /x'), true);
    assert.equal(isDaemonHost('/Users/u/.local/bin/claude daemon run --origin transient'), true);
    assert.equal(isDaemonHost('-zsh'), false);
    assert.equal(isDaemonHost('/Applications/iTerm.app/Contents/MacOS/iTerm2 --server login -fp u'), false);
    assert.equal(isDaemonHost('tmux new -s bg-pty-hostile'), false);
  });

  test('claude agents missing / failing / odd output never breaks the engine', async () => {
    const h = harness();
    h.polled.fail = true;
    await h.eng.reconcile();
    assert.equal(h.state().reconcile.ok, false);
    assert.match(h.state().reconcile.error!, /claude agents/);
    h.polled.fail = false;
    h.polled.code = 1;
    await h.eng.reconcile();
    assert.equal(h.state().reconcile.ok, false);
    h.polled.code = 0;
    h.polled.list = { totally: 'different' } as unknown as unknown[];
    await h.eng.reconcile();
    assert.equal(h.state().reconcile.ok, true);
  });
});

test('discovers open Codex and AGY terminals before hooks and replaces their provisional rows', async () => {
  const h = harness({ includeHeadless: true });
  for (const pid of [700, 701, 702]) h.alive.add(pid);
  h.discovery.ps = [
    '600 1 01:00 ttys001 -zsh',
    '601 1 01:00 ttys004 -zsh',
    '700 600 00:30 ttys001 codex',
    '701 601 00:30 ttys004 agy',
    '702 700 00:30 ttys001 codex',
  ].join('\n');
  h.discovery.lsof = 'p700\nn/projects/pipeline 10\np701\nn/projects/pipeline 12\np702\nn/projects/internal';
  await h.eng.discoverTerminals();
  assert.deepEqual(h.state().sessions.map((s) => s.project).sort(), ['pipeline 10', 'pipeline 12']);
  assert.ok(h.state().sessions.every((s) => s.can.focus && !s.can.send && !s.can.interrupt && !s.can.photo));
  h.ttyOf.set(701, 'ttys004');
  await h.eng.focus({ sessionKey: 'terminal:agy:701' });
  assert.ok(h.calls.some((call) => call[0] === 'focus' && call[1] === '/dev/ttys004'));
  await assert.rejects(h.eng.send({ sessionKey: 'terminal:agy:701', prompt: 0 }), /활동을 한 번/);
  h.hook('codex', 'SessionStart', { cwd: '/projects/pipeline 10' }, { terminal: { pid: null, tty: null } });
  await h.eng.discoverTerminals();
  assert.equal(h.state().sessions.filter((s) => s.project === 'pipeline 10').length, 1);
  assert.equal(h.state().sessions.find((s) => s.project === 'pipeline 10')?.key, 'codex:S1');
  assert.equal(h.state().sessions.find((s) => s.project === 'pipeline 10')?.can.focus, true);
  assert.equal(h.state().sessions.find((s) => s.project === 'pipeline 10')?.can.send, false);
  h.alive.delete(701);
  await h.eng.discoverTerminals();
  assert.equal(h.state().sessions.some((s) => s.project === 'pipeline 12'), false);
});

describe('Codex / AGY terminal discovery', () => {
  const SHELLS = ['600 1 01:00:00 ttys001 -zsh', '601 1 01:00:00 ttys002 -zsh', '602 1 01:00:00 ttys003 -zsh'];
  const NO_TERMINAL = { terminal: { pid: null, tty: null } };
  const row = (h: Harness, key: string) => h.state().sessions.find((s) => s.key === key);
  const keys = (h: Harness) => h.state().sessions.map((s) => s.key).sort();

  test('a session with no terminal is never pointed at a window opened after its first hook', async () => {
    const h = harness({ includeHeadless: true });
    await h.eng.discoverTerminals(); // nothing open yet
    h.hook('codex', 'SessionStart', { session_id: 'A', cwd: '/p' }, NO_TERMINAL); // e.g. the desktop app
    await h.eng.discoverTerminals();
    h.clock.t += 60_000;
    h.alive.add(700);
    h.discovery.ps = [...SHELLS, '700 600 00:05 ttys001 codex'].join('\n');
    h.discovery.lsof = 'p700\nn/p';
    await h.eng.discoverTerminals();
    assert.equal(row(h, 'codex:A')?.can.focus, false, 'same folder is not evidence');
    assert.deepEqual(keys(h), ['codex:A', 'terminal:codex:700']);
    assert.equal(row(h, 'terminal:codex:700')?.can.focus, true);
  });

  test('two windows open before the first hook: no window is attached, even after one closes', async () => {
    const h = harness({ includeHeadless: true });
    for (const pid of [700, 701]) h.alive.add(pid);
    h.discovery.ps = [...SHELLS, '700 600 10:00 ttys001 codex', '701 601 09:00 ttys002 codex'].join('\n');
    h.discovery.lsof = 'p700\nn/p\np701\nn/p';
    await h.eng.discoverTerminals();
    h.hook('codex', 'SessionStart', { session_id: 'A', cwd: '/p' }, NO_TERMINAL);
    await h.eng.discoverTerminals();
    assert.equal(row(h, 'codex:A')?.can.focus, false);
    // The window that ran A is closed without an end event: the other one must not take its place.
    h.alive.delete(700);
    h.discovery.ps = [...SHELLS, '701 601 09:04 ttys002 codex'].join('\n');
    h.discovery.lsof = 'p701\nn/p';
    await h.eng.discoverTerminals();
    assert.equal(row(h, 'codex:A')?.can.focus, false);
  });

  test('one window, then a second conversation in the same folder: the attachment is withdrawn for good', async () => {
    const h = harness({ includeHeadless: true });
    h.alive.add(700);
    h.discovery.ps = [...SHELLS, '700 600 10:00 ttys001 codex'].join('\n');
    h.discovery.lsof = 'p700\nn/p';
    await h.eng.discoverTerminals();
    h.hook('codex', 'SessionStart', { session_id: 'A', cwd: '/p' }, NO_TERMINAL);
    await h.eng.discoverTerminals();
    assert.equal(row(h, 'codex:A')?.can.focus, true, 'exactly one window was open before the first hook');
    h.ttyOf.set(700, 'ttys001');
    await h.eng.focus({ sessionKey: 'codex:A' });
    assert.ok(h.calls.some((c) => c[0] === 'focus' && c[1] === '/dev/ttys001'));
    h.hook('codex', 'SessionStart', { session_id: 'B', cwd: '/p' }, NO_TERMINAL); // no new window
    await h.eng.discoverTerminals();
    await h.eng.discoverTerminals();
    assert.equal(row(h, 'codex:A')?.can.focus, false);
    assert.equal(row(h, 'codex:B')?.can.focus, false);
    await assert.rejects(h.eng.focus({ sessionKey: 'codex:A' }), /터미널/);
  });

  test('the attachment ends when the window exits', async () => {
    const h = harness();
    h.alive.add(700);
    h.discovery.ps = [...SHELLS, '700 600 10:00 ttys001 codex'].join('\n');
    h.discovery.lsof = 'p700\nn/p';
    await h.eng.discoverTerminals();
    h.hook('codex', 'SessionStart', { session_id: 'A', cwd: '/p' }, NO_TERMINAL);
    await h.eng.discoverTerminals();
    assert.equal(row(h, 'codex:A')?.can.focus, true);
    h.alive.delete(700);
    h.discovery.ps = SHELLS.join('\n');
    await h.eng.discoverTerminals();
    assert.equal(row(h, 'codex:A'), undefined, 'no terminal and no window: off the default wall');
  });

  test('two daemon-backed windows in one folder show as two rows, and a newer window adds its own', async () => {
    for (const includeHeadless of [true, false]) {
      const h = harness({ includeHeadless });
      for (const pid of [700, 701, 702]) h.alive.add(pid);
      h.discovery.ps = [...SHELLS, '700 600 10:00 ttys001 codex', '701 601 09:00 ttys002 codex'].join('\n');
      h.discovery.lsof = 'p700\nn/p\np701\nn/p';
      await h.eng.discoverTerminals();
      assert.deepEqual(keys(h), ['terminal:codex:700', 'terminal:codex:701']);
      h.hook('codex', 'SessionStart', { session_id: 'A', cwd: '/p' }, NO_TERMINAL);
      h.hook('codex', 'SessionStart', { session_id: 'B', cwd: '/p' }, NO_TERMINAL);
      await h.eng.discoverTerminals();
      await h.eng.discoverTerminals();
      assert.deepEqual(keys(h), ['codex:A', 'codex:B'], `includeHeadless=${includeHeadless}`);
      assert.ok(h.state().sessions.every((s) => !s.can.focus && !s.can.send));
      h.clock.t += 60_000;
      h.discovery.ps = [...SHELLS, '700 600 11:00 ttys001 codex', '701 601 10:00 ttys002 codex', '702 602 00:03 ttys003 codex'].join('\n');
      h.discovery.lsof = 'p700\nn/p\np701\nn/p\np702\nn/p';
      await h.eng.discoverTerminals();
      assert.deepEqual(keys(h), ['codex:A', 'codex:B', 'terminal:codex:702']);
    }
  });

  test('a missed folder lookup keeps a live row; it goes when the process exits', async () => {
    const h = harness({ includeHeadless: true });
    h.alive.add(700);
    h.discovery.ps = [...SHELLS, '700 600 10:00 ttys001 codex'].join('\n');
    h.discovery.lsof = 'p700\nn/p';
    await h.eng.discoverTerminals();
    const published = () => h.state().sessions.find((s) => s.key === 'terminal:codex:700');
    const first = published();
    assert.ok(first);
    h.discovery.lsofCode = 1;
    h.discovery.lsof = ''; // partial / empty answer
    await h.eng.discoverTerminals();
    await h.eng.discoverTerminals();
    assert.ok(published(), 'kept through two misses');
    h.discovery.lsofCode = 2; // lsof failed outright: nothing changes
    await h.eng.discoverTerminals();
    assert.ok(published());
    h.discovery.lsofCode = 1;
    await h.eng.discoverTerminals();
    assert.equal(published(), undefined, 'folder unknown after three misses in a row');
    h.discovery.lsofCode = 0;
    h.discovery.lsof = 'p700\nn/p';
    await h.eng.discoverTerminals();
    assert.ok(published());
    h.alive.delete(700);
    await h.eng.discoverTerminals();
    assert.equal(published(), undefined, 'process exited');
  });

  test('an npm-installed Codex (node wrapper) is found; other parents are not', async () => {
    const h = harness({ includeHeadless: true });
    for (const pid of [700, 701, 702]) h.alive.add(pid);
    h.discovery.ps = [
      ...SHELLS,
      '650 600 10:00 ttys001 node',
      '700 650 10:00 ttys001 /Users/u/.npm/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex',
      '660 601 10:00 ttys002 python3',
      '701 660 10:00 ttys002 codex',
      '670 602 10:00 ttys003 node',
      '702 670 10:00 ttys003 agy',
    ].join('\n');
    h.discovery.lsof = 'p700\nn/p\np701\nn/q\np702\nn/r';
    await h.eng.discoverTerminals();
    assert.deepEqual(keys(h), ['terminal:codex:700']);
  });
});

describe('tablet actions', () => {
  test('focus / interrupt / send use the session TTY; send is blocked while a permission prompt is open', async () => {
    const h = harness();
    h.hook('claude', 'UserPromptSubmit', { prompt: 'x' });
    await h.eng.focus({ sessionKey: 'claude:S1' });
    await h.eng.interrupt({ sessionKey: 'claude:S1' });
    await h.eng.send({ sessionKey: 'claude:S1', prompt: 0 });
    assert.deepEqual(h.calls.filter((c) => c[0] !== 'exec' && !c.includes('ppid=')), [
      ['focus', '/dev/ttys004'],
      ['key', '/dev/ttys004', 'escape'],
      ['ps', '-o', 'tty=', '-p', '4242'],
      ['text', '/dev/ttys004', DEFAULT_ENGINE_CONFIG.prompts[0]!, 'true'],
    ]);
    await assert.rejects(h.eng.send({ sessionKey: 'claude:S1', prompt: 99 }), /알 수 없는 프롬프트/);
    h.hook('claude', 'PermissionRequest', PERM, { wait: true });
    await assert.rejects(h.eng.send({ sessionKey: 'claude:S1', prompt: 0 }), /권한 요청/);
    assert.equal(h.state().sessions[0]!.can.send, false);
  });

  test('send re-checks liveness right before typing: dead pid, unknown pid, TTY reused, ps failing → refused, nothing typed', async () => {
    const typed = (h: Harness) => h.calls.filter((c) => c[0] === 'text' || c[0] === 'key');
    // dead pid (exited a moment ago; the 1 s tick has not noticed yet)
    const h = harness();
    h.hook('claude', 'UserPromptSubmit', { prompt: 'x' });
    h.alive.delete(4242);
    await assert.rejects(h.eng.send({ sessionKey: 'claude:S1', prompt: 0 }), /작업 창이 끝났습니다 — 터미널에서 확인하세요/);
    await assert.rejects(h.eng.interrupt({ sessionKey: 'claude:S1' }), /작업 창이 끝났습니다/);
    assert.deepEqual(typed(h), []);
    // pid unknown (a session we only know a TTY for)
    const u = harness();
    u.hook('claude', 'UserPromptSubmit', { prompt: 'x' }, { terminal: { pid: null } });
    await assert.rejects(u.eng.send({ sessionKey: 'claude:S1', prompt: 0 }), /작업 창이 끝났습니다/);
    assert.deepEqual(typed(u), []);
    // pid alive but its controlling TTY is no longer the session's (pid or TTY reused)
    const m = harness();
    m.hook('claude', 'UserPromptSubmit', { prompt: 'x' });
    m.ttyOf.set(4242, 'ttys011');
    await assert.rejects(m.eng.send({ sessionKey: 'claude:S1', prompt: 0 }), /작업 창의 터미널이 바뀌었습니다/);
    m.ttyOf.set(4242, '??');
    await assert.rejects(m.eng.send({ sessionKey: 'claude:S1', prompt: 0 }), /터미널이 바뀌었습니다/);
    assert.deepEqual(typed(m), []);
    // ps itself fails → refuse rather than guess
    const f = harness();
    f.hook('claude', 'UserPromptSubmit', { prompt: 'x' });
    f.ttyOf.set(4242, 'ttys004');
    const exec = (f.eng as any).deps.exec;
    (f.eng as any).deps.exec = async (cmd: string, args: string[]) => (cmd === '/bin/ps' ? { code: 1, stdout: '', stderr: '' } : exec(cmd, args));
    await assert.rejects(f.eng.send({ sessionKey: 'claude:S1', prompt: 0 }), /작업 창이 끝났습니다/);
    (f.eng as any).deps.exec = async () => {
      throw new Error('timeout');
    };
    await assert.rejects(f.eng.send({ sessionKey: 'claude:S1', prompt: 0 }), /확인하지 못했습니다/);
    assert.deepEqual(typed(f), []);
  });

  test('photo delivery: dead session or reused TTY → clipboard instead of typing', async () => {
    for (const breakIt of [(h: Harness) => h.alive.delete(4242), (h: Harness) => h.ttyOf.set(4242, 'ttys099')]) {
      const h = harness();
      const copied: string[] = [];
      (h.eng as any).deps.copyImage = async (p: string) => void copied.push(p);
      h.hook('claude', 'UserPromptSubmit', { prompt: 'x' });
      breakIt(h);
      const r = await h.eng.deliverPhoto('claude:S1', '/tmp/inbox/20261122-090507-a1b2c3.jpg', 'jpeg');
      assert.equal(r.delivered, 'clipboard');
      assert.match(r.note ?? '', /작업 창이 끝났습니다|터미널이 바뀌었습니다/);
      assert.deepEqual(copied, ['/tmp/inbox/20261122-090507-a1b2c3.jpg']);
      assert.deepEqual(h.calls.filter((c) => c[0] === 'text'), [], 'nothing typed');
    }
    // healthy session: typed as before
    const ok = harness();
    ok.hook('claude', 'UserPromptSubmit', { prompt: 'x' });
    const r = await ok.eng.deliverPhoto('claude:S1', '/tmp/inbox/20261122-090507-a1b2c3.jpg', 'jpeg');
    assert.equal(r.delivered, 'typed');
  });

  test('actions need a known terminal; platform errors are readable', async () => {
    const failing: TerminalControl = {
      locate: async () => null,
      focus: async () => {
        throw new PlatformError('automation-denied', 'iTerm2를 제어할 자동화 권한이 없습니다.');
      },
      sendText: async () => {
        throw new PlatformError('not-found', 'x');
      },
      sendKey: async () => undefined,
    };
    const h = harness({ includeHeadless: true }, failing);
    h.hook('claude', 'UserPromptSubmit', {}, { terminal: { tty: null, pid: null } });
    await assert.rejects(h.eng.focus({ sessionKey: 'claude:S1' }), /터미널을 알 수 없습니다/);
    assert.equal(h.state().sessions[0]!.can.focus, false);
    h.hook('claude', 'PreToolUse', { session_id: 'S2' });
    await assert.rejects(h.eng.focus({ sessionKey: 'claude:S2' }), /이동하지 못했습니다: iTerm2를 제어할 자동화 권한/);
    await assert.rejects(h.eng.send({ sessionKey: 'claude:S2', prompt: 0 }), /찾지 못했습니다/);
    await assert.rejects(h.eng.focus({ sessionKey: 'claude:none' }), /이미 끝났습니다/);
  });

  test('cards keep their place: start order, permission requests first', () => {
    const h = harness();
    h.hook('claude', 'UserPromptSubmit', { session_id: 'A' });
    h.clock.t += 1000;
    h.hook('claude', 'UserPromptSubmit', { session_id: 'B' });
    h.clock.t += 1000;
    h.hook('claude', 'UserPromptSubmit', { session_id: 'C' });
    const keys = () => h.state().sessions.map((s) => s.key.slice(7));
    assert.deepEqual(keys(), ['A', 'B', 'C']);
    h.hook('claude', 'Stop', { session_id: 'A' });
    h.clock.t += 1000;
    h.hook('claude', 'Notification', { session_id: 'C', notification_type: 'idle_prompt', message: 'x' });
    assert.deepEqual(keys(), ['A', 'B', 'C']);
  });

  test('headless sessions stay off the wall unless they wait on the user', () => {
    const h = harness();
    h.hook('claude', 'UserPromptSubmit', { session_id: 'H1' }, { terminal: { tty: null, pid: null } });
    h.hook('claude', 'UserPromptSubmit', { session_id: 'T1' });
    assert.deepEqual(h.state().sessions.map((s) => s.key), ['claude:T1']);
    assert.equal(h.state().headless, 1);
    h.hook('claude', 'Notification', { session_id: 'H1', notification_type: 'idle_prompt', message: 'x' }, { terminal: { tty: null, pid: null } });
    const hs = h.state();
    if (hs.sessions.length === 2) assert.equal(hs.headless, 0);
  });

  test('away toggle validates input', () => {
    const h = harness();
    assert.throws(() => h.eng.setAway({ on: 'yes' }), /on 값/);
  });

  test('director hint only while an agent waits for the user (working or done raises none); sort order: waiting first', () => {
    const h = harness();
    h.hook('claude', 'UserPromptSubmit', { session_id: 'A' });
    assert.equal(h.state().sessions[0]!.status, 'working');
    assert.ok(h.hints.length > 0 && h.hints.every((x) => x === null), 'working: no hint (the tablet must not switch)');
    h.hook('codex', 'Stop', { session_id: 'B' });
    assert.equal(h.hints.at(-1), null, 'done: no hint');
    h.hook('claude', 'PermissionRequest', { ...PERM, session_id: 'C' }, { wait: true });
    assert.deepEqual(
      h.state().sessions.map((s) => s.key),
      ['claude:C', 'claude:A', 'codex:B'],
    );
    assert.deepEqual(h.hints.at(-1), { surface: 'agents', priority: 90, reason: '에이전트가 기다리는 중' });
    const [req] = h.requests();
    assert.deepEqual(h.eng.decide({ requestId: req!.id }, TABLET, 'allow'), { ok: true });
    assert.equal(h.state().sessions.find((s) => s.key === 'claude:C')!.status, 'working');
    assert.equal(h.hints.at(-1), null, 'answered: the hint is withdrawn although agents are still working');
  });
});

// Terminal control verified only against a PRIVATE tmux server (own socket).
const tmuxBin = ['/opt/local/bin/tmux', '/opt/homebrew/bin/tmux', '/usr/local/bin/tmux'].find((p) => existsSync(p));
test('actions reach a pane of a private tmux server by TTY (send prompt, interrupt)', { skip: !tmuxBin && 'tmux not installed' }, async () => {
  const sock = `rz-agents-${process.pid}`;
  const tm = (...a: string[]) => execFileSync(tmuxBin!, ['-L', sock, '-f', '/dev/null', ...a], { encoding: 'utf8' });
  tm('new-session', '-d', '-s', 'rz', '-x', '100', '-y', '20', 'cat');
  try {
    const paneTty = tm('display-message', '-p', '-t', 'rz', '#{pane_tty}').trim();
    const term = createMacTerminals({ tmuxArgs: ['-L', sock, '-f', '/dev/null'], tmuxPath: tmuxBin!, apps: false });
    const h = harness({ prompts: ['테스트 "$(id)" 돌려줘'] }, term);
    h.hook('claude', 'UserPromptSubmit', {}, { terminal: { tty: paneTty } });
    await h.eng.send({ sessionKey: 'claude:S1', prompt: 0 });
    await waitUntil(() => /테스트 "\$\(id\)" 돌려줘/.test(tm('capture-pane', '-p', '-t', 'rz')), 5000);
    assert.match(tm('capture-pane', '-p', '-t', 'rz'), /테스트 "\$\(id\)" 돌려줘/);
    await h.eng.focus({ sessionKey: 'claude:S1' });
    await h.eng.interrupt({ sessionKey: 'claude:S1' }); // Escape reaches `cat` harmlessly
  } finally {
    try {
      tm('kill-server');
    } catch {
      /* gone */
    }
  }
});

// ------------------------------------------------------------------ late input (CTO review)

/** A deferred value for steering a fake terminal step by step. */
function gate(): { promise: Promise<void>; open(): void } {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

/** Real createMacTerminals over a FAKE AppleScript runner (iTerm2 only). `locateGate` holds the locate step open. */
function slowItermTerminals(o: { locateGate?: Promise<void>; delayMs?: number }) {
  const ops: string[] = [];
  const term = createMacTerminals({
    tmuxPath: null,
    appRunning: async () => true,
    runAppleScript: async (_src, _t, args) => {
      ops.push(args[0]!);
      if (args[0] === 'locate') {
        if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs)); // ignores the signal on purpose: the worst case
        if (o.locateGate) await o.locateGate;
      }
      return 'ok';
    },
  });
  return { term, ops };
}

describe('late input is abandoned, serialized and re-checked', () => {
  test('a slow locate that outlives the deadline types nothing', async () => {
    const { term, ops } = slowItermTerminals({ delayMs: 200 });
    const h = harness({ terminalBudgetMs: 50 }, term);
    h.hook('claude', 'UserPromptSubmit', { prompt: 'x' });
    await assert.rejects(h.eng.send({ sessionKey: 'claude:S1', prompt: 0 }), /취소/);
    assert.deepEqual(ops, ['locate'], 'no text op ran');
  });

  test('the action signal from the core aborts the same way (before the engine budget)', async () => {
    const { term, ops } = slowItermTerminals({ delayMs: 100 });
    const h = harness({}, term);
    h.hook('claude', 'UserPromptSubmit', { prompt: 'x' });
    const ac = new AbortController();
    const p = h.eng.send({ sessionKey: 'claude:S1', prompt: 0 }, ac.signal);
    setTimeout(() => ac.abort(), 20);
    await assert.rejects(p, /취소/);
    assert.deepEqual(ops, ['locate']);
    // the lock was released: the next request goes through
    await h.eng.send({ sessionKey: 'claude:S1', prompt: 0 });
    assert.deepEqual(ops, ['locate', 'locate', 'text']);
  });

  test('the agent dying between locate and typing: nothing is typed', async () => {
    const g = gate();
    const { term, ops } = slowItermTerminals({ locateGate: g.promise });
    const h = harness({}, term);
    h.hook('claude', 'UserPromptSubmit', { prompt: 'x' });
    const settled = assert.rejects(h.eng.send({ sessionKey: 'claude:S1', prompt: 0 }), /작업 창이 끝났습니다/);
    await waitUntil(() => ops.includes('locate'), 2000);
    h.alive.delete(4242); // it exited while osascript was still looking for the window
    g.open();
    await settled;
    assert.deepEqual(ops, ['locate']);
  });

  test('a second send/interrupt/photo for the same session is refused at once while one is writing', async () => {
    const g = gate();
    const calls: string[] = [];
    const terms: TerminalControl = {
      locate: async () => null,
      focus: async () => undefined,
      sendText: async (_t, text) => {
        calls.push('text:' + text);
        await g.promise;
      },
      sendKey: async (_t, k) => void calls.push('key:' + k),
    };
    const h = harness({}, terms);
    (h.eng as any).deps.copyImage = async () => undefined;
    h.hook('claude', 'UserPromptSubmit', { prompt: 'x' });
    const first = h.eng.send({ sessionKey: 'claude:S1', prompt: 0 });
    await waitUntil(() => calls.length === 1, 2000);
    await assert.rejects(h.eng.send({ sessionKey: 'claude:S1', prompt: 1 }), /이전 요청을 처리하는 중입니다/);
    await assert.rejects(h.eng.interrupt({ sessionKey: 'claude:S1' }), /이전 요청을 처리하는 중입니다/);
    assert.throws(() => h.eng.photoTarget('claude:S1'), (e: unknown) => (e as { reason?: string }).reason === 'busy');
    await assert.rejects(h.eng.deliverPhoto('claude:S1', '/tmp/inbox/a.jpg', 'jpeg'), (e: unknown) => (e as { reason?: string }).reason === 'busy');
    assert.deepEqual(calls, ['text:' + DEFAULT_ENGINE_CONFIG.prompts[0]!], 'nothing else reached the terminal');
    g.open();
    await first;
    await h.eng.send({ sessionKey: 'claude:S1', prompt: 1 });
    assert.equal(calls.length, 2);
  });
});

// ------------------------------------------------------------------ tabletApprove

describe('tabletApprove: whether a tablet may answer permission requests', () => {
  const OFF_MSG = 'Resurrection은 태블릿 승인을 꺼 두었습니다. 터미널에서 답하세요.';

  test('false: the card is shown but not actionable, the hook goes straight to the terminal, approve/deny are refused', () => {
    const h = harness({ tabletApprove: false });
    const { answers } = h.hook('claude', 'PermissionRequest', PERM, { wait: true });
    assert.deepEqual(answers, [null], 'no hold: the bridge is answered "no decision" at once');
    const [req] = h.requests();
    assert.ok(req, 'the card is still published');
    assert.equal(req.actionable, false);
    assert.equal(req.expiresAt, null);
    assert.equal(req.note, OFF_MSG);
    assert.equal(h.state().sessions[0]!.status, 'waiting');
    assert.equal(h.state().sessions[0]!.can.approve, false);
    assert.equal(h.state().sessions[0]!.why.approve, OFF_MSG);
    assert.equal(h.attention.get('claude:S1').level, 'urgent', 'the attention bar still shows it');
    for (const behavior of ['allow', 'deny'] as const) {
      assert.deepEqual(h.eng.decide({ requestId: req.id }, TABLET, behavior), { ok: false, reason: 'not-actionable', message: OFF_MSG });
    }
    assert.equal(h.requests().length, 1, 'still pending until the terminal answers');
    assert.equal(h.audit.length, 0);
    // a Codex request and a subagent request, even in away mode, are not held either
    h.eng.setAway({ on: true });
    const cx = h.hook('codex', 'PermissionRequest', PERM, { wait: true });
    assert.deepEqual(cx.answers, [null]);
  });

  test("'away-only': refused while away mode is off, answerable while it is on, handed back when it goes off", () => {
    const h = harness({ tabletApprove: 'away-only' });
    const first = h.hook('claude', 'PermissionRequest', PERM, { wait: true });
    assert.deepEqual(first.answers, [null], 'away off: not held');
    const [r1] = h.requests();
    assert.equal(r1!.actionable, false);
    assert.match(r1!.note, /자리 비움 모드/);
    assert.equal(h.eng.decide({ requestId: r1!.id }, TABLET, 'allow').ok, false);

    h.eng.setAway({ on: true });
    const second = h.hook('claude', 'PermissionRequest', { ...PERM, tool_name: 'Edit', tool_input: { file_path: '/w/a' } }, { wait: true });
    assert.equal(second.answers.length, 0, 'away on: held for the tablet');
    const held = h.requests().find((r) => r.tool === 'Edit')!;
    assert.equal(held.actionable, true);
    h.eng.setAway({ on: false });
    assert.deepEqual(second.answers, [null], 'away off again: the hold is released to the terminal');
    assert.equal(h.requests().find((r) => r.tool === 'Edit')!.actionable, false);

    h.eng.setAway({ on: true });
    const third = h.hook('claude', 'PermissionRequest', { ...PERM, tool_name: 'Write', tool_input: { file_path: '/w/b' } }, { wait: true });
    const id3 = h.requests().find((r) => r.tool === 'Write')!.id;
    assert.deepEqual(h.eng.decide({ requestId: id3 }, TABLET, 'allow'), { ok: true });
    assert.equal(third.answers.length, 1);
    assert.equal(h.audit.length, 1);
  });

  test('true keeps the approval flow; engineConfig parses the setting (missing or odd values mean off)', () => {
    const h = harness({ tabletApprove: true });
    assert.equal(h.hook('claude', 'PermissionRequest', PERM, { wait: true }).answers.length, 0, 'held for the tablet');
    assert.equal(DEFAULT_ENGINE_CONFIG.tabletApprove, false);
    assert.equal(engineConfig({ claudeBin: false }).tabletApprove, false);
    assert.equal(engineConfig({ claudeBin: false, tabletApprove: false }).tabletApprove, false);
    assert.equal(engineConfig({ claudeBin: false, tabletApprove: 'away-only' }).tabletApprove, 'away-only');
    assert.equal(engineConfig({ claudeBin: false, tabletApprove: 'nonsense' as never }).tabletApprove, false);
    assert.equal(engineConfig({ claudeBin: false, tabletApprove: 'true' as never }).tabletApprove, false);
    assert.equal(engineConfig({ claudeBin: false, tabletApprove: 1 as never }).tabletApprove, false);
    assert.equal(engineConfig({ claudeBin: false, tabletApprove: true }).tabletApprove, true);
  });

  test('default (setting left out): the tablet only watches, exactly as with false', () => {
    const h = harness({ tabletApprove: engineConfig({ claudeBin: false }).tabletApprove });
    const { answers } = h.hook('claude', 'PermissionRequest', PERM, { wait: true });
    assert.deepEqual(answers, [null], 'not held: the terminal answers');
    const [req] = h.requests();
    assert.ok(req, 'the card is still shown');
    assert.equal(req.actionable, false);
    assert.equal(req.note, OFF_MSG);
    assert.deepEqual(h.eng.decide({ requestId: req.id }, TABLET, 'allow'), { ok: false, reason: 'not-actionable', message: OFF_MSG });
    assert.equal(h.audit.length, 0);
  });
});
