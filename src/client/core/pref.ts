/*
 * Small per-tablet string preferences (clock face, ...): localStorage, then a cookie, then memory.
 * Every access is wrapped: private mode, blocked storage and quota errors must never break the UI.
 */
var memory: { [k: string]: string } = {};

function cookieName(key: string): string {
  return 'rz_' + key.replace(/[^a-z0-9]+/gi, '_');
}

export function readPref(key: string): string | null {
  try {
    var v = window.localStorage.getItem(key);
    if (v !== null) return v;
  } catch (e) {
    /* fall through */
  }
  var m = new RegExp('(?:^|;\\s*)' + cookieName(key) + '=([^;]*)').exec(document.cookie || '');
  if (m) return decodeURIComponent(m[1]);
  return memory[key] !== undefined ? memory[key] : null;
}

export function writePref(key: string, value: string): void {
  memory[key] = value;
  try {
    window.localStorage.setItem(key, value);
    return;
  } catch (e) {
    /* private mode or quota */
  }
  try {
    document.cookie = cookieName(key) + '=' + encodeURIComponent(value) + '; path=/; max-age=31536000; samesite=lax';
  } catch (e2) {
    /* memory only */
  }
}
