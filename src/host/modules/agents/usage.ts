/*
 * Usage gauges.
 *
 *  - Claude Code: status-line JSON pushed by a snippet in the user's own
 *    status-line script (documented fields: context_window.used_percentage,
 *    cost.total_cost_usd, rate_limits.five_hour|seven_day.{used_percentage,resets_at}
 *    with resets_at in epoch seconds).
 *  - Codex: best-effort read of the newest rollout file
 *    (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl, `token_count` events).
 *    UNOFFICIAL format: every step fails soft and nothing is ever written there.
 */
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface LimitGauge {
  key: string; // '5h' | '7d' | '<n>m'
  label: string; // Korean label
  pct: number; // 0..100
  resetsAt: number | null; // epoch ms
}

export interface AgentUsage {
  updatedAt: number;
  contextPct: number | null;
  costUsd: number | null;
  limits: LimitGauge[];
  source: string;
}

export interface UsageState {
  claude: AgentUsage | null;
  codex: AgentUsage | null;
  /** Antigravity exposes no limit data we can read; always null for now. */
  agy: AgentUsage | null;
  /** Why an agent has no data (Korean, one short line), keyed by agent; absent when data exists. */
  reasons: { [agent: string]: string };
}

export function usageReasons(u: { claude: AgentUsage | null; codex: AgentUsage | null; agy: AgentUsage | null }): { [agent: string]: string } {
  const r: { [agent: string]: string } = {};
  if (!u.claude) r.claude = '상태줄 연동 필요';
  if (!u.codex) r.codex = '사용 기록 없음';
  if (!u.agy) r.agy = '한도 정보 미제공';
  return r;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null;
}

