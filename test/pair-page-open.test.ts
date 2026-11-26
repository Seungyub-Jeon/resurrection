import assert from 'node:assert/strict';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { DEFAULT_CONFIG, mergeConfig } from '../src/host/core/config.js';
import { linkRequestNotificationCommand, notifyLinkRequest } from '../src/host/notify.js';
import {
  CONSOLE_OPEN_WINDOW_MS,
  decideLinkRequest,
  decideOpenOnStart,
  LINK_REQUEST_COOLDOWN_MS,
  linkRequestReaction,
  noOpenFromEnv,
  openCommand,
  openInBrowser,
  readLastOpen,
  REOPEN_COOLDOWN_MS,
  writeLastOpen,
  type OpenDecisionInput,
} from '../src/host/pair-page-open.js';
import { tempDir } from './helpers.js';

const base = (o: Partial<OpenDecisionInput> = {}): OpenDecisionInput => ({ mode: 'always', pairedDevices: 0, env: {}, now: 10_000_000, bootAt: 1_000_000, lastOpen: null, ...o });

test('config: openPairPageOnStart defaults to always and validates', () => {
  assert.equal(DEFAULT_CONFIG.openPairPageOnStart, 'always');
  assert.equal(mergeConfig({}).openPairPageOnStart, 'always');
  assert.equal(mergeConfig({ openPairPageOnStart: 'unpaired' }).openPairPageOnStart, 'unpaired');
  assert.equal(mergeConfig({ openPairPageOnStart: 'never' }).openPairPageOnStart, 'never');
  assert.equal(mergeConfig({ openPairPageOnStart: 'sometimes' }).openPairPageOnStart, 'always');
  assert.equal(mergeConfig({ openPairPageOnStart: true }).openPairPageOnStart, 'always');
});

test('decideOpenOnStart: per setting', () => {
  assert.deepEqual(decideOpenOnStart(base()), { open: true });
  assert.deepEqual(decideOpenOnStart(base({ pairedDevices: 3 })), { open: true }, 'always opens even when paired');
  assert.deepEqual(decideOpenOnStart(base({ mode: 'never' })), { open: false, reason: 'never' });
  assert.deepEqual(decideOpenOnStart(base({ mode: 'unpaired' })), { open: true });
  assert.deepEqual(decideOpenOnStart(base({ mode: 'unpaired', pairedDevices: 1 })), { open: false, reason: 'paired' });
});

test('decideOpenOnStart: RESURRECTION_NO_OPEN wins', () => {
  assert.deepEqual(decideOpenOnStart(base({ env: { RESURRECTION_NO_OPEN: '1' } })), { open: false, reason: 'env' });
  assert.equal(noOpenFromEnv({ RESURRECTION_NO_OPEN: 'true' }), true);
  assert.equal(noOpenFromEnv({ RESURRECTION_NO_OPEN: '0' }), false);
  assert.equal(noOpenFromEnv({ RESURRECTION_NO_OPEN: '' }), false);
  assert.equal(noOpenFromEnv({}), false);
});

test('decideOpenOnStart: crash-loop guard within one boot, but a reboot always opens', () => {
  const now = 10_000_000;
  const recent = { at: now - 60_000, bootAt: 1_000_000 };
  assert.deepEqual(decideOpenOnStart(base({ lastOpen: recent })), { open: false, reason: 'recent' });
  assert.deepEqual(decideOpenOnStart(base({ lastOpen: { at: now - REOPEN_COOLDOWN_MS - 1, bootAt: 1_000_000 } })), { open: true }, 'cooldown over');
  assert.deepEqual(decideOpenOnStart(base({ lastOpen: recent, bootAt: now - 30_000 })), { open: true }, 'rebooted since');
  assert.deepEqual(decideOpenOnStart(base({ lastOpen: { at: now + 60_000, bootAt: 1_000_000 } })), { open: true }, 'clock went backwards');
});

