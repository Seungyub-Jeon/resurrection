#!/usr/bin/env node
/*
 * export-public: build the public copy of this repository.
 *
 *   npm run export:public -- <target folder>   copy tracked files, after the leak check
 *   npm run export:public -- --check           leak check only (CI, or a person)
 *
 * Only files tracked by git are exported (git ls-files), minus EXCLUDE.
 * The leak check runs first, over every file that would be exported; if
 * anything matches, nothing is written and the exit code is 1. The script
 * never runs git in the target: the person reads the copy, then commits.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ===================================================================== settings

/** Tracked files that stay in the private repository. A trailing /** means a whole folder. */
export const EXCLUDE = [
  'docs/HANDOFF.md',
  'docs/OPEN-QUESTIONS.md',
  'docs/REMOTE-ACCESS.md',
  '.claude/**',
  // Personal forbidden words (names, hosts, addresses of the author). Tracked here, never exported.
  'scripts/export-public.private.json',
];

/**
 * This script and its test spell out the forbidden things on purpose, so the
 * scan skips them (they are still exported).
 */
export const SCAN_SKIP = ['scripts/export-public.mjs', 'test/export-public.test.mjs'];

/**
 * Forbidden patterns that hold for anyone. A line is reported when `re` matches and the match is not
 * cleared by `allow` (a function: matched text, first group -> true when harmless) or by `allowWithin`
 * (a regex: the match lies inside a stretch of the line that it matches, e.g. a repository URL).
 *
 * Words that are particular to one person (user and host names, related project names, private
 * addresses, session ids) do not belong here: this file is part of the public copy. They live in
 * PRIVATE_FILE, which is tracked in the private repository only and read when it exists.
 */
export const FORBIDDEN = [
  {
    name: 'home folder of a real user',
    // /Users/<name>; obvious placeholders are fine.
    re: /\/Users\/([A-Za-z0-9._ㄱ-힣-]+)/g,
    allow: (_m, name) => ['you', 'u', 'me', 'x', 'a', 'it', 'user', 'username', 'yourname', 'name', 'someone', 'example', 'foo', 'test', '한글'].includes(name),
  },
  {
    name: 'email address',
    re: /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g,
    // Allowed: the commit trailer, GitHub private addresses, and reserved example domains.
    allow: (m, domain) => m === 'noreply@anthropic.com' || domain === 'users.noreply.github.com' || /^(?:[a-z0-9-]+\.)*example\.(?:com|org|net)$/i.test(domain),
  },
  // The documents in EXCLUDE do not exist in the public copy, so nothing may point to them.
  { name: 'link or mention of an internal document', re: /\b(?:HANDOFF|OPEN-QUESTIONS|REMOTE-ACCESS)\.md\b/g },
];

/**
 * A GitHub account name is public information inside the address of a repository, nowhere else:
 * a rule of the private file may set `"allowWithin"` to this to clear matches in `https://github.com/<owner>/...`.
 */
export const GITHUB_URL = /https:\/\/github\.com\/[^\s)"'`<>\]]+/g;

/** The private file: { "rules": [{ "name": "...", "pattern": "regex source", "flags": "gi", "allowWithin": "github-url" }] } */
export const PRIVATE_FILE = 'scripts/export-public.private.json';

/** Rules from the private file of `root` (none when it does not exist, as in the public copy). */
export function loadPrivateRules(root) {
  const file = join(root, PRIVATE_FILE);
  if (!existsSync(file)) return [];
  const spec = JSON.parse(readFileSync(file, 'utf8'));
  return privateRules(spec);
}

export function privateRules(spec) {
  return (spec.rules ?? []).map((r) => {
    const flags = (r.flags ?? 'g').includes('g') ? r.flags ?? 'g' : (r.flags ?? '') + 'g';
    return { name: String(r.name), re: new RegExp(r.pattern, flags), allowWithin: r.allowWithin === 'github-url' ? GITHUB_URL : undefined };
  });
}

/** Top-level names in a previous export's folder that are not tracked files but may stay (never deleted). */
export const KEEP_IN_TARGET = ['.git', 'node_modules', 'dist', '.DS_Store'];

// ===================================================================== pure logic

export function isExcluded(path) {
  return EXCLUDE.some((e) => (e.endsWith('/**') ? path === e.slice(0, -3) || path.startsWith(e.slice(0, -2)) : path === e));
}

/** Every finding in one text: [{ file, line, rule, text }]. */
export function scanText(file, text, extra = []) {
  if (SCAN_SKIP.includes(file)) return [];
  const found = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const rule of [...FORBIDDEN, ...extra]) {
      rule.re.lastIndex = 0;
      const spans = rule.allowWithin ? [...lines[i].matchAll(new RegExp(rule.allowWithin.source, 'g'))].map((x) => [x.index, x.index + x[0].length]) : [];
      let m;
      while ((m = rule.re.exec(lines[i]))) {
        if (m[0] === '') rule.re.lastIndex++;
        const inside = spans.some(([a, b]) => m.index >= a && m.index + m[0].length <= b);
        if (!inside && !(rule.allow && rule.allow(m[0], m[1]))) found.push({ file, line: i + 1, rule: rule.name, text: lines[i].trim().slice(0, 160) });
      }
    }
  }
  return found;
}

/**
 * May this folder be (re)filled? `entries` = its top-level names, `tracked` = top-level
 * names of the files about to be exported. Empty folders and earlier exports (a .git
 * plus only names we know) pass; anything else is refused.
 */
