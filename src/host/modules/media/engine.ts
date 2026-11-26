/*
 * MediaEngine: the state machine behind the `media` module.
 *
 * It knows tabs (one per YouTube tab with a video, possibly across several
 * extension connections), picks the active one, publishes three slices and
 * executes the commands the tablet sends.
 *
 *   media        slow: identity, chapters, capability flags, caption meta, tab list, "back" position
 *   media.pos    fast: transport state for local interpolation (throttled, <= 4/s)
 *   media.lines  bounded caption window around the playhead (+ a paging action for the rest)
 *
 * Sources feed it through upsertTab / setMeta / setTick / setCaptions /
 * removeTab / removeConn. The extension link (extension.ts) is the only
 * source today.
 *
 * SEAM: a second source (the macOS now-playing fallback via `media-control`,
 * deliberately not built) would register its own tabs through the same
 * calls with `source: 'system'` and a `send` that talks to that player, and
 * everything downstream (slices, actions) works unchanged. Playback raises no
 * director hint: the tablet switches screens by itself only when an agent waits
 * for the user (ARCHITECTURE §7).
 * Nothing else in this file knows about the extension.
 */
import { clock, indexAt, needsRecentre, page, windowAround, type Line } from './captions.js';
import type { LastLink } from './linklog.js';
import { appendMoment, MOMENTS_FILE, watchUrl } from './moments.js';
import { Throttle, realClock, type Clock } from './throttle.js';

// ------------------------------------------------------------------ shapes

export interface Chapter {
  t: number;
  title: string;
}

export interface Caps {
  seek: boolean;
  rate: boolean;
  volume: boolean;
  captions: boolean;
  chapters: boolean;
  next: boolean;
  prev: boolean;
  /** The source enforces loops itself (precise). Otherwise the host does, from ticks. */
  loop: boolean;
}

export interface Meta {
  videoId: string | null;
  url: string;
  title: string;
  channel: string;
  duration: number | null;
  live: boolean;
  chapters: Chapter[];
  chaptersFrom: string | null;
  can: Caps;
}

export interface Tick {
  pos: number;
  playing: boolean;
  rate: number;
  volume: number;
  muted: boolean;
  ad: boolean;
  ended: boolean;
  /** Does the source still have a loop installed? (absent: the source does not say) */
  loop?: boolean;
}

export type CaptionState = 'idle' | 'loading' | 'ok' | 'off' | 'none' | 'failed';

export interface CaptionInfo {
  state: CaptionState;
  /** Which route produced the lines: 'intercept' | 'intercept-body' | 'direct' | null. */
  path: string | null;
  lang: string | null;
  auto: boolean;
  translated: boolean;
  /** Is the player showing captions right now. */
  on: boolean;
}

export interface CommandResult {
  ok: boolean;
  error?: string;
}

export type SendFn = (cmd: string, args: unknown) => Promise<CommandResult>;

export interface MediaConfig {
  /** Fast slice minimum interval (ms). Contract: at most 4 per second. */
  fastMinMs: number;
  windowBefore: number;
  windowAfter: number;
  /** Recentre the window when the playhead is this close to its edge. */
  windowMargin: number;
  /** "Back" position lifetime (ms). */
  backTtlMs: number;
}

export const DEFAULT_MEDIA_CONFIG: MediaConfig = {
  fastMinMs: 250,
  windowBefore: 30,
  windowAfter: 90,
  windowMargin: 15,
  backTtlMs: 120_000,
};

export interface EngineDeps {
  setState(v: unknown): void;
  setSlice(name: string, v: unknown): void;
  dataDir: string;
  log: { warn(m: string, ...r: unknown[]): void; info(m: string, ...r: unknown[]): void };
  clock?: Clock;
  cfg?: Partial<MediaConfig>;
  /** The repository extension's manifest version (published as `ext.wantVersion`). */
  wantVersion?: string;
}

/**
 * What the module itself knows about the extension, published as `media.ext`.
 * The core adds what only it sees (an older build knocking with the old handshake,
 * a link request waiting on the console page, the port): see server.ts.
 */
