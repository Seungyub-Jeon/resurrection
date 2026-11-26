/*
 * Hook installer logic (pure): what to add to / remove from each agent's hook
 * configuration. File I/O, backups and atomic writes live in src/host/hooks.ts.
 *
 * Rules:
 *  - Every existing hook and setting is preserved; ours is appended alongside.
 *  - "Ours" = a command hook whose command runs a file named `resurrection-hook`.
 *  - Idempotent: a second install changes nothing; a moved bridge path is
 *    updated in place (same position, so Codex trust keys of others stay put).
 *  - Unexpected shapes are refused, never "repaired".
 *
 * Registration shapes:
 *  - Claude Code  ~/.claude/settings.json
 *      hooks.<Event>[] = {hooks:[{type:'command', command, async:true}]}
 *      PermissionRequest: {type:'command', command, timeout:600} (synchronous)
 *  - Codex        ~/.codex/hooks.json
 *      {hooks:{<Event>:[{hooks:[{type:'command', command, async:true}]}]}}
 *      PermissionRequest synchronous with timeout 150; SessionEnd / Interrupt
 *      synchronous with timeout 3 (Codex runs SessionEnd synchronously anyway).
 *      New hooks must be trusted in Codex's /hooks before they run.
 *  - Antigravity  ~/.gemini/config/hooks.json   (named groups)
 *      {"resurrection": {enabled:true, SessionStart:[{type,command,timeout}], …,
 *                        PostToolUse:[{matcher:'*', hooks:[{type,command,timeout}]}]}}
 *      No PreToolUse: its output must carry a decision, and agy is display-only.
 */

export type InstallAgent = 'claude' | 'codex' | 'agy';
export const INSTALL_AGENTS: InstallAgent[] = ['claude', 'codex', 'agy'];

export const CLAUDE_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PermissionRequest',
  'PermissionDenied',
  'PostToolUse',
  'PostToolUseFailure',
  'Notification',
  'SubagentStart',
  'SubagentStop',
  'Stop',
  'StopFailure',
  'PreCompact',
  'SessionEnd',
] as const;

export const CODEX_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'SubagentStart',
  'SubagentStop',
  'PreCompact',
  'Stop',
  'Interrupt',
  'SessionEnd',
] as const;

export const AGY_FLAT_EVENTS = ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop'] as const;
export const AGY_MATCHER_EVENTS = ['PostToolUse'] as const;
export const AGY_GROUP = 'resurrection';

export const CLAUDE_PERMISSION_TIMEOUT = 600;
export const CODEX_PERMISSION_TIMEOUT = 150;

export interface Change {
  event: string;
  kind: 'add' | 'update' | 'keep' | 'remove';
  command: string;
  /** Other (non-Resurrection) hook entries for this event, all preserved. */
  others: number;
  /** Handler options in words, e.g. '비동기' or '응답 대기 600초'. */
  opts?: string;
}

export function optsText(h: Record<string, unknown>): string {
  if (h.async === true) return '비동기';
  if (typeof h.timeout === 'number') return `제한 ${h.timeout}초`;
  return '';
}

export interface Plan {
  next: Record<string, unknown>;
  changes: Change[];
  changed: boolean;
}

export class ConfigShapeError extends Error {}

