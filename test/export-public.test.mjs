import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { isExcluded, judgeTarget, PRIVATE_FILE, privateRules, run, scanText } from '../scripts/export-public.mjs';

const hits = (text, file = 'a.md') => scanText(file, text).map((f) => f.rule);
// Forbidden words are assembled from pieces so this file does not trip the scan itself.
const INTERNAL = (n) => n + '.md';
const HANDOFF = INTERNAL('HAND' + 'OFF');

describe('scanText', () => {
  test('clean text and documentation examples pass', () => {
    assert.deepEqual(hits('open http://192.168.0.10:8787/ or 10.0.0.5, loopback 127.0.0.1, link-local 169.254.1.1'), []);
    assert.deepEqual(hits('cd /Users/you/Project and /Users/me/x and /Users/someone/.config and /Users/example/a'), []);
    assert.deepEqual(hits('Co-Authored-By: Claude <noreply@anthropic.com>'), []);
    assert.deepEqual(hits('12345+name@users.noreply.github.com and a@example.com'), []);
    assert.deepEqual(hits('npm i ws@8.21.3 and @types/node and react@18.3.1'), []);
  });

  test('home folders of real users are reported, with file, line and text', () => {
    const f = scanText('docs/x.md', 'ok\npath: /Users/' + 'realperson' + '/Project/x');
    assert.equal(f.length, 1);
    assert.equal(f[0].file, 'docs/x.md');
    assert.equal(f[0].line, 2);
    assert.match(f[0].text, /realperson/);
  });

  // Made-up personal words: the real ones live in the private file, which the public copy does not have.
  const FAKE = privateRules({
    rules: [
      { name: 'private LAN address', pattern: '\\b10\\.77\\.\\d{1,3}\\.\\d{1,3}\\b' },
      { name: 'personal name', pattern: 'zorbo-user|Zorbo Quux', flags: 'gi', allowWithin: 'github-url' },
    ],
  });
  const fakeHits = (text) => scanText('a.md', text, FAKE).map((f) => f.rule);

  test('rules from the private file are applied on top of the general ones', () => {
    assert.deepEqual(fakeHits('http://10.77.1.41:8787'), ['private LAN address']);
    assert.deepEqual(fakeHits('by Zorbo' + ' Quux'), ['personal name']);
    assert.deepEqual(fakeHits('/Users/' + 'realperson/x'), ['home folder of a real user']);
    assert.deepEqual(hits('http://10.77.1.41:8787 by Zorbo' + ' Quux'), [], 'without the private file only the general rules run');
  });

  test('a GitHub account name is allowed inside a github.com address and nowhere else', () => {
    assert.deepEqual(fakeHits('git clone https://github.com/Zorbo-User/tool.git'), []);
    assert.deepEqual(fakeHits('[![t](https://github.com/zorbo-user/tool/actions/badge.svg)](https://github.com/zorbo-user/tool/actions)'), []);
    assert.deepEqual(fakeHits('owner: zorbo-user'), ['personal name']);
    assert.deepEqual(fakeHits('see https://github.com/zorbo-user/tool and also zorbo-user'), ['personal name']);
    assert.deepEqual(fakeHits('https://example.org/zorbo-user'), ['personal name'], 'only github.com addresses clear it');
    assert.deepEqual(fakeHits('(https://github.com/zorbo-user/tool) said Zorbo' + ' Quux'), ['personal name']);
  });

  test('other email addresses are reported', () => {
    assert.deepEqual(hits('write to ' + 'someone' + '@' + 'gmail.com'), ['email address']);
    assert.deepEqual(hits('write to a@b.dev'), ['email address']);
  });

  test('links to and mentions of the internal documents are reported', () => {
    assert.deepEqual(hits(`[handoff](docs/${HANDOFF})`), ['link or mention of an internal document']);
    assert.deepEqual(hits('see ' + INTERNAL('OPEN-' + 'QUESTIONS')), ['link or mention of an internal document']);
    assert.deepEqual(hits('see ' + INTERNAL('REMOTE-' + 'ACCESS')), ['link or mention of an internal document']);
    assert.deepEqual(hits('see docs/DESIGN.md'), []);
  });

  test('the script and its test are not scanned', () => {
    assert.deepEqual(scanText('scripts/export-public.mjs', 'zorbo-user', FAKE), []);
  });
});

test('isExcluded', () => {
  assert.equal(isExcluded(PRIVATE_FILE), true);
  assert.equal(isExcluded('docs/' + HANDOFF), true);
  assert.equal(isExcluded('.claude/settings.json'), true);
  assert.equal(isExcluded('docs/DESIGN.md'), false);
  assert.equal(isExcluded('src/.claude-notes.ts'), false);
});

describe('judgeTarget', () => {
  const tracked = ['src', 'docs', 'package.json'];
  test('empty folder', () => assert.equal(judgeTarget([], tracked).ok, true));
  test('only .DS_Store counts as empty', () => assert.equal(judgeTarget(['.DS_Store'], tracked).ok, true));
  test('earlier export with a .git is refilled', () => {
    const v = judgeTarget(['.git', 'src', 'docs', 'node_modules', 'dist'], tracked);
    assert.deepEqual([v.ok, v.refill], [true, true]);
  });
  test('no .git is refused', () => assert.equal(judgeTarget(['src'], tracked).ok, false));
  test('unknown entries are refused and named', () => {
    const v = judgeTarget(['.git', 'src', 'holiday-photos'], tracked);
    assert.equal(v.ok, false);
    assert.match(v.reason, /holiday-photos/);
  });
});