export interface ExtInfo {
  state: 'none' | 'stale' | 'pending' | 'connected';
  /** Running version of an extension that reported it is older than its folder. */
  staleVersion?: string;
  wantVersion: string;
  /** Version a connected extension announced in its hello. */
  version?: string;
  /** state 'connected': YouTube video tabs the extension could not get into ({t:'reach'}, 0.3.4+). */
  unreached?: number;
  /** state 'none': the last connection that closed since the module started. */
  last?: LastLink;
}

interface Tab {
  key: string;
  connId: string;
  source: string;
  send: SendFn;
  meta: Meta | null;
  tick: Tick | null;
  tickAt: number;
  seenAt: number;
  lastPlayingAt: number;
  caption: CaptionInfo;
  lines: Line[];
  lineRev: number;
  loop: { a: number; b: number; line: number | null; since: number } | null;
  lastLoopKick: number;
}

const BLANK_CAPTION: CaptionInfo = { state: 'idle', path: null, lang: null, auto: false, translated: false, on: false };

export const RATE_MIN = 0.25;
export const RATE_MAX = 2;

const SEEKING = new Set(['seek', 'seekBy', 'chapter', 'next', 'prev', 'back']);

function r2(n: number): number {
  return Math.round(n * 100) / 100;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(Math.max(n, lo), hi);
}

export class MediaEngine {
  readonly cfg: MediaConfig;
  private clock: Clock;
  private tabs = new Map<string, Tab>();
  private conns = new Set<string>();
  /** Per connection: the version it announced and whether it said it is out of date. */
  private connInfo = new Map<string, { version?: string; staleVersion?: string; unreached?: number }>();
  /** The last extension connection that closed since this module started (doctor, status). */
  private lastLink: LastLink | null = null;
  private manualKey: string | null = null;
  private fast: Throttle;
  private win = { key: '', lineRev: -1, from: 0, to: 0, rev: 0, at: -Infinity };
  private winTimer: unknown = null;
  private back: { key: string; pos: number; at: number } | null = null;
  private backTimer: unknown = null;
  private lastJumpAt = -Infinity;
  private stopped = false;

  constructor(private deps: EngineDeps) {
    this.cfg = { ...DEFAULT_MEDIA_CONFIG, ...(deps.cfg ?? {}) };
    this.clock = deps.clock ?? realClock;
    this.fast = new Throttle(Math.max(250, this.cfg.fastMinMs), () => this.publishFast(), this.clock);
    this.publishAll();
  }

  stop(): void {
    this.stopped = true;
    this.fast.cancel();
    for (const t of [this.winTimer, this.backTimer]) if (t) this.clock.clearTimeout(t);
    this.winTimer = this.backTimer = null;
  }

  // ---------------------------------------------------------------- sources

  /** A source says: this connection is alive (counts as "extension connected"). */
  addConn(connId: string): void {
    this.conns.add(connId);
    this.publishSlow();
  }

  /** A connection told us its version, or that it runs an older build than its folder holds. */
  setConnInfo(connId: string, info: { version?: string; staleVersion?: string; unreached?: number }): void {
    if (!this.conns.has(connId)) return;
    this.connInfo.set(connId, { ...(this.connInfo.get(connId) ?? {}), ...info });
    this.publishSlow();
  }

  /** `media.ext` as far as this module can tell. */
  extInfo(): ExtInfo {
    const want = this.deps.wantVersion ?? '';
    let version: string | undefined;
    let stale: string | undefined;
    let unreached = 0;
    for (const id of this.conns) {
      const i = this.connInfo.get(id);
      if (i?.version) version = i.version;
      if (i?.staleVersion) stale = i.staleVersion;
      if (i?.unreached) unreached += i.unreached;
    }
    if (stale) return { state: 'stale', staleVersion: stale, wantVersion: want, ...(version ? { version } : {}) };
    if (this.conns.size) return { state: 'connected', wantVersion: want, ...(version ? { version } : {}), ...(unreached ? { unreached } : {}) };
    return { state: 'none', wantVersion: want, ...(this.lastLink ? { last: this.lastLink } : {}) };
  }

  /** A connection closed: remember when and why (published with state 'none'). */
  setLastLink(last: LastLink): void {
    this.lastLink = { ...last };
    this.publishSlow();
  }