test('last-open stamp round trip', () => {
  const dir = tempDir();
  try {
    const f = join(dir, 'stamp.json');
    assert.equal(readLastOpen(f), null);
    writeLastOpen(f, { at: 5, bootAt: 2 });
    assert.deepEqual(readLastOpen(f), { at: 5, bootAt: 2 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openCommand: only loopback http URLs, per platform', () => {
  const u = 'http://127.0.0.1:8787/console/pair?t=abc';
  assert.deepEqual(openCommand(u, 'darwin'), { cmd: 'open', args: [u] });
  assert.deepEqual(openCommand(u, 'linux'), { cmd: 'xdg-open', args: [u] });
  assert.equal(openCommand(u, 'win32'), null);
  assert.equal(openCommand('http://evil.example/', 'darwin'), null);
  assert.equal(openCommand('file:///etc/passwd', 'darwin'), null);
  assert.equal(openCommand('-a Calculator', 'darwin'), null);
});

test('openInBrowser uses the injected runner and never throws', async () => {
  const calls: Array<[string, string[]]> = [];
  const ok = await openInBrowser('http://127.0.0.1:1/console/pair?t=x', {
    platform: 'darwin',
    run: async (cmd, args) => {
      calls.push([cmd, args]);
      return { code: 0, stderr: '' };
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(calls, [['open', ['http://127.0.0.1:1/console/pair?t=x']]]);
  assert.equal(await openInBrowser('http://127.0.0.1:1/', { platform: 'darwin', run: async () => ({ code: 1, stderr: 'no' }) }), false);
  assert.equal(
    await openInBrowser('http://127.0.0.1:1/', {
      platform: 'darwin',
      run: async () => {
        throw new Error('boom');
      },
    }),
    false,
  );
  assert.equal(await openInBrowser('http://127.0.0.1:1/', { platform: 'win32', run: async () => assert.fail('must not run') }), false);
});

test('decideLinkRequest: open the page unless one is open, always notify, once per cooldown, never with RESURRECTION_NO_OPEN', () => {
  const now = 50_000_000;
  const d = (o: Partial<Parameters<typeof decideLinkRequest>[0]> = {}) => decideLinkRequest({ env: {}, now, consoleSeenAt: 0, lastReactedAt: 0, ...o });
  assert.deepEqual(d(), { open: true, notify: true });
  assert.deepEqual(d({ consoleSeenAt: now - 2_000 }), { open: false, notify: true }, 'a polling page is open');
  assert.deepEqual(d({ consoleSeenAt: now - CONSOLE_OPEN_WINDOW_MS - 1 }), { open: true, notify: true }, 'a page that stopped polling is gone');
  assert.deepEqual(d({ lastReactedAt: now - 1_000 }), { open: false, notify: false, reason: 'recent' });
  assert.deepEqual(d({ lastReactedAt: now - LINK_REQUEST_COOLDOWN_MS }), { open: true, notify: true });
  assert.deepEqual(d({ env: { RESURRECTION_NO_OPEN: '1' } }), { open: false, notify: false, reason: 'env' });
});

test('linkRequestReaction: opens a fresh ticket URL through the injected opener, notifies, and does not repeat within the cooldown', async () => {
  let now = 1_000_000;
  let seen = 0;
  let tickets = 0;
  const opened: string[] = [];
  const notified: boolean[] = [];
  const react = linkRequestReaction({
    consoleSeenAt: () => seen,
    ticketUrl: () => `http://127.0.0.1:8796/console/pair?t=T${++tickets}`,
    open: async (u) => (opened.push(u), true),
    notify: async (p) => notified.push(p),
    env: {},
    now: () => now,
  });
  assert.deepEqual(await react(), { opened: true, notified: true });
  assert.deepEqual(await react(), { opened: false, notified: false }, 'second request right away: nothing');
  now += LINK_REQUEST_COOLDOWN_MS + 1;
  seen = now - 1000; // the page we opened is polling now
  assert.deepEqual(await react(), { opened: false, notified: true });
  assert.deepEqual(opened, ['http://127.0.0.1:8796/console/pair?t=T1']);
  assert.equal(tickets, 1, 'a ticket is minted only when a page is actually opened');
  assert.deepEqual(notified, [true, false]);

  const failing = linkRequestReaction({ consoleSeenAt: () => 0, ticketUrl: () => 'u', open: async () => false, notify: async () => Promise.reject(new Error('x')), env: {} });
  assert.deepEqual(await failing(), { opened: false, notified: true }, 'never throws');
  const off = linkRequestReaction({ consoleSeenAt: () => 0, ticketUrl: () => assert.fail('no ticket'), open: async () => assert.fail('no open'), notify: async () => assert.fail('no notify'), env: { RESURRECTION_NO_OPEN: '1' } });
  assert.deepEqual(await off(), { opened: false, notified: false });
});

test('link request notification: fixed text, nothing from the request in the script', async () => {
  const c = linkRequestNotificationCommand(false);
  assert.equal(c.cmd, 'osascript');
  assert.match(c.args.join(' '), /Chrome 확장 프로그램이 연결을 요청했습니다/);
  const calls: string[][] = [];
  const run = async (cmd: string, args: string[]) => (calls.push([cmd, ...args]), { code: 0, stderr: '' });
  assert.equal(await notifyLinkRequest(true, { platform: 'darwin', env: {}, run }), true);
  assert.equal(await notifyLinkRequest(true, { platform: 'darwin', env: { RESURRECTION_NO_OPEN: 'yes' }, run }), false);
  assert.equal(await notifyLinkRequest(true, { platform: 'linux', env: {}, run }), false);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.join(' '), /브라우저에 연 맥 관리 화면/);
});
