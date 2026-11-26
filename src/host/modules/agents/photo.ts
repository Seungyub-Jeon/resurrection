/*
 * "사진 보내기": helpers for photos uploaded from the tablet into an agent session.
 *
 *   sniffImage        JPEG / PNG by magic bytes; HEIC and everything else rejected (Korean message)
 *   photoFileName     <yyyyMMdd-HHmmss>-<6 hex>.<jpg|png>, local time
 *   savePhoto         atomic write (tmp + rename), dir 700, file 600
 *   pruneInbox        drop our files older than 7 days, keep the 50 newest
 *   terminalPath      backslash-escape a path the way a drag-and-drop into a terminal does
 *   CLIPBOARD_SCRIPT  AppleScript that puts the image itself on the clipboard (path via argv)
 *
 * No image data is ever logged or audited.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

export const PHOTO_MAX_BYTES = 12 * 1024 * 1024;
export const INBOX_MAX_AGE_MS = 7 * 24 * 3600_000;
export const INBOX_KEEP = 50;

export type PhotoKind = 'jpeg' | 'png';

export type Sniff = { ok: true; kind: PhotoKind; ext: 'jpg' | 'png' } | { ok: false; reason: 'heic' | 'unsupported' | 'empty'; message: string };

export const HEIC_MESSAGE = 'HEIC는 지원하지 않습니다. 설정 > 카메라 > 포맷 > 높은 호환성';

const HEIF_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1']);

/** Identify the image by its first bytes (the Content-Type header is not trusted). */
export function sniffImage(buf: Uint8Array): Sniff {
  if (!buf || buf.length === 0) return { ok: false, reason: 'empty', message: '사진 데이터가 비어 있습니다.' };
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ok: true, kind: 'jpeg', ext: 'jpg' };
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return { ok: true, kind: 'png', ext: 'png' };
  }
  if (buf.length >= 12 && ascii(buf, 4, 4) === 'ftyp') {
    // ISO-BMFF: major brand at 8, compatible brands follow until the end of the box
    const boxLen = Math.min(buf.length, Math.max(16, (buf[0]! << 24) + (buf[1]! << 16) + (buf[2]! << 8) + buf[3]!));
    for (let o = 8; o + 4 <= boxLen; o += 4) {
      if (o === 12) continue; // minor version
      if (HEIF_BRANDS.has(ascii(buf, o, 4))) return { ok: false, reason: 'heic', message: HEIC_MESSAGE };
    }
  }
  return { ok: false, reason: 'unsupported', message: 'JPEG나 PNG 사진만 보낼 수 있습니다.' };
}

function ascii(buf: Uint8Array, at: number, n: number): string {
  let s = '';
  for (let i = at; i < at + n && i < buf.length; i++) s += String.fromCharCode(buf[i]!);
  return s;
}

const p2 = (n: number) => String(n).padStart(2, '0');

export function photoFileName(d: Date, ext: 'jpg' | 'png', hex6: string = randomBytes(3).toString('hex')): string {
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}-${hex6}.${ext}`;
}

export const PHOTO_NAME_RE = /^\d{8}-\d{6}-[0-9a-f]{6}\.(?:jpg|png)$/;

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700); // mkdir's mode is masked by umask, and the folder may predate us
}

/** Write atomically into `dir` (created 700); the file is 600. Returns the final name and absolute path. */
export function savePhoto(dir: string, data: Uint8Array, ext: 'jpg' | 'png', now: Date): { name: string; path: string } {
  ensureDir(dir);
  for (let attempt = 0; attempt < 5; attempt++) {
    const name = photoFileName(now, ext);
    const path = join(dir, name);
    if (existsSync(path)) continue;
    const tmp = join(dir, `.${name}.${process.pid}.tmp`);
    writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    try {
      chmodSync(tmp, 0o600);
      renameSync(tmp, path);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        /* already gone */
      }
      throw err;
    }
    return { name, path };
  }
  throw new Error('사진 파일 이름을 정하지 못했습니다.');
}

/**
 * Retention: delete our photos older than `maxAgeMs`, then keep only the `keep` newest.
 * Leftover temp files older than an hour go too. Other files are never touched.
 * Returns the names removed.
 */
export function pruneInbox(dir: string, nowMs: number, maxAgeMs = INBOX_MAX_AGE_MS, keep = INBOX_KEEP): string[] {
  if (!existsSync(dir)) return [];
  const removed: string[] = [];
  const live: Array<{ name: string; mtime: number }> = [];
  for (const name of readdirSync(dir)) {
    const isPhoto = PHOTO_NAME_RE.test(name);
    const isTmp = /^\.\d{8}-\d{6}-[0-9a-f]{6}\.(?:jpg|png)\.\d+\.tmp$/.test(name);
    if (!isPhoto && !isTmp) continue;
    let mtime: number;
    try {
      mtime = statSync(join(dir, name)).mtimeMs;
    } catch {
      continue;
    }
    const tooOld = isTmp ? nowMs - mtime > 3600_000 : nowMs - mtime > maxAgeMs;
    if (tooOld) {
      if (drop(dir, name)) removed.push(name);
    } else if (isPhoto) live.push({ name, mtime });
  }
  live.sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : -1));
  for (const f of live.slice(keep)) if (drop(dir, f.name)) removed.push(f.name);
  return removed;
}

function drop(dir: string, name: string): boolean {
  try {
    unlinkSync(join(dir, name));
    return true;
  } catch {
    return false;
  }
}

/**
 * Escape a path like a drag-and-drop into Terminal / iTerm2 does: backslash before
 * whitespace and shell-special characters. Letters (including Korean) stay as they are.
 */
export function terminalPath(p: string): string {
  return p.replace(/[\s\\'"()[\]{}<>|&;$`!*?#~^]/g, '\\$&');
}

/**
 * Put an image file on the clipboard as image data. argv: <absolute path> <jpeg|png>.
 * The path only ever arrives through argv (never spliced into the source).
 */
export const CLIPBOARD_SCRIPT = `on run argv
  set p to item 1 of argv
  if (item 2 of argv) is "png" then
    set the clipboard to (read (POSIX file p) as «class PNGf»)
  else
    set the clipboard to (read (POSIX file p) as JPEG picture)
  end if
  return "ok"
end run
`;
