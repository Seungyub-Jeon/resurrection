/*
 * Management commands that talk to a RUNNING server through the local zone:
 *
 *   npm run pair                 open the Mac console page ("맥 관리 화면") in the browser; in a terminal
 *                                also mint a code and print URL + QR (--no-open: terminal only;
 *                                RESURRECTION_NO_OPEN=1 also disables opening)
 *   npm run devices              list paired devices
 *   npm run revoke -- <id>       revoke a device
 *   npm run status [-- <module>] GET /local/<module>/status (default core), printed as JSON
 *
 * The server is found through <home>/runtime.json (written by the running
 * server), else config.json; --port overrides. Requests are signed with the
 * local secret and answers are trusted only with the server's proof
 * (local-client.ts), so the secret never goes to whatever holds the port.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homePaths, resolveHome } from './core/config.js';
import { renderQr } from './core/qr.js';
import { explainFailure, explainServerError, localCall, type LocalOutcome } from './local-client.js';
import { noOpenFromEnv, openInBrowser } from './pair-page-open.js';
import { choosePort, type PortChoice } from './runtime.js';

const HELP: Record<string, string> = {
  pair: `사용법: npm run pair [-- --no-open] [-- --port <숫자>]

  태블릿을 새로 연결합니다. 맥 브라우저에 맥 관리 화면(QR과 연결 코드)이 열리고,
  터미널에서 실행하면 연결 코드·주소·QR도 터미널에 보여줍니다.
  태블릿 카메라로 QR을 찍거나 태블릿 브라우저에서 주소를 여세요.
  (맥 관리 화면은 맥 Chrome 주소창에 {{ADDR}} 만 입력해도 열립니다.)

  --no-open        브라우저를 열지 않고 터미널에만 보여줍니다 (RESURRECTION_NO_OPEN=1 과 같음)
  --port <숫자>    주소 끝 숫자를 직접 지정 (생략하면 실행 중인 Resurrection을 스스로 찾습니다)
  -h, --help       이 도움말

  예:
    npm run pair
    npm run pair -- --no-open
    RESURRECTION_HOME=~/rz-test npm run pair -- --port 8798`,
  devices: `사용법: npm run devices [-- --port <숫자>]

  연결된 태블릿과 지금 접속해 있는지 보여줍니다.

  예:
    npm run devices`,
  status: `사용법: npm run status [-- <모듈>] [--port <숫자>]

  실행 중인 맥의 Resurrection(또는 그 모듈)의 상태를 JSON 으로 보여줍니다(개발·진단용).
  요청에는 서명을 붙이고, 진짜 Resurrection임이 증명된 응답만 보여줍니다.
  모듈: core(기본), agents, media 등 /local/<모듈>/status 가 있는 모듈.

  예:
    npm run status
    npm run status -- agents
    npm run status -- media`,
  revoke: `사용법: npm run revoke -- <기기 id> [--port <숫자>]

  태블릿 연결을 해제합니다. 해제된 태블릿은 바로 끊기고, 다시 쓰려면 다시 연결해야 합니다.
  기기 id 는 npm run devices 로 확인합니다.

  예:
    npm run revoke -- a1b2c3d4`,
};

/** A command's help with the address filled in: the port this command would use, else "(기본 8787)". */
export function helpText(cmd: string, argv: string[], home = resolveHome()): string {
  let addr = 'localhost:8787';
  let note = '(기본 포트. --port 로 켰다면 그 숫자)';
  try {
    const flag = parsePortFlag(argv);
    const c = choosePort(home, flag === 'bad' ? undefined : flag);
    addr = `localhost:${c.port}`;
    note = c.source === 'runtime' ? '(지금 켜져 있는 Resurrection의 주소)' : c.source === 'flag' ? '' : c.source === 'config' ? '(설정의 포트. --port 로 켰다면 그 숫자)' : '(기본 포트. --port 로 켰다면 그 숫자)';
  } catch {
    /* keep the default wording */
  }
  return (HELP[cmd] ?? '').replace('{{ADDR}}', note ? `${addr} ${note}` : addr);
}

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleString('ko-KR');
}

function usageAll(): string {
  return '사용법: npm run pair [-- --no-open] | npm run devices | npm run revoke -- <id> | npm run status [-- <모듈>]   (각 명령 뒤에 -- --help)';
}

export function parsePortFlag(argv: string[]): number | undefined | 'bad' {
  const i = argv.indexOf('--port');
  if (i < 0) return undefined;
  const n = Number(argv[i + 1]);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 'bad';
}

