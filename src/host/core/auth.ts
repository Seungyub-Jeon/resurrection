/*
 * Pairing and device tokens (ARCHITECTURE §5).
 *
 * - PairingCodes: one active one-time code at a time, valid N minutes.
 * - DeviceRegistry: devices.json stores only SHA-256 hashes of device tokens.
 * - RateLimiter: fixed-window counter per key (remote address) plus a global key.
 * - MediaTokens / LinkRequests: the Watch extension's own credential (media paths
 *   only) and the console-approved way to hand it over.
 */
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { writeJsonAtomic } from './config.js';

// No 0/O/1/I/L to survive hand-typing on a tablet.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;

export interface PairingCode {
  code: string;
  expiresAt: number;
}

/** Why a pairing attempt failed: lets the tablet say "already used" instead of "wrong". */
export type RedeemResult = 'ok' | 'wrong' | 'used' | 'expired';

/** Spent and replaced codes are remembered this long, only to word the error. */
const RETIRED_CODE_MS = 30 * 60_000;
const MAX_RETIRED = 16;

export class PairingCodes {
  private current: PairingCode | null = null;
  /** Codes that were used, expired or replaced recently (never valid again). */
  private retired: Array<{ code: string; why: 'used' | 'expired'; at: number }> = [];
  constructor(
    private ttlMs: number,
    private now: () => number = Date.now,
  ) {}

  /** Mint a fresh code, invalidating any previous one. */
  mint(): PairingCode {
    if (this.current) this.retire(this.current.code, 'expired');
    let code = '';
    for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    this.current = { code, expiresAt: this.now() + this.ttlMs };
    return { ...this.current };
  }

  active(): PairingCode | null {
    if (this.current && this.current.expiresAt > this.now()) return { ...this.current };
    if (this.current) {
      this.retire(this.current.code, 'expired');
      this.current = null;
    }
    return null;
  }

  /** Consume the code if it matches and is fresh. One use only. */
  consume(candidate: string): boolean {
    return this.redeem(candidate) === 'ok';
  }

  /** Like `consume`, but says why a failed code failed. */
  redeem(candidate: string): RedeemResult {
    if (typeof candidate !== 'string') return 'wrong';
    const norm = candidate.trim().toUpperCase().replace(/[\s-]/g, '');
    const cur = this.active();
    if (cur && safeEqual(norm, cur.code)) {
      this.current = null;
      this.retire(cur.code, 'used');
      return 'ok';
    }
    const t = this.now();
    const old = this.retired.find((r) => r.at + RETIRED_CODE_MS > t && safeEqual(norm, r.code));
    return old ? old.why : 'wrong';
  }

  private retire(code: string, why: 'used' | 'expired'): void {
    const t = this.now();
    this.retired = this.retired.filter((r) => r.code !== code && r.at + RETIRED_CODE_MS > t);
    this.retired.push({ code, why, at: t });
    if (this.retired.length > MAX_RETIRED) this.retired.shift();
  }
}

export interface DeviceRecord {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: number;
  lastSeen: number;
  userAgent: string;
}

export type PublicDevice = Omit<DeviceRecord, 'tokenHash'>;

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export class DeviceRegistry {
  private devices: DeviceRecord[] = [];
  private byHash = new Map<string, DeviceRecord>();
  private dirtyTimer: NodeJS.Timeout | null = null;

  constructor(private file: string) {
    if (existsSync(file)) {
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        if (Array.isArray(raw)) this.devices = raw.filter(isDeviceRecord);
      } catch {
        throw new Error(`기기 목록 파일을 읽을 수 없습니다: ${file}`);
      }
    }
    this.reindex();
  }

  /** Create a device and return its bearer token (only time it exists in clear). */
  add(userAgent: string): { device: PublicDevice; token: string } {
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    const rec: DeviceRecord = {
      id: randomBytes(6).toString('hex'),
      name: deviceNameFromUA(userAgent),
      tokenHash: hashToken(token),
      createdAt: now,
      lastSeen: now,
      userAgent: String(userAgent || '').slice(0, 300),
    };
    this.devices.push(rec);
    this.reindex();
    this.save();
    return { device: toPublic(rec), token };
  }

  /** Look up a device by token. */
  verify(token: string | null | undefined): DeviceRecord | null {
    if (!token || typeof token !== 'string' || token.length > 200) return null;
    return this.byHash.get(hashToken(token)) ?? null;
  }

  touch(id: string): void {
    const d = this.devices.find((x) => x.id === id);
    if (!d) return;
    d.lastSeen = Date.now();
    // lastSeen is informational; batch writes.
    if (!this.dirtyTimer) {
      this.dirtyTimer = setTimeout(() => {
        this.dirtyTimer = null;
        this.save();
      }, 30_000);
      this.dirtyTimer.unref();
    }
  }

  revoke(id: string): boolean {
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => d.id !== id);
    if (this.devices.length === before) return false;
    this.reindex();
    this.save();
    return true;
  }

  get(id: string): PublicDevice | null {
    const d = this.devices.find((x) => x.id === id);
    return d ? toPublic(d) : null;
  }

  list(): PublicDevice[] {
    return this.devices.map(toPublic);
  }

  flush(): void {
    if (this.dirtyTimer) {
      clearTimeout(this.dirtyTimer);
      this.dirtyTimer = null;
    }
    this.save();
  }

  private save(): void {
    writeJsonAtomic(this.file, this.devices, 0o600);
  }

  private reindex(): void {
    this.byHash = new Map(this.devices.map((d) => [d.tokenHash, d]));
  }
}

