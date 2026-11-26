/*
 * `npm start` — run the host server.
 *
 * Flags: --port <n>  --host <addr>   (override config.json), -h/--help
 * Env:   RESURRECTION_HOME, RESURRECTION_LOG=debug|info|warn|error,
 *        RESURRECTION_NO_OPEN=1 (never open the pairing page nor show notifications)
 * Keys:  Enter → mint a new pairing code (terminal only), Ctrl+C → shut down
 *
 * In a terminal it prints the tablet URL, the Mac management page address
 * (http://localhost:<port>, opens without a ticket when typed) and, while no
 * device is paired, a pairing code with its QR. Module start lines are left out
 * there (RESURRECTION_LOG=debug shows them); log times are local. Under launchd (stdout not a TTY) it prints neither
 * code nor QR, only where to get them (`npm run pair`): logs must not hold codes.
 *
 * Writes <home>/runtime.json (pid, port) once listening so helper commands and
 * the hook bridge find this server, and removes it on exit. When the port is
 * taken under launchd it waits and retries instead of crash-looping.
 *
 * After starting, opens the Mac-side pairing page per config.openPairPageOnStart
 * (this file is the only place that does; createServer() never opens a browser).
 * A macOS notification announces each newly paired device.
 * When the Watch extension asks to be connected, the pairing page is opened (unless
 * one is already open; at most once per LINK_REQUEST_COOLDOWN_MS) and a notification
 * says to press "허용" there. RESURRECTION_NO_OPEN=1 disables both.
 */
import { uptime } from 'node:os';
import { join } from 'node:path';
import { ConfigFileError, configProblemLines, resolveHome } from './core/config.js';
import { classifyIPv4 } from './doctor-logic.js';
import { renderQr, rankedLanAddresses } from './core/qr.js';
import { createServer, type ResurrectionServer } from './core/server.js';
import { logPaths } from './autostart-logic.js';
import { localCall } from './local-client.js';
import { notifyLinkRequest, notifyPaired } from './notify.js';
import { decideOpenOnStart, linkRequestReaction, openInBrowser, readLastOpen, writeLastOpen } from './pair-page-open.js';
import { readRuntime, removeRuntime, writeRuntime } from './runtime.js';
import { bannerAddresses, LOG_TRIM_AT, RETRY_GIVE_UP_MS, startWithRetry, trimLogFile } from './startup.js';

const HELP = `사용법: npm start [-- --port <포트>] [-- --host <주소>]

  Resurrection을 실행합니다. 태블릿에서 열 주소와(연결된 태블릿이 없으면) 연결 QR을 보여줍니다.
  맥 관리 화면: 이 맥의 브라우저 주소창에 localhost:<포트> (기본 포트 8787, --port 로 바꿨다면 그 숫자)

  --port <포트>    듣는 포트 (기본: config.json 의 port, 처음에는 8787)
  --host <주소>    듣는 주소 (기본: 0.0.0.0, 같은 Wi-Fi의 태블릿이 접속할 수 있게)
  -h, --help       이 도움말

  환경 변수:
    RESURRECTION_HOME=<폴더>   설정·기기·연결 정보를 둘 홈 (기본 ~/.resurrection)
    RESURRECTION_NO_OPEN=1     맥 관리 화면과 알림을 저절로 띄우지 않음
    RESURRECTION_LOG=debug     로그 수준 (debug, info, warn, error)

  실행 중: Enter = 새 연결 코드, Ctrl+C = 종료
  보조 명령(npm run pair, devices, revoke, doctor)은 Resurrection을 runtime.json 으로 스스로 찾습니다.

  예:
    npm start
    npm start -- --port 8798
    RESURRECTION_HOME=~/rz-test RESURRECTION_NO_OPEN=1 npm start -- --port 8798`;

