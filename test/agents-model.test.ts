import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { applyHook, emptyTerminal, inputFields, newSession, projectLabel, projectRoot, toolSummary, type AgentKind, type Session } from '../src/host/modules/agents/model.js';
import { decideHold, decisionPayload } from '../src/host/modules/agents/policy.js';
import { normalizeStatus, parseClaudeAgents } from '../src/host/modules/agents/reconcile.js';
import { parseCodexRollout, parseStatusLine, toEpochMs } from '../src/host/modules/agents/usage.js';

const T = 1_700_000_000_000;

function run(agent: AgentKind, steps: Array<[string, Record<string, unknown>?]>, sid = 's1'): { s: Session | null; fx: ReturnType<typeof applyHook>[] } {
  let s: Session | null = null;
  const fxs: ReturnType<typeof applyHook>[] = [];
  let now = T;
  for (const [event, extra] of steps) {
    const payload: Record<string, unknown> = agent === 'agy' ? { conversationId: sid, cwd: '/w/proj', ...extra } : { session_id: sid, cwd: '/w/proj', ...extra };
    const fx = applyHook(s, { agent, event, payload, terminal: { ...emptyTerminal(), tty: '/dev/ttys001', pid: 4242 }, now: (now += 1000) });
    fxs.push(fx);
    s = fx.remove ? null : fx.session;
  }
  return { s, fx: fxs };
}

