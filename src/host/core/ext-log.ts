/*
 * Small helpers for the log lines about the Chrome extension's socket (core/server.ts
 * for refused handshakes, modules/media for connections that open and close).
 *
 * Those lines exist so that a gap ("the extension was gone for 45 minutes") can be
 * explained afterwards from ~/.resurrection/logs alone. They never carry a video
 * title, a URL, a tab title or a credential: only versions, close codes, times and
 * the short connection id the console page shows ("연결 #1a2b3c4d").
 */

/** "3초", "2분 5초", "1시간 2분", "3일 4시간": how long, for people. */
export function durationKo(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '알 수 없음';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}초`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}분 ${s % 60}초` : `${m}분`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}시간 ${m % 60}분` : `${h}시간`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}일 ${h % 24}시간` : `${d}일`;
}

/** Local wall-clock "21:57:45" (the log lines use the same clock). */
export function clockKo(at: number): string {
  const d = new Date(at);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

/**
 * "마지막으로 붙어 있던 때: 21:57:45까지(3분 전, 0.3.1, 1시간 2분 동안) · 끊긴 이유: …" for doctor
 * and `npm run status -- media`. Values come from the running server; '' when unusable.
 */
export function lastLinkText(last: { version?: unknown; openedAt?: unknown; closedAt?: unknown; code?: unknown; why?: unknown } | null | undefined, now: number = Date.now()): string {
  if (!last || typeof last !== 'object' || typeof last.closedAt !== 'number' || !Number.isFinite(last.closedAt)) return '';
  const closedAt = last.closedAt;
  const v = typeof last.version === 'string' && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,19}$/.test(last.version) ? `, ${last.version}` : '';
  const held = typeof last.openedAt === 'number' && last.openedAt <= closedAt ? `, ${durationKo(closedAt - last.openedAt)} 동안` : '';
  const why = typeof last.why === 'string' && last.why ? ` · 끊긴 이유: ${last.why.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 160)}` : '';
  return `마지막으로 붙어 있던 때: ${clockKo(closedAt)}까지(${durationKo(Math.max(0, now - closedAt))} 전${v}${held})${why}`;
}

/** The short connection id the console page shows, or '' when `id` is not one. */
export function connLabel(id: unknown): string {
  return typeof id === 'string' && /^[0-9a-f]{8}$/.test(id) ? `연결 #${id}` : '';
}

/**
 * Collapses a burst of the same log line. `pass(key)` says whether to write the line
 * now; a repeat within `windowMs` of the last written one is only counted. The next
 * line written for that key (after the window, or through `take`) reports how many
 * were skipped, so nothing disappears without a trace.
 */
export class RepeatGate {
  private seen = new Map<string, { at: number; skipped: number; firstSkippedAt: number }>();

  constructor(private windowMs = 10 * 60_000, private now: () => number = Date.now) {}

  /** {write, skipped}: write the line now (mentioning `skipped` earlier repeats), or count it. */
  pass(key: string): { write: boolean; skipped: number; since: number } {
    const now = this.now();
    const s = this.seen.get(key);
    if (s && now - s.at < this.windowMs) {
      if (!s.skipped) s.firstSkippedAt = now;
      s.skipped++;
      return { write: false, skipped: s.skipped, since: s.firstSkippedAt };
    }
    const skipped = s ? s.skipped : 0;
    const since = s ? s.firstSkippedAt : now;
    this.seen.set(key, { at: now, skipped: 0, firstSkippedAt: 0 });
    return { write: true, skipped, since };
  }

  /** Forget every key and return how many repeats were counted but not written. */
  take(): number {
    let n = 0;
    for (const s of this.seen.values()) n += s.skipped;
    this.seen.clear();
    return n;
  }
}

/** " (그 사이 같은 일 N번 더, 지난 X)" for a line written after skipped repeats, else ''. */
export function skippedNote(skipped: number, since: number, now: number = Date.now()): string {
  return skipped > 0 ? ` (그 사이 같은 일이 ${skipped}번 더 있었습니다, ${durationKo(now - since)} 동안)` : '';
}

/**
 * What a refused extension handshake means (core/http.ts mediaHandshake). `code` is the
 * close code the server sent, or the extension's own when it hung up mid-handshake
 * (`byPeer`); `reason` is the close reason (only known, fixed strings are named).
 */
export function handshakeMeaning(code: number, reason: string, byPeer: boolean): string {
  if (byPeer) {
    if (code === 4000 && reason === 'bad proof') return `확장 프로그램이 Resurrection의 증명을 받아들이지 않았습니다(연결 정보가 서로 다름, ${code})`;
    if (code === 4000 && reason === 'handshake timeout') return `확장 프로그램 쪽에서 연결 절차가 8초 안에 끝나지 않았습니다(${code})`;
    if (code === 4000 && reason === 'connect timeout') return `확장 프로그램 쪽에서 연결이 열리지 않아 포기했습니다(${code})`;
    if (code === 1000 && reason === 'reconfigure') return `확장 프로그램이 설정이 바뀌어 연결 절차를 그만두었습니다(${code})`;
    return `연결 절차 도중에 끊겼습니다(${code || '코드 없음'})`;
  }
  if (code === 4401) return reason === 'unknown token' ? `Resurrection이 모르는 연결 정보입니다(맥 관리 화면에서 해제했거나 다른 홈의 것, ${code})` : `연결 정보가 맞지 않습니다(${code})`;
  if (code === 4408) return `연결 절차가 5초 안에 끝나지 않았습니다(맥이 바쁘거나 확장 프로그램이 멈춤, ${code})`;
  if (code === 4426) return `옛 연결 절차를 쓰는 옛 버전입니다(${code})`;
  if (code === 4400) return `연결 절차의 형식이 맞지 않습니다(${code})`;
  return `연결 절차가 실패했습니다(${code})`;
}
