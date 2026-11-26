/*
 * main.ts start-up behaviour: banner addresses, log trimming, port-in-use retry,
 * the pairing notification, and a real `main.js` run under a temp home
 * (stdout is a pipe, as under launchd).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { createServer as createNet } from 'node:net';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import { notifyPaired, pairedNotificationCommand } from '../src/host/notify.js';
import { bannerAddresses, startWithRetry, trimLogFile } from '../src/host/startup.js';
import { readRuntime } from '../src/host/runtime.js';
import { localCall } from '../src/host/local-client.js';
import { answerClientError } from '../src/host/core/server.js';
import { tempDir, waitUntil } from './helpers.js';

const MAIN = fileURLToPath(new URL('../src/host/main.js', import.meta.url));

describe('banner', () => {
  test('one primary URL (doctor order), fallbacks without link-local', () => {
    const b = bannerAddresses(
      [
        { iface: 'en0', address: '192.168.0.5', kind: 'private' },
        { iface: 'utun3', address: '10.8.0.2', kind: 'private' },
        { iface: 'en7', address: '169.254.3.4', kind: 'link-local' },
      ],
      '0.0.0.0',
      8787,
    );
    assert.equal(b.primary, 'http://192.168.0.5:8787/');
    assert.deepEqual(b.others, [{ url: 'http://10.8.0.2:8787/', iface: 'utun3' }]);
    assert.deepEqual(bannerAddresses([{ iface: 'en7', address: '169.254.3.4', kind: 'link-local' }], '0.0.0.0', 1), { primary: null, others: [] });
    assert.equal(bannerAddresses([], '127.0.0.1', 9).primary, 'http://127.0.0.1:9/');
  });
});

describe('log trimming', () => {
  test('a big log keeps only its tail, from a line start; a small one is untouched', () => {
    const dir = tempDir('rz-logs-');
    try {
      const f = join(dir, 'launchd.out.log');
      const line = 'x'.repeat(99) + '\n';
      writeFileSync(f, line.repeat(2000) + 'LAST LINE\n'); // ~200 KB
      assert.equal(trimLogFile(f, 300_000, 10_000), 0, 'under the limit');
      const cut = trimLogFile(f, 100_000, 10_000);
      assert.ok(cut > 150_000);
      const text = readFileSync(f, 'utf8');
      assert.ok(statSync(f).size < 11_000);
      assert.match(text, /^--- \(로그가 커서 앞부분/);
      assert.ok(text.endsWith('LAST LINE\n'));
      assert.ok(text.split('\n').slice(1, -2).every((l) => l === 'x'.repeat(99)), 'no partial first line');
      assert.equal(trimLogFile(join(dir, 'missing.log')), 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('port in use', () => {
  const busy = () => Object.assign(new Error('busy'), { code: 'EADDRINUSE' });
  test('says so once, waits progressively longer, recovers', async () => {
    let tries = 0;
    const waits: number[] = [];
    let busyCalls = 0;
    let recovered = 0;
    await startWithRetry({
      start: async () => {
        if (++tries < 4) throw busy();
      },
      sleep: async (ms) => void waits.push(ms),
      now: () => 0,
      onBusy: () => busyCalls++,
      onRecovered: (n) => (recovered = n),
    });
    assert.deepEqual(waits, [5000, 10000, 20000]);
    assert.equal(busyCalls, 1);
    assert.equal(recovered, 3);
  });
  test('gives up after the limit; other errors are not retried', async () => {
    let t = 0;
    await assert.rejects(
      startWithRetry({ start: async () => Promise.reject(busy()), sleep: async (ms) => void (t += ms), now: () => t, onBusy: () => undefined, onRecovered: () => undefined }, [60], 5 * 60_000),
      /busy/,
    );
    assert.ok(t <= 5 * 60_000 && t >= 4 * 60_000);
    let n = 0;
    await assert.rejects(
      startWithRetry({ start: async () => (n++, Promise.reject(Object.assign(new Error('acc'), { code: 'EACCES' }))), sleep: async () => undefined, now: () => 0, onBusy: () => undefined, onRecovered: () => undefined }),
      /acc/,
    );
    assert.equal(n, 1);
  });
});

describe('pairing notification', () => {
  test('device name goes in as an argument, never into the script', async () => {
    const c = pairedNotificationCommand('iPad" & do shell script "rm -rf ~" & "');
    assert.equal(c.cmd, 'osascript');
    assert.equal(c.args.at(-1), 'iPad" & do shell script "rm -rf ~" & "');
    assert.ok(c.args.slice(0, -1).every((a) => !a.includes('rm -rf')));
    assert.ok(c.args.includes('on run argv'));
    const calls: string[][] = [];
    const runner = async (cmd: string, args: string[]) => (calls.push([cmd, ...args]), { code: 0, stderr: '' });
    assert.equal(await notifyPaired('iPad', { platform: 'darwin', env: {}, run: runner }), true);
    assert.equal(await notifyPaired('iPad', { platform: 'darwin', env: { RESURRECTION_NO_OPEN: '1' }, run: runner }), false);
    assert.equal(await notifyPaired('iPad', { platform: 'linux', env: {}, run: runner }), false);
    assert.equal(calls.length, 1);
  });
});

function spawnMain(home: string, args: string[]) {
  const c = spawn(process.execPath, [MAIN, ...args], { env: { PATH: process.env.PATH ?? '', HOME: home, RESURRECTION_HOME: home, RESURRECTION_NO_OPEN: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  c.stdout.setEncoding('utf8').on('data', (d) => (out += d));
  c.stderr.setEncoding('utf8').on('data', (d) => (out += d));
  const exited = new Promise<number | null>((r) => c.on('close', (code) => r(code)));
  return { c, out: () => out, exited };
}

async function freePort(): Promise<number> {
  const s = createNet();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const p = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

describe('main.js under a pipe (launchd-like), temp home', () => {
  test('--help', async () => {
    const home = tempDir('rz-main-');
    try {
      const m = spawnMain(home, ['--help']);
      assert.equal(await m.exited, 0);
      assert.match(m.out(), /사용법: npm start/);
      assert.match(m.out(), /예:/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('writes runtime.json, prints no pairing code, trims a huge log, removes runtime.json on SIGTERM', async () => {
    const home = tempDir('rz-main-');
    try {
      writeFileSync(join(home, 'config.json'), JSON.stringify({ modules: {}, host: '127.0.0.1' }));
      mkdirSync(join(home, 'logs'));
      const big = join(home, 'logs', 'launchd.err.log');
      writeFileSync(big, Buffer.alloc(6 * 1024 * 1024, 0x61));
      const port = await freePort();
      const m = spawnMain(home, ['--port', String(port)]);
      await waitUntil(() => readRuntime(home) !== null, 8000);
      const rt = readRuntime(home)!;
      assert.equal(rt.port, port);
      assert.equal(rt.pid, m.c.pid);
      assert.equal(statSync(join(home, 'runtime.json')).mode & 0o777, 0o600);
      await waitUntil(() => m.out().includes('맥 관리 화면: http://localhost:'), 5000);
      assert.ok(statSync(big).size <= 1024 * 1024 + 200, 'log trimmed to its tail');
      assert.doesNotMatch(m.out(), /페어링 코드:/, 'no code under a pipe');
      assert.match(m.out(), new RegExp(`http://127\\.0\\.0\\.1:${port}/`));
      const secret = readFileSync(join(home, 'local-secret'), 'utf8').trim();
      const st = await localCall({ port, secret, method: 'GET', path: '/local/core/status' });
      assert.equal(st.kind, 'ok');
      m.c.kill('SIGTERM');
      await m.exited;
      assert.equal(existsSync(join(home, 'runtime.json')), false, 'removed on exit');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('another program on 127.0.0.1:<port> while we bind 0.0.0.0: a loud warning, no page opened at its address', async () => {
    const home = tempDir('rz-main-');
    const other = createHttp((_q, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}'));
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', () => r()));
    const port = (other.address() as AddressInfo).port;
    let m: ReturnType<typeof spawnMain> | null = null;
    try {
      writeFileSync(join(home, 'config.json'), JSON.stringify({ modules: {}, host: '0.0.0.0' }));
      m = spawnMain(home, ['--port', String(port)]);
      await waitUntil(() => m!.out().includes('맥 관리 화면: http://localhost:'), 8000);
      assert.match(m.out(), /경고: 127\.0\.0\.1:\d+에서 Resurrection이 아닌 다른 프로그램이 응답합니다/);
      assert.match(m.out(), /lsof -nP -iTCP:/);
    } finally {
      m?.c.kill('SIGKILL');
      if (m) await m.exited;
      other.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('port taken: says why once and keeps waiting instead of exiting', async () => {
    const home = tempDir('rz-main-');
    const blocker = createNet();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const port = (blocker.address() as AddressInfo).port;
    try {
      writeFileSync(join(home, 'config.json'), JSON.stringify({ modules: {}, host: '127.0.0.1' }));
      const m = spawnMain(home, ['--port', String(port)]);
      await waitUntil(() => m.out().includes('다시 시도합니다'), 5000);
      let exited = false;
      void m.exited.then(() => (exited = true));
      await new Promise((r) => setTimeout(r, 700));
      assert.equal(exited, false, 'still waiting');
      assert.equal((m.out().match(/쓰고 있습니다/g) ?? []).length, 1, 'reason logged once');
      m.c.kill('SIGKILL');
      await m.exited;
    } finally {
      blocker.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('clientError answers', () => {
  const sock = (bytesRead: number, writable = true) => {
    const s = { writable, bytesRead, ended: null as string | null, destroyed: false, end(x: string) { s.ended = x; }, destroy() { s.destroyed = true; } };
    return s;
  };
  const err = (code: string) => Object.assign(new Error(code), { code });
  test('a spare socket that timed out before any byte is closed silently (no "400" for the next request on it)', () => {
    const s = sock(0);
    answerClientError(err('ERR_HTTP_REQUEST_TIMEOUT'), s);
    assert.equal(s.destroyed, true);
    assert.equal(s.ended, null);
  });
  test('a started request that timed out gets 408; a malformed one 400; a dead socket is destroyed', () => {
    const t = sock(120);
    answerClientError(err('ERR_HTTP_REQUEST_TIMEOUT'), t);
    assert.match(t.ended!, /^HTTP\/1\.1 408 /);
    const b = sock(40);
    answerClientError(err('HPE_INVALID_METHOD'), b);
    assert.match(b.ended!, /^HTTP\/1\.1 400 /);
    const d = sock(40, false);
    answerClientError(err('HPE_INVALID_METHOD'), d);
    assert.equal(d.destroyed, true);
  });
});
