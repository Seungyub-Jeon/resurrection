/*
 * Installer tests against TEMP COPIES of realistic config files. The CLI is run
 * as a child process with every target path overridden; the real home is never touched.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { CLAUDE_EVENTS, CODEX_EVENTS, planAgy, planClaude, planCodex, ConfigShapeError, statusLineSnippet } from '../src/host/modules/agents/install.js';
import { tempDir } from './helpers.js';

const CLI = fileURLToPath(new URL('../src/host/hooks.js', import.meta.url));
const BRIDGE = '/opt/rz/bridge/resurrection-hook';

// Shaped like a real ~/.claude/settings.json with another tool's hooks on most events and a custom status line.
const CC = '/Users/someone/.config/iterm2/cc-status';
const claudeFixture = () => ({
  hooks: {
    Notification: [{ hooks: [{ type: 'command', command: CC }] }],
    PermissionRequest: [{ hooks: [{ type: 'command', command: CC }] }],
    PostToolUse: [{ hooks: [{ type: 'command', command: CC }] }],
    PreToolUse: [
      { hooks: [{ type: 'command', command: CC }] },
      { matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/local/bin/guard.sh', timeout: 5 }] },
    ],
    SessionEnd: [{ hooks: [{ type: 'command', command: CC }] }],
    SessionStart: [{ hooks: [{ type: 'command', command: CC }] }],
    Stop: [{ hooks: [{ type: 'command', command: CC }] }],
    StopFailure: [{ hooks: [{ type: 'command', command: CC }] }],
    SubagentStop: [{ hooks: [{ type: 'command', command: CC }] }],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: CC }] }],
  },
  statusLine: { type: 'command', command: '~/.claude/statusline.sh', padding: 0 },
  language: 'korean',
  theme: 'dark',
  model: 'opus',
});

function runCli(args: string[], env: Record<string, string> = {}): { code: number; out: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, HOME: '/nonexistent-home-for-test', ...env } });
  return { code: r.status ?? -1, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

describe('installer planning (pure)', () => {
  test('claude: adds ours to every event, preserves others, idempotent, uninstall restores', () => {
    const orig = claudeFixture();
    const p = planClaude(orig, BRIDGE);
    assert.equal(p.changed, true);
    const next = p.next as any;
    for (const ev of CLAUDE_EVENTS) {
      const ours = next.hooks[ev].flatMap((g: any) => g.hooks).filter((h: any) => String(h.command).includes('resurrection-hook'));
      assert.equal(ours.length, 1, ev);
      assert.equal(ours[0].command, `${BRIDGE} claude ${ev}`);
      if (ev === 'PermissionRequest') assert.deepEqual(ours[0], { type: 'command', command: `${BRIDGE} claude PermissionRequest`, timeout: 600 });
      else assert.equal(ours[0].async, true);
    }
    // Existing entries untouched and in their original position.
    assert.deepEqual(next.hooks.PreToolUse.slice(0, 2), orig.hooks.PreToolUse);
    assert.deepEqual(next.statusLine, orig.statusLine);
    assert.equal(next.language, 'korean');
    assert.deepEqual(Object.keys(next).slice(0, 5), Object.keys(orig));
    // Second run: nothing to do.
    const again = planClaude(next, BRIDGE);
    assert.equal(again.changed, false);
    assert.ok(again.changes.every((c) => c.kind === 'keep'));
    // Uninstall: exactly the original document back.
    const un = planClaude(next, BRIDGE, true);
    assert.deepEqual(un.next, orig);
    assert.equal(un.changes.filter((c) => c.kind === 'remove').length, CLAUDE_EVENTS.length);
  });

  test('moved bridge path is updated in place; duplicates collapse', () => {
    const first = planClaude(claudeFixture(), '/old/place/resurrection-hook').next as any;
    first.hooks.Stop.push({ hooks: [{ type: 'command', command: '/old/place/resurrection-hook claude Stop', async: true }] });
    const p = planClaude(first, BRIDGE);
    const stop = p.next.hooks as any;
    const ours = stop.Stop.flatMap((g: any) => g.hooks).filter((h: any) => String(h.command).includes('resurrection-hook'));
    assert.equal(ours.length, 1);
    assert.equal(ours[0].command, `${BRIDGE} claude Stop`);
    assert.equal(stop.Stop[0].hooks[0].command, CC, 'other hook keeps its position');
    assert.ok(p.changes.some((c) => c.event === 'Stop' && c.kind === 'update'));
  });

  test('refuses unexpected shapes instead of repairing them', () => {
    assert.throws(() => planClaude([], BRIDGE), ConfigShapeError);
    assert.throws(() => planClaude({ hooks: [] }, BRIDGE), ConfigShapeError);
    assert.throws(() => planClaude({ hooks: { Stop: { command: 'x' } } }, BRIDGE), ConfigShapeError);
    assert.throws(() => planClaude({ hooks: { Stop: ['x'] } }, BRIDGE), ConfigShapeError);
    assert.throws(() => planAgy({ resurrection: { enabled: true, Stop: [{ command: '/someone/else' }] } }, BRIDGE), /다른 훅 그룹/);
  });

  test('codex: hooks.json layout, permission sync, SessionEnd sync, others async', () => {
    const p = planCodex(undefined, BRIDGE);
    const h = (p.next as any).hooks;
    assert.deepEqual(Object.keys(h), [...CODEX_EVENTS]);
    assert.deepEqual(h.PermissionRequest, [{ hooks: [{ type: 'command', command: `${BRIDGE} codex PermissionRequest`, timeout: 150 }] }]);
    assert.deepEqual(h.SessionEnd[0].hooks[0], { type: 'command', command: `${BRIDGE} codex SessionEnd`, timeout: 3 });
    assert.equal(h.Stop[0].hooks[0].async, true);
    assert.equal(planCodex(p.next, BRIDGE).changed, false);
  });

  test('agy: named group alongside other groups; uninstall removes only ours', () => {
    const orig = { 'my-linter': { enabled: true, PostToolUse: [{ matcher: 'run_command', hooks: [{ command: '~/lint.sh' }] }] } };
    const p = planAgy(orig, BRIDGE);
    const g = (p.next as any).resurrection;
    assert.equal(g.enabled, true);
    assert.deepEqual(g.Stop, [{ type: 'command', command: `${BRIDGE} agy Stop`, timeout: 5 }]);
    assert.deepEqual(g.PostToolUse, [{ matcher: '*', hooks: [{ type: 'command', command: `${BRIDGE} agy PostToolUse`, timeout: 5 }] }]);
    assert.equal(g.PreToolUse, undefined, 'no PreToolUse: agy is display-only');
    assert.deepEqual((p.next as any)['my-linter'], orig['my-linter']);
    assert.equal(planAgy(p.next, BRIDGE).changed, false);
    assert.deepEqual(planAgy(p.next, BRIDGE, true).next, orig);
  });

  test('paths with spaces are shell-quoted; status-line snippet backgrounds the call', () => {
    const p = planClaude({}, "/Users/a b/it's/resurrection-hook");
    assert.equal((p.next as any).hooks.Stop[0].hooks[0].command, `'/Users/a b/it'\\''s/resurrection-hook' claude Stop`);
    assert.match(statusLineSnippet(BRIDGE), /claude statusline >\/dev\/null 2>&1 &$/);
  });
});

describe('installer CLI on temp copies', () => {
  let dir: string;
  let claude: string;
  let codex: string;
  let agy: string;
  let broken: string;
  let env: Record<string, string>;
  before(() => {
    dir = tempDir('rz-install-');
    claude = join(dir, 'settings.json');
    codex = join(dir, 'codex-hooks.json');
    agy = join(dir, 'agy-hooks.json');
    broken = join(dir, 'broken.json');
    writeFileSync(claude, JSON.stringify(claudeFixture(), null, 2) + '\n', { mode: 0o644 });
    writeFileSync(agy, JSON.stringify({ other: { enabled: false, Stop: [{ command: 'x' }] } }, null, 4));
    writeFileSync(broken, '{ "hooks": { "Stop": [ } ');
    env = { RESURRECTION_CLAUDE_SETTINGS: claude, RESURRECTION_CODEX_HOOKS: codex, RESURRECTION_AGY_HOOKS: agy };
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test('install without --apply only previews', () => {
    const before = readFileSync(claude, 'utf8');
    const r = runCli(['install', '--bridge', BRIDGE], env);
    assert.equal(r.code, 0, r.out);
    // People words first: one line per agent, then the loud "nothing changed yet" at the very end.
    assert.match(r.out, /^Claude Code: 연결 \d+개를 추가합니다\(기존 설정은 그대로 둡니다\)\.$/m, r.out);
    assert.match(r.out.trimEnd().split('\n').slice(-3).join('\n'), /아직 아무것도 바꾸지 않았습니다\. 적용하려면:\n\s+npm run hooks -- install --apply/);
    // (The test bridge path does not exist, so a 주의 line names it; a real checkout has it.)
    const body = r.out.split('\n').filter((l) => !l.startsWith('주의:')).join('\n');
    assert.doesNotMatch(body, /\+ 추가|PermissionRequest|resurrection-hook|settings\.json/, 'events, paths and commands only with --verbose');
    assert.equal(readFileSync(claude, 'utf8'), before);
    assert.throws(() => statSync(codex));
    const v = runCli(['install', '--bridge', BRIDGE, '--verbose'], env);
    assert.match(v.out, /\+ 추가  PermissionRequest/);
    assert.match(v.out, /Resurrection 것이 아닌 기존 항목 1개는 그대로/);
    assert.match(v.out, /claude statusline/);
    assert.match(v.out, /아직 아무것도 바꾸지 않았습니다/);
    assert.equal(readFileSync(claude, 'utf8'), before);
  });

  test('install --apply writes all three, backs up existing files, keeps mode and indentation', () => {
    const r = runCli(['install', '--apply', '--bridge', BRIDGE], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^Claude Code: 연결 \d+개를 추가했습니다/m);
    assert.match(r.out, /원래 설정 백업: /);
    assert.match(r.out, /\/hooks에서 새 연결을 신뢰/);
    assert.doesNotMatch(r.out, /아직 아무것도 바꾸지 않았습니다/);
    const cj = JSON.parse(readFileSync(claude, 'utf8'));
    assert.equal(cj.hooks.Stop[0].hooks[0].command, CC);
    assert.equal(cj.hooks.Stop[1].hooks[0].command, `${BRIDGE} claude Stop`);
    assert.deepEqual(cj.statusLine, claudeFixture().statusLine);
    assert.equal(statSync(claude).mode & 0o777, 0o644);
    const backups = readdirSync(dir).filter((f) => f.startsWith('settings.json.resurrection-backup-'));
    assert.equal(backups.length, 1);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, backups[0]!), 'utf8')), claudeFixture());
    assert.equal(JSON.parse(readFileSync(codex, 'utf8')).hooks.PermissionRequest[0].hooks[0].timeout, 150);
    const aj = readFileSync(agy, 'utf8');
    assert.match(aj, /^\{\n {4}"other"/, '4-space indentation preserved');
    assert.ok(JSON.parse(aj).resurrection);
    assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.rz-tmp-')), [], 'no temp files left');
  });

  test('second install --apply is a no-op (no new backup)', () => {
    const before = readFileSync(claude, 'utf8');
    const r = runCli(['install', '--apply', '--bridge', BRIDGE], env);
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /추가했습니다|백업/);
    assert.match(r.out, /이미 연결되어 있습니다/);
    assert.doesNotMatch(r.out, /아직 아무것도 바꾸지 않았습니다/, 'nothing to apply, no footer');
    assert.equal(readFileSync(claude, 'utf8'), before);
    assert.equal(readdirSync(dir).filter((f) => f.startsWith('settings.json.resurrection-backup-')).length, 1);
  });

  test('status reports installed', () => {
    const r = runCli(['status', '--bridge', BRIDGE], env);
    assert.equal(r.code, 0, r.out);
    assert.equal((r.out.match(/: 연결되어 있습니다\(\d+개\)/g) ?? []).length, 3, r.out);
    assert.match(r.out.split('\n')[0]!, /^Claude Code: 연결되어 있습니다\(14개\)\.$/);
    assert.doesNotMatch(r.out, /\.json|resurrection-hook/, 'no paths without --verbose');
  });

  test('print shows only our entries', () => {
    const r = runCli(['print', '--agent', 'claude', '--bridge', BRIDGE], env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /"PermissionRequest"/);
    assert.doesNotMatch(r.out, /cc-status/);
  });

  test('uninstall --apply removes only ours', () => {
    const r = runCli(['uninstall', '--apply', '--bridge', BRIDGE], env);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(JSON.parse(readFileSync(claude, 'utf8')), claudeFixture());
    assert.deepEqual(JSON.parse(readFileSync(agy, 'utf8')), { other: { enabled: false, Stop: [{ command: 'x' }] } });
    assert.deepEqual(JSON.parse(readFileSync(codex, 'utf8')), { hooks: {} });
  });

  test('an unparsable file is refused and left untouched', () => {
    const before = readFileSync(broken, 'utf8');
    const r = runCli(['install', '--apply', '--agent', 'claude', '--claude-settings', broken, '--bridge', BRIDGE]);
    assert.equal(r.code, 1);
    assert.match(r.out, /Claude Code: 설정 파일을 건드리지 않았습니다/);
    assert.match(r.out, /이유: JSON으로 읽을 수 없어 건드리지 않습니다/);
    assert.equal(readFileSync(broken, 'utf8'), before);
    assert.equal(readdirSync(dir).filter((f) => f.startsWith('broken.json.')).length, 0);
  });

  test('default paths resolve under HOME (no writes without --apply)', () => {
    const r = runCli(['status', '--verbose'], { HOME: '/nonexistent-home-for-test' });
    assert.match(r.out, /\/nonexistent-home-for-test\/\.claude/);
    assert.match(r.out, /이 맥에 설치되어 있지 않은 것 같아 건너뜁니다/);
  });

  test('usage on unknown command', () => {
    const r = runCli(['frobnicate']);
    assert.equal(r.code, 2);
    assert.match(r.out, /사용법/);
  });
});

describe('installer and symlinked configs (dotfiles)', () => {
  let dir: string;
  before(() => {
    dir = tempDir('rz-install-link-');
    mkdirSync(join(dir, 'dotfiles'));
    mkdirSync(join(dir, 'home'));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test('install/uninstall --apply write through the link: link stays a link, target updated, backup next to target, mode kept', () => {
    const real = join(dir, 'dotfiles', 'settings.json');
    const link = join(dir, 'home', 'settings.json');
    writeFileSync(real, JSON.stringify(claudeFixture(), null, 2) + '\n');
    chmodSync(real, 0o640);
    symlinkSync(real, link);
    const realReal = realpathSync(real);

    const r = runCli(['install', '--apply', '--agent', 'claude', '--claude-settings', link, '--bridge', BRIDGE]);
    assert.equal(r.code, 0, r.out);
    assert.ok(r.out.includes(`(→ 실제 파일 ${realReal})`), r.out);
    assert.ok(r.out.includes(`실제 파일: ${realReal}`), r.out);
    assert.ok(lstatSync(link).isSymbolicLink(), 'link is still a symlink');
    assert.equal(readlinkSync(link), real);
    const cj = JSON.parse(readFileSync(real, 'utf8'));
    assert.equal(cj.hooks.Stop[1].hooks[0].command, `${BRIDGE} claude Stop`);
    assert.equal(statSync(real).mode & 0o777, 0o640, 'mode preserved');
    const backups = readdirSync(join(dir, 'dotfiles')).filter((f) => f.startsWith('settings.json.resurrection-backup-'));
    assert.equal(backups.length, 1, 'backup next to the real file');
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'dotfiles', backups[0]!), 'utf8')), claudeFixture());
    assert.deepEqual(readdirSync(join(dir, 'home')), ['settings.json'], 'nothing written beside the link');
    assert.deepEqual(readdirSync(join(dir, 'dotfiles')).filter((f) => f.includes('.rz-tmp-')), []);

    const u = runCli(['uninstall', '--apply', '--agent', 'claude', '--claude-settings', link, '--bridge', BRIDGE]);
    assert.equal(u.code, 0, u.out);
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.deepEqual(JSON.parse(readFileSync(real, 'utf8')), claudeFixture());
    assert.equal(statSync(real).mode & 0o777, 0o640);
  });

  test('a dangling link is refused with a clear message and left alone', () => {
    const link = join(dir, 'home', 'dangling.json');
    symlinkSync(join(dir, 'dotfiles', 'missing.json'), link);
    const r = runCli(['install', '--apply', '--agent', 'claude', '--claude-settings', link, '--bridge', BRIDGE]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /이유: 심볼릭 링크가 가리키는 파일이 없습니다/);
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.throws(() => statSync(join(dir, 'dotfiles', 'missing.json')));
    const s = runCli(['status', '--agent', 'claude', '--claude-settings', link, '--bridge', BRIDGE]);
    assert.match(s.out, /심볼릭 링크가 가리키는 파일이 없습니다/);
  });
});