export function judgeTarget(entries, tracked) {
  const names = entries.filter((n) => n !== '.DS_Store');
  if (names.length === 0) return { ok: true, refill: false, reason: '' };
  if (!names.includes('.git')) return { ok: false, refill: false, reason: '대상 폴더가 비어 있지 않고 .git 도 없습니다. 빈 폴더나, 이전 내보내기 결과(.git 포함)만 쓸 수 있습니다.' };
  const known = new Set([...tracked, ...KEEP_IN_TARGET]);
  const strangers = names.filter((n) => !known.has(n));
  if (strangers.length) return { ok: false, refill: false, reason: `이전 내보내기 결과로 보이지 않습니다. 모르는 항목: ${strangers.join(', ')}` };
  return { ok: true, refill: true, reason: '' };
}

// ===================================================================== side effects

/** Tracked files, or null when `root` is not inside a git work tree (or git is missing). */
function trackedFiles(root) {
  let out;
  try {
    out = execFileSync('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8');
  } catch {
    return null;
  }
  return out.split('\0').filter(Boolean).filter((f) => existsSync(join(root, f)) && !lstatSync(join(root, f)).isDirectory());
}

function dirtyNote(root) {
  const out = execFileSync('git', ['status', '--porcelain'], { cwd: root }).toString('utf8').trim();
  return out ? out.split('\n') : [];
}

function isText(buf) {
  return !buf.subarray(0, 8000).includes(0);
}

export function leakCheck(root, files, extra = loadPrivateRules(root)) {
  const found = [];
  for (const f of files) {
    const buf = readFileSync(join(root, f));
    if (isText(buf)) found.push(...scanText(f, buf.toString('utf8'), extra));
  }
  return found;
}

const USAGE = `사용법: npm run export:public -- <대상 폴더>
        npm run export:public -- --check

  git 이 추적하는 파일만 대상 폴더로 복사해 공개판을 만듭니다(비공개 문서는 제외).
  복사 전에 누출 검사를 하고, 하나라도 걸리면 아무것도 쓰지 않고 실패합니다.

  --check   복사하지 않고 검사만 합니다.
  -h        이 도움말`;

function nextSteps(target) {
  return `
다음에 할 일 (이 스크립트는 git 을 건드리지 않습니다):

  1. 내보낸 폴더를 눈으로 훑어보세요: ${target}
  2. 공개 저장소를 GitHub 에서 직접 만들고(비공개로 만든 뒤 공개로 전환해도 됩니다), 이 폴더에서:
       cd ${target}
       git init            # 이미 .git 이 있으면 생략(기록이 이어집니다)
       git add -A
       git status          # 올라갈 파일을 마지막으로 확인
  3. 커밋 작성자를 GitHub 비공개 이메일로 설정하세요(이 폴더에만 적용):
       git config user.name  "<GitHub 사용자 이름>"
       git config user.email "<숫자 ID>+<사용자 이름>@users.noreply.github.com"
     숫자 ID 와 주소는 GitHub > Settings > Emails 에 나옵니다. 같은 화면에서
     "Keep my email addresses private" 와 "Block command line pushes that expose my email" 를 켜 두면 실수가 막힙니다.
  4. git commit -m "..."
     git remote add origin <공개 저장소 주소>   # 처음 한 번
     git push -u origin main`;
}

export function run(argv, { root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), out = console.log, err = console.error } = {}) {
  if (argv.includes('-h') || argv.includes('--help')) {
    out(USAGE);
    return 0;
  }
  const flags = argv.filter((a) => a.startsWith('-'));
  const args = argv.filter((a) => !a.startsWith('-'));
  const unknown = flags.filter((f) => f !== '--check');
  if (unknown.length) {
    err(`알 수 없는 옵션: ${unknown.join(' ')}`);
    err(USAGE);
    return 2;
  }
  const check = flags.includes('--check');
  if (!check && args.length !== 1) {
    err(USAGE);
    return 2;
  }
  if (check && args.length) {
    err('--check 는 대상 폴더 없이 씁니다.');
    return 2;
  }

  const tracked = trackedFiles(root);
  if (!tracked) {
    err('git 저장소 안에서 실행하세요(내보낸 폴더라면 git init, git add -A 뒤에).');
    return 1;
  }
  const files = tracked.filter((f) => !isExcluded(f));
  const found = leakCheck(root, files);
  if (found.length) {
    err(`누출 검사 실패: ${found.length}건. 아무것도 쓰지 않았습니다.`);
    for (const f of found) err(`  ${f.file}:${f.line}: [${f.rule}] ${f.text}`);
    return 1;
  }
  out(`누출 검사 통과: 파일 ${files.length}개.`);
  if (check) return 0;

  const target = resolve(args[0]);
  if (target === root || root.startsWith(target + sep)) {
    err('대상 폴더가 이 저장소 자신이거나 그 상위 폴더입니다.');
    return 1;
  }
  const entries = existsSync(target) ? readdirSync(target) : [];
  const verdict = judgeTarget(entries, [...new Set(files.map((f) => f.split('/')[0]))]);
  if (!verdict.ok) {
    err(verdict.reason);
    return 1;
  }
  const dirty = dirtyNote(root);
  if (dirty.length) {
    err('주의: 커밋하지 않은 변경이 있습니다. 내보내는 것은 추적 파일의 지금 디스크 내용입니다(새 파일은 git add 전까지 빠집니다).');
    for (const l of dirty.slice(0, 10)) err(`  ${l}`);
  }

  mkdirSync(target, { recursive: true });
  if (verdict.refill) {
    for (const n of entries) if (!KEEP_IN_TARGET.includes(n)) rmSync(join(target, n), { recursive: true, force: true });
    out('이전 내보내기 결과를 지우고 다시 채웁니다(.git, node_modules, dist 는 그대로).');
  }
  for (const f of files) {
    const to = join(target, f);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(root, f), to);
  }
  out(`내보냈습니다: ${files.length}개 파일 → ${target}`);
  out(nextSteps(target));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(run(process.argv.slice(2)));
}
