/* `npm run hooks`: help, partial-install explanation and the old-bridge migration hint (temp files only). */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { bridgeGeneration, firstWord, installedBridgePaths } from '../src/host/hooks.js';
import { tempDir } from './helpers.js';

const CLI = fileURLToPath(new URL('../src/host/hooks.js', import.meta.url));
const REPO_BRIDGE = fileURLToPath(new URL('../../bridge/resurrection-hook', import.meta.url));

function runCli(args: string[], env: Record<string, string> = {}): { code: number; out: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, HOME: '/nonexistent-home-for-test', ...env } });
  return { code: r.status ?? -1, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

test('firstWord reads plain and single-quoted bridge paths', () => {
  assert.equal(firstWord('/opt/rz/bridge/resurrection-hook claude Stop'), '/opt/rz/bridge/resurrection-hook');
  assert.equal(firstWord("'/Users/a b/rz/resurrection-hook' claude Stop"), '/Users/a b/rz/resurrection-hook');
  assert.equal(firstWord("'/Users/it'\\''s/resurrection-hook' codex Stop"), "/Users/it's/resurrection-hook");
  assert.equal(firstWord("'unterminated"), null);
});

test('the repository bridge is the new generation', () => {
  assert.equal(bridgeGeneration(REPO_BRIDGE), 'new');
  assert.equal(bridgeGeneration('/nonexistent/resurrection-hook'), 'missing');
});

test('--help prints usage with examples and exits 0', () => {
  for (const args of [['--help'], ['status', '-h']]) {
    const r = runCli(args);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /사용법/);
    assert.match(r.out, /예:/);
  }
});

describe('status with an old bridge copy', () => {
  let dir: string;
  let settings: string;
  let oldBridge: string;
  before(() => {
    dir = tempDir('rz-hooks-cli-');
    oldBridge = join(dir, 'old', 'resurrection-hook');
    mkdirSync(join(dir, 'old'));
    writeFileSync(oldBridge, '#!/bin/sh\n# old bridge: sends X-Resurrection-Local\n', { mode: 0o755 });
    settings = join(dir, 'settings.json');
    writeFileSync(
      settings,
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: `${oldBridge} claude Stop`, async: true }] }],
          PermissionRequest: [{ hooks: [{ type: 'command', command: `${oldBridge} claude PermissionRequest`, timeout: 600 }] }],
        },
      }),
    );
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test('installedBridgePaths finds the path our commands run', () => {
    const doc = { hooks: { Stop: [{ hooks: [{ type: 'command', command: `${oldBridge} claude Stop` }, { type: 'command', command: '/x/other-tool' }] }] } };
    assert.deepEqual(installedBridgePaths(doc), [oldBridge]);
  });

  test('explains the partial install and points to the migration', () => {
    const plain = runCli(['status', '--agent', 'claude', '--claude-settings', settings, '--bridge', REPO_BRIDGE]);
    assert.match(plain.out, /옛 버전의 연결 스크립트가 남아/);
    assert.ok(!plain.out.includes(oldBridge), 'no paths without --verbose');
    const r = runCli(['status', '--agent', 'claude', '--claude-settings', settings, '--bridge', REPO_BRIDGE, '--verbose']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /일부만 연결되어 있습니다/);
    assert.match(r.out, /뜻: /);
    assert.match(r.out, /다음: npm run hooks -- install --agent claude/);
    assert.ok(r.out.includes(`옛 브리지: ${oldBridge}`), r.out);
    assert.match(r.out, /install --agent claude --apply/);
    assert.match(r.out, /맥의 Resurrection도 같은 버전으로 다시 시작/);
  });
});
