/*
 * The log lines for the extension's socket once the core let it in: one when it
 * opens (with the version and, from 0.3.2 on, the extension's own account of why
 * it was away and how this run began) and one when it closes (close code and what
 * it means, how long it was connected). A burst of opens and closes is cut down to
 * a few lines a minute with a count of what was left out.
 *
 * Nothing here logs a title, a URL or a credential; see core/ext-log.ts.
 */
import { clockKo, connLabel, durationKo } from '../../core/ext-log.js';
import type { ExtDiag } from './wire.js';

export interface LinkEnd {
  /** Who closed: the server (and why), or the other side / the network (code from the close frame). */
  by: 'server' | 'peer';
  code: number;
  /** Close reason; only fixed, known strings are ever printed. */
  reason: string;
  /** Server-side cause when `by` is 'server'. */
  cause?: 'shutdown' | 'no-response' | 'too-big';
}

/** What a close means, in plain Korean. */
export function closeMeaning(end: LinkEnd): string {
  const c = end.code;
  if (end.by === 'server') {
    if (end.cause === 'shutdown') return `Resurrection이 종료되거나 영상 기능을 멈춰 닫았습니다(${c || 1001})`;
    if (end.cause === 'no-response') return `확장 프로그램이 60초 동안 아무 말이 없어 Resurrection이 끊었습니다`;
    if (end.cause === 'too-big') return `확장 프로그램이 너무 큰 메시지를 보내 Resurrection이 닫았습니다(1009)`;
  }
  if (c === 1000) return end.reason === 'reconfigure' ? `확장 프로그램이 연결을 새로 맺으려고 닫았습니다(설정 변경 또는 다시 시도, 1000)` : `확장 프로그램이 정상적으로 닫았습니다(1000)`;
  if (c === 1001) return `Chrome이 확장 프로그램을 멈췄습니다(다시 불러오기, 확장 프로그램 끄기, Chrome 종료 등, 1001)`;
  if (c === 1005) return `닫힘 코드 없이 닫혔습니다(1005)`;
  if (c === 1006) return `닫힘 신호 없이 끊겼습니다(Chrome 종료, 확장 프로그램 멈춤, 맥 잠자기 등, 1006)`;
  if (c === 1009) return `너무 큰 메시지 때문에 닫혔습니다(1009)`;
  if (c === 4000 && end.reason === 'no heartbeat') return `확장 프로그램이 50초 동안 Resurrection의 응답을 받지 못해 닫았습니다(4000)`;
  if (c === 4403) return `맥 관리 화면에서 이 연결을 해제했습니다(4403)`;
  if (c === 4426) return `다른 버전이 필요해 닫혔습니다(4426)`;
  return `닫혔습니다(${c || '코드 없음'})`;
}

const START_KO: Record<string, string> = {
  wake: '서비스 워커가 새로 깨어남',
  browser: 'Chrome이 시작됨',
  install: '새로 설치됨',
  'chrome-update': 'Chrome이 업데이트됨',
};

const CLOSE_KO: Record<string, string> = {
  'no-heartbeat': 'Resurrection의 응답이 50초 동안 없어 확장 프로그램이 닫음',
  'handshake-timeout': '연결 절차가 8초 안에 끝나지 않음',
  'connect-timeout': '연결이 열리지 않아 확장 프로그램이 포기함',
  'bad-proof': 'Resurrection의 증명이 맞지 않음',
  reconfigure: '설정이 바뀌어 확장 프로그램이 닫음',
  'worker-ended': '연결된 채로 서비스 워커가 끝남(Chrome 종료, 다시 불러오기, Chrome이 멈춤 등)',
};

const FAIL_KO: Record<string, string> = {
  refused: '연결 안 됨(Resurrection이 꺼져 있었거나 포트가 닫혀 있음)',
  dropped: '연결 절차 도중 끊김',
  'handshake-timeout': '연결 절차 시간 초과',
  'connect-timeout': '연결이 열리지 않음',
  impostor: '포트의 프로그램이 Resurrection임을 증명하지 못함',
  want: '다른 버전이 필요하다는 답(4426)',
  unauthorized: '연결 정보 거절',
};

const DEFER_KO: Record<string, string> = {
  'server-old': 'Resurrection이 옛 버전을 원함, Resurrection을 다시 시작해야 함',
  wait: '같은 버전으로 다시 불러온 지 10분이 안 됨',
  limit: '하루 3번 제한',
  'disk-incomplete': '폴더의 파일이 아직 다 없거나 바뀌는 중',
  'disk-mismatch': '폴더의 버전이 Resurrection이 원하는 버전과 다름',
  'disk-broken': '폴더의 manifest.json을 읽을 수 없음',
  'other-folder': '다른 폴더에서 불러온 확장 프로그램',
};