function toPublic(d: DeviceRecord): PublicDevice {
  const { tokenHash: _h, ...rest } = d;
  return rest;
}

function isDeviceRecord(x: unknown): x is DeviceRecord {
  const d = x as DeviceRecord;
  return !!d && typeof d.id === 'string' && typeof d.tokenHash === 'string' && /^[0-9a-f]{64}$/.test(d.tokenHash);
}

/** Short Korean-friendly label such as "iPad (iOS 12.5)" or "Android 4.4". */
export function deviceNameFromUA(ua: string): string {
  const s = String(ua || '');
  let m = /\b(iPad|iPhone|iPod)\b.*?OS (\d+)_(\d+)/.exec(s);
  if (m) return `${m[1]} (iOS ${m[2]}.${m[3]})`;
  m = /Android (\d+(?:\.\d+)?)/.exec(s);
  if (m) return `Android ${m[1]}`;
  if (/Macintosh/.test(s)) return /Mobile\//.test(s) ? 'iPad (데스크톱 모드)' : 'Mac 브라우저';
  if (/Windows/.test(s)) return 'Windows 브라우저';
  if (/curl\//.test(s)) return 'curl';
  return '알 수 없는 기기';
}

/** True for 127.0.0.0/8, ::1 and their IPv4-mapped forms. */
export function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  if (addr === '::1') return true;
  const v4 = addr.startsWith('::ffff:') ? addr.slice(7) : addr;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** Fixed-window rate limiter. */
export class RateLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();
  constructor(
    private limit: number,
    private windowMs: number,
    private now: () => number = Date.now,
  ) {}

  /** Record a hit; false when over the limit. */
  hit(key: string): boolean {
    const t = this.now();
    let e = this.hits.get(key);
    if (!e || e.resetAt <= t) {
      e = { count: 0, resetAt: t + this.windowMs };
      this.hits.set(key, e);
    }
    e.count++;
    if (this.hits.size > 10_000) this.prune(t);
    return e.count <= this.limit;
  }

  private prune(t: number): void {
    for (const [k, e] of this.hits) if (e.resetAt <= t) this.hits.delete(k);
  }
}

/** Parse a Cookie header into a map. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k || k in out) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

// ------------------------------------------------------------------ media (Watch extension) tokens

/**
 * The Watch extension's origin. Its manifest pins a key, so the id is the same on
 * every machine (extension/manifest.json). Accepted on `/local/media/*` even when an
 * older config.json lacks it in `allowedOrigins`: it is not a web page, and the
 * media token is still required.
 */
export const WATCH_EXTENSION_ORIGIN = 'chrome-extension://gnpkoffmpfkoegcpniiekcanadjpimlm';

/** `<8 hex id>.<43 base64url chars>`: the id names the record, the rest is the secret. */
export const MEDIA_TOKEN_RE = /^([0-9a-f]{8})\.[A-Za-z0-9_-]{43}$/;
const MEDIA_TOKEN_ID_RE = /^[0-9a-f]{8}$/;
const MAX_MEDIA_TOKENS = 8;

/** Domain-separation prefix of the server proof (see `mediaServerProof`). */
export const MEDIA_PROOF_CONTEXT = 'rz-media-server-v1:';

export interface MediaTokenRecord {
  id: string;
  /** SHA-256 (hex) of the whole token string. The clear token is never stored. */
  hash: string;
  label: string;
  createdAt: number;
  lastUsed: number;
}

export type PublicMediaToken = Omit<MediaTokenRecord, 'hash'>;

/**
 * Proof that the server knows the token, without the token: HMAC-SHA256 keyed with
 * the raw SHA-256 digest of the token (the server stores only that digest) over
 * `MEDIA_PROOF_CONTEXT + nonce`, base64url. The extension computes the same with WebCrypto.
 */