describe('run in a throwaway repository', () => {
  function makeRepo(files) {
    const root = mkdtempSync(join(tmpdir(), 'rz-export-src-'));
    const git = (...a) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
    git('init', '-q');
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), c);
    }
    writeFileSync(join(root, 'untracked.txt'), 'x');
    git('add', '-A', '--', ...Object.keys(files));
    return root;
  }
  const capture = () => {
    const o = [];
    const e = [];
    return { o, e, io: { out: (s) => o.push(s), err: (s) => e.push(s) } };
  };
  const freshTarget = () => join(mkdtempSync(join(tmpdir(), 'rz-export-dst-')), 'pub');

  test('copies tracked files minus the excluded ones, refills over an earlier export and keeps .git', () => {
    const root = makeRepo({ 'README.md': 'hi', 'src/a.ts': 'a', ['docs/' + HANDOFF]: 'private', 'docs/DESIGN.md': 'd' });
    const dst = freshTarget();
    try {
      const c = capture();
      assert.equal(run([dst], { root, ...c.io }), 0, c.e.join('\n'));
      assert.equal(readFileSync(join(dst, 'src/a.ts'), 'utf8'), 'a');
      assert.equal(existsSync(join(dst, 'docs/' + HANDOFF)), false);
      assert.equal(existsSync(join(dst, 'untracked.txt')), false);
      assert.match(c.o.join('\n'), /git config user\.email/);

      mkdirSync(join(dst, '.git'));
      writeFileSync(join(dst, 'stale.txt'), 'x');
      assert.equal(run([dst], { root, ...capture().io }), 1, 'stale.txt is not a tracked name: refused');
      rmSync(join(dst, 'stale.txt'));
      writeFileSync(join(dst, 'README.md'), 'old');
      assert.equal(run([dst], { root, ...capture().io }), 0);
      assert.equal(readFileSync(join(dst, 'README.md'), 'utf8'), 'hi');
      assert.equal(existsSync(join(dst, '.git')), true, '.git survives');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(dirname(dst), { recursive: true, force: true });
    }
  });

  test('a leak writes nothing and prints file:line: text', () => {
    const root = makeRepo({ 'README.md': 'fine\nsee /Users/' + 'realperson' + '/x' });
    const dst = freshTarget();
    try {
      const c = capture();
      assert.equal(run([dst], { root, ...c.io }), 1);
      assert.equal(existsSync(dst), false);
      assert.match(c.e.join('\n'), /README\.md:2: \[home folder of a real user\]/);
      assert.equal(run(['--check'], { root, ...capture().io }), 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(dirname(dst), { recursive: true, force: true });
    }
  });

  test('the private file is read when present, never exported, and the check also passes without it', () => {
    const rules = { rules: [{ name: 'personal name', pattern: 'zorbo-user', flags: 'gi', allowWithin: 'github-url' }] };
    const root = makeRepo({ 'README.md': 'clone https://github.com/zorbo-user/t.git', 'docs/a.md': 'by zorbo-user', [PRIVATE_FILE]: JSON.stringify(rules) });
    const dst = freshTarget();
    try {
      const c = capture();
      assert.equal(run(['--check'], { root, ...c.io }), 1);
      assert.match(c.e.join('\n'), /docs\/a\.md:1: \[personal name\]/);
      assert.doesNotMatch(c.e.join('\n'), /README\.md/);
      writeFileSync(join(root, 'docs/a.md'), 'fine');
      assert.equal(run([dst], { root, ...capture().io }), 0);
      assert.equal(existsSync(join(dst, PRIVATE_FILE)), false, 'personal words are not exported');
      assert.equal(existsSync(join(dst, 'README.md')), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(dirname(dst), { recursive: true, force: true });
    }
  });

  test('outside a git work tree: one plain line, non-zero exit, no stack', () => {
    const root = mkdtempSync(join(tmpdir(), 'rz-export-nogit-'));
    try {
      writeFileSync(join(root, 'README.md'), 'fine');
      const c = capture();
      assert.equal(run(['--check'], { root, ...c.io }), 1);
      assert.deepEqual(c.e, ['git 저장소 안에서 실행하세요(내보낸 폴더라면 git init, git add -A 뒤에).']);
      assert.deepEqual(c.o, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a non-empty folder without .git is refused; arguments are validated', () => {
    const root = makeRepo({ 'README.md': 'fine' });
    const dst = mkdtempSync(join(tmpdir(), 'rz-export-dst-'));
    try {
      writeFileSync(join(dst, 'mine.txt'), 'x');
      assert.equal(run([dst], { root, ...capture().io }), 1);
      assert.equal(existsSync(join(dst, 'README.md')), false);
      assert.equal(run([], { root, ...capture().io }), 2);
      assert.equal(run(['--force', dst], { root, ...capture().io }), 2);
      assert.equal(run(['--check'], { root, ...capture().io }), 0);
      assert.equal(run([root], { root, ...capture().io }), 1, 'never into the source itself');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
    }
  });

  test('executable bit survives', () => {
    const root = makeRepo({ 'bin/tool': '#!/bin/sh\n' });
    execFileSync('chmod', ['755', join(root, 'bin/tool')]);
    const dst = freshTarget();
    try {
      assert.equal(run([dst], { root, ...capture().io }), 0);
      assert.ok(statSync(join(dst, 'bin/tool')).mode & 0o100);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(dirname(dst), { recursive: true, force: true });
    }
  });
});