function pct(v: unknown): number | null {
  const n = num(v);
  if (n === null) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/** Seconds or milliseconds since epoch, or an ISO string → epoch ms. */
export function toEpochMs(v: unknown): number | null {
  const n = num(v);
  if (n !== null) return n > 1e12 ? Math.round(n) : Math.round(n * 1000);
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

export function windowLabel(minutes: number | null, fallbackKey: string): { key: string; label: string } {
  if (minutes === 300) return { key: '5h', label: '5시간' };
  if (minutes === 10080) return { key: '7d', label: '7일' };
  if (minutes !== null && minutes > 0) {
    if (minutes % 1440 === 0) return { key: `${minutes}m`, label: `${minutes / 1440}일` };
    if (minutes % 60 === 0) return { key: `${minutes}m`, label: `${minutes / 60}시간` };
    return { key: `${minutes}m`, label: `${minutes}분` };
  }
  return { key: fallbackKey, label: fallbackKey };
}

export interface StatusLineData {
  sessionId: string | null;
  contextPct: number | null;
  costUsd: number | null;
  limits: LimitGauge[];
}

/** Parse Claude Code status-line input. Missing fields stay null; never throws on odd shapes. */
export function parseStatusLine(p: unknown): StatusLineData {
  const o = p && typeof p === 'object' ? (p as Record<string, any>) : {};
  const cw = o.context_window && typeof o.context_window === 'object' ? o.context_window : {};
  const cost = o.cost && typeof o.cost === 'object' ? o.cost : {};
  const rl = o.rate_limits && typeof o.rate_limits === 'object' ? o.rate_limits : {};
  const limits: LimitGauge[] = [];
  const add = (key: string, label: string, w: any) => {
    if (!w || typeof w !== 'object') return;
    const p2 = pct(w.used_percentage);
    if (p2 === null) return;
    limits.push({ key, label, pct: p2, resetsAt: toEpochMs(w.resets_at) });
  };
  add('5h', '5시간', rl.five_hour);
  add('7d', '7일', rl.seven_day);
  return {
    sessionId: typeof o.session_id === 'string' ? o.session_id : null,
    contextPct: pct(cw.used_percentage),
    costUsd: num(cost.total_cost_usd),
    limits,
  };
}

// ------------------------------------------------------------------ Codex rollout

function sortedDirs(dir: string, re: RegExp): string[] {
  try {
    return readdirSync(dir)
      .filter((n) => re.test(n))
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

/** Read up to `max` bytes from the end of a file. */
export function readTail(file: string, max = 512 * 1024): string {
  const fd = openSync(file, 'r');
  try {
    const size = statSync(file).size;
    const len = Math.min(size, max);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** Extract usage from the last `token_count` event in rollout text. */
export function parseCodexRollout(text: string, now: number): AgentUsage | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (line.indexOf('token_count') < 0) continue;
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      continue; // first line of the tail may be cut
    }
    const payload = ev && typeof ev === 'object' ? (ev.payload ?? ev.msg ?? ev) : null;
    if (!payload || payload.type !== 'token_count') continue;
    const info = payload.info && typeof payload.info === 'object' ? payload.info : null;
    let contextPct: number | null = null;
    if (info) {
      const window = num(info.model_context_window);
      const last = info.last_token_usage && typeof info.last_token_usage === 'object' ? num(info.last_token_usage.total_tokens) : null;
      if (window && window > 0 && last !== null) contextPct = pct((last / window) * 100);
    }
    const limits: LimitGauge[] = [];
    const rl = payload.rate_limits && typeof payload.rate_limits === 'object' ? payload.rate_limits : null;
    if (rl) {
      for (const which of ['primary', 'secondary']) {
        const w = rl[which];
        if (!w || typeof w !== 'object') continue;
        const p2 = pct(w.used_percent);
        if (p2 === null) continue;
        const wm = num(w.window_minutes);
        const { key, label } = windowLabel(wm, which);
        const resets = toEpochMs(w.resets_at) ?? (num(w.resets_in_seconds) !== null ? now + num(w.resets_in_seconds)! * 1000 : null);
        limits.push({ key, label, pct: p2, resetsAt: resets });
      }
    }
    if (contextPct === null && !limits.length) continue;
    const ts = typeof ev.timestamp === 'string' ? Date.parse(ev.timestamp) : NaN;
    return { updatedAt: Number.isFinite(ts) ? ts : now, contextPct, costUsd: null, limits, source: 'codex-rollout' };
  }
  return null;
}

/** Rollout files of the newest three day-folders, newest first (at most `max`). */
export function recentRollouts(codexHome: string, max = 80): string[] {
  const root = join(codexHome, 'sessions');
  const found: { file: string; mtime: number }[] = [];
  let daysChecked = 0;
  outer: for (const y of sortedDirs(root, /^\d{4}$/)) {
    for (const m of sortedDirs(join(root, y), /^\d{2}$/)) {
      for (const d of sortedDirs(join(root, y, m), /^\d{2}$/)) {
        const dir = join(root, y, m, d);
        let names: string[] = [];
        try {
          names = readdirSync(dir).filter((n) => n.startsWith('rollout-') && n.endsWith('.jsonl'));
        } catch {
          names = [];
        }
        for (const n of names) {
          try {
            found.push({ file: join(dir, n), mtime: statSync(join(dir, n)).mtimeMs });
          } catch {
            /* vanished */
          }
        }
        if (++daysChecked >= 3) break outer;
      }
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return found.slice(0, max).map((x) => x.file);
}

/**
 * Best-effort: the most recent rollout that actually carries limit windows → usage. Some Codex sessions
 * (observed: limit_id "premium") report rate_limits with no windows at all; taking only the newest file
 * would then blank the gauge although an earlier session of the same day knows the weekly window.
 * A window whose reset time has passed is dropped. Returns null on any problem.
 */
export function readCodexUsage(codexHome: string, now: number): AgentUsage | null {
  try {
    let fallback: AgentUsage | null = null;
    for (const f of recentRollouts(codexHome)) {
      let u: AgentUsage | null = null;
      try {
        u = parseCodexRollout(readTail(f), now);
      } catch {
        u = null;
      }
      if (!u) continue;
      const limits = u.limits.filter((l) => l.resetsAt === null || l.resetsAt > now);
      if (limits.length) return { ...u, limits };
      if (!fallback) fallback = { ...u, limits: [] };
    }
    return fallback;
  } catch {
    return null;
  }
}