export function mediaServerProof(hashHex: string, nonce: string): string {
  return createHmac('sha256', Buffer.from(hashHex, 'hex')).update(MEDIA_PROOF_CONTEXT + nonce).digest('base64url');
}

/**
 * Tokens for the Watch extension: valid on `/local/media/*` only (http.ts), never
 * on the rest of the local zone. `media-tokens.json` (mode 600) keeps SHA-256 hashes.
 */
export class MediaTokens {
  private records: MediaTokenRecord[] = [];
  private dirtyTimer: NodeJS.Timeout | null = null;

  constructor(private file: string) {
    if (existsSync(file)) {
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        if (Array.isArray(raw)) this.records = raw.filter(isMediaTokenRecord);
      } catch {
        throw new Error(`확장 프로그램 연결 정보 파일을 읽을 수 없습니다: ${file}`);
      }
    }
  }

  /** Issue a token; the clear value exists only in the return value. Oldest-used tokens beyond the cap are dropped. */
  mint(label: string): { record: PublicMediaToken; token: string } {
    let id = randomBytes(4).toString('hex');
    while (this.records.some((r) => r.id === id)) id = randomBytes(4).toString('hex');
    const token = `${id}.${randomBytes(32).toString('base64url')}`;
    const rec: MediaTokenRecord = { id, hash: hashToken(token), label: String(label || '').slice(0, 80), createdAt: Date.now(), lastUsed: 0 };
    this.records.push(rec);
    while (this.records.length > MAX_MEDIA_TOKENS) {
      const used = (r: MediaTokenRecord) => Math.max(r.lastUsed, r.createdAt);
      const oldest = this.records.reduce((a, b) => (used(b) < used(a) ? b : a));
      this.records = this.records.filter((r) => r !== oldest);
    }
    this.save();
    return { record: toPublicToken(rec), token };
  }

  /** The record for a token string, or null (constant-time hash comparison). */
  verify(token: unknown): MediaTokenRecord | null {
    if (typeof token !== 'string' || token.length > 100) return null;
    const m = MEDIA_TOKEN_RE.exec(token);
    if (!m) return null;
    const rec = this.records.find((r) => r.id === m[1]);
    if (!rec) return null;
    return safeEqual(hashToken(token), rec.hash) ? rec : null;
  }

  /** The stored hash for an id (the HMAC key of the server proof), or null. */
  hashFor(id: unknown): string | null {
    if (typeof id !== 'string' || !MEDIA_TOKEN_ID_RE.test(id)) return null;
    return this.records.find((r) => r.id === id)?.hash ?? null;
  }

  touch(id: string): void {
    const r = this.records.find((x) => x.id === id);
    if (!r) return;
    r.lastUsed = Date.now();
    if (!this.dirtyTimer) {
      this.dirtyTimer = setTimeout(() => {
        this.dirtyTimer = null;
        this.save();
      }, 30_000);
      this.dirtyTimer.unref();
    }
  }

  revoke(id: string): boolean {
    const before = this.records.length;
    this.records = this.records.filter((r) => r.id !== id);
    if (this.records.length === before) return false;
    this.save();
    return true;
  }

  /** Revoke every token; returns the ids that were dropped. */
  revokeAll(): string[] {
    const ids = this.records.map((r) => r.id);
    this.records = [];
    this.save();
    return ids;
  }

  list(): PublicMediaToken[] {
    return this.records.map(toPublicToken);
  }

  flush(): void {
    if (this.dirtyTimer) {
      clearTimeout(this.dirtyTimer);
      this.dirtyTimer = null;
    }
    this.save();
  }

  private save(): void {
    writeJsonAtomic(this.file, this.records, 0o600);
  }
}

function toPublicToken(r: MediaTokenRecord): PublicMediaToken {
  const { hash: _h, ...rest } = r;
  return rest;
}

function isMediaTokenRecord(x: unknown): x is MediaTokenRecord {
  const r = x as MediaTokenRecord;
  return !!r && typeof r.id === 'string' && MEDIA_TOKEN_ID_RE.test(r.id) && typeof r.hash === 'string' && /^[0-9a-f]{64}$/.test(r.hash);
}

// ------------------------------------------------------------------ extension link requests

export interface LinkRequestView {
  /** Public handle for approve/deny on the console page (not the claim secret). */
  ref: string;
  /** Four digits shown both on the extension's options page and the console page. */
  code: string;
  label: string;
  /** False when the request did not carry the Watch extension's Origin (a local program, not the extension). */
  fromExtension: boolean;
  createdAt: number;
  expiresAt: number;
}

