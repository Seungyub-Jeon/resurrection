/* Small pure helpers for the watch surface (ES5). */

export function clamp(n: number, lo: number, hi: number): number {
  return n < lo ? lo : n > hi ? hi : n;
}

/** "5:07" or "1:02:03". */
export function fmt(sec: number): string {
  var s = Math.max(0, Math.floor(sec));
  var h = Math.floor(s / 3600);
  var m = Math.floor((s % 3600) / 60);
  var ss = s % 60;
  var p = function (n: number): string {
    return n < 10 ? '0' + n : String(n);
  };
  return h > 0 ? h + ':' + p(m) + ':' + p(ss) : m + ':' + p(ss);
}

/** "+0:12" / "-1:05" for a signed number of seconds. */
export function fmtDelta(sec: number): string {
  var a = Math.abs(Math.round(sec));
  return (sec < 0 ? '-' : '+') + fmt(a);
}

/** Index of the last line starting at or before pos (+tolerance); -1 before the first. `lines` rows are [start, end, text]. */
export function lineIndex(lines: any[], pos: number): number {
  var lo = 0;
  var hi = lines.length - 1;
  var ans = -1;
  var p = pos + 0.05;
  while (lo <= hi) {
    var mid = (lo + hi) >> 1;
    if (lines[mid][0] <= p) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/** Index of the last chapter starting at or before pos; -1 if none. */
export function chapterIndex(chapters: any[], pos: number): number {
  var ans = -1;
  for (var i = 0; i < chapters.length; i++) {
    if (chapters[i].t <= pos + 0.25) ans = i;
    else break;
  }
  return ans;
}

/** Position now, interpolated from the last server sample (host time `at`, same clock as serverNow). */
export function interpolate(p: any, serverNow: number, dur: number | null): number {
  if (!p) return 0;
  var pos = p.pos;
  if (p.playing && !p.ad && !p.ended) pos += ((serverNow - p.at) / 1000) * p.rate;
  if (dur && pos > dur) pos = dur;
  return pos < 0 ? 0 : pos;
}

/** User-facing Korean text for a failed action. */
export function failText(r: any): string {
  var reason = r && (r.reason || r.error);
  switch (reason) {
    case 'no-extension':
      return '맥의 Chrome이 연결되어 있지 않습니다.';
    case 'no-video':
      return '재생 중인 영상이 없습니다.';
    case 'ad':
      return '광고가 끝난 뒤에 쓸 수 있습니다.';
    case 'timeout':
      return '맥의 Chrome이 응답하지 않습니다. 탭이 잠들었을 수 있습니다.';
    case 'no-tab':
    case 'tab-unreachable':
    case 'disconnected':
      return '유튜브 탭에 닿지 못했습니다.';
    case 'unsupported':
      return '이 영상에서는 쓸 수 없는 조작입니다.';
    case 'no-captions':
      return '자막이 없어서 쓸 수 없습니다.';
    case 'nothing':
      return '돌아갈 위치가 없습니다.';
  }
  return r && typeof r.error === 'string' && r.error && !/^[a-z-]+$/.test(r.error) ? r.error : '조작하지 못했습니다.';
}