  removeConn(connId: string): void {
    this.conns.delete(connId);
    this.connInfo.delete(connId);
    for (const [key, t] of [...this.tabs]) if (t.connId === connId) this.dropTab(key);
    this.afterTabsChanged();
  }

  connectionCount(): number {
    return this.conns.size;
  }

  tabKey(connId: string, tabId: number | string): string {
    return `${connId}:${tabId}`;
  }

  upsertTab(connId: string, tabId: number | string, send: SendFn, source = 'extension'): string {
    const key = this.tabKey(connId, tabId);
    let t = this.tabs.get(key);
    if (!t) {
      t = {
        key,
        connId,
        source,
        send,
        meta: null,
        tick: null,
        tickAt: 0,
        seenAt: this.clock.now(),
        lastPlayingAt: 0,
        caption: { ...BLANK_CAPTION },
        lines: [],
        lineRev: 0,
        loop: null,
        lastLoopKick: 0,
      };
      this.tabs.set(key, t);
    } else t.send = send;
    return key;
  }

  removeTab(key: string): void {
    if (this.dropTab(key)) this.afterTabsChanged();
  }

  private dropTab(key: string): boolean {
    if (!this.tabs.delete(key)) return false;
    if (this.manualKey === key) this.manualKey = null;
    if (this.back && this.back.key === key) this.clearBack();
    return true;
  }

  setMeta(key: string, meta: Meta): void {
    const t = this.tabs.get(key);
    if (!t) return;
    const changedVideo = !t.meta || t.meta.videoId !== meta.videoId;
    t.meta = meta;
    t.seenAt = this.clock.now();
    if (changedVideo) {
      // New video in this tab: forget everything tied to the old one.
      t.loop = null;
      t.lines = [];
      t.lineRev++;
      t.caption = { ...BLANK_CAPTION, state: 'loading' };
      t.tick = null;
      if (this.back && this.back.key === key) this.clearBack();
    }
    this.afterTabsChanged();
  }

  setTick(key: string, tick: Tick): void {
    const t = this.tabs.get(key);
    if (!t) return;
    const now = this.clock.now();
    const wasPlaying = !!(t.tick && t.tick.playing);
    t.tick = tick;
    t.tickAt = now;
    t.seenAt = now;
    if (tick.playing) {
      t.lastPlayingAt = now;
      // A different tab starting to play takes over from a manual selection.
      if (!wasPlaying && this.manualKey && this.manualKey !== key) this.manualKey = null;
    }
    // The source gave up the loop (the user moved away in the browser): follow it.
    if (t.loop && tick.loop === false && now - t.loop.since > 1500) t.loop = null;
    this.enforceLoopFallback(t, now);
    if (this.active() === t) {
      this.updateWindow(false);
      this.fast.poke();
    }
    // The tab list shows play state and which tab is active; it changes rarely.
    this.publishSlow();
  }

  setCaptions(key: string, info: CaptionInfo, lines: Line[] | null): void {
    const t = this.tabs.get(key);
    if (!t) return;
    t.caption = info;
    if (lines) {
      t.lines = lines;
      t.lineRev++;
    }
    t.seenAt = this.clock.now();
    if (this.active() === t) this.updateWindow(true);
    this.publishSlow();
  }

  // ---------------------------------------------------------------- queries

  /** The tab commands go to: manual pick, else most recently playing, else most recently heard from. */
  active(): Tab | null {
    if (this.manualKey) {
      const m = this.tabs.get(this.manualKey);
      if (m && m.meta) return m;
    }
    let best: Tab | null = null;
    for (const t of this.tabs.values()) {
      if (!t.meta) continue;
      if (!best) best = t;
      else if (t.lastPlayingAt !== best.lastPlayingAt ? t.lastPlayingAt > best.lastPlayingAt : t.seenAt !== best.seenAt ? t.seenAt > best.seenAt : t.key < best.key) best = t;
    }
    return best;
  }

  estimatePos(t: Tab, now = this.clock.now()): number {
    if (!t.tick) return 0;
    let p = t.tick.pos;
    if (t.tick.playing && !t.tick.ad && !t.tick.ended) p += ((now - t.tickAt) / 1000) * t.tick.rate;
    const dur = t.meta && t.meta.duration;
    if (dur && p > dur) p = dur;
    return Math.max(0, p);
  }

