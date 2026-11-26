/*
 * End-to-end tests of bridge/resurrection-hook (the real POSIX sh script) against
 * loopback servers with a temp RESURRECTION_HOME. Never touches the user's home.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import agentsModule from '../src/host/modules/agents/index.js';
import { DENY_PRESETS } from '../src/host/modules/agents/policy.js';
import { createLocalGuard, hmacHex, isLocalVerified, proofFor, requestSigningString, sha256Hex } from '../src/host/core/local-proof.js';
import { pair, sleep, startServer, tempDir, waitUntil, WsClient, type TestServer } from './helpers.js';

const BRIDGE = fileURLToPath(new URL('../../bridge/resurrection-hook', import.meta.url));
const SECRET = 'a'.repeat(64);

// These tests spawn the real shell bridge and measure real time, so the limits carry slack for a loaded
// machine. They still separate "returns at once" / "gives up on its own curl timeout" from "hangs":
// the bridge's own limits are ~1 s (ordinary) and ~2 s (permission), and a held request would wait minutes.
const SLACK_FAST_MS = 2500;
const SLACK_ORDINARY_GIVE_UP_MS = 4000;
const SLACK_PERMISSION_GIVE_UP_MS = 6000;

const NASTY = {
  session_id: 'nasty-1',
  cwd: '/tmp/a dir/with "quotes"',
  hook_event_name: 'PermissionRequest',
  tool_name: 'Bash',
  tool_input: {
    command: `echo '$(rm -rf ~)' "\`id\`" ; cat <<EOF\nline two \\n not a newline\n$HOME \${PATH}\nEOF`,
    description: '한글 설명 & | ; > < \\ \u0000-free \t tab',
  },
  extra: '\n\n',
};

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

function runBridge(args: string[], stdin: string, env: Record<string, string>, onSpawn?: (kill: (sig: NodeJS.Signals) => void) => void): Promise<Run> {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const child = spawn(BRIDGE, args, { env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: '/nonexistent-home', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: Number(process.hrtime.bigint() - t0) / 1e6 }));
    child.stdin.end(stdin);
    onSpawn?.((sig) => child.kill(sig));
  });
}

function makeHome(port?: number): string {
  const home = tempDir('rz-bridge-home-');
  writeFileSync(join(home, 'local-secret'), SECRET + '\n', { mode: 0o600 });
  if (port !== undefined) writeFileSync(join(home, 'config.json'), JSON.stringify({ port }, null, 2));
  return home;
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe('bridge: server down / slow', () => {
  test('server down: exits 0 fast with empty stdout (ordinary and permission events)', async () => {
    const port = await freePort();
    const home = makeHome(port);
    try {
      const a = await runBridge(['claude', 'PreToolUse'], JSON.stringify(NASTY), { RESURRECTION_HOME: home });
      const b = await runBridge(['claude', 'PermissionRequest'], JSON.stringify(NASTY), { RESURRECTION_HOME: home });
      const c = await runBridge(['codex', 'PermissionRequest'], JSON.stringify(NASTY), { RESURRECTION_HOME: home });
      for (const r of [a, b, c]) {
        assert.equal(r.code, 0);
        assert.equal(r.stdout, '');
        assert.ok(r.ms < SLACK_FAST_MS, `took ${r.ms} ms`);
      }
      console.log(`# bridge with server down: ${a.ms.toFixed(0)} ms / ${b.ms.toFixed(0)} ms / ${c.ms.toFixed(0)} ms`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('no home / no secret / bad arguments: exit 0, nothing printed (agy prints {})', async () => {
    const r1 = await runBridge(['claude', 'Stop'], '{}', { RESURRECTION_HOME: '/nonexistent/rz' });
    assert.deepEqual([r1.code, r1.stdout], [0, '']);
    const r2 = await runBridge(['evil;rm', 'Stop'], '{}', { RESURRECTION_HOME: '/nonexistent/rz' });
    assert.deepEqual([r2.code, r2.stdout], [0, '']);
    const r3 = await runBridge(['claude', 'Stop&x=1'], '{}', { RESURRECTION_HOME: '/nonexistent/rz' });
    assert.deepEqual([r3.code, r3.stdout], [0, '']);
    const r4 = await runBridge(['agy', 'Stop'], '{}', { RESURRECTION_HOME: '/nonexistent/rz' });
    assert.deepEqual([r4.code, r4.stdout], [0, '{}']);
  });

  test('hanging server: an ordinary event gives up after ~1 s, a permission request after ~2 s', async () => {
    const sockets: any[] = [];
    const srv = createServer(() => {
      /* never answer */
    });
    srv.on('connection', (s) => sockets.push(s));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as AddressInfo).port;
    const home = makeHome(port);
    try {
      const r = await runBridge(['claude', 'Notification'], '{"session_id":"x"}', { RESURRECTION_HOME: home });
      assert.equal(r.code, 0);
      assert.equal(r.stdout, '');
      assert.ok(r.ms < SLACK_ORDINARY_GIVE_UP_MS, `took ${r.ms} ms`);
      const p = await runBridge(['claude', 'PermissionRequest'], JSON.stringify(NASTY), { RESURRECTION_HOME: home });
      assert.equal(p.code, 0);
      assert.equal(p.stdout, '');
      assert.ok(p.ms < SLACK_PERMISSION_GIVE_UP_MS, `permission request took ${p.ms} ms`);
      console.log(`# bridge with a hanging server: ordinary ${r.ms.toFixed(0)} ms, permission ${p.ms.toFixed(0)} ms`);
    } finally {
      sockets.forEach((s) => s.destroy());
      srv.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('bridge: the local secret never reaches disk or argv', () => {
  function filesUnder(dir: string): string[] {
    const out: string[] = [];
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) out.push(...filesUnder(p));
      else out.push(p);
    }
    return out;
  }

  test('while a request hangs, nothing the script created contains the secret; the dir is private and removed', async () => {
    const sockets: any[] = [];
    let gotRequest = false;
    const srv = createServer(() => {
      gotRequest = true; // never answer
    });
    srv.on('connection', (s) => sockets.push(s));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as AddressInfo).port;
    const home = makeHome(port);
    const tmpRoot = tempDir('rz-bridge-tmp-');
    try {
      let kill: ((s: NodeJS.Signals) => void) | null = null;
      const run = runBridge(['claude', 'PermissionRequest'], JSON.stringify(NASTY), { RESURRECTION_HOME: home, TMPDIR: tmpRoot }, (k) => (kill = k));
      await waitUntil(() => gotRequest, 1500);
      const dirs = readdirSync(tmpRoot).filter((n) => n.startsWith('rz-hook.'));
      assert.equal(dirs.length, 1, 'one private temp dir while the request is in flight');
      assert.equal(statSync(join(tmpRoot, dirs[0]!)).mode & 0o777, 0o700);
      const files = filesUnder(tmpRoot);
      assert.ok(files.some((f) => f.endsWith('/body')), 'the body file is there');
      for (const f of files) assert.ok(!readFileSync(f, 'utf8').includes(SECRET), `secret found in ${f}`);
      kill!('SIGTERM'); // ends the wait at once (no need to sit out the 2 s limit)
      const r = await run;
      assert.deepEqual([r.code, r.stdout], [0, '']);
      assert.deepEqual(readdirSync(tmpRoot), [], 'temp dir cleaned up');
    } finally {
      sockets.forEach((s) => s.destroy());
      srv.close();
      rmSync(home, { recursive: true, force: true });
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('curl gets the secret on stdin (-K -), never in its argv; body still comes from the temp file', async () => {
    const home = makeHome(1);
    const bin = tempDir('rz-bridge-bin-');
    const rec = tempDir('rz-bridge-rec-');
    try {
      // A fake curl that records its argv (one per line) and stdin, then reports HTTP 204.
      writeFileSync(join(bin, 'curl'), `#!/bin/sh\nprintf '%s\\n' "$@" >>"${rec}/argv"\ncat >>"${rec}/stdin"\nprintf 204\n`, { mode: 0o755 });
      const r = await runBridge(['claude', 'PermissionRequest'], JSON.stringify(NASTY), {
        RESURRECTION_HOME: home,
        PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
        TMUX_PANE: '%7',
      });
      assert.deepEqual([r.code, r.stdout], [0, '']);
      const argv = readFileSync(join(rec, 'argv'), 'utf8');
      const stdin = readFileSync(join(rec, 'stdin'), 'utf8');
      assert.ok(!argv.includes(SECRET), 'secret not in curl argv');
      assert.ok(!stdin.includes(SECRET), 'the secret itself is not sent at all (signed request)');
      assert.match(argv, /^-q\n/, '-q stays first (ignore ~/.curlrc)');
      assert.match(argv, /\n-K\n-\n/);
      assert.match(argv, /\n--data-binary\n@.*\/body\n/);
      assert.ok(stdin.includes('header = "X-RZ-Tmux-Pane: %7"'));
      assert.ok(stdin.includes('header = "X-RZ-Wait: 1"'));
      // The signature in the piped config is the HMAC Node computes for the same request.
      const h = (name: string) => new RegExp(`header = "${name}: ([^"]*)"`).exec(stdin)?.[1] ?? '';
      const bodySha = sha256Hex(JSON.stringify(NASTY));
      assert.equal(h('X-RZ-Auth-Body'), bodySha);
      assert.match(h('X-RZ-Auth-Nonce'), /^[0-9a-f]{32}$/);
      assert.ok(Math.abs(Number(h('X-RZ-Auth-Ts')) - Date.now() / 1000) < 30);
      assert.equal(h('X-RZ-Auth-Sig'), hmacHex(SECRET, requestSigningString('POST', '/local/agents/hook?agent=claude&event=PermissionRequest', h('X-RZ-Auth-Ts'), h('X-RZ-Auth-Nonce'), bodySha)));
    } finally {
      for (const d of [home, bin, rec]) rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('bridge: payload integrity and terminal identity', () => {
  let srv: Server;
  let port: number;
  let home: string;
  const seen: Array<{ req: IncomingMessage; body: Buffer }> = [];
  before(async () => {
    srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        seen.push({ req, body: Buffer.concat(chunks) });
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    port = (srv.address() as AddressInfo).port;
    home = makeHome(port);
  });
  after(() => {
    srv.close();
    rmSync(home, { recursive: true, force: true });
  });

  test('nasty JSON (quotes, $(), backticks, newlines, unicode) arrives byte for byte', async () => {
    const raw = JSON.stringify(NASTY, null, 2) + '\n\n'; // keep newlines and trailing blank lines
    seen.length = 0;
    const r = await runBridge(['claude', 'PreToolUse'], raw, {
      RESURRECTION_HOME: home,
      TERM_PROGRAM: 'iTerm.app',
      ITERM_SESSION_ID: 'w0t1p0:ABCDEF-1234',
      TMUX_PANE: '%3',
      TMUX: '/private/tmp/tmux-501/default,123,0',
      TERM_SESSION_ID: 'evil"\nX-Injected: 1',
    });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
    assert.equal(seen.length, 1);
    const { req, body } = seen[0]!;
    assert.equal(body.toString('utf8'), raw, 'body is the exact stdin bytes');
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/local/agents/hook?agent=claude&event=PreToolUse');
    assert.equal(req.headers['x-resurrection-local'], undefined, 'the secret is never sent');
    const ts = String(req.headers['x-rz-auth-ts']);
    const nonce = String(req.headers['x-rz-auth-nonce']);
    assert.equal(req.headers['x-rz-auth-body'], sha256Hex(raw));
    assert.equal(req.headers['x-rz-auth-sig'], hmacHex(SECRET, requestSigningString('POST', req.url!, ts, nonce, sha256Hex(raw))));
    assert.equal(req.headers['x-rz-wait'], '0');
    assert.equal(req.headers['x-rz-term-program'], 'iTerm.app');
    assert.equal(req.headers['x-rz-iterm-session'], 'w0t1p0:ABCDEF-1234');
    assert.equal(req.headers['x-rz-tmux-pane'], '%3');
    assert.equal(req.headers['x-rz-tmux'], '/private/tmp/tmux-501/default,123,0');
    assert.equal(req.headers['x-rz-term-session'], 'evilX-Injected:1', 'unsafe characters stripped, no header injection');
    assert.equal(req.headers['x-injected'], undefined);
    assert.match(String(req.headers['x-rz-hook-pid']), /^\d+$/);
  });

  test('AGY reports the agent PID when its hook shell also has a terminal', async () => {
    const bin = tempDir('rz-agy-ps-');
    try {
      writeFileSync(join(bin, 'ps'), [
        '#!/bin/sh',
        'for arg do pid=$arg; done',
        'case "$pid" in',
        "  44101) echo '44102 ttys004 /bin/sh' ;;",
        "  44102) echo '44103 ttys004 /usr/local/bin/agy' ;;",
        "  *) echo '44101 ttys004 /bin/sh' ;;",
        'esac',
      ].join('\n'), { mode: 0o755 });
      seen.length = 0;
      const result = await runBridge(['agy', 'Stop'], '{"conversationId":"agy-test"}', {
        RESURRECTION_HOME: home,
        PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
      });
      assert.equal(result.code, 0);
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.req.headers['x-rz-pid'], '44102');
      assert.equal(seen[0]!.req.headers['x-rz-tty'], 'ttys004');
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test('AGY is found when its executable path contains spaces', async () => {
    const bin = tempDir('rz-agy-ps-space-');
    try {
      writeFileSync(join(bin, 'ps'), [
        '#!/bin/sh',
        'for arg do pid=$arg; done',
        'case "$pid" in',
        "  44201) echo '  44202 ttys005 /bin/sh' ;;",
        "  44202) echo '  44203 ttys005 /Applications/My Tools/agy' ;;",
        "  *) echo '  44201 ttys005 /bin/sh' ;;",
        'esac',
      ].join('\n'), { mode: 0o755 });
      seen.length = 0;
      const result = await runBridge(['agy', 'Stop'], '{"conversationId":"agy-space"}', {
        RESURRECTION_HOME: home,
        PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
      });
      assert.equal(result.code, 0);
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.req.headers['x-rz-pid'], '44202');
      assert.equal(seen[0]!.req.headers['x-rz-tty'], 'ttys005');
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test('ordinary events return immediately', async () => {
    const times: number[] = [];
    for (let i = 0; i < 5; i++) times.push((await runBridge(['codex', 'Stop'], '{"session_id":"x"}', { RESURRECTION_HOME: home })).ms);
    const max = Math.max(...times);
    assert.ok(max < SLACK_FAST_MS, `max ${max} ms`);
    console.log(`# bridge ordinary event round trip: ${times.map((t) => t.toFixed(0)).join(', ')} ms`);
  });

  test('port comes from runtime.json of a live server before config.json', async () => {
    seen.length = 0;
    const other = makeHome(1); // wrong port in config
    try {
      writeFileSync(join(other, 'runtime.json'), JSON.stringify({ pid: process.pid, port, startedAt: Date.now() }));
      await runBridge(['claude', 'Stop'], '{}', { RESURRECTION_HOME: other });
      assert.equal(seen.length, 1, 'live runtime.json port used');
      // A dead pid: runtime.json is stale and ignored (config port 1 → nothing arrives).
      writeFileSync(join(other, 'runtime.json'), JSON.stringify({ pid: 99999999, port, startedAt: Date.now() }));
      await runBridge(['claude', 'Stop'], '{}', { RESURRECTION_HOME: other });
      assert.equal(seen.length, 1, 'stale runtime.json ignored');
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  test('port comes from config.json; RESURRECTION_PORT overrides it', async () => {
    seen.length = 0;
    const other = makeHome(1); // wrong port in config
    try {
      await runBridge(['claude', 'Stop'], '{}', { RESURRECTION_HOME: other, RESURRECTION_PORT: String(port) });
      assert.equal(seen.length, 1);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});

describe('bridge: only a server that proves the secret can decide', () => {
  const DECISION = '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}';
  /** A squatter on the port: answers every request with `respond`. */
  async function squatter(respond: (req: IncomingMessage, body: Buffer, res: import('node:http').ServerResponse) => void): Promise<{ port: number; hits: string[]; close(): void }> {
    const hits: string[] = [];
    const srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        hits.push(String(req.url));
        respond(req, Buffer.concat(chunks), res);
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    return { port: (srv.address() as AddressInfo).port, hits, close: () => srv.close() };
  }

  test('200 + decision without a proof: no decision printed', async () => {
    const s = await squatter((_q, _b, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(DECISION));
    const home = makeHome(s.port);
    try {
      const r = await runBridge(['claude', 'PermissionRequest'], JSON.stringify(NASTY), { RESURRECTION_HOME: home });
      assert.deepEqual([r.code, r.stdout], [0, '']);
      assert.equal(s.hits.length, 1);
    } finally {
      s.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a proof made with another secret (server of a different home): no decision', async () => {
    const other = 'b'.repeat(64);
    const s = await squatter((req, _b, res) => {
      const nonce = String(req.headers['x-rz-auth-nonce']);
      res.writeHead(200, { 'X-RZ-Proof': proofFor(other, nonce, 200, DECISION) }).end(DECISION);
    });
    const home = makeHome(s.port);
    try {
      const r = await runBridge(['codex', 'PermissionRequest'], JSON.stringify(NASTY), { RESURRECTION_HOME: home });
      assert.deepEqual([r.code, r.stdout], [0, '']);
    } finally {
      s.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a proof for a different body or a replayed proof: no decision', async () => {
    let first: string | null = null;
    const s = await squatter((req, _b, res) => {
      const nonce = String(req.headers['x-rz-auth-nonce']);
      // Proof of an innocuous body, attached to an "allow".
      const proof = first ?? proofFor(SECRET, nonce, 200, '{"x":1}');
      first = first ?? proofFor(SECRET, nonce, 200, DECISION);
      res.writeHead(200, { 'X-RZ-Proof': proof }).end(DECISION);
    });
    const home = makeHome(s.port);
    try {
      const a = await runBridge(['claude', 'PermissionRequest'], JSON.stringify(NASTY), { RESURRECTION_HOME: home });
      assert.deepEqual([a.code, a.stdout], [0, ''], 'proof bound to another body');
      const b = await runBridge(['claude', 'PermissionRequest'], JSON.stringify(NASTY), { RESURRECTION_HOME: home });
      assert.deepEqual([b.code, b.stdout], [0, ''], 'proof bound to an earlier nonce');
    } finally {
      s.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('202 without a proof: the bridge does not wait and prints nothing', async () => {
    const s = await squatter((req, _b, res) => {
      if (String(req.url).includes('/wait')) res.writeHead(200).end(DECISION);
      else res.writeHead(202, { 'Content-Type': 'application/json' }).end('{"wait":"abcdef"}');
    });
    const home = makeHome(s.port);
    try {
      const r = await runBridge(['claude', 'PermissionRequest'], JSON.stringify(NASTY), { RESURRECTION_HOME: home });
      assert.deepEqual([r.code, r.stdout], [0, '']);
      assert.equal(s.hits.length, 1, 'never went on to /wait');
      assert.ok(r.ms < SLACK_FAST_MS);
    } finally {
      s.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a correct proof (Node HMAC) is accepted by the shell HMAC: the decision is printed', async () => {
    const guard = createLocalGuard({ secret: SECRET });
    const srv = createServer((req, res) => {
      if (!guard.request(req, res)) return;
      // The guard verified the signature (an in-memory mark, never a header carrying the secret).
      assert.equal(isLocalVerified(req), true);
      assert.equal(req.headers['x-resurrection-local'], undefined);
      req.resume();
      req.on('end', () => res.writeHead(200, { 'Content-Type': 'application/json' }).end(DECISION));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const home = makeHome((srv.address() as AddressInfo).port);
    try {
      const r = await runBridge(['claude', 'PermissionRequest'], JSON.stringify(NASTY), { RESURRECTION_HOME: home });
      assert.deepEqual([r.code, r.stdout], [0, DECISION]);
    } finally {
      srv.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('odd secrets (short, long, with a "6" that XORs to NUL) still interoperate', async () => {
    for (const secret of ['6'.repeat(32), '0123456789abcdef'.repeat(4) + 'ff', 'Z'.repeat(150)]) {
      const guard = createLocalGuard({ secret });
      const srv = createServer((req, res) => {
        if (!guard.request(req, res)) return;
        req.resume();
        req.on('end', () => res.writeHead(200).end(DECISION));
      });
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
      const home = makeHome((srv.address() as AddressInfo).port);
      writeFileSync(join(home, 'local-secret'), secret + '\n');
      try {
        const r = await runBridge(['claude', 'PermissionRequest'], '{"session_id":"s"}', { RESURRECTION_HOME: home });
        assert.equal(r.stdout, DECISION, `secret of length ${secret.length}`);
      } finally {
        srv.close();
        rmSync(home, { recursive: true, force: true });
      }
    }
  });
});

describe('bridge: any openssl implementation, and missing tools', () => {
  const DECISION = '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}';
  const REAL_OPENSSL = '/usr/bin/openssl';

  /** A directory with an `openssl` that prints `dgst -sha256` the way another implementation does. */
  function fakeOpenssl(format: 'libressl' | 'openssl3' | 'r-flag' | 'noisy'): string {
    const bin = tempDir('rz-bridge-ossl-');
    const line = { libressl: '"(stdin)= $h"', openssl3: '"SHA2-256(stdin)= $h"', 'r-flag': '"$h *stdin"', noisy: '"warning: using default provider\\nSHA2-256(stdin)= $h"' }[format];
    writeFileSync(join(bin, 'openssl'), `#!/bin/sh\nh=$(${REAL_OPENSSL} dgst -sha256 -r | cut -c1-64)\nprintf '%b\\n' ${line.replace(/\$h/g, '$h')}\n`, { mode: 0o755 });
    return bin;
  }

  async function provingServer(): Promise<{ port: number; close(): void }> {
    const guard = createLocalGuard({ secret: SECRET });
    const srv = createServer((req, res) => {
      if (!guard.request(req, res)) return;
      req.resume();
      req.on('end', () => res.writeHead(200, { 'Content-Type': 'application/json' }).end(DECISION));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    return { port: (srv.address() as AddressInfo).port, close: () => srv.close() };
  }

  for (const format of ['libressl', 'openssl3', 'r-flag', 'noisy'] as const) {
    test(`signing and proof checking work with openssl printing "${format}" output`, async () => {
      const bin = fakeOpenssl(format);
      const s = await provingServer();
      const home = makeHome(s.port);
      try {
        const r = await runBridge(['claude', 'PermissionRequest'], JSON.stringify(NASTY), { RESURRECTION_HOME: home, PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` });
        assert.deepEqual([r.code, r.stdout], [0, DECISION]);
      } finally {
        s.close();
        for (const d of [home, bin]) rmSync(d, { recursive: true, force: true });
      }
    });
  }

  test('a real OpenSSL 3 (when one is installed) works too', async (ctx) => {
    const candidates = ['/opt/homebrew/opt/openssl@3/bin', '/usr/local/opt/openssl@3/bin', '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
    let dir: string | null = null;
    for (const c of candidates) {
      try {
        const v = execFileSync(join(c, 'openssl'), ['version'], { encoding: 'utf8' });
        if (/^OpenSSL 3\./.test(v)) {
          dir = c;
          break;
        }
      } catch {
        /* not here */
      }
    }
    if (!dir) return ctx.skip('no OpenSSL 3 on this machine');
    const s = await provingServer();
    const home = makeHome(s.port);
    try {
      const r = await runBridge(['claude', 'PermissionRequest'], JSON.stringify(NASTY), { RESURRECTION_HOME: home, PATH: `${dir}:/usr/bin:/bin:/usr/sbin:/sbin` });
      assert.deepEqual([r.code, r.stdout], [0, DECISION]);
    } finally {
      s.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('an openssl that prints nothing useful: no decision, exit 0, the reason on stderr with RESURRECTION_HOOK_DEBUG=1', async () => {
    const bin = tempDir('rz-bridge-ossl-');
    writeFileSync(join(bin, 'openssl'), '#!/bin/sh\ncat >/dev/null\necho "error: no such algorithm" >&2\nexit 1\n', { mode: 0o755 });
    const s = await provingServer();
    const home = makeHome(s.port);
    try {
      const env = { RESURRECTION_HOME: home, PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` };
      const quiet = await runBridge(['claude', 'PermissionRequest'], JSON.stringify(NASTY), env);
      assert.deepEqual([quiet.code, quiet.stdout, quiet.stderr], [0, '', '']);
      const loud = await runBridge(['claude', 'PermissionRequest'], JSON.stringify(NASTY), { ...env, RESURRECTION_HOOK_DEBUG: '1' });
      assert.deepEqual([loud.code, loud.stdout], [0, '']);
      assert.match(loud.stderr, /openssl produced no SHA-256 digest/);
    } finally {
      s.close();
      for (const d of [home, bin]) rmSync(d, { recursive: true, force: true });
    }
  });

  test('a required tool missing from PATH: no decision, exit 0; agy still prints {}; the name of the tool on stderr when debugging', async () => {
    // A PATH with everything the script needs except curl.
    const bin = tempDir('rz-bridge-nocurl-');
    for (const t of ['sh', 'cat', 'openssl', 'od', 'tr', 'cut', 'sed', 'mktemp', 'date', 'head', 'tail', 'ps', 'rm', 'kill']) {
      for (const d of ['/bin', '/usr/bin']) {
        try {
          statSync(join(d, t));
          symlinkSync(join(d, t), join(bin, t));
          break;
        } catch {
          /* next dir */
        }
      }
    }
    const home = makeHome(1);
    try {
      const env = { RESURRECTION_HOME: home, PATH: bin };
      const a = await runBridge(['claude', 'PermissionRequest'], JSON.stringify(NASTY), { ...env, RESURRECTION_HOOK_DEBUG: '1' });
      assert.deepEqual([a.code, a.stdout], [0, '']);
      assert.match(a.stderr, /required tool not found in PATH: curl/);
      const b = await runBridge(['agy', 'Stop'], '{}', env);
      assert.deepEqual([b.code, b.stdout], [0, '{}']);
    } finally {
      for (const d of [home, bin]) rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('bridge ↔ agents module (real server, loopback, temp home)', () => {
  let t: TestServer;
  let ws: WsClient;
  before(async () => {
    // includeHeadless: the bridge reports the terminal of the agent by walking up its parent chain to the first
    // process with a controlling terminal. A CI runner (and any daemon) has none, and the tablet list then hides
    // such a session as "headless" (view.ts). These tests are about delivery, so they must not depend on whether
    // the machine running them happens to have a terminal in its ancestry.
    const home = tempDir('rz-agents-home-');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ modules: { agents: { claudeBin: false, codexHome: false, tabletRecentMs: 0, includeHeadless: true, tabletApprove: true } } }));
    t = await startServer({ home, modules: [agentsModule] });
    const { cookie } = await pair(t);
    ws = new WsClient(`ws://127.0.0.1:${t.port}/ws`, { cookie });
    await ws.waitFor((m) => m.t === 'state');
  });
  after(async () => {
    ws.close();
    await t.close();
  });

  const env = () => ({ RESURRECTION_HOME: t.home, RESURRECTION_PORT: String(t.port) });
  const requestsPatch = (pred: (v: any[]) => boolean) => (m: any) => m.t === 'patch' && m.slice === 'agents.requests' && Array.isArray(m.value) && pred(m.value);

  test('ordinary event: 204 at once, session appears on the tablet', async () => {
    const r = await runBridge(['claude', 'UserPromptSubmit'], JSON.stringify({ session_id: 'e2e-1', cwd: '/w/e2e', prompt: 'hello' }), env());
    assert.deepEqual([r.code, r.stdout], [0, '']);
    const m = await ws.waitFor((x) => x.t === 'patch' && x.slice === 'agents' && x.value.sessions.some((s: any) => s.key === 'claude:e2e-1'));
    const s = m.value.sessions.find((x: any) => x.key === 'claude:e2e-1');
    assert.equal(s.status, 'working');
    assert.equal(s.project, 'e2e');
  });

  test('permission request blocks until the tablet approves, then prints the decision verbatim', async () => {
    const payload = { ...NASTY, session_id: 'e2e-perm' };
    let exited = false;
    const run = runBridge(['claude', 'PermissionRequest'], JSON.stringify(payload), env()).then((r) => {
      exited = true;
      return r;
    });
    const m = await ws.waitFor(requestsPatch((v) => v.some((r) => r.sessionKey === 'claude:e2e-perm')), 5000);
    const req = m.value.find((r: any) => r.sessionKey === 'claude:e2e-perm');
    assert.equal(req.actionable, true);
    assert.deepEqual(
      req.fields,
      [
        { key: 'command', text: NASTY.tool_input.command },
        { key: 'description', text: NASTY.tool_input.description },
      ],
      'tablet sees the full, intact tool input',
    );
    await sleep(700);
    assert.equal(exited, false, 'bridge is still waiting');
    ws.send({ t: 'act', id: 'ap1', module: 'agents', name: 'approve', args: { requestId: req.id } });
    const ack = await ws.waitFor((x) => x.t === 'ack' && x.id === 'ap1');
    assert.equal(ack.ok, true);
    const r = await run;
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}');
    // A second answer is late.
    ws.send({ t: 'act', id: 'ap2', module: 'agents', name: 'deny', args: { requestId: req.id } });
    const ack2 = await ws.waitFor((x) => x.t === 'ack' && x.id === 'ap2');
    assert.equal(ack2.result.ok, false);
    assert.equal(ack2.result.reason, 'late');
  });

  test('deny with a fixed message by index (codex in away mode)', async () => {
    ws.send({ t: 'act', id: 'aw1', module: 'agents', name: 'away', args: { on: true } });
    await ws.waitFor((x) => x.t === 'ack' && x.id === 'aw1');
    const run = runBridge(['codex', 'PermissionRequest'], JSON.stringify({ session_id: 'cx-1', cwd: '/w/cx', tool_name: 'Bash', tool_input: { command: 'cargo publish' } }), env());
    const m = await ws.waitFor(requestsPatch((v) => v.some((r) => r.sessionKey === 'codex:cx-1' && r.actionable)), 5000);
    const req = m.value.find((r: any) => r.sessionKey === 'codex:cx-1');
    // Free text over the tablet's own channel is refused; the hook keeps waiting.
    ws.send({ t: 'act', id: 'dn0', module: 'agents', name: 'deny', args: { requestId: req.id, message: '배포는 하지 마세요' } });
    const refused = await ws.waitFor((x) => x.t === 'ack' && x.id === 'dn0');
    assert.equal(refused.result.ok, false);
    assert.equal(refused.result.reason, 'bad-request');
    ws.send({ t: 'act', id: 'dn1', module: 'agents', name: 'deny', args: { requestId: req.id, preset: 1 } });
    const r = await run;
    assert.deepEqual(JSON.parse(r.stdout), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: DENY_PRESETS[1]!.message } } });
    ws.send({ t: 'act', id: 'aw2', module: 'agents', name: 'away', args: { on: false } });
    await ws.waitFor((x) => x.t === 'ack' && x.id === 'aw2');
  });

  test('agent kills the waiting hook (prompt answered at the keyboard): card retired, no output', async () => {
    let kill: ((s: NodeJS.Signals) => void) | null = null;
    const run = runBridge(['claude', 'PermissionRequest'], JSON.stringify({ session_id: 'e2e-kill', cwd: '/w/k', tool_name: 'Bash', tool_input: { command: 'make' } }), env(), (k) => (kill = k));
    await ws.waitFor(requestsPatch((v) => v.some((r) => r.sessionKey === 'claude:e2e-kill')), 5000);
    // The card is registered before the bridge has read the 202. A TERM in that gap would only be noticed by the
    // server's pickup timeout (5 s), which is a different path. Wait until the bridge is really parked on /wait
    // (its curl child has the wait URL in argv), which is the state "answered at the keyboard" interrupts.
    await waitUntil(() => {
      try {
        return execFileSync('ps', ['-axo', 'command='], { encoding: 'utf8' }).includes(`127.0.0.1:${t.port}/local/agents/wait?token=`);
      } catch {
        return false;
      }
    }, 5000);
    const t0 = Date.now();
    kill!('SIGTERM');
    const r = await run;
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
    assert.ok(Date.now() - t0 < SLACK_FAST_MS, 'TERM interrupts the wait at once');
    await waitUntil(() => {
      const v = t.server.store.get('agents.requests') as any[];
      return Array.isArray(v) && !v.some((x) => x.sessionKey === 'claude:e2e-kill');
    }, 3000);
  });

  test('status line ingestion → agents.usage slice', async () => {
    const r = await runBridge(
      ['claude', 'statusline'],
      JSON.stringify({ session_id: 'e2e-1', context_window: { used_percentage: 37 }, cost: { total_cost_usd: 0.5 }, rate_limits: { five_hour: { used_percentage: 64, resets_at: 1795300000 } } }),
      env(),
    );
    assert.equal(r.stdout, '');
    await waitUntil(() => {
      const u = t.server.store.get('agents.usage') as any;
      return !!u?.claude && u.claude.limits[0]?.pct === 64;
    });
    const s = (t.server.store.get('agents') as any).sessions.find((x: any) => x.key === 'claude:e2e-1');
    assert.equal(s.contextPct, 37);
  });

  test('without a connected tablet the permission hook returns at once', async () => {
    ws.close();
    await waitUntil(() => (t.server.store.get('agents') as any) && t.server.listDevices().every((d) => !d.connected), 3000);
    const r = await runBridge(['claude', 'PermissionRequest'], JSON.stringify({ session_id: 'e2e-alone', tool_name: 'Bash', tool_input: { command: 'ls' } }), env());
    assert.deepEqual([r.code, r.stdout], [0, '']);
    assert.ok(r.ms < SLACK_FAST_MS, `took ${r.ms} ms`);
  });
});
