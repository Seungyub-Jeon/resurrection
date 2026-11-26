/*
 * macOS notifications: a new device paired (so a pairing nobody expected is
 * noticed even with the pairing page left open), and the Watch extension asked
 * to be connected (someone has to press "허용" on the pairing page). main.ts only;
 * never in tests (createServer() does not call it) and never with RESURRECTION_NO_OPEN set.
 *
 * The device name comes from the tablet: it is passed to osascript as an
 * argument (`on run argv`), never spliced into the AppleScript source.
 */
import { defaultRunner, noOpenFromEnv, type Runner } from './pair-page-open.js';

export function pairedNotificationCommand(deviceName: string): { cmd: string; args: string[] } {
  const name = String(deviceName).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 80) || '이름 없는 기기';
  return {
    cmd: 'osascript',
    args: [
      '-e',
      'on run argv',
      '-e',
      'display notification ("새 태블릿이 연결되었습니다: " & item 1 of argv & ". 모르는 기기라면 npm run devices 로 확인하고 해제하세요.") with title "Resurrection"',
      '-e',
      'end run',
      name,
    ],
  };
}

/** The Watch extension asked to be connected (fixed text: nothing from the request reaches osascript). */
export function linkRequestNotificationCommand(pageOpened: boolean): { cmd: string; args: string[] } {
  const where = pageOpened ? '브라우저에 연 맥 관리 화면' : '맥 관리 화면';
  return {
    cmd: 'osascript',
    args: ['-e', `display notification "Chrome 확장 프로그램이 연결을 요청했습니다. ${where}에서 확인 숫자를 맞춰 보고 ‘허용’을 누르세요." with title "Resurrection"`],
  };
}

/** Show the paired-device notification (macOS only). Resolves false when skipped or failed; never throws. */
export function notifyPaired(deviceName: string, opts: NotifyOptions = {}): Promise<boolean> {
  return show(pairedNotificationCommand(deviceName), opts);
}

/** Show the extension link-request notification (macOS only). Same rules as notifyPaired. */
export function notifyLinkRequest(pageOpened: boolean, opts: NotifyOptions = {}): Promise<boolean> {
  return show(linkRequestNotificationCommand(pageOpened), opts);
}

export interface NotifyOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  run?: Runner;
}

async function show(c: { cmd: string; args: string[] }, opts: NotifyOptions): Promise<boolean> {
  if ((opts.platform ?? process.platform) !== 'darwin') return false;
  if (noOpenFromEnv(opts.env ?? process.env)) return false;
  try {
    return (await (opts.run ?? defaultRunner)(c.cmd, c.args)).code === 0;
  } catch {
    return false;
  }
}