  // ---------------------------------------------------------------- publishing

  publishAll(): void {
    this.publishSlow();
    this.publishFast();
    this.updateWindow(true);
  }

  private afterTabsChanged(): void {
    this.publishSlow();
    this.fast.flush();
    this.updateWindow(true);
  }

  private publishSlow(): void {
    if (this.stopped) return;
    const act = this.active();
    const tabs = [...this.tabs.values()]
      .filter((t) => t.meta)
      .sort((a, b) => (a.key < b.key ? -1 : 1))
      .map((t) => ({ key: t.key, title: t.meta!.title, playing: !!(t.tick && t.tick.playing), active: t === act }));
    let tab: unknown = null;
    if (act && act.meta) {
      const m = act.meta;
      tab = {
        key: act.key,
        source: act.source,
        videoId: m.videoId,
        url: m.url,
        title: m.title,
        channel: m.channel,
        duration: m.duration,
        live: m.live,
        chapters: m.chapters,
        chaptersFrom: m.chaptersFrom,
        can: m.can,
        caption: { ...act.caption, total: act.lines.length, rev: act.lineRev },
      };
    }
    const back = this.back && act && this.back.key === act.key ? { pos: r2(this.back.pos), label: clock(this.back.pos) } : null;
    this.deps.setState({
      v: 1,
      connected: this.conns.size > 0,
      extensions: this.conns.size,
      ext: this.extInfo(),
      tab,
      tabs,
      back,
    });
  }

  private publishFast(): void {
    if (this.stopped) return;
    const act = this.active();
    if (!act || !act.tick) {
      this.deps.setSlice('pos', null);
      return;
    }
    const k = act.tick;
    this.deps.setSlice('pos', {
      key: act.key,
      pos: r2(k.pos),
      at: act.tickAt,
      playing: k.playing,
      rate: k.rate,
      volume: r2(k.volume),
      muted: k.muted,
      ad: k.ad,
      ended: k.ended,
      loop: act.loop ? { a: r2(act.loop.a), b: r2(act.loop.b), line: act.loop.line } : null,
    });
  }

  /** Publish the caption window; recentres only when the playhead nears an edge (or on `force`). */
  private updateWindow(force: boolean): void {
    if (this.stopped) return;
    const act = this.active();
    const w = this.win;
    if (!act || !act.lines.length) {
      if (w.key !== '' || w.lineRev !== -2) {
        w.key = '';
        w.lineRev = -2;
        w.from = w.to = 0;
        w.rev++;
        this.deps.setSlice('lines', null);
      }
      return;
    }
    const total = act.lines.length;
    const idx = indexAt(act.lines, this.estimatePos(act));
    const sameTab = w.key === act.key && w.lineRev === act.lineRev;
    if (sameTab && !force && !needsRecentre(w, total, idx, this.cfg.windowMargin)) return;
    const now = this.clock.now();
    if (sameTab && !force && now - w.at < 400) {
      // Fast scrubbing: coalesce recentring so the tablet is not rebuilt on every seek.
      if (this.winTimer === null) {
        this.winTimer = this.clock.setTimeout(() => {
          this.winTimer = null;
          this.updateWindow(false);
        }, 400 - (now - w.at));
      }
      return;
    }
    const win = windowAround(act.lines, idx, this.cfg.windowBefore, this.cfg.windowAfter);
    w.key = act.key;
    w.lineRev = act.lineRev;
    w.from = win.from;
    w.to = win.from + win.lines.length;
    w.at = now;
    w.rev++;
    this.deps.setSlice('lines', { key: act.key, rev: w.rev, lineRev: act.lineRev, from: win.from, total, lines: win.lines });
  }

  // ---------------------------------------------------------------- "back" (undo a jump)

  private clearBack(): void {
    this.back = null;
    if (this.backTimer) this.clock.clearTimeout(this.backTimer);
    this.backTimer = null;
  }