function fail(o: Exclude<LocalOutcome, { kind: 'ok' }>, choice: PortChoice, home: string): never {
  for (const l of explainFailure(o, choice, home)) console.error(`  ${l}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0] ?? '';
  if (!HELP[cmd]) {
    if (argv.includes('--help') || argv.includes('-h') || !cmd) {
      console.log(usageAll());
      process.exit(0);
    }
    console.error(usageAll());
    process.exit(2);
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(helpText(cmd, argv));
    process.exit(0);
  }
  const flagPort = parsePortFlag(argv);
  if (flagPort === 'bad') {
    console.error('  --port 값이 올바르지 않습니다 (1–65535 사이의 숫자).');
    process.exit(2);
  }
  const home = resolveHome();
  const paths = homePaths(home);
  if (!existsSync(paths.localSecret)) {
    console.error(`  이 맥의 Resurrection을 아직 한 번도 켜지 않았습니다 (${paths.localSecret} 없음).`);
    console.error('  다음: npm start 로 한 번 켜세요. 다른 홈 폴더를 쓴다면 RESURRECTION_HOME 을 맞추세요.');
    process.exit(1);
  }
  const secret = readFileSync(paths.localSecret, 'utf8').trim();
  const choice = choosePort(home, flagPort);
  const call = (method: string, path: string) => localCall({ port: choice.port, secret, method, path });

  if (cmd === 'pair') {
    const tty = !!process.stdout.isTTY;
    const open = !argv.includes('--no-open') && !noOpenFromEnv(process.env);
    // A terminal shows the code and QR; otherwise (piped, logged) only the browser page does,
    // so no code ends up in a file.
    if (tty || !open) {
      const r = await call('POST', '/local/core/pair');
      if (r.kind !== 'ok') fail(r, choice, home);
      if (r.status !== 200) {
        console.error(`  ${explainServerError(r.status, r.body)}`);
        process.exit(1);
      }
      if (tty) {
        console.log(`\n  연결 코드: ${r.body.code}  (${fmtTime(r.body.expiresAt)}까지, 한 번만 유효)`);
        console.log(`  태블릿에서 열 주소: ${r.body.urls[0]}\n`);
        console.log(renderQr(r.body.urls[0]));
      } else {
        console.log('  새 연결 코드를 만들었습니다. 코드와 QR은 터미널에서 npm run pair 를 실행하면 보입니다.');
      }
    }
    if (open) {
      const t = await call('POST', '/local/core/console-ticket');
      if (t.kind !== 'ok') fail(t, choice, home);
      if (t.status === 200 && t.body && typeof t.body.url === 'string' && (await openInBrowser(t.body.url))) {
        console.log('  브라우저에 맥 관리 화면을 열었습니다.' + (tty ? ' (터미널만 쓰려면 --no-open)' : ''));
      } else if (t.status === 200 && t.body && typeof t.body.url === 'string') {
        console.log(`  브라우저를 열지 못했습니다. 맥 Chrome에서 이 주소를 여세요(3분 안에 한 번만 유효):\n  ${t.body.url}\n  (또는 주소창에 localhost:${choice.port})`);
      } else {
        console.log('  맥 관리 화면을 열 수 없습니다(실행 중인 Resurrection이 옛 버전일 수 있습니다. 다시 시작하세요).');
      }
    }
  } else if (cmd === 'devices') {
    const r = await call('GET', '/local/core/devices');
    if (r.kind !== 'ok') fail(r, choice, home);
    if (r.status !== 200) {
      console.error(`  ${explainServerError(r.status, r.body)}`);
      process.exit(1);
    }
    const list = r.body.devices as Array<{ id: string; name: string; createdAt: number; lastSeen: number; connected: boolean }>;
    if (!list.length) console.log('  연결된 태블릿이 없습니다. 연결하려면: npm run pair');
    for (const d of list) {
      console.log(`  ${d.id}  ${d.name.padEnd(20)}  ${d.connected ? '접속 중' : '접속 안 함'}  연결 ${fmtTime(d.createdAt)}  마지막 ${fmtTime(d.lastSeen)}`);
    }
    if (list.length) console.log('\n  해제: npm run revoke -- <id>');
  } else if (cmd === 'status') {
    const mod = argv[1] && !argv[1].startsWith('--') ? argv[1] : 'core';
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(mod)) {
      console.error(HELP.status);
      process.exit(2);
    }
    const r = await call('GET', `/local/${mod}/status`);
    if (r.kind !== 'ok') fail(r, choice, home);
    if (r.status !== 200) {
      console.error(`  ${r.status === 404 ? `${mod} 모듈이 꺼져 있거나 상태 경로가 없습니다.` : explainServerError(r.status, r.body)}`);
      process.exit(1);
    }
    console.log(JSON.stringify(r.body, null, 2));
  } else if (cmd === 'revoke') {
    const id = argv[1];
    if (!id || id.startsWith('--')) {
      console.error(HELP.revoke);
      process.exit(2);
    }
    const r = await call('POST', `/local/core/devices/${encodeURIComponent(id)}/revoke`);
    if (r.kind !== 'ok') fail(r, choice, home);
    if (r.status === 404) {
      console.error(`  그런 태블릿이 없습니다: ${id}`);
      console.error('  다음: npm run devices 로 기기 id 를 확인하세요.');
      process.exit(1);
    } else if (r.status === 200) console.log(`  해제했습니다: ${id}`);
    else {
      console.error(`  ${explainServerError(r.status, r.body)}`);
      process.exit(1);
    }
  }
}

void main();