export type LinkClaim = { state: 'pending'; expiresAt: number } | { state: 'approved'; token: string } | { state: 'gone' };

interface LinkRequest extends LinkRequestView {
  claimHash: string;
  state: 'pending' | 'approved';
  token?: string;
}

/** How long an extension's link request waits for "허용" on the console page. */
export const LINK_REQUEST_TTL_MS = 3 * 60_000;
/** After approval, the extension must collect its token within this time. */
const LINK_CLAIM_TTL_MS = 60_000;
const MAX_LINK_REQUESTS = 3;

/**
 * "Connect the extension" without copying secrets: the extension asks
 * (POST /local/media/link), the console page shows the request with a four-digit
 * code, the person compares it with the code on the options page and presses
 * "허용", and the extension collects a fresh media token with its claim secret.
 * Memory only; nothing is granted without the console page.
 */
export class LinkRequests {
  private list: LinkRequest[] = [];
  constructor(private now: () => number = Date.now) {}

  create(label: string, fromExtension: boolean): { claim: string; code: string; expiresAt: number } {
    this.prune();
    const claim = randomBytes(32).toString('base64url');
    const t = this.now();
    this.list.push({
      ref: randomBytes(6).toString('hex'),
      code: String(randomInt(10_000)).padStart(4, '0'),
      label: String(label || '').slice(0, 80),
      fromExtension,
      createdAt: t,
      expiresAt: t + LINK_REQUEST_TTL_MS,
      claimHash: hashToken(claim),
      state: 'pending',
    });
    // Only the newest few wait; a flood replaces itself instead of piling up.
    while (this.list.filter((r) => r.state === 'pending').length > MAX_LINK_REQUESTS) {
      this.list.splice(
        this.list.findIndex((r) => r.state === 'pending'),
        1,
      );
    }
    const mine = this.list[this.list.length - 1]!;
    return { claim, code: mine.code, expiresAt: mine.expiresAt };
  }

  /** Pending requests for the console page. */
  pending(): LinkRequestView[] {
    this.prune();
    return this.list
      .filter((r) => r.state === 'pending')
      .map(({ ref, code, label, fromExtension, createdAt, expiresAt }) => ({ ref, code, label, fromExtension, createdAt, expiresAt }));
  }

  /** Approve with a freshly minted token (`mint` runs only when the request exists). */
  approve(ref: unknown, mint: (label: string) => string): boolean {
    this.prune();
    const r = this.list.find((x) => x.ref === ref && x.state === 'pending');
    if (!r) return false;
    r.state = 'approved';
    r.token = mint(r.label);
    r.expiresAt = this.now() + LINK_CLAIM_TTL_MS;
    return true;
  }

  deny(ref: unknown): boolean {
    const i = this.list.findIndex((x) => x.ref === ref && x.state === 'pending');
    if (i < 0) return false;
    this.list.splice(i, 1);
    return true;
  }

  /** The extension polls with its claim secret; an approved token is handed over exactly once. */
  claim(claim: unknown): LinkClaim {
    this.prune();
    if (typeof claim !== 'string' || claim.length > 100) return { state: 'gone' };
    const h = hashToken(claim);
    const i = this.list.findIndex((x) => safeEqual(x.claimHash, h));
    if (i < 0) return { state: 'gone' };
    const r = this.list[i]!;
    if (r.state === 'pending') return { state: 'pending', expiresAt: r.expiresAt };
    this.list.splice(i, 1);
    return { state: 'approved', token: r.token! };
  }

  private prune(): void {
    const t = this.now();
    this.list = this.list.filter((r) => r.expiresAt > t);
  }
}

/** "Chrome 131 · Mac" style label for a link request, from its User-Agent. */
export function browserLabel(ua: string): string {
  const s = String(ua || '');
  const os = /Mac OS X|Macintosh/.test(s) ? 'Mac' : /Windows/.test(s) ? 'Windows' : /Linux/.test(s) ? 'Linux' : '';
  // Chromium forks also say "Chrome/…": look for the fork's own token first.
  const names: Array<[string, string]> = [['Edg', 'Edge'], ['OPR', 'Opera'], ['Vivaldi', 'Vivaldi'], ['Brave', 'Brave'], ['Chromium', 'Chromium'], ['HeadlessChrome', 'Chrome'], ['Chrome', 'Chrome']];
  let browser = '알 수 없는 프로그램';
  for (const [tok, name] of names) {
    const m = new RegExp(`\\b${tok}/(\\d+)`).exec(s);
    if (m) {
      browser = `${name} ${m[1]}`;
      break;
    }
  }
  return os ? `${browser} · ${os}` : browser;
}