  /** Remember where we were before a jump. A burst of seeks (jogging) keeps the first origin. */
  private noteJump(t: Tab, from: number, to: number): void {
    const now = this.clock.now();
    const burst = now - this.lastJumpAt < 2500;
    this.lastJumpAt = now;
    if (Math.abs(to - from) < 2) return;
    if (burst && this.back && this.back.key === t.key) return;
    this.setBack(t.key, from);
  }

  private setBack(key: string, pos: number): void {
    this.back = { key, pos, at: this.clock.now() };
    if (this.backTimer) this.clock.clearTimeout(this.backTimer);
    this.backTimer = this.clock.setTimeout(() => {
      this.backTimer = null;
      this.back = null;
      this.publishSlow();
    }, this.cfg.backTtlMs);
    this.publishSlow();
  }

  // ---------------------------------------------------------------- loop fallback

  /** For sources that cannot enforce a loop themselves: seek back from the ticks. */
  private enforceLoopFallback(t: Tab, now: number): void {
    if (!t.loop || !t.tick || !t.meta || t.meta.can.loop) return;
    if (!t.tick.playing || t.tick.ad) return;
    if (t.tick.pos >= t.loop.b && now - t.lastLoopKick > 300) {
      t.lastLoopKick = now;
      void t.send('seek', { to: t.loop.a }).catch(() => undefined);
    }
  }

  // ---------------------------------------------------------------- commands

  private target(): { t: Tab } | { fail: Record<string, unknown> } {
    const t = this.active();
    if (this.conns.size === 0 && !t) return { fail: { ok: false, error: 'Chrome 확장 프로그램이 연결되어 있지 않습니다.', reason: 'no-extension' } };
    if (!t) return { fail: { ok: false, error: '재생 중인 영상이 없습니다.', reason: 'no-video' } };
    return { t };
  }

  private async dispatch(t: Tab, cmd: string, args: unknown): Promise<{ ok: boolean; reason?: string; error?: string }> {
    let r: CommandResult;
    try {
      r = await t.send(cmd, args);
    } catch (err) {
      return { ok: false, reason: 'failed', error: err instanceof Error ? err.message : String(err) };
    }
    if (!r || !r.ok) return { ok: false, reason: (r && r.error) || 'failed', error: (r && r.error) || 'failed' };
    return { ok: true };
  }