/** The extension's own account (diag frame), as one phrase; '' when there is nothing to say. */
export function describeDiag(d: ExtDiag, version: string, now: number = Date.now()): string {
  const parts: string[] = [];
  if (d.start === 'self-reload') {
    let s = `이번 시작: 스스로 다시 불러옴(${d.from || '?'} → ${version || '?'})`;
    if (d.wantAt && d.reloadAt && d.reloadAt >= d.wantAt) s += `, 새 버전 요청을 받고 ${durationKo(d.reloadAt - d.wantAt)} 뒤`;
    parts.push(s);
  } else if (d.start === 'update') {
    parts.push(d.from && d.from !== version ? `이번 시작: 다시 불러옴(${d.from} → ${version || '?'}, 사람이 [업데이트]를 눌렀거나 Chrome이 다시 불러옴)` : `이번 시작: 같은 버전으로 다시 불러옴(사람이 [업데이트]나 다시 불러오기를 누름)`);
  } else if (d.start && START_KO[d.start]) parts.push(`이번 시작: ${START_KO[d.start]}`);
  if (d.closeWhy || d.closeAt) {
    const why = d.closeWhy === 'peer' || !d.closeWhy ? `Resurrection 쪽에서 닫혔거나 끊김(${d.closeCode || '코드 없음'})` : CLOSE_KO[d.closeWhy]!;
    parts.push(`지난 연결: ${d.closeAt ? `${clockKo(d.closeAt)}에 ` : ''}${why}`);
  }
  if (d.tries) {
    let s = `그 뒤 실패한 시도 ${d.tries}번`;
    if (d.fail) s += `(마지막: ${FAIL_KO[d.fail]}${d.failAt ? ` ${clockKo(d.failAt)}` : ''})`;
    parts.push(s);
  }
  if (d.maxGap >= 45_000) parts.push(`시도 사이 가장 긴 간격 ${durationKo(d.maxGap)}${d.maxGap >= 90_000 ? '(그동안 서비스 워커가 잠들었거나 Chrome이 멈췄을 수 있음)' : ''}`);
  if (d.defer) {
    const span = d.defer.first && d.defer.last && d.defer.last > d.defer.first ? `, ${clockKo(d.defer.first)}~${clockKo(d.defer.last)}` : '';
    parts.push(`다시 불러오기를 미룬 이유: ${DEFER_KO[d.defer.why]}${d.defer.want ? `(원한 버전 ${d.defer.want})` : ''} ${d.defer.n}번${span}`);
  }
  return parts.join(' · ');
}

export interface LastLink {
  version: string;
  openedAt: number;
  closedAt: number;
  code: number;
  why: string;
}

type Sink = { info(m: string, ...r: unknown[]): void };

/**
 * One per module run. Writes the open/close lines, keeps the last close for
 * doctor and `npm run status -- media`, and rate-limits bursts.
 */
export class LinkLog {
  last: LastLink | null = null;
  private window: number[] = [];
  private skipped = 0;

  constructor(
    private log: Sink,
    private wantVersion: string,
    private onLast: (last: LastLink) => void = () => undefined,
    private now: () => number = Date.now,
    /** At most this many open/close lines per minute; the rest are counted. */
    private perMinute = 12,
  ) {}

  private write(line: string): void {
    const now = this.now();
    this.window = this.window.filter((t) => now - t < 60_000);
    if (this.window.length >= this.perMinute) {
      this.skipped++;
      return;
    }
    this.window.push(now);
    const note = this.skipped ? ` (그 사이 연결·끊김 줄 ${this.skipped}개를 건너뜀)` : '';
    this.skipped = 0;
    this.log.info(line + note);
  }

  private who(version: string, tokenId: string): string {
    const id = connLabel(tokenId);
    return `${version || '버전 모름'}${id ? ` (${id})` : ''}`;
  }

  /** The extension said hello (and, 0.3.2+, sent its diag; null = it did not). */
  opened(o: { version: string; tokenId: string; diag: ExtDiag | null; hasDiag: boolean }): void {
    const now = this.now();
    const parts: string[] = [];
    if (this.last) parts.push(`끊긴 지 ${durationKo(now - this.last.closedAt)} 만에 다시 붙음`);
    if (o.diag) {
      const d = describeDiag(o.diag, o.version, now);
      if (d) parts.push(`확장 프로그램이 알린 사정: ${d}`);
    } else if (!o.hasDiag) parts.push('확장 프로그램은 끊겨 있던 사정을 알리지 않는 버전');
    if (this.wantVersion && o.version && o.version !== this.wantVersion) parts.push(`Resurrection이 기다리는 버전: ${this.wantVersion} → 확장 프로그램이 스스로 다시 불러와야 함`);
    this.write(`Chrome 확장 프로그램 연결: ${this.who(o.version, o.tokenId)}${parts.length ? ` — ${parts.join(' · ')}` : ''}`);
  }

  /** The socket closed. `openedAt` is when the core handed it to the module. */
  closed(o: { version: string; tokenId: string; openedAt: number; end: LinkEnd }): void {
    const now = this.now();
    const why = closeMeaning(o.end);
    const held = now - o.openedAt;
    let line = `Chrome 확장 프로그램 연결 끊김: ${this.who(o.version, o.tokenId)} — ${why} · 붙어 있던 시간 ${durationKo(held)}`;
    if (this.wantVersion && o.version && o.version !== this.wantVersion && o.end.by === 'peer') line += ` · 옛 버전이었으니 스스로 다시 불러오는 중일 수 있음`;
    this.write(line);
    this.last = { version: o.version, openedAt: o.openedAt, closedAt: now, code: o.end.code, why };
    this.onLast(this.last);
  }
}
