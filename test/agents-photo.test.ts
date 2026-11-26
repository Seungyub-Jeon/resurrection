/*
 * 사진 보내기: the core's tablet-zone module routes (/api/m/<id>/*), the agents photo
 * route, the pure helpers (sniff, retention, path escaping) and the shared EXIF parser.
 * Temp homes, loopback servers and a fake platform only: nothing reaches a real terminal
 * or the real clipboard.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import agentsModule from '../src/host/modules/agents/index.js';
import { CLIPBOARD_SCRIPT, HEIC_MESSAGE, photoFileName, pruneInbox, sniffImage, terminalPath, PHOTO_MAX_BYTES } from '../src/host/modules/agents/photo.js';
import { createMacTerminals } from '../src/host/core/platform/terminals-macos.js';
import type { Platform, TerminalControl } from '../src/host/core/platform/types.js';
import type { HostModule } from '../src/host/core/types.js';
import { exifOrientation, fitWithin, orientationTransform } from '../src/shared/exif.js';
import { fakePlatform, http, local, pair, startServer, tempDir, waitUntil, type TestServer } from './helpers.js';

// ------------------------------------------------------------------ tiny image fixtures

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('0000000d49484452', 'hex'), Buffer.alloc(17)]);
/** ISO-BMFF header of an iPhone HEIC: ftyp, major brand heic, compatible mif1/heic. */
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.from([0, 0, 0, 0]), Buffer.from('mif1heic'), Buffer.alloc(32)]);
const GARBAGE = Buffer.from('<html>not a photo</html>');

// ------------------------------------------------------------------ binary HTTP client

interface BinRes {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json(): any;
}

function post(port: number, path: string, headers: Record<string, string>, body: Buffer | null, opts: { chunked?: boolean } = {}): Promise<BinRes> {
  return new Promise((resolve, reject) => {
    const h: Record<string, string | number> = { ...headers };
    if (body && !opts.chunked) h['content-length'] = body.length;
    const r = request({ host: '127.0.0.1', port, method: 'POST', path, headers: h }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (data += d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data, json: () => JSON.parse(data) }));
    });
    r.on('error', reject);
    if (body) {
      if (opts.chunked) {
        // several chunks, so the cap is hit while streaming (no Content-Length to check up front)
        const step = 256 * 1024;
        for (let i = 0; i < body.length; i += step) r.write(body.subarray(i, i + step));
      } else r.write(body);
    }
    r.end();
  });
}

// ------------------------------------------------------------------ fake platform

interface Fake {
  platform: Platform;
  texts: Array<{ tty: string; text: string; opts: any }>;
  scripts: Array<{ source: string; args: string[] }>;
  failText: boolean;
  failClipboard: boolean;
}

function fake(): Fake {
  const f: Fake = { platform: null as unknown as Platform, texts: [], scripts: [], failText: false, failClipboard: false };
  const base = fakePlatform();
  const terminals: TerminalControl = {
    ...base.terminals,
    sendText: async (t, text, opts) => {
      if (f.failText) {
        const e = new Error('Terminal.app에는 창을 앞으로 가져오지 않고 줄바꿈 없이 글자를 넣는 방법이 없습니다.') as Error & { code: string };
        e.code = 'unsupported';
        throw e;
      }
      f.texts.push({ tty: t.tty, text, opts });
    },
  };
  f.platform = {
    ...base,
    terminals,
    runAppleScript: async (source, _timeout, args) => {
      if (f.failClipboard) throw new Error('클립보드 실패');
      f.scripts.push({ source, args: args ?? [] });
      return 'ok';
    },
  };
  return f;
}

async function agentsServer(f: Fake, home = tempDir('rz photo home ')): Promise<TestServer> {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ modules: { agents: { claudeBin: false, codexHome: false, includeHeadless: true } } }));
  return startServer({ home, modules: [agentsModule], platform: f.platform });
}