// Table from RESEARCH §3 "상태 기계" (Claude Code), plus Codex and agy equivalents.
const TABLE: Array<{ agent: AgentKind; name: string; steps: Array<[string, Record<string, unknown>?]>; status: string | null; waitingFor?: string | null }> = [
  { agent: 'claude', name: 'SessionStart → idle', steps: [['SessionStart', { source: 'startup' }]], status: 'idle' },
  { agent: 'claude', name: 'UserPromptSubmit → working', steps: [['SessionStart'], ['UserPromptSubmit', { prompt: 'hi' }]], status: 'working' },
  { agent: 'claude', name: 'PreToolUse → working', steps: [['PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } }]], status: 'working' },
  { agent: 'claude', name: 'PostToolUse → working', steps: [['PostToolUse', { tool_name: 'Bash' }]], status: 'working' },
  { agent: 'claude', name: 'PermissionRequest → waiting(permission)', steps: [['PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'rm -rf x' } }]], status: 'waiting', waitingFor: 'permission' },
  { agent: 'claude', name: 'Notification idle_prompt → waiting(input)', steps: [['Stop'], ['Notification', { notification_type: 'idle_prompt', message: 'waiting' }]], status: 'waiting', waitingFor: 'input' },
  { agent: 'claude', name: 'Notification elicitation_dialog → waiting(input)', steps: [['Notification', { notification_type: 'elicitation_dialog' }]], status: 'waiting', waitingFor: 'input' },
  { agent: 'claude', name: 'Notification permission_prompt keeps permission wait', steps: [['PermissionRequest', { tool_name: 'Bash' }], ['Notification', { notification_type: 'idle_prompt' }]], status: 'waiting', waitingFor: 'permission' },
  { agent: 'claude', name: 'Stop → done', steps: [['UserPromptSubmit'], ['Stop', { last_assistant_message: 'All done.' }]], status: 'done' },
  { agent: 'claude', name: 'Stop with background tasks → working', steps: [['UserPromptSubmit'], ['Stop', { background_tasks: [{ id: 'x' }] }]], status: 'working' },
  { agent: 'claude', name: 'Stop with running subagent → working', steps: [['SubagentStart', { agent_id: 'a1' }], ['Stop']], status: 'working' },
  { agent: 'claude', name: 'StopFailure → error', steps: [['UserPromptSubmit'], ['StopFailure', { error: 'rate_limit', last_assistant_message: 'API Error: Rate limit reached' }]], status: 'error' },
  { agent: 'claude', name: 'SessionEnd → removed', steps: [['SessionStart'], ['SessionEnd', { reason: 'other' }]], status: null },
  { agent: 'claude', name: 'subagent PreToolUse does not clear a wait', steps: [['PermissionRequest', { tool_name: 'Bash' }], ['PreToolUse', { tool_name: 'Read', agent_id: 'a1' }]], status: 'waiting', waitingFor: 'permission' },
  { agent: 'codex', name: 'SessionStart → idle', steps: [['SessionStart']], status: 'idle' },
  { agent: 'codex', name: 'UserPromptSubmit → working', steps: [['UserPromptSubmit', { prompt: 'x' }]], status: 'working' },
  { agent: 'codex', name: 'PermissionRequest → waiting(permission)', steps: [['PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'cargo test' } }]], status: 'waiting', waitingFor: 'permission' },
  { agent: 'codex', name: 'PostToolUse → working', steps: [['PermissionRequest', { tool_name: 'Bash' }], ['PostToolUse', { tool_name: 'Bash' }]], status: 'working' },
  { agent: 'codex', name: 'Interrupt → idle', steps: [['UserPromptSubmit'], ['Interrupt']], status: 'idle' },
  { agent: 'codex', name: 'Stop → done', steps: [['UserPromptSubmit'], ['Stop', { last_assistant_message: 'ok' }]], status: 'done' },
  { agent: 'codex', name: 'SessionEnd → removed', steps: [['SessionStart'], ['SessionEnd']], status: null },
  { agent: 'agy', name: 'SessionStart → idle', steps: [['SessionStart']], status: 'idle' },
  { agent: 'agy', name: 'PreInvocation → working', steps: [['PreInvocation', { invocationNum: 1 }]], status: 'working' },
  { agent: 'agy', name: 'PostToolUse → working', steps: [['PostToolUse', { toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }]], status: 'working' },
  { agent: 'agy', name: 'Stop fullyIdle → done', steps: [['PreInvocation'], ['Stop', { terminationReason: 'NO_TOOL_CALL', fullyIdle: true }]], status: 'done' },
  { agent: 'agy', name: 'Stop not idle → working', steps: [['PreInvocation'], ['Stop', { terminationReason: 'MAX_INVOCATIONS', fullyIdle: false }]], status: 'working' },
  { agent: 'agy', name: 'Stop ERROR → error', steps: [['PreInvocation'], ['Stop', { terminationReason: 'ERROR', error: 'boom' }]], status: 'error' },
  { agent: 'agy', name: 'Stop USER_CANCELED → idle', steps: [['PreInvocation'], ['Stop', { terminationReason: 'USER_CANCELED' }]], status: 'idle' },
];

describe('state machine (RESEARCH §3)', () => {
  for (const row of TABLE) {
    test(`${row.agent}: ${row.name}`, () => {
      const { s } = run(row.agent, row.steps);
      if (row.status === null) {
        assert.equal(s, null);
        return;
      }
      assert.ok(s);
      assert.equal(s.status, row.status);
      if (row.waitingFor !== undefined) assert.equal(s.waitingFor, row.waitingFor);
      assert.equal(s.project, 'proj');
      assert.equal(s.terminal.tty, '/dev/ttys001');
    });
  }

  test('claude PermissionRequest yields a permission effect with full input and subagent flag', () => {
    const input = { command: 'git push --force origin main', description: 'push' };
    const { fx } = run('claude', [['PermissionRequest', { tool_name: 'Bash', tool_input: input, agent_id: 'sub1', agent_type: 'Explore' }]]);
    assert.deepEqual(fx[0]!.permission, { tool: 'Bash', input, subagent: true, agentType: 'Explore' });
  });

  test('PostToolUse resolves pending; Stop resolves pending; unknown event ignored', () => {
    const { fx } = run('claude', [['PostToolUse', { tool_name: 'Bash' }], ['Stop'], ['TeammateIdle']]);
    assert.equal(fx[0]!.resolvePending, 'tool-ran');
    assert.equal(fx[1]!.resolvePending, 'stopped');
    assert.equal(fx[2]!.ignored, true);
  });

  test('messages are truncated and kept; payload without session id is ignored', () => {
    const long = 'x'.repeat(5000);
    const { s } = run('claude', [['Stop', { last_assistant_message: long }]]);
    assert.ok(s!.message!.length <= 280);
    const r = applyHook(null, { agent: 'claude', event: 'Stop', payload: { cwd: '/x' }, terminal: emptyTerminal(), now: T });
    assert.equal(r.ignored, true);
    assert.equal(r.session, null);
  });

  test('terminal identity is merged, never erased by blanks', () => {
    const s = newSession('claude', 's', T);
    s.terminal.tty = '/dev/ttys004';
    const r = applyHook(s, { agent: 'claude', event: 'PreToolUse', payload: { session_id: 's' }, terminal: { ...emptyTerminal(), program: 'iTerm.app' }, now: T });
    assert.equal(r.session!.terminal.tty, '/dev/ttys004');
    assert.equal(r.session!.terminal.program, 'iTerm.app');
  });

  test("a subagent's hook (agent_id, its own worktree folder) neither renames nor moves the parent's card", () => {
    const wt = '/w/proj/.claude/worktrees/agent-fake0001';
    const { s } = run('claude', [
      ['SessionStart', { source: 'startup' }],
      ['UserPromptSubmit', { prompt: '고쳐 줘' }],
      ['SubagentStart', { agent_id: 'a1', agent_type: 'general-purpose' }],
      ['PreToolUse', { agent_id: 'a1', cwd: wt, tool_name: 'Bash', tool_input: { command: 'npm test' } }],
      ['PostToolUse', { agent_id: 'a1', cwd: wt, tool_name: 'Bash' }],
      ['SubagentStop', { agent_id: 'a1', cwd: wt }],
    ]);
    assert.equal(s!.project, 'proj');
    assert.equal(s!.cwd, '/w/proj');
    assert.equal(s!.prompt, '고쳐 줘', "the parent's last request stays");
  });

  test("the name is the session's own folder: a cd moves the path line, not the name; a subagent folder is only a fallback", () => {
    const { s } = run('claude', [['SessionStart'], ['PreToolUse', { cwd: '/w/proj/packages/api', tool_name: 'Bash' }]]);
    assert.equal(s!.project, 'proj', 'kept after the main session moved into a subfolder');
    assert.equal(s!.cwd, '/w/proj/packages/api', 'the full path follows the main session');
    // main session entering a worktree of its own repository
    const w = run('claude', [['SessionStart'], ['PreToolUse', { cwd: '/w/proj/.claude/worktrees/feature-x', tool_name: 'Read' }]]);
    assert.equal(w.s!.project, 'proj');
    // first seen through a subagent (the host restarted mid-turn): named after its repository, cwd unknown,
    // and the first main-session hook takes over
    const first = run('claude', [['PreToolUse', { agent_id: 'a1', cwd: '/w/other/.claude/worktrees/agent-fake0002', tool_name: 'Read' }]]);
    assert.equal(first.s!.project, 'other');
    assert.equal(first.s!.cwd, null);
    const r = applyHook(first.s, { agent: 'claude', event: 'PostToolUse', payload: { session_id: 's1', cwd: '/w/real' }, terminal: emptyTerminal(), now: T });
    assert.equal(r.session!.project, 'real');
    assert.equal(r.session!.cwd, '/w/real');
  });

  test('worked: false until the session is working or waiting', () => {
    assert.equal(run('claude', [['SessionStart']]).s!.worked, false);
    assert.equal(run('claude', [['SessionStart'], ['UserPromptSubmit', { prompt: 'x' }]]).s!.worked, true);
    assert.equal(run('claude', [['Notification', { notification_type: 'idle_prompt' }]]).s!.worked, true);
  });

  test('inputFields: complete, readable, ordered, capped', () => {
    const r = inputFields({ description: 'd', command: 'a\nb "c"', timeout: 5, nested: { x: [1] } }, 10_000);
    assert.deepEqual(r.fields, [
      { key: 'command', text: 'a\nb "c"' },
      { key: 'description', text: 'd' },
      { key: 'timeout', text: '5' },
      { key: 'nested', text: '{\n  "x": [\n    1\n  ]\n}' },
    ]);
    assert.equal(r.truncated, false);
    assert.deepEqual(inputFields('raw', 100).fields, [{ key: '', text: 'raw' }]);
    assert.deepEqual(inputFields([1], 100).fields, [{ key: '', text: '[\n  1\n]' }]);
    const big = inputFields({ command: 'x'.repeat(50), content: 'y'.repeat(50) }, 60);
    assert.equal(big.truncated, true);
    assert.equal(big.fields.map((f) => f.text).join('').length, 60);
  });

  test('helpers', () => {
    assert.equal(projectLabel('/Users/x/Project/web-shop/'), 'web-shop');
    assert.equal(projectLabel(null), '(알 수 없음)');
    assert.equal(projectLabel('/w/web-shop/.claude/worktrees/agent-0123abcd'), 'web-shop', 'a Claude Code worktree counts as its repository');
    assert.equal(projectLabel('/w/web-shop/.claude/worktrees/agent-0123abcd/src/lib'), 'web-shop');
    assert.equal(projectRoot('/w/web-shop/.claude/worktrees/x/'), '/w/web-shop');
    assert.equal(projectRoot('/w/web-shop/.claude'), '/w/web-shop/.claude');
    assert.equal(toolSummary('Bash', { command: 'npm   test\n--watch' }), 'npm test --watch');
    assert.equal(toolSummary('Edit', { file_path: '/a/b.ts' }), '/a/b.ts');
  });
});

describe('hold policy', () => {
  // These cases are about holding for a tablet that may answer, so approval is switched on explicitly.
  const base = { agent: 'claude' as AgentKind, subagent: false, tablets: 1, away: false, stopping: false, tabletApprove: true as boolean | 'away-only' | undefined };
  const cfg = { holdMs: 570_000, awayHoldMs: 90_000 };
  const cases: Array<[string, Partial<typeof base>, boolean, number, string]> = [
    ['claude main + tablet → hold 570 s', {}, true, 570_000, 'main-session'],
    ['claude main, no tablet → release', { tablets: 0 }, false, 0, 'no-tablet'],
    ['claude main, stopping → release', { stopping: true }, false, 0, 'stopping'],
    ['claude subagent → no hold', { subagent: true }, false, 0, 'terminal-first'],
    ['claude subagent + away → brief hold', { subagent: true, away: true }, true, 90_000, 'away-mode'],
    ['codex → no hold', { agent: 'codex' }, false, 0, 'terminal-first'],
    ['codex + away → brief hold', { agent: 'codex', away: true }, true, 90_000, 'away-mode'],
    ['codex + away, no tablet → release', { agent: 'codex', away: true, tablets: 0 }, false, 0, 'no-tablet'],
    ['agy + away → never', { agent: 'agy', away: true }, false, 0, 'agy-display-only'],
    ['tabletApprove missing (default) → tablet only watches', { tabletApprove: undefined }, false, 0, 'approve-off'],
    ['tabletApprove false → tablet only watches, even in away mode', { tabletApprove: false, away: true }, false, 0, 'approve-off'],
    ["tabletApprove 'away-only', away off → release", { tabletApprove: 'away-only' }, false, 0, 'approve-away-only'],
    ["tabletApprove 'away-only', away on → hold", { tabletApprove: 'away-only', away: true }, true, 570_000, 'main-session'],
  ];
  for (const [name, over, hold, limit, reason] of cases) {
    test(name, () => {
      assert.deepEqual(decideHold({ ...base, ...over }, cfg), { hold, limitMs: limit, reason });
    });
  }
});

describe('decision JSON', () => {
  test('claude and codex share the documented shape', () => {
    for (const agent of ['claude', 'codex'] as AgentKind[]) {
      assert.deepEqual(decisionPayload(agent, { behavior: 'allow' }), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
      assert.deepEqual(decisionPayload(agent, { behavior: 'deny', message: '다른 방법으로' }), {
        hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: '다른 방법으로' } },
      });
      assert.deepEqual(decisionPayload(agent, { behavior: 'deny' }), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny' } } });
    }
  });
  test('agy gets no decision; long deny messages are capped', () => {
    assert.equal(decisionPayload('agy', { behavior: 'allow' }), null);
    const p = decisionPayload('claude', { behavior: 'deny', message: 'x'.repeat(1000) }) as any;
    assert.equal(p.hookSpecificOutput.decision.message.length, 300);
  });
});

describe('claude agents --json parsing', () => {
  test('observed 2.1.330 shape (interactive + background)', () => {
    const out = JSON.stringify([
      { id: '6d7ef633', cwd: '/p/a', kind: 'background', startedAt: 1, sessionId: 'bg-1', name: 'n', state: 'blocked' },
      { pid: 94812, cwd: '/p/b', kind: 'interactive', startedAt: 2, sessionId: 'i-1', name: 'b', status: 'busy' },
      { pid: 881, cwd: '/p/c', kind: 'interactive', startedAt: 3, sessionId: 'i-2', name: 'c', status: 'waiting', waitingFor: 'Bash' },
      { pid: 882, cwd: '/p/d', kind: 'interactive', sessionId: 'i-3', status: 'idle' },
    ]);
    const list = parseClaudeAgents(out);
    assert.equal(list.length, 4);
    assert.deepEqual(
      list.map((e) => [e.sessionId, e.pid, e.status, e.waitingFor]),
      [
        ['bg-1', null, 'waiting', null],
        ['i-1', 94812, 'working', null],
        ['i-2', 881, 'waiting', 'Bash'],
        ['i-3', 882, 'idle', null],
      ],
    );
  });
  test('tolerates wrappers, junk entries, and unknown statuses; throws on non-JSON', () => {
    assert.equal(parseClaudeAgents('{"agents":[{"session_id":"x","pid":"12","status":"weird"}, 3, null, {"pid":1}]}').length, 1);
    assert.equal(parseClaudeAgents('{"agents":[{"session_id":"x","pid":"12","status":"weird"}]}')[0]!.status, 'unknown');
    assert.deepEqual(parseClaudeAgents(''), []);
    assert.deepEqual(parseClaudeAgents('{"something":"else"}'), []);
    assert.throws(() => parseClaudeAgents('Usage: claude agents'));
    assert.equal(normalizeStatus('BUSY'), 'working');
  });
});

describe('usage parsing', () => {
  test('status line (documented fields; resets_at in epoch seconds)', () => {
    const d = parseStatusLine({
      session_id: 'abc',
      context_window: { used_percentage: 41.6 },
      cost: { total_cost_usd: 1.234 },
      rate_limits: { five_hour: { used_percentage: 23, resets_at: 1795300000 }, seven_day: { used_percentage: 81.2, resets_at: 1795800000 } },
    });
    assert.deepEqual(d, {
      sessionId: 'abc',
      contextPct: 42,
      costUsd: 1.234,
      limits: [
        { key: '5h', label: '5시간', pct: 23, resetsAt: 1795300000_000 },
        { key: '7d', label: '7일', pct: 81, resetsAt: 1795800000_000 },
      ],
    });
    assert.deepEqual(parseStatusLine({ context_window: { used_percentage: null } }), { sessionId: null, contextPct: null, costUsd: null, limits: [] });
    assert.deepEqual(parseStatusLine('garbage').limits, []);
    assert.equal(toEpochMs('2026-01-01T00:00:00Z'), Date.parse('2026-01-01T00:00:00Z'));
  });

  test('codex rollout token_count (observed local shape), cut first line, junk', () => {
    const ev = {
      timestamp: '2026-11-21T10:00:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { total_tokens: 900000 }, last_token_usage: { total_tokens: 64600 }, model_context_window: 258400 },
        rate_limits: { primary: { used_percent: 100.0, window_minutes: 10080, resets_at: 1794990672 }, secondary: { used_percent: 12.5, window_minutes: 300, resets_at: 1794000000 } },
      },
    };
    const text = '{"cut": tr' + '\n' + JSON.stringify({ type: 'response_item', payload: { type: 'message' } }) + '\n' + JSON.stringify(ev) + '\n{not json token_count\n';
    const u = parseCodexRollout(text, 0)!;
    assert.equal(u.contextPct, 25);
    assert.deepEqual(u.limits, [
      { key: '7d', label: '7일', pct: 100, resetsAt: 1794990672_000 },
      { key: '5h', label: '5시간', pct: 13, resetsAt: 1794000000_000 },
    ]);
    assert.equal(u.updatedAt, Date.parse('2026-11-21T10:00:00.000Z'));
    assert.equal(parseCodexRollout('nothing here\n', 0), null);
  });
});
