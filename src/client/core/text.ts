/*
 * Display sanitising (docs/DESIGN.md "넘침 방지 규칙" 7, 8): anything that goes
 * into a 1-line / 2-line cell is collapsed to single spaces and capped before it
 * reaches the DOM, and an empty value keeps its cell with a placeholder.
 */
export var PLACEHOLDER = '—';

function cut(t: string, max: number): string {
  if (t.length <= max) return t;
  var end = max - 1;
  var c = t.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--; // do not split a surrogate pair (emoji)
  return t.slice(0, end) + '…';
}

/** One line: whitespace runs (incl. newlines, tabs, NBSP) -> one space, trimmed, capped, never empty. */
export function clean(s: any, max: number): string {
  if (s === null || s === undefined) return PLACEHOLDER;
  var t = String(s).replace(/[\s ​]+/g, ' ').replace(/^ | $/g, '');
  return t ? cut(t, max) : PLACEHOLDER;
}

/** Several lines for a scroll area: tabs/spaces collapsed per line, lines and total length capped. */
export function cleanBlock(s: any, maxLines: number, maxLine: number, maxTotal: number): string {
  if (s === null || s === undefined) return '';
  var lines = String(s).replace(/\r/g, '').split('\n');
  var out: string[] = [];
  var total = 0;
  for (var i = 0; i < lines.length && i < maxLines; i++) {
    var l = cut(lines[i].replace(/[\t ]+/g, ' ').replace(/ {2,}/g, ' ').replace(/\s+$/, ''), maxLine);
    total += l.length + 1;
    if (total > maxTotal) {
      out.push('…');
      break;
    }
    out.push(l);
  }
  if (lines.length > maxLines) out.push('…');
  return out.join('\n');
}

export function pad2(n: number): string {
  return n < 10 ? '0' + n : String(n);
}

/** h:m -> its four HHMM digits, "0959" -> [0, 9, 5, 9]. */
export function digitsOf(h: number, m: number): number[] {
  var s = pad2(h) + pad2(m);
  return [s.charCodeAt(0) - 48, s.charCodeAt(1) - 48, s.charCodeAt(2) - 48, s.charCodeAt(3) - 48];
}

/** Time until something, in Korean: "곧", "N분 후", "H시간 M분 후", "D일 후" (rate-limit resets, request expiry). */
export function until(ms: number): string {
  if (ms <= 0) return '곧';
  var m = Math.ceil(ms / 60000);
  if (m < 60) return m + '분 후';
  var h = Math.floor(m / 60);
  if (h < 48) return h + '시간' + (m % 60 ? ' ' + (m % 60) + '분' : '') + ' 후';
  return Math.round(h / 24) + '일 후';
}