async function hook(t: TestServer, agent: string, event: string, payload: Record<string, unknown>, tty?: string): Promise<void> {
  const extra: Record<string, string> = {};
  if (tty) {
    extra['x-rz-tty'] = tty;
    extra['x-rz-pid'] = String(process.pid); // a live pid; the fake platform's `ps` answers nothing (not evidence either way)
  }
  const r = await local(t, 'POST', `/local/agents/hook?agent=${agent}&event=${event}`, payload, extra);
  assert.equal(r.status, 204);
}

function sessionView(t: TestServer, key: string): any {
  const st = t.server.store.get('agents') as any;
  return st.sessions.find((s: any) => s.key === key);
}

function auditLines(t: TestServer): any[] {
  const f = join(t.home, 'data', 'agents', 'audit.jsonl');
  if (!existsSync(f)) return [];
  return readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// ------------------------------------------------------------------ core: tablet module routes

describe('core: tablet-zone module routes /api/m/<id>/*', () => {
  let t: TestServer;
  let cookie: string;
  const echo: HostModule = {
    id: 'echo',
    start(ctx) {
      ctx.tablet.http('POST', '/up/:name', async (_req, _res, info) => {
        let body: Buffer;
        try {
          body = await info.readBody(1000);
        } catch {
          return;
        }
        info.sendJson(200, { ok: true, name: info.params.name, bytes: body.length, device: info.device.id, q: info.query.get('q') });
      });
      ctx.tablet.http('POST', '/early', (_req, _res, info) => info.sendJson(409, { ok: false, reason: 'nope' }));
    },
  };

  before(async () => {
    t = await startServer({ modules: [echo] });
    cookie = (await pair(t)).cookie;
  });
  after(() => t.close());

  test('paired device: params, query, device and body reach the handler', async () => {
    const r = await post(t.port, '/api/m/echo/up/a1?q=x', { cookie, origin: `http://127.0.0.1:${t.port}` }, Buffer.alloc(10, 1));
    assert.equal(r.status, 200);
    const j = r.json();
    assert.deepEqual([j.name, j.bytes, j.q], ['a1', 10, 'x']);
    assert.equal(j.device, t.server.listDevices()[0]!.id);
  });

  test('401 without the device cookie, 403 with a foreign Origin', async () => {
    const a = await post(t.port, '/api/m/echo/up/a', {}, Buffer.alloc(4));
    assert.equal(a.status, 401);
    assert.equal(a.json().error, 'not paired');
    const b = await post(t.port, '/api/m/echo/up/a', { cookie, origin: 'http://evil.example' }, Buffer.alloc(4));
    assert.equal(b.status, 403);
  });

  test('404 unknown module or path, 405 wrong method', async () => {
    assert.equal((await post(t.port, '/api/m/nope/x', { cookie }, null)).status, 404);
    assert.equal((await post(t.port, '/api/m/echo/zzz', { cookie }, null)).status, 404);
    assert.equal((await http(t.port, 'GET', '/api/m/echo/early', { headers: { cookie } })).status, 405);
  });

  test('readBody cap: 413 from Content-Length and while streaming (chunked), connection closed', async () => {
    const big = Buffer.alloc(300 * 1024, 7);
    const a = await post(t.port, '/api/m/echo/up/a', { cookie }, big);
    assert.equal(a.status, 413);
    assert.equal(a.json().reason, 'too-large');
    assert.equal(a.headers.connection, 'close');
    const b = await post(t.port, '/api/m/echo/up/a', { cookie }, big, { chunked: true });
    assert.equal(b.status, 413);
    assert.match(b.json().message, /너무 큽니다/);
    // still serving afterwards
    assert.equal((await post(t.port, '/api/m/echo/up/a', { cookie }, Buffer.alloc(5))).status, 200);
  });

  test('answering before reading the body closes the connection politely', async () => {
    const r = await post(t.port, '/api/m/echo/early', { cookie }, Buffer.alloc(200 * 1024));
    assert.equal(r.status, 409);
    assert.equal(r.headers.connection, 'close');
  });
});

// ------------------------------------------------------------------ agents: POST /api/m/agents/photo

describe('agents: photo upload route', () => {
  let t: TestServer;
  let f: Fake;
  let cookie: string;
  const KEY = 'claude:s1';
  const url = (key = KEY) => `/api/m/agents/photo?session=${encodeURIComponent(key)}`;

  before(async () => {
    f = fake();
    // a home with a space: the typed path must be backslash-escaped like a drag-and-drop
    t = await agentsServer(f);
    cookie = (await pair(t)).cookie;
    await hook(t, 'claude', 'SessionStart', { session_id: 's1', cwd: '/tmp/data-pipeline' }, 'ttys004');
    await hook(t, 'codex', 'SessionStart', { session_id: 'c1', cwd: '/tmp/codex-proj' }, 'ttys005');
    await hook(t, 'claude', 'SessionStart', { session_id: 'nott', cwd: '/tmp/headless' });
  });
  after(() => t.close());

  test('JPEG: saved 600 in a 700 inbox, path + space typed without Enter, audited, counted', async () => {
    f.texts.length = 0;
    const r = await post(t.port, url(), { cookie, 'content-type': 'image/jpeg' }, JPEG);
    assert.equal(r.status, 200, r.body);
    const j = r.json();
    assert.equal(j.ok, true);
    assert.equal(j.delivered, 'typed');
    assert.equal(j.bytes, JPEG.length);
    assert.match(j.file, /^\d{8}-\d{6}-[0-9a-f]{6}\.jpg$/);
    assert.equal(j.note, undefined);
    const inbox = join(t.home, 'data', 'agents', 'inbox');
    const file = join(inbox, j.file);
    assert.deepEqual(readFileSync(file), JPEG);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(inbox).mode & 0o777, 0o700);
    assert.equal(readdirSync(inbox).filter((n) => n.endsWith('.tmp')).length, 0, 'no temp file left');
    // typed: escaped absolute path + one space, no newline, no focus change
    assert.equal(f.texts.length, 1);
    assert.equal(f.texts[0]!.tty, '/dev/ttys004');
    assert.equal(f.texts[0]!.text, terminalPath(file) + ' ');
    assert.ok(f.texts[0]!.text.includes('rz\\ photo\\ home\\ '), f.texts[0]!.text);
    assert.equal(f.texts[0]!.opts?.newline, false);
    assert.equal(f.texts[0]!.opts?.background, true, 'typed in the background: no window comes forward');
    assert.ok(f.texts[0]!.opts?.signal, 'carries a deadline');
    assert.equal(typeof f.texts[0]!.opts?.beforeWrite, 'function', 're-checks the agent right before typing');
    // audit: who, which session, which file, how big; never image data
    const last = auditLines(t).pop();
    assert.equal(last.event, 'photo');
    assert.equal(last.session, KEY);
    assert.equal(last.file, j.file);
    assert.equal(last.bytes, JPEG.length);
    assert.equal(last.device.id, t.server.listDevices()[0]!.id);
    assert.equal(last.delivered, 'typed');
    assert.ok(!JSON.stringify(last).includes('/9j/'), 'no base64 image in the audit');
    assert.equal(statSync(join(t.home, 'data', 'agents', 'audit.jsonl')).mode & 0o777, 0o600);
    const v = sessionView(t, KEY);
    assert.equal(v.photos, 1);
    assert.equal(typeof v.lastPhotoAt, 'number');
    assert.equal(v.can.photo, true);
  });

  test('PNG ok; base64 text fallback ok; a Codex session gets the "unverified" note', async () => {
    const a = await post(t.port, url(), { cookie, 'content-type': 'image/png' }, PNG);
    assert.equal(a.status, 200, a.body);
    assert.match(a.json().file, /\.png$/);
    const b = await post(t.port, url(), { cookie, 'content-type': 'text/plain;base64' }, Buffer.from(JPEG.toString('base64')));
    assert.equal(b.status, 200, b.body);
    assert.match(b.json().file, /\.jpg$/);
    assert.equal(b.json().bytes, JPEG.length);
    const c = await post(t.port, url('codex:c1'), { cookie, 'content-type': 'image/jpeg' }, JPEG);
    assert.equal(c.status, 200, c.body);
    assert.match(c.json().note, /Codex.*확인되지 않았습니다/);
  });

  test('HEIC and garbage are refused with a Korean message (Content-Type is not trusted)', async () => {
    const h = await post(t.port, url(), { cookie, 'content-type': 'image/jpeg' }, HEIC);
    assert.equal(h.status, 415);
    assert.deepEqual([h.json().ok, h.json().reason, h.json().message], [false, 'heic', HEIC_MESSAGE]);
    assert.match(h.json().message, /HEIC는 지원하지 않습니다\. 설정 > 카메라 > 포맷 > 높은 호환성/);
    const g = await post(t.port, url(), { cookie, 'content-type': 'image/png' }, GARBAGE);
    assert.equal(g.status, 415);
    assert.equal(g.json().reason, 'unsupported');
    assert.match(g.json().message, /JPEG나 PNG/);
    const e = await post(t.port, url(), { cookie, 'content-type': 'image/png' }, Buffer.alloc(0));
    assert.equal(e.status, 400);
  });

  test('over 12 MB: 413', async () => {
    const big = Buffer.alloc(PHOTO_MAX_BYTES + 1, 0);
    JPEG.copy(big);
    const r = await post(t.port, url(), { cookie, 'content-type': 'image/jpeg' }, big);
    assert.equal(r.status, 413);
    assert.equal(r.json().reason, 'too-large');
  });

  test('session not found 404, no terminal 409, missing session 400, no cookie 401, bad Origin 403', async () => {
    const a = await post(t.port, url('claude:nope'), { cookie, 'content-type': 'image/jpeg' }, JPEG);
    assert.deepEqual([a.status, a.json().reason], [404, 'no-session']);
    assert.match(a.json().message, /작업 창/);
    const b = await post(t.port, url('claude:nott'), { cookie, 'content-type': 'image/jpeg' }, JPEG);
    assert.deepEqual([b.status, b.json().reason], [409, 'no-terminal']);
    const c = await post(t.port, '/api/m/agents/photo', { cookie, 'content-type': 'image/jpeg' }, JPEG);
    assert.equal(c.status, 400);
    assert.equal((await post(t.port, url(), { 'content-type': 'image/jpeg' }, JPEG)).status, 401);
    assert.equal((await post(t.port, url(), { cookie, origin: 'http://evil.example', 'content-type': 'image/jpeg' }, JPEG)).status, 403);
  });

  test('a session answering a permission prompt refuses photos (409) and says why', async () => {
    await hook(t, 'claude', 'SessionStart', { session_id: 'perm', cwd: '/tmp/p' }, 'ttys006');
    await hook(t, 'claude', 'PermissionRequest', { session_id: 'perm', tool_name: 'Bash', tool_input: { command: 'ls' } }, 'ttys006');
    const v = sessionView(t, 'claude:perm');
    assert.equal(v.can.photo, false);
    assert.match(v.why.photo, /권한 요청/);
    const r = await post(t.port, url('claude:perm'), { cookie, 'content-type': 'image/jpeg' }, JPEG);
    assert.deepEqual([r.status, r.json().reason], [409, 'permission-pending']);
  });

  test('Codex without a terminal can send a photo to the clipboard', async () => {
    await hook(t, 'codex', 'SessionStart', { session_id: 'shared-codex', cwd: '/tmp/p' });
    const v = sessionView(t, 'codex:shared-codex');
    assert.equal(v.can.focus, false);
    assert.equal(v.can.send, false);
    assert.equal(v.can.interrupt, false);
    assert.equal(v.can.photo, true);
    const r = await post(t.port, url('codex:shared-codex'), { cookie, 'content-type': 'image/png' }, PNG);
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json().delivered, 'clipboard');
  });

  test('typing impossible (Terminal.app / terminal gone): the image goes on the clipboard instead', async () => {
    f.failText = true;
    f.scripts.length = 0;
    try {
      const r = await post(t.port, url(), { cookie, 'content-type': 'image/jpeg' }, JPEG);
      assert.equal(r.status, 200, r.body);
      assert.equal(r.json().delivered, 'clipboard');
      assert.equal(f.scripts.length, 1);
      assert.equal(f.scripts[0]!.source, CLIPBOARD_SCRIPT);
      const [path, kind] = f.scripts[0]!.args;
      assert.equal(kind, 'jpeg');
      assert.equal(path, join(t.home, 'data', 'agents', 'inbox', r.json().file), 'raw path via argv, not escaped, not spliced');
      assert.ok(!f.scripts[0]!.source.includes(r.json().file));
      assert.equal(auditLines(t).pop().delivered, 'clipboard');
      // PNG uses the PNG clipboard flavour
      const p = await post(t.port, url(), { cookie, 'content-type': 'image/png' }, PNG);
      assert.equal(p.json().delivered, 'clipboard');
      assert.equal(f.scripts[1]!.args[1], 'png');
      // and when the clipboard fails too: 500 with an honest message, file still saved
      f.failClipboard = true;
      const z = await post(t.port, url(), { cookie, 'content-type': 'image/jpeg' }, JPEG);
      assert.equal(z.status, 500);
      assert.equal(z.json().reason, 'not-delivered');
      assert.match(z.json().message, /저장했지만/);
    } finally {
      f.failText = false;
      f.failClipboard = false;
    }
  });

  test('one upload at a time per device: a second request while the first streams gets 409', async () => {
    const first = new Promise<BinRes>((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port: t.port, method: 'POST', path: url(), headers: { cookie, 'content-type': 'image/jpeg', 'content-length': JPEG.length } }, (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: d, json: () => JSON.parse(d) }));
      });
      r.on('error', reject);
      r.write(JPEG.subarray(0, 4)); // headers + part of the body, then hold
      setTimeout(async () => {
        try {
          const second = await post(t.port, url(), { cookie, 'content-type': 'image/jpeg' }, JPEG);
          assert.deepEqual([second.status, second.json().reason], [409, 'busy']);
        } catch (e) {
          reject(e);
        }
        r.end(JPEG.subarray(4));
      }, 150);
    });
    const r1 = await first;
    assert.equal(r1.status, 200, r1.body);
    // and the lock is released afterwards
    assert.equal((await post(t.port, url(), { cookie, 'content-type': 'image/jpeg' }, JPEG)).status, 200);
  });
});