const OURS_RE = /(^|[\/\s'"])resurrection-hook['"]?(\s|$)/;

export function isOurs(h: unknown): boolean {
  if (!h || typeof h !== 'object') return false;
  const c = (h as Record<string, unknown>).command;
  return typeof c === 'string' && OURS_RE.test(c);
}

/** Quote a path for the hook's shell only when needed. */
export function shellQuote(s: string): string {
  if (/^[A-Za-z0-9_\/.,:@%+=-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

export function bridgeCommand(bridge: string, agent: InstallAgent, event: string): string {
  return `${shellQuote(bridge)} ${agent} ${event}`;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function claudeHandler(bridge: string, event: string): Record<string, unknown> {
  const command = bridgeCommand(bridge, 'claude', event);
  return event === 'PermissionRequest' ? { type: 'command', command, timeout: CLAUDE_PERMISSION_TIMEOUT } : { type: 'command', command, async: true };
}

export function codexHandler(bridge: string, event: string): Record<string, unknown> {
  const command = bridgeCommand(bridge, 'codex', event);
  if (event === 'PermissionRequest') return { type: 'command', command, timeout: CODEX_PERMISSION_TIMEOUT };
  if (event === 'SessionEnd' || event === 'Interrupt') return { type: 'command', command, timeout: 3 };
  return { type: 'command', command, async: true };
}

export function agyHandler(bridge: string, event: string): Record<string, unknown> {
  return { type: 'command', command: bridgeCommand(bridge, 'agy', event), timeout: 5 };
}

/** The `{hooks: {Event: [group…]}}` layout shared by Claude Code and Codex. */
function planGroups(doc: unknown, events: readonly string[], handler: (event: string) => Record<string, unknown>, remove: boolean, label: string): Plan {
  if (doc !== undefined && !isObj(doc)) throw new ConfigShapeError(`${label}: 최상위 값이 객체가 아닙니다.`);
  const next: Record<string, unknown> = structuredClone((doc as Record<string, unknown>) ?? {});
  if (next.hooks !== undefined && !isObj(next.hooks)) throw new ConfigShapeError(`${label}: "hooks"가 객체가 아닙니다.`);
  const hooks: Record<string, unknown> = (next.hooks as Record<string, unknown>) ?? {};
  // Validate every event list we might touch before changing anything.
  for (const [ev, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) {
      if (events.includes(ev)) throw new ConfigShapeError(`${label}: hooks.${ev}가 배열이 아닙니다.`);
      continue;
    }
    for (const g of list) {
      if (!isObj(g)) throw new ConfigShapeError(`${label}: hooks.${ev}에 객체가 아닌 항목이 있습니다.`);
      if (g.hooks !== undefined && !Array.isArray(g.hooks)) throw new ConfigShapeError(`${label}: hooks.${ev}[].hooks가 배열이 아닙니다.`);
    }
  }
  const changes: Change[] = [];
  const targetEvents = remove ? Object.keys(hooks).filter((ev) => Array.isArray(hooks[ev])) : events;
  for (const ev of targetEvents) {
    const list = (Array.isArray(hooks[ev]) ? hooks[ev] : []) as Array<Record<string, unknown>>;
    let others = 0;
    const ourRefs: Array<{ group: Record<string, unknown>; index: number }> = [];
    for (const g of list) {
      const hs = (g.hooks as unknown[] | undefined) ?? [];
      hs.forEach((h, index) => {
        if (isOurs(h)) ourRefs.push({ group: g, index });
        else others++;
      });
    }
    if (remove) {
      if (!ourRefs.length) continue;
      for (const g of list) g.hooks = ((g.hooks as unknown[] | undefined) ?? []).filter((h) => !isOurs(h));
      const kept = list.filter((g) => ((g.hooks as unknown[] | undefined) ?? []).length > 0 || g.hooks === undefined);
      for (const r of ourRefs) changes.push({ event: ev, kind: 'remove', command: String((r.group.hooks as any[])?.[r.index]?.command ?? ''), others });
      if (kept.length) hooks[ev] = kept;
      else delete hooks[ev];
      continue;
    }
    const want = handler(ev);
    if (ourRefs.length) {
      const first = ourRefs[0]!;
      const cur = (first.group.hooks as unknown[])[first.index];
      // Drop duplicates of ours beyond the first.
      if (ourRefs.length > 1) {
        for (const r of ourRefs.slice(1)) (r.group.hooks as unknown[])[r.index] = null;
        for (const g of list) g.hooks = ((g.hooks as unknown[]) ?? []).filter((h) => h !== null);
        hooks[ev] = list.filter((g) => ((g.hooks as unknown[]) ?? []).length > 0);
      }
      if (sameJson(cur, want) && ourRefs.length === 1) {
        changes.push({ event: ev, kind: 'keep', command: String(want.command), others, opts: optsText(want) });
      } else {
        (first.group.hooks as unknown[])[first.index] = want;
        changes.push({ event: ev, kind: 'update', command: String(want.command), others, opts: optsText(want) });
      }
      continue;
    }
    list.push({ hooks: [want] });
    hooks[ev] = list;
    changes.push({ event: ev, kind: 'add', command: String(want.command), others, opts: optsText(want) });
  }
  if (Object.keys(hooks).length || next.hooks !== undefined) next.hooks = hooks;
  const changed = changes.some((c) => c.kind !== 'keep');
  return { next, changes, changed };
}

export function planClaude(doc: unknown, bridge: string, remove = false): Plan {
  return planGroups(doc, CLAUDE_EVENTS, (ev) => claudeHandler(bridge, ev), remove, 'Claude settings.json');
}

export function planCodex(doc: unknown, bridge: string, remove = false): Plan {
  return planGroups(doc, CODEX_EVENTS, (ev) => codexHandler(bridge, ev), remove, 'Codex hooks.json');
}

export function agyGroup(bridge: string): Record<string, unknown> {
  const g: Record<string, unknown> = { enabled: true };
  for (const ev of AGY_FLAT_EVENTS) g[ev] = [agyHandler(bridge, ev)];
  for (const ev of AGY_MATCHER_EVENTS) g[ev] = [{ matcher: '*', hooks: [agyHandler(bridge, ev)] }];
  return g;
}

export function planAgy(doc: unknown, bridge: string, remove = false): Plan {
  if (doc !== undefined && !isObj(doc)) throw new ConfigShapeError('Antigravity hooks.json: 최상위 값이 객체가 아닙니다.');
  const next: Record<string, unknown> = structuredClone((doc as Record<string, unknown>) ?? {});
  const others = Object.keys(next).filter((k) => k !== AGY_GROUP).length;
  const cur = next[AGY_GROUP];
  if (cur !== undefined && !isObj(cur)) throw new ConfigShapeError(`Antigravity hooks.json: "${AGY_GROUP}" 항목이 객체가 아닙니다.`);
  if (cur !== undefined && !JSON.stringify(cur).includes('resurrection-hook')) {
    throw new ConfigShapeError(`Antigravity hooks.json: "${AGY_GROUP}"라는 다른 훅 그룹이 이미 있습니다. 건드리지 않습니다.`);
  }
  const changes: Change[] = [];
  if (remove) {
    if (cur !== undefined) {
      delete next[AGY_GROUP];
      changes.push({ event: AGY_GROUP, kind: 'remove', command: '(그룹 전체)', others });
    }
    return { next, changes, changed: changes.length > 0 };
  }
  const want = agyGroup(bridge);
  const events = [...AGY_FLAT_EVENTS, ...AGY_MATCHER_EVENTS];
  const kind: Change['kind'] = cur === undefined ? 'add' : sameJson(cur, want) ? 'keep' : 'update';
  for (const ev of events) changes.push({ event: ev, kind, command: bridgeCommand(bridge, 'agy', ev), others, opts: '제한 5초' });
  next[AGY_GROUP] = want;
  return { next, changes, changed: kind !== 'keep' };
}

export function plan(agent: InstallAgent, doc: unknown, bridge: string, remove = false): Plan {
  return agent === 'claude' ? planClaude(doc, bridge, remove) : agent === 'codex' ? planCodex(doc, bridge, remove) : planAgy(doc, bridge, remove);
}

/** Lines the user adds to their own Claude Code status-line script (we never edit it). */
export function statusLineSnippet(bridge: string): string {
  return [
    '# Resurrection: send status-line data (context %, cost, 5h/7d limits) to the tablet.',
    '# Put this after your script has read stdin into $input (e.g. input=$(cat)).',
    `printf '%s' "$input" | ${shellQuote(bridge)} claude statusline >/dev/null 2>&1 &`,
  ].join('\n');
}

/** Detect the indentation of an existing JSON file (default 2 spaces). */
export function detectIndent(text: string): string | number {
  const m = /\n([ \t]+)["}\]]/.exec(text);
  if (!m) return 2;
  return m[1]!.startsWith('\t') ? '\t' : m[1]!.length;
}
