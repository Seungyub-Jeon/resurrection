/*
 * A broken config.json: the reason and line in words (core/config.ts), `npm start` stops with two
 * plain lines instead of a Node stack, and doctor puts it first in [7] and does not guess the
 * tablet-approve setting in [6].
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { ConfigFileError, configProblemLines, explainConfigError, parseConfigFile } from '../src/host/core/config.js';
import { nextSteps, tabletApproveLines, type DoctorFacts } from '../src/host/doctor-logic.js';
import { tempDir } from './helpers.js';

const MAIN = fileURLToPath(new URL('../src/host/main.js', import.meta.url));
const DOCTOR = fileURLToPath(new URL('../src/host/doctor.js', import.meta.url));

function why(text: string) {
  try {
    JSON.parse(text);
  } catch (e) {
    return explainConfigError(text, (e as Error).message);
  }
  throw new Error('valid JSON');
}

test('explainConfigError: curly quotes, trailing comma, missing comma, comments, single quotes, empty, cut short', () => {
  const curly = why('{\n  "port": 8787,\n  "modules": { “agents”: {} }\n}');
  assert.equal(curly.line, 3);
  assert.match(curly.reason, /둥근 따옴표/);
  assert.match(curly.fix, /곧은 큰따옴표/);
  const trailing = why('{\n  "port": 8787,\n  "host": "0.0.0.0",\n}');
  assert.equal(trailing.line, 3);
  assert.match(trailing.reason, /마지막 항목 뒤에 쉼표/);
  const missing = why('{\n  "port": 8787\n  "host": "0.0.0.0"\n}');
  assert.equal(missing.line, 3);
  assert.match(missing.reason, /쉼표가 빠졌습니다/);
  assert.match(why('{\n  // my port\n  "port": 8787\n}').reason, /주석/);
  assert.match(why("{\n  'port': 8787\n}").reason, /작은따옴표/);
  assert.match(why('').reason, /비어 있습니다/);
  assert.match(why('{\n  "port": 8787').reason, /중간에 끝났습니다/);
  // a curly quote inside a valid string far from the mistake does not take the blame
  const far = why('{\n  "modules": { "agents": { "prompts": ["“계속”"] } },\n  "a": 1,\n\n\n  "b": 2\n  "c": 3\n}');
  assert.match(far.reason, /쉼표가 빠졌습니다/);
});

test('explainConfigError: curly quotes inside a legitimate string are never blamed for another mistake', () => {
  // missing comma right after a string that holds curly quotes (the review's case)
  const missing = why('{\n  "prompts": ["“계속”"]\n  "port": 8787\n}');
  assert.equal(missing.line, 3);
  assert.match(missing.reason, /쉼표가 빠졌습니다/);
  assert.doesNotMatch(missing.reason + missing.fix, /둥근 따옴표/);
  // same line: trailing comma after a curly-quoted string
  const trailing = why('{\n  "prompts": ["‘좋아’", "“계속”",]\n}');
  assert.equal(trailing.line, 2);
  assert.match(trailing.reason, /마지막 항목 뒤에 쉼표/);
  // a comment-like or quote-like text inside a string is not a comment
  const url = why('{\n  "note": "see http://x // y \'z\'"\n  "port": 1\n}');
  assert.match(url.reason, /쉼표가 빠졌습니다/);
  // a real curly quote used as structure is still named, on its line
  const real = why('{\n  "prompts": ["“계속”"],\n  “port”: 8787\n}');
  assert.equal(real.line, 3);
  assert.match(real.reason, /둥근 따옴표/);
  // a string opened with " and closed with ” : the line where it opened, and the likely cause as a possibility
  const closed = why('{\n  "host": "0.0.0.0”,\n  "port": 1\n}');
  assert.equal(closed.line, 2);
  assert.match(closed.reason, /닫히지 않았습니다/);
  assert.match(closed.fix, /둥근 따옴표.*닫았다면/);
  // no recognisable cause: line and column, general hint, no guess
  const other = why('{\n  "port": 8787x\n}');
  assert.equal(other.line, 2);
  assert.match(other.reason, /JSON 형식이 맞지 않습니다\(15번째 칸\)/);
  assert.match(other.fix, /곧은 큰따옴표/);
  // a leading zero is not a missing comma
  assert.doesNotMatch(why('{\n  "port": 08787\n}').reason, /쉼표/);
});

test('parseConfigFile throws ConfigFileError with the file; the lines name file, line, reason and fix', () => {
  const dir = tempDir('rz-cfgerr-');
  try {
    const f = join(dir, 'config.json');
    writeFileSync(f, '{\n  "port": 8787,\n}');
    assert.throws(() => parseConfigFile(f), (e: unknown) => e instanceof ConfigFileError && e.file === f && e.problem.line === 2);
    const lines = configProblemLines('~/.resurrection/config.json', { line: 2, reason: '마지막 항목 뒤에 쉼표가 있습니다', fix: 'x' });
    assert.deepEqual(lines, ['설정 파일을 읽지 못했습니다: ~/.resurrection/config.json 2번째 줄 (마지막 항목 뒤에 쉼표가 있습니다).', '고치는 법: x']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor logic: the config problem is the first next step; tablet approve is "unknown", not "turn it on"', () => {
  const facts: DoctorFacts = {
    port: 8787, bindHost: '0.0.0.0', addresses: [], listeningLoopback: false, listeningOn: {}, firewall: null, api: 'down',
    deviceCount: null, connections: null, build: null,
    configProblem: { file: '~/.resurrection/config.json', problem: { line: 3, reason: '둥근 따옴표', fix: '곧은 큰따옴표로' } },
  };
  const steps = nextSteps(facts);
  assert.match(steps[0]!, /^설정 파일을 읽지 못했습니다: ~\/\.resurrection\/config\.json 3번째 줄 \(둥근 따옴표\)\. 고치는 법: 곧은 큰따옴표로/);
  assert.ok(!nextSteps({ ...facts, configProblem: null })[0]!.startsWith('설정 파일'));
  const unknown = tabletApproveLines(undefined, '~/.resurrection/config.json', true);
  assert.equal(unknown.length, 1);
  assert.match(unknown[0]!, /알 수 없음/);
  assert.doesNotMatch(unknown.join(' '), /true 로 바꾸/);
  assert.match(tabletApproveLines(undefined, 'c', false).join(' '), /true 로 바꾸/);
});

function run(script: string, args: string[], home: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [script, ...args], { env: { PATH: process.env.PATH ?? '', HOME: '/nonexistent-home-for-test', RESURRECTION_HOME: home, RESURRECTION_NO_OPEN: '1' } });
    let out = '';
    let err = '';
    c.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    c.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    c.on('close', (code) => resolve({ code, out, err }));
  });
}

test('npm start with a broken config.json: exit 1, plain lines (file, line, reason, fix), no stack', async () => {
  const home = tempDir('rz-cfgerr-');
  try {
    writeFileSync(join(home, 'config.json'), '{\n  "port": 8797,\n  "modules": { “agents”: {} }\n}');
    const r = await run(MAIN, ['--port', '0'], home);
    assert.equal(r.code, 1);
    assert.match(r.err, /Resurrection을 시작하지 못했습니다\./);
    assert.match(r.err, /config\.json 3번째 줄 \(둥근 따옴표/);
    assert.match(r.err, /고치는 법: /);
    assert.doesNotMatch(r.err, /\n\s+at |SyntaxError|node:internal/);
    assert.ok(r.err.trim().split('\n').length <= 4, r.err);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('doctor with a broken config.json: [6] unknown, [7] starts with the config problem', async () => {
  const home = tempDir('rz-cfgerr-');
  try {
    writeFileSync(join(home, 'config.json'), '{\n  "port": 8797,\n}');
    const r = await run(DOCTOR, ['--port', '1'], home);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /태블릿 승인: 알 수 없음/);
    assert.doesNotMatch(r.out, /tabletApprove 를 true 로/);
    const seven = r.out.slice(r.out.indexOf('[7]'));
    assert.match(seven, /1\. 설정 파일을 읽지 못했습니다: .*config\.json 2번째 줄 \(마지막 항목 뒤에 쉼표가 있습니다\)/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