// ------------------------------------------------------------------ pure helpers

describe('agents photo helpers', () => {
  test('sniffImage: magic bytes, HEIC brands, empty', () => {
    assert.deepEqual(sniffImage(JPEG), { ok: true, kind: 'jpeg', ext: 'jpg' });
    assert.deepEqual(sniffImage(PNG), { ok: true, kind: 'png', ext: 'png' });
    for (const brand of ['heic', 'heix', 'mif1']) {
      const b = Buffer.concat([Buffer.from([0, 0, 0, 0x10]), Buffer.from('ftyp' + brand), Buffer.alloc(8)]);
      assert.equal((sniffImage(b) as any).reason, 'heic', brand);
    }
    // compatible brand only (major brand something else)
    const compat = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(4), Buffer.from('mif1heic')]);
    assert.equal((sniffImage(compat) as any).reason, 'heic');
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypisom'), Buffer.alloc(4), Buffer.from('mp41')]);
    assert.equal((sniffImage(mp4) as any).reason, 'unsupported');
    assert.equal((sniffImage(Buffer.alloc(0)) as any).reason, 'empty');
    assert.equal((sniffImage(Buffer.from([0xff, 0xd8])) as any).reason, 'unsupported');
  });

  test('photoFileName: local time, 6 hex', () => {
    assert.equal(photoFileName(new Date(2026, 10, 22, 9, 5, 7), 'jpg', 'a1b2c3'), '20261122-090507-a1b2c3.jpg');
    assert.match(photoFileName(new Date(), 'png'), /^\d{8}-\d{6}-[0-9a-f]{6}\.png$/);
  });

  test('terminalPath escapes like a drag-and-drop', () => {
    assert.equal(terminalPath('/Users/me/.resurrection/data/agents/inbox/20261122-090507-a1b2c3.jpg'), '/Users/me/.resurrection/data/agents/inbox/20261122-090507-a1b2c3.jpg');
    assert.equal(terminalPath("/Users/me/My Home (2)/it's $x&y;`z`!*?#~^[a]{b}<c>|\"q\"\\.jpg"), "/Users/me/My\\ Home\\ \\(2\\)/it\\'s\\ \\$x\\&y\\;\\`z\\`\\!\\*\\?\\#\\~\\^\\[a\\]\\{b\\}\\<c\\>\\|\\\"q\\\"\\\\.jpg");
    assert.equal(terminalPath('/Users/한글/사진.jpg'), '/Users/한글/사진.jpg');
  });

  test('pruneInbox: older than 7 days go, then only the 50 newest stay; other files untouched', () => {
    const dir = tempDir('rz-inbox-');
    const now = Date.now();
    const mk = (name: string, ageMs: number) => {
      writeFileSync(join(dir, name), 'x');
      const t = (now - ageMs) / 1000;
      utimesSync(join(dir, name), t, t);
    };
    mk('20261101-000000-aaaaaa.jpg', 8 * 86400e3);
    mk('20261102-000000-bbbbbb.png', 7 * 86400e3 + 60e3);
    for (let i = 0; i < 55; i++) mk(`20261120-0000${String(i).padStart(2, '0')}-${i.toString(16).padStart(6, '0')}.jpg`, (60 - i) * 1000);
    mk('notes.txt', 30 * 86400e3);
    mk('.20261120-000000-cccccc.jpg.123.tmp', 2 * 3600e3);
    mkdirSync(join(dir, 'sub'));
    const removed = pruneInbox(dir, now);
    const left = readdirSync(dir).sort();
    assert.ok(removed.includes('20261101-000000-aaaaaa.jpg') && removed.includes('20261102-000000-bbbbbb.png'));
    assert.ok(removed.includes('.20261120-000000-cccccc.jpg.123.tmp'));
    const photos = left.filter((n) => /\.(jpg|png)$/.test(n));
    assert.equal(photos.length, 50);
    // the five oldest of the 55 recent ones went
    for (let i = 0; i < 5; i++) assert.ok(!left.includes(`20261120-0000${String(i).padStart(2, '0')}-${i.toString(16).padStart(6, '0')}.jpg`));
    assert.ok(left.includes('notes.txt') && left.includes('sub'));
    assert.deepEqual(pruneInbox(join(dir, 'missing'), now), []);
  });

  test('retention runs on every save through the route', async () => {
    const f = fake();
    const home = tempDir('rz-photo-ret-');
    const inbox = join(home, 'data', 'agents', 'inbox');
    mkdirSync(inbox, { recursive: true });
    const old = join(inbox, '20200101-000000-abcdef.jpg');
    writeFileSync(old, 'x');
    utimesSync(old, 1e9, 1e9);
    const t = await agentsServer(f, home);
    try {
      const cookie = (await pair(t)).cookie;
      await hook(t, 'claude', 'SessionStart', { session_id: 's1', cwd: '/tmp/x' }, 'ttys004');
      const r = await post(t.port, '/api/m/agents/photo?session=claude%3As1', { cookie, 'content-type': 'image/jpeg' }, JPEG);
      assert.equal(r.status, 200, r.body);
      assert.ok(!existsSync(old));
      assert.deepEqual(readdirSync(inbox), [r.json().file]);
    } finally {
      await t.close();
    }
  });
});