  /**
   * Run a transport command. `name` is one of: play pause toggle seek seekBy rate
   * volume mute captions chapter next prev.
   */
  async command(name: string, args: unknown): Promise<Record<string, unknown>> {
    const tg = this.target();
    if ('fail' in tg) return tg.fail;
    const t = tg.t;
    const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    const tick = t.tick;
    const meta = t.meta!;
    const capKey: Record<string, keyof Caps> = { rate: 'rate', volume: 'volume', mute: 'volume', captions: 'captions', chapter: 'chapters', next: 'next', prev: 'prev', seek: 'seek', seekBy: 'seek' };
    if (capKey[name] && meta.can[capKey[name]!] === false) return { ok: false, reason: 'unsupported', error: '이 영상에서는 쓸 수 없는 조작입니다.' };
    if (SEEKING.has(name) && tick && tick.ad) return { ok: false, reason: 'ad', error: '광고가 끝난 뒤에 이동할 수 있습니다.' };

    const now = this.clock.now();
    const cur = this.estimatePos(t, now);
    const dur = meta.duration && Number.isFinite(meta.duration) ? meta.duration : null;
    const optimistic = (patch: Partial<Tick>) => {
      if (!t.tick) return;
      t.tick = { ...t.tick, pos: this.estimatePos(t, now), ...patch };
      t.tickAt = now;
      this.publishSlow();
      this.fast.poke();
    };

    switch (name) {
      case 'play':
      case 'pause':
      case 'toggle': {
        const playing = name === 'toggle' ? !(tick && tick.playing) : name === 'play';
        const r = await this.dispatch(t, playing ? 'play' : 'pause', {});
        if (r.ok) optimistic({ playing });
        return r;
      }
      case 'seek':
      case 'seekBy':
      case 'chapter': {
        let to: number;
        if (name === 'seek') to = Number(a.to);
        else if (name === 'seekBy') to = cur + Number(a.by);
        else if (typeof a.index === 'number' && meta.chapters[a.index]) to = meta.chapters[a.index]!.t;
        else to = Number(a.t);
        if (!Number.isFinite(to)) return { ok: false, reason: 'bad-args', error: '이동할 위치가 올바르지 않습니다.' };
        to = clamp(to, 0, dur !== null ? Math.max(0, dur - 0.25) : Infinity);
        t.loop = null; // moving by hand ends a loop
        const r = await this.dispatch(t, 'seek', { to: r2(to) });
        if (r.ok) {
          this.noteJump(t, cur, to);
          optimistic({ pos: to, ended: false });
          this.updateWindow(false);
        }
        return { ...r, pos: r2(to) };
      }
      case 'back': {
        if (!this.back || this.back.key !== t.key) return { ok: false, reason: 'nothing', error: '돌아갈 위치가 없습니다.' };
        const to = this.back.pos;
        t.loop = null;
        const r = await this.dispatch(t, 'seek', { to: r2(to) });
        if (r.ok) {
          this.lastJumpAt = -Infinity;
          this.setBack(t.key, cur); // swap: pressing again returns to where we were
          optimistic({ pos: to });
          this.updateWindow(false);
        }
        return { ...r, pos: r2(to) };
      }
      case 'rate': {
        const v = Number(a.value);
        if (!Number.isFinite(v)) return { ok: false, reason: 'bad-args', error: '속도 값이 올바르지 않습니다.' };
        const value = r2(clamp(v, RATE_MIN, RATE_MAX));
        const r = await this.dispatch(t, 'rate', { value });
        if (r.ok) optimistic({ rate: value });
        return r;
      }
      case 'volume': {
        const v = Number(a.value);
        if (!Number.isFinite(v)) return { ok: false, reason: 'bad-args', error: '음량 값이 올바르지 않습니다.' };
        const value = r2(clamp(v, 0, 1));
        const r = await this.dispatch(t, 'volume', { value });
        if (r.ok) optimistic(value > 0 ? { volume: value, muted: false } : { volume: value });
        return r;
      }
      case 'mute': {
        const on = typeof a.on === 'boolean' ? a.on : !(tick && tick.muted);
        const r = await this.dispatch(t, 'mute', { on });
        if (r.ok) optimistic({ muted: on });
        return r;
      }
      case 'captions': {
        const on = typeof a.on === 'boolean' ? a.on : !t.caption.on;
        const r = await this.dispatch(t, 'captions', { on });
        if (r.ok) {
          t.caption = { ...t.caption, on };
          this.publishSlow();
        }
        return r;
      }
      case 'next':
      case 'prev': {
        t.loop = null;
        return this.dispatch(t, name, {});
      }
      default:
        return { ok: false, reason: 'unknown', error: `알 수 없는 조작입니다: ${name}` };
    }
  }

  /**
   * Loop between two timestamps until cancelled.
   *   {mode: 'auto'|'current'|'last'}   a caption line chosen from the playhead
   *   {line: <index>}                    a specific caption line
   *   {from, to}                         explicit A-B
   * "auto": the line that just finished if we are in the first second of the
   * next one (the usual "say that again"), otherwise the line being spoken.
   */
  async loop(args: unknown): Promise<Record<string, unknown>> {
    const tg = this.target();
    if ('fail' in tg) return tg.fail;
    const t = tg.t;
    if (t.tick && t.tick.ad) return { ok: false, reason: 'ad', error: '광고가 끝난 뒤에 반복할 수 있습니다.' };
    const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    const dur = t.meta!.duration && Number.isFinite(t.meta!.duration) ? t.meta!.duration! : null;
    const pos = this.estimatePos(t);
    let from: number;
    let to: number;
    let line: number | null = null;
    if (typeof a.from === 'number' && typeof a.to === 'number') {
      from = a.from;
      to = a.to;
      if (!Number.isFinite(from) || !Number.isFinite(to) || to - from < 0.3) return { ok: false, reason: 'bad-args', error: '반복 구간이 올바르지 않습니다.' };
    } else {
      if (!t.lines.length) return { ok: false, reason: 'no-captions', error: '자막이 없어서 문장 반복을 쓸 수 없습니다.' };
      if (typeof a.line === 'number') line = Math.floor(a.line);
      else {
        const mode = a.mode === 'current' || a.mode === 'last' ? a.mode : 'auto';
        const idx = Math.max(indexAt(t.lines, pos), 0);
        const l = t.lines[idx]!;
        const inside = pos <= l[1];
        if (mode === 'current') line = idx;
        else if (mode === 'last') line = inside ? idx - 1 : idx;
        else line = inside && pos - l[0] < 1 ? idx - 1 : idx;
        if (line < 0) line = 0;
      }
      const l = t.lines[line];
      if (!l) return { ok: false, reason: 'bad-args', error: '그 자막 줄이 없습니다.' };
      from = Math.max(0, l[0] - 0.15);
      to = l[1] + 0.25;
    }
    if (dur !== null) to = Math.min(to, dur);
    from = r2(from);
    to = r2(to);
    const r = await this.dispatch(t, 'loop', { a: from, b: to });
    if (!r.ok) return r;
    t.loop = { a: from, b: to, line, since: this.clock.now() };
    this.noteJump(t, pos, from);
    // Start from the top of the loop; the extension (or the fallback) keeps it going.
    await this.dispatch(t, 'seek', { to: from });
    if (t.tick) {
      t.tick = { ...t.tick, pos: from };
      t.tickAt = this.clock.now();
    }
    this.fast.flush();
    return { ok: true, from, to, line };
  }