function parseArgs(argv: string[]): { port?: number; host?: string } {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP);
    process.exit(0);
  }
  const out: { port?: number; host?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
    else if (a === '--host' && argv[i + 1]) out.host = argv[++i];
    else {
      console.error(`알 수 없는 인자입니다: ${a}\n도움말: npm start -- --help`);
      process.exit(2);
    }
  }
  if (out.port !== undefined && (!Number.isInteger(out.port) || out.port < 0 || out.port > 65535)) {
    console.error('--port 값이 올바르지 않습니다 (0–65535).');
    process.exit(2);
  }
  return out;
}

const tty = !!process.stdout.isTTY;
const bold = (s: string) => (tty ? `\x1b[1m${s}\x1b[0m` : s);

function printAddresses(server: ResurrectionServer): void {
  const b = bannerAddresses(rankedLanAddresses(), server.config.host, server.port());
  if (!b.primary) {
    console.log('  이 맥에 LAN 주소가 없습니다. Wi-Fi에 연결한 뒤 npm run doctor 로 확인하세요.');
    return;
  }
  console.log('  태블릿에서 여세요:');
  console.log('');
  console.log(`      ${bold(b.primary)}`);
  console.log('');
  // VPN addresses (100.64.0.0/10, e.g. Tailscale) rarely reach a tablet on the Wi-Fi: say so instead of offering them.
  const hostOf = (url: string) => url.replace(/^http:\/\//, '').replace(/:\d+\/$/, '');
  const lan = b.others.filter((o) => classifyIPv4(hostOf(o.url)) !== 'cgnat');
  const vpn = b.others.filter((o) => classifyIPv4(hostOf(o.url)) === 'cgnat');
  if (lan.length) console.log(`  안 되면: ${lan.map((o) => `${o.url} (${o.iface})`).join('  ')}`);
  if (vpn.length) console.log(`  ${vpn.map((o) => o.url).join('  ')} 는 VPN 주소 — 태블릿에서는 보통 안 됩니다.`);
}

/** Where the Mac's own management page is: typed into this Mac's address bar it opens without a ticket. */
function printMacPage(server: ResurrectionServer): void {
  console.log(`  맥 관리 화면: ${bold(`http://localhost:${server.port()}`)}  (이 맥의 브라우저 주소창에 입력)`);
}

/** Terminal only: a fresh pairing code, its URL and QR. */
function printPairing(server: ResurrectionServer): void {
  const code = server.mintPairingCode();
  const b = bannerAddresses(rankedLanAddresses(), server.config.host, server.port());
  const base = b.primary ?? `http://127.0.0.1:${server.port()}/`;
  const url = `${base}pair?c=${code.code}`;
  const minutes = Math.round((code.expiresAt - Date.now()) / 60000);
  console.log('');
  console.log(`  연결 코드: ${code.code}  (${minutes}분 동안 한 번만 유효)`);
  console.log(`  연결 주소: ${url}`);
  console.log('');
  console.log(renderQr(url));
  console.log('  태블릿의 카메라로 QR을 찍거나, 브라우저에서 위 주소를 여세요.');
  console.log('  Enter: 새 연결 코드 · Ctrl+C: 종료');
  console.log('');
}

/** Open the pairing page in the default browser if the settings say so. Never throws. */
async function maybeOpenPairPage(server: ResurrectionServer): Promise<void> {
  try {
    const now = Date.now();
    const bootAt = now - Math.round(uptime() * 1000);
    const stamp = join(server.paths.data, 'pair-page-opened.json');
    const d = decideOpenOnStart({
      mode: server.config.openPairPageOnStart,
      pairedDevices: server.listDevices().length,
      env: process.env,
      now,
      bootAt,
      lastOpen: readLastOpen(stamp),
    });
    if (!d.open) {
      if (d.reason === 'recent') console.log(`  (방금 맥 관리 화면을 열었으므로 이번에는 열지 않습니다. 필요하면 http://localhost:${server.port()})`);
      return;
    }
    const { url } = server.mintConsoleTicket();
    if (await openInBrowser(url)) {
      writeLastOpen(stamp, { at: now, bootAt });
      console.log('  브라우저에 맥 관리 화면을 열었습니다.');
    } else {
      console.log(`  브라우저를 열지 못했습니다. 이 맥의 브라우저 주소창에 이 주소를 입력하세요: localhost:${server.port()}`);
    }
  } catch (err) {
    console.error('  맥 관리 화면을 여는 중 오류:', err);
  }
}

function busyMessage(home: string, port: number): string {
  const rt = readRuntime(home);
  if (rt && rt.pid !== process.pid && rt.port === port) {
    return `이 홈의 Resurrection(pid ${rt.pid})이 이미 이 포트(${port})를 쓰고 있습니다. 그 Resurrection을 그대로 쓰면 됩니다(자동 시작과 npm start 를 함께 쓰면 이렇게 됩니다).`;
  }
  return `다른 프로그램이 이 포트(${port})를 쓰고 있습니다. 실행 중인 Resurrection이 있는지 확인하거나(npm run doctor) --port 로 다른 포트를 지정하세요.`;
}

/** Terminal only: what to do next after "port in use" (the launchd log keeps the plain message). */
function busyNext(home: string, port: number): string {
  const rt = readRuntime(home);
  if (rt && rt.pid !== process.pid && rt.port === port) {
    return `  다음: 이 창은 닫아도 됩니다. 맥 관리 화면은 http://localhost:${port}, 상태는 npm run status.`;
  }
  return `  다음: lsof -nP -iTCP:${port} -sTCP:LISTEN 으로 그 프로그램을 확인하거나, npm start -- --port ${port + 1} 처럼 다른 포트로 실행하세요.`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const home = resolveHome();

  // launchd appends to these forever; keep them bounded (only when we are the launchd job).
  if (!tty) {
    const logs = logPaths(home);
    for (const f of [logs.out, logs.err]) {
      const cut = trimLogFile(f);
      if (cut) console.log(`  로그가 ${Math.round(LOG_TRIM_AT / 1024 / 1024)}MB를 넘어 앞부분을 지웠습니다: ${f}`);
    }
  }

  // In a terminal the module start lines are noise; RESURRECTION_LOG=debug still prints each one.
  let server: Awaited<ReturnType<typeof createServer>>;
  try {
    server = await createServer({ home, ...args, watchAssets: true, quietStartup: tty });
  } catch (err) {
    // A broken config.json is a person's typo, not a crash: say where and how to fix it, without a stack.
    if (err instanceof ConfigFileError) {
      console.error('Resurrection을 시작하지 못했습니다.');
      for (const l of configProblemLines(err.file, err.problem)) console.error(`  ${l}`);
      console.error('  고친 뒤 다시 켜세요. 무엇이 틀렸는지 다시 보려면: npm run doctor');
      process.exit(1);
    }
    throw err;
  }

  // Keep running if a module throws from a timer or an unawaited promise.
  process.on('uncaughtException', (err) => console.error('[core] 처리되지 않은 예외 (Resurrection은 계속 실행됩니다):', err));
  process.on('unhandledRejection', (err) => console.error('[core] 처리되지 않은 거부 (Resurrection은 계속 실행됩니다):', err));

  try {
    if (tty) await server.start();
    else {
      // Under launchd a taken port used to mean exit → KeepAlive restart every 10 s → a log line each time.
      await startWithRetry({
        start: () => server.start(),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        now: Date.now,
        onBusy: () => console.error(`${busyMessage(home, server.config.port)} 점점 길게 기다리며 다시 시도합니다(최대 ${RETRY_GIVE_UP_MS / 60000}분).`),
        onRecovered: (n) => console.log(`  포트가 비어 Resurrection을 시작했습니다(${n}번 기다림).`),
      });
    }
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'EADDRINUSE') {
      if (tty) {
        console.error(busyMessage(home, server.config.port));
        console.error(busyNext(home, server.config.port));
      } else console.error(`${RETRY_GIVE_UP_MS / 60000}분 동안 이 포트(${server.config.port})가 비지 않아 종료합니다.`);
    }
    else if (e.code === 'EACCES') console.error(`포트 ${server.config.port}에 바인드할 권한이 없습니다. 1024 이상의 포트를 쓰세요(--port).`);
    else console.error('Resurrection을 시작하지 못했습니다:', e);
    process.exit(1);
  }

  const pid = process.pid;
  try {
    writeRuntime(home, { pid, port: server.port(), host: server.config.host, home, startedAt: Date.now() });
  } catch (err) {
    console.error('  runtime.json 을 쓰지 못했습니다(보조 명령은 config.json 의 포트를 씁니다):', (err as Error).message);
  }
  process.on('exit', () => removeRuntime(home, pid));

  // Listening on 0.0.0.0 succeeds even when another program already holds 127.0.0.1:<port>
  // (macOS lets the more specific bind win): then the bridge, the CLI, the extension and the
  // pairing page would all reach that program instead of us. Ask ourselves over loopback.
  const self = await localCall({ port: server.port(), secret: server.localSecret, method: 'GET', path: '/local/core/status', timeoutMs: 3000 });
  const loopbackOk = self.kind === 'ok' && self.status === 200;
  if (!loopbackOk) {
    const p = server.port();
    if (self.kind === 'down') console.error(`  경고: 127.0.0.1:${p}에서 Resurrection에 닿지 않습니다(host ${server.config.host} 는 이 맥 안의 접속을 받지 않습니다).`);
    else console.error(`  경고: 127.0.0.1:${p}에서 Resurrection이 아닌 다른 프로그램이 응답합니다(${self.kind}).`);
    console.error('  코딩 에이전트 연결·npm run 명령·Chrome 확장 프로그램·맥 관리 화면은 Resurrection에 닿지 않습니다(다른 프로그램에 연결 정보를 내주지는 않습니다).');
    console.error(self.kind === 'down' ? '  다음: config.json 의 host 를 0.0.0.0 으로 두세요.' : `  다음: 그 프로그램을 끄거나(lsof -nP -iTCP:${p} -sTCP:LISTEN 로 확인) Resurrection을 --port 로 다른 포트에서 실행하세요.`);
  }

  console.log('');
  console.log(`  Resurrection이 실행 중입니다. (홈: ${home}, 포트 ${server.port()})`);
  console.log('');
  printAddresses(server);
  console.log('');
  printMacPage(server);
  if (server.build() === 'missing') console.log('  주의: 클라이언트가 빌드되지 않았습니다. npm run build를 먼저 실행하세요.');
  if (!tty) {
    console.log('  (또는 npm run pair)');
  } else {
    console.log('  이 창을 닫으면 Resurrection도 꺼집니다. 계속 켜 두려면: npm run autostart -- install');
    if (server.listDevices().length === 0) {
      printPairing(server);
    } else {
      console.log('');
      console.log('  새 태블릿 추가: Enter (또는 맥 관리 화면) · Ctrl+C: 종료');
      console.log('');
    }
  }
  // The page lives at 127.0.0.1: with someone else there it would open their page.
  if (loopbackOk) await maybeOpenPairPage(server);

  server.onPaired((d) => {
    console.log(`  태블릿 연결 완료: ${d.name}.${tty ? ' 다른 태블릿을 추가하려면 Enter를 누르세요.' : ''}`);
    void notifyPaired(d.name);
  });

  // The Chrome extension asked to be connected: someone has to press "허용" on the management page.
  const onLinkRequest = linkRequestReaction({
    consoleSeenAt: () => server.consoleSeenAt(),
    ticketUrl: () => server.mintConsoleTicket().url,
    open: (url) => openInBrowser(url),
    notify: (pageOpened) => notifyLinkRequest(pageOpened),
    env: process.env,
    log: (l) => console.log(l),
  });
  server.onExtensionLinkRequest(() => void onLinkRequest());

  if (process.stdin.isTTY) {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      if (chunk.includes('\n') || chunk.includes('\r')) printPairing(server);
    });
  }

  let shuttingDown = false;
  const shutdown = async (sig: string) => {
    if (shuttingDown) {
      process.exit(1);
    }
    shuttingDown = true;
    console.log(`\n  ${sig} — 종료합니다.`);
    const force = setTimeout(() => process.exit(1), 8000);
    force.unref();
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void main();