// ------------------------------------------------------------------ shared EXIF parser

/** A JPEG prefix: SOI, optional APP0, APP1 Exif with one IFD0 entry, then SOS. */
function exifJpeg(orientation: number, opts: { little?: boolean; type?: number; app0?: boolean; extraEntries?: number; truncateAt?: number } = {}): Uint8Array {
  const le = !!opts.little;
  const type = opts.type ?? 3;
  const u16 = (v: number) => (le ? [v & 255, v >> 8] : [v >> 8, v & 255]);
  const u32 = (v: number) => (le ? [v & 255, (v >> 8) & 255, (v >> 16) & 255, v >>> 24] : [v >>> 24, (v >> 16) & 255, (v >> 8) & 255, v & 255]);
  const entries: number[] = [];
  const n = 1 + (opts.extraEntries ?? 0);
  for (let i = 0; i < (opts.extraEntries ?? 0); i++) entries.push(...u16(0x010f), ...u16(2), ...u32(4), 0x41, 0x42, 0x43, 0);
  const value = type === 3 ? [...u16(orientation), 0, 0] : u32(orientation);
  entries.push(...u16(0x0112), ...u16(type), ...u32(1), ...value);
  const tiff = [...(le ? [0x49, 0x49] : [0x4d, 0x4d]), ...u16(42), ...u32(8), ...u16(n), ...entries, 0, 0, 0, 0];
  const app1Body = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
  const app1 = [0xff, 0xe1, (app1Body.length + 2) >> 8, (app1Body.length + 2) & 255, ...app1Body];
  const app0 = opts.app0 ? [0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0] : [];
  const bytes = [0xff, 0xd8, ...app0, ...app1, 0xff, 0xda, 0, 8, 1, 2, 3, 4, 5, 6];
  return new Uint8Array(opts.truncateAt !== undefined ? bytes.slice(0, opts.truncateAt) : bytes);
}

