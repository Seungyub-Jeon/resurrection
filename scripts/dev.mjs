#!/usr/bin/env node
/*
 * npm run dev — build, start the server, and watch src/:
 *   client changes → rebuild the client (unminified); the running server
 *                    notices the new build ID and tablets reload themselves.
 *   host/shared changes → rebuild the host and restart the server.
 * Extra arguments are passed to the server (e.g. npm run dev -- --port 9000).
 */
import { spawn, execFileSync } from 'node:child_process';
import { watch } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const passArgs = process.argv.slice(2);
let server = null;

function run(args) {
  try {
    execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), ...args], { stdio: 'inherit', cwd: root });
    return true;
  } catch {
    console.error('[dev] 빌드 실패 — 파일을 고치면 다시 시도합니다.');
    return false;
  }
}

function startServer() {
  server = spawn(process.execPath, [join(root, 'dist/src/host/main.js'), ...passArgs], { stdio: 'inherit', cwd: root });
  server.on('exit', () => (server = null));
}

function restartServer() {
  if (!server) return startServer();
  const s = server;
  s.once('exit', () => startServer());
  s.kill('SIGTERM');
}

run(['--dev']);
startServer();

let timer = null;
let pending = { host: false, client: false };
watch(join(root, 'src'), { recursive: true }, (_e, file) => {
  if (!file) return;
  const f = String(file);
  if (f.startsWith('client')) pending.client = true;
  else pending.host = true;
  if (f.startsWith('shared')) pending.client = true;
  clearTimeout(timer);
  timer = setTimeout(() => {
    const p = pending;
    pending = { host: false, client: false };
    if (p.client) run(['--client', '--dev']);
    if (p.host && run(['--host'])) restartServer();
  }, 250);
});

const stop = () => {
  if (server) server.kill('SIGTERM');
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