  async unloop(): Promise<Record<string, unknown>> {
    const t = this.active();
    if (!t) return { ok: true };
    t.loop = null;
    const r = await this.dispatch(t, 'loop', { clear: true });
    this.fast.flush();
    return { ok: true, sent: r.ok };
  }

  /** Append the current moment to moments.md. */
  save(args: unknown): Record<string, unknown> {
    const tg = this.target();
    if ('fail' in tg) return tg.fail;
    const t = tg.t;
    const meta = t.meta!;
    const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    const pos = this.estimatePos(t);
    const idx = indexAt(t.lines, pos);
    const at = idx >= 0 ? t.lines[idx]! : null;
    const before = idx > 0 ? t.lines[idx - 1]! : null;
    const after = idx >= 0 && idx + 1 < t.lines.length ? t.lines[idx + 1]! : idx < 0 && t.lines.length ? t.lines[0]! : null;
    const note = typeof a.note === 'string' ? a.note : '';
    try {
      const file = appendMoment(this.deps.dataDir, { videoId: meta.videoId, url: meta.url, title: meta.title, channel: meta.channel, pos, context: { before, at, after }, note, when: new Date(this.clock.now()) });
      return { ok: true, label: clock(pos), pos: r2(pos), file: MOMENTS_FILE, path: file, url: watchUrl(meta.videoId, meta.url, pos), captioned: !!at };
    } catch (err) {
      this.deps.log.warn(`순간 저장 실패: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, reason: 'write-failed', error: '파일에 저장하지 못했습니다.' };
    }
  }

  /** Paging for transcript browsing beyond the published window. */
  lines(args: unknown): Record<string, unknown> {
    const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    const t = this.active();
    if (!t) return { ok: false, reason: 'no-video' };
    if (typeof a.key === 'string' && a.key !== t.key) return { ok: false, reason: 'changed' };
    if (typeof a.lineRev === 'number' && a.lineRev !== t.lineRev) return { ok: false, reason: 'changed' };
    const p = page(t.lines, Number(a.from), Number(a.count) || 60);
    return { ok: true, key: t.key, lineRev: t.lineRev, from: p.from, total: t.lines.length, lines: p.lines };
  }

  /** Choose which tab the commands go to. */
  selectTab(args: unknown): Record<string, unknown> {
    const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    const key = typeof a.key === 'string' ? a.key : null;
    if (key !== null) {
      const t = this.tabs.get(key);
      if (!t || !t.meta) return { ok: false, reason: 'gone' };
    }
    this.manualKey = key;
    this.publishSlow();
    this.fast.flush();
    this.updateWindow(true);
    return { ok: true };
  }

  /** Test hook / diagnostics. */
  debug(): { tabs: string[]; active: string | null; fastRuns: number } {
    return { tabs: [...this.tabs.keys()], active: this.active()?.key ?? null, fastRuns: this.fast.runs };
  }
}