describe('shared/exif', () => {
  test('orientation 1..8, big and little endian, after APP0, among other tags, LONG type', () => {
    for (let o = 1; o <= 8; o++) {
      assert.equal(exifOrientation(exifJpeg(o)), o, `MM ${o}`);
      assert.equal(exifOrientation(exifJpeg(o, { little: true })), o, `II ${o}`);
    }
    assert.equal(exifOrientation(exifJpeg(6, { app0: true })), 6);
    assert.equal(exifOrientation(exifJpeg(8, { little: true, extraEntries: 3 })), 8);
    assert.equal(exifOrientation(exifJpeg(3, { type: 4 })), 3);
    // works on plain arrays too (the client feeds a Uint8Array view of an ArrayBuffer)
    assert.equal(exifOrientation(Array.from(exifJpeg(5))), 5);
  });

  test('defaults to 1 for absent, invalid, truncated or non-JPEG data; never throws', () => {
    assert.equal(exifOrientation(new Uint8Array(0)), 1);
    assert.equal(exifOrientation(JPEG), 1, 'no EXIF');
    assert.equal(exifOrientation(PNG), 1);
    assert.equal(exifOrientation(exifJpeg(0)), 1);
    assert.equal(exifOrientation(exifJpeg(9)), 1);
    for (let cut = 0; cut < exifJpeg(6).length; cut++) {
      const v = exifOrientation(exifJpeg(6, { truncateAt: cut }));
      assert.ok(v === 1 || v === 6, `cut ${cut} -> ${v}`);
    }
    // corrupted IFD offset / byte order / tag count
    const bad = exifJpeg(6);
    bad[16] = 0x7f; // IFD0 offset high byte
    assert.equal(exifOrientation(bad), 1);
    const bad2 = exifJpeg(6);
    bad2[10] = 0x41; // byte order
    assert.equal(exifOrientation(bad2), 1);
    const rnd = new Uint8Array(4096);
    let x = 12345;
    for (let k = 0; k < 200; k++) {
      for (let i = 0; i < rnd.length; i++) rnd[i] = (x = (x * 1103515245 + 12345) & 0x7fffffff) & 255;
      rnd[0] = 0xff;
      rnd[1] = 0xd8;
      const v = exifOrientation(rnd);
      assert.ok(v >= 1 && v <= 8);
    }
  });

  test('the probe JPEG embedded in the client bundle parses as orientation 6', () => {
    // the 2x1 probe embedded in the client bundle carries orientation 6
    const src = readFileSync(join(process.cwd(), 'src/client/surfaces/agents/photo.ts'), 'utf8');
    const m = /var PROBE =\s*'data:image\/jpeg;base64,' \+\s*([\s\S]*?);\n/.exec(src);
    assert.ok(m, 'probe constant found');
    const b64 = m![1]!.replace(/['+\s]/g, '');
    const probe = Buffer.from(b64, 'base64');
    assert.deepEqual([probe[0], probe[1]], [0xff, 0xd8]);
    assert.equal(exifOrientation(probe), 6);
  });

  test('orientationTransform maps the stored image upright; fitWithin scales the long side', () => {
    // apply the matrix to the stored corners and check they land inside the output canvas
    const apply = (m: number[], x: number, y: number) => [m[0]! * x + m[2]! * y + m[4]!, m[1]! * x + m[3]! * y + m[5]!];
    const w = 40;
    const h = 30;
    for (let o = 1; o <= 8; o++) {
      const t = orientationTransform(o, w, h);
      assert.deepEqual([t.width, t.height], o >= 5 ? [h, w] : [w, h]);
      for (const [x, y] of [[0, 0], [w, 0], [0, h], [w, h]] as const) {
        const [X, Y] = apply(t.m, x, y);
        assert.ok(X! >= 0 && X! <= t.width && Y! >= 0 && Y! <= t.height, `o${o} corner ${x},${y} -> ${X},${Y}`);
      }
    }
    // 6 = rotate 90° clockwise: the stored top-left corner ends top-right
    assert.deepEqual(apply(orientationTransform(6, w, h).m, 0, 0), [h, 0]);
    // 8 = rotate 90° counter-clockwise: stored top-left ends bottom-left
    assert.deepEqual(apply(orientationTransform(8, w, h).m, 0, 0), [0, w]);
    assert.deepEqual(fitWithin(4032, 3024, 1600), { width: 1600, height: 1200 });
    assert.deepEqual(fitWithin(3024, 4032, 1600), { width: 1200, height: 1600 });
    assert.deepEqual(fitWithin(800, 600, 1600), { width: 800, height: 600 });
    assert.deepEqual(fitWithin(10000, 1, 1600), { width: 1600, height: 1 });
  });
});

// ------------------------------------------------------------------ tmux: type without Enter

const tmuxBin = ['/opt/local/bin/tmux', '/opt/homebrew/bin/tmux', '/usr/local/bin/tmux'].find((p) => existsSync(p));
test('tmux: sendText without newline in background types the text and does not press Enter', { skip: !tmuxBin && 'tmux not installed' }, async () => {
  const sock = `rz-photo-${process.pid}`;
  const tm = (...a: string[]) => execFileSync(tmuxBin!, ['-L', sock, '-f', '/dev/null', ...a], { encoding: 'utf8' });
  // `read` echoes typed text and only finishes on Enter
  tm('new-session', '-d', '-s', 'rz', '-x', '120', '-y', '10', '/bin/sh -c "read line; echo GOT:$line; sleep 5"');
  try {
    const paneTty = tm('display-message', '-p', '-t', 'rz', '#{pane_tty}').trim();
    const term = createMacTerminals({ tmuxArgs: ['-L', sock, '-f', '/dev/null'], tmuxPath: tmuxBin!, apps: false });
    await term.sendText({ tty: paneTty }, terminalPath('/tmp/rz home/inbox/20261122-090507-a1b2c3.jpg') + ' ', { newline: false, background: true });
    await waitUntil(() => /jpg/.test(tm('capture-pane', '-p', '-t', 'rz')), 5000);
    const screen = tm('capture-pane', '-p', '-t', 'rz');
    assert.match(screen, /\/tmp\/rz\\ home\/inbox\/20261122-090507-a1b2c3\.jpg/);
    assert.doesNotMatch(screen, /GOT:/, 'no Enter was pressed');
  } finally {
    try {
      tm('kill-server');
    } catch {
      /* gone */
    }
  }
});
