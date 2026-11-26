/*
 * `agents` — terminal coding-agent sessions (Claude Code, Codex CLI, Antigravity).
 *
 * Slices:
 *   agents           AgentsState   session wall, away mode, reconcile status
 *   agents.requests  RequestView[] permission cards with the FULL tool input
 *   agents.usage     UsageState    Claude status-line gauges, Codex rollout gauges
 *
 * Local routes (/local/agents/*, loopback + local secret):
 *   POST /hook?agent=<claude|codex|agy>&event=<HookEvent>   body = hook JSON
 *        headers X-RZ-Pid, X-RZ-Tty, X-RZ-Term-Program, X-RZ-Iterm-Session,
 *        X-RZ-Term-Session, X-RZ-Tmux, X-RZ-Tmux-Pane, X-RZ-Wait (set by bridge/resurrection-hook)
 *        → 204 (no decision). With X-RZ-Wait: 1 (permission requests) it may instead
 *        answer 200 + decision JSON, or 202 {"wait": token} when the request is held.
 *        event=statusline carries Claude Code status-line JSON.
 *   GET  /wait?token=…  held request: 200 + decision JSON or 204 (no decision).
 *   GET  /status     debug snapshot
 *
 * Tablet route (/api/m/agents/*, paired device cookie):
 *   POST /photo?session=<sessionKey>   raw body, Content-Type image/jpeg | image/png
 *        (or text/plain;base64 with the image as base64 text). Max 12 MB.
 *        Saves to data/agents/inbox/, types the path + space into the session's
 *        terminal without Return (or puts the image on the clipboard), audits it.
 *        → {ok:true, file, bytes, delivered:'typed'|'clipboard', note?}
 *        | {ok:false, reason, message}  (400/404/409/413/415/500)
 *
 * Actions: approve, deny, focus, interrupt, send, away.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { writeJsonAtomic } from '../../core/config.js';
import type { HostModule, ModuleContext } from '../../core/types.js';
import { ActionError, AgentsEngine, DEFAULT_ENGINE_CONFIG, PhotoRefused, type EngineConfig, type HookResponder } from './engine.js';
import { CLIPBOARD_SCRIPT, PHOTO_MAX_BYTES, pruneInbox, savePhoto, sniffImage } from './photo.js';
import { AGENT_KINDS, emptyTerminal, type AgentKind, type TerminalIdentity } from './model.js';
import { tabletApproveSetting } from './policy.js';
import { pidAlive } from './reconcile.js';
import { readCodexUsage } from './usage.js';

export interface AgentsConfig {
  /** `claude` binary for reconciliation; false disables it. Default: search PATH and ~/.local/bin. */
  claudeBin?: string | false;
  /** Poll interval for `claude agents --json` (ms, min 1000, default 2000). */
  reconcileMs?: number;
  /** Max hold for Claude main-session permission requests (ms, default 570 000). */
  holdMs?: number;
  /** Max hold in away mode for Codex / Claude subagents (ms, default 90 000). */
  awayHoldMs?: number;
  /** Canned prompts the tablet may send (by index). */
  prompts?: string[];
  /**
   * Show background sessions (default false): `claude agents` entries without a PID, and sessions the
   * Claude Code daemon started that have not done anything yet.
   */
  includeBackground?: boolean;
  includeHeadless?: boolean;
  tabletRecentMs?: number;
  /**
   * May a tablet answer permission requests? false (default) = view only (cards and the attention bar
   * stay, approve/deny are refused, the hook goes straight to the terminal); true = yes; 'away-only' = only while away mode is on.
   */
  tabletApprove?: boolean | 'away-only';
  /** Codex home for usage gauges (default $CODEX_HOME or ~/.codex); false disables. */
  codexHome?: string | false;
  /** Codex rollout poll interval (ms, default 30 000). */
  codexUsageMs?: number;
}

const BODY_LIMIT = 8 * 1024 * 1024;
/** After a 202, the bridge has this long to start waiting before we consider it gone. */
const WAIT_PICKUP_MS = 5000;

interface Waiter {
  token: string;
  /** Decision delivered before the bridge came back (null = no decision). */
  result: Record<string, unknown> | null | undefined;
  res: ServerResponse | null;
  timer: NodeJS.Timeout | null;
  responder?: HookResponder;
}

const waiters = new Map<string, Waiter>();

function dropWaiter(w: Waiter): void {
  if (w.timer) clearTimeout(w.timer);
  w.timer = null;
  waiters.delete(w.token);
}

function answer(res: ServerResponse, decision: Record<string, unknown> | null): void {
  if (res.writableEnded || res.destroyed) return;
  if (decision) {
    const data = Buffer.from(JSON.stringify(decision));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
    res.end(data);
  } else res.writeHead(204).end();
}

let engine: AgentsEngine | null = null;
let timers: NodeJS.Timeout[] = [];

function findBinary(name: string): string | null {
  const dirs = (process.env.PATH ?? '').split(delimiter).concat([join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']);
  for (const d of dirs) {
    if (!d) continue;
    const p = join(d, name);
    if (existsSync(p)) return p;
  }
  return null;
}

function header(req: IncomingMessage, name: string): string | null {
  let v = req.headers[name];
  if (Array.isArray(v)) v = v[0];
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t.slice(0, 200) : null;
}

export function terminalFromHeaders(req: IncomingMessage): TerminalIdentity {
  const t = emptyTerminal();
  const pid = header(req, 'x-rz-pid');
  if (pid && /^\d{1,9}$/.test(pid) && Number(pid) > 1) t.pid = Number(pid);
  const tty = header(req, 'x-rz-tty');
  if (tty) {
    const full = tty.startsWith('/dev/') ? tty : '/dev/' + tty;
    if (/^\/dev\/tty[A-Za-z0-9]{1,10}$/.test(full)) t.tty = full;
  }
  t.program = header(req, 'x-rz-term-program');
  t.itermSession = header(req, 'x-rz-iterm-session');
  t.termSession = header(req, 'x-rz-term-session');
  t.tmux = header(req, 'x-rz-tmux');
  t.tmuxPane = header(req, 'x-rz-tmux-pane');
  return t;
}

export function engineConfig(raw: AgentsConfig): EngineConfig {
  const posInt = (v: unknown, d: number, min = 0) => (typeof v === 'number' && Number.isFinite(v) && v >= min ? Math.floor(v) : d);
  const prompts = Array.isArray(raw.prompts) ? raw.prompts.filter((p): p is string => typeof p === 'string' && p.trim() !== '').slice(0, 8) : DEFAULT_ENGINE_CONFIG.prompts;
  let claudeBin: string | null;
  if (raw.claudeBin === false) claudeBin = null;
  else if (typeof raw.claudeBin === 'string' && raw.claudeBin) claudeBin = raw.claudeBin;
  else claudeBin = findBinary('claude');
  return {
    ...DEFAULT_ENGINE_CONFIG,
    holdMs: posInt(raw.holdMs, DEFAULT_ENGINE_CONFIG.holdMs, 1000),
    awayHoldMs: posInt(raw.awayHoldMs, DEFAULT_ENGINE_CONFIG.awayHoldMs, 1000),
    tabletRecentMs: typeof raw.tabletRecentMs === 'number' && raw.tabletRecentMs >= 0 ? raw.tabletRecentMs : DEFAULT_ENGINE_CONFIG.tabletRecentMs,
    prompts: prompts.length ? prompts : DEFAULT_ENGINE_CONFIG.prompts,
    includeBackground: raw.includeBackground === true,
    includeHeadless: raw.includeHeadless === true,
    tabletApprove: tabletApproveSetting(raw.tabletApprove),
    claudeBin,
  };
}

function wrap<T>(fn: () => T | Promise<T>): Promise<T> {
  // ActionError messages are user-facing; everything else is too, but logged by the core.
  return Promise.resolve()
    .then(fn)
    .catch((err) => {
      if (err instanceof ActionError) throw new Error(err.message);
      throw err;
    });
}

function need(): AgentsEngine {
  if (!engine) throw new Error('에이전트 모듈이 실행 중이 아닙니다.');
  return engine;
}

const agents: HostModule = {
  id: 'agents',

  start(ctx: ModuleContext) {
    const raw = (ctx.config ?? {}) as AgentsConfig;
    const cfg = engineConfig(raw);
    const settingsFile = join(ctx.dataDir, 'settings.json');
    const auditFile = join(ctx.dataDir, 'audit.jsonl');
    const usageFile = join(ctx.dataDir, 'usage.json');
    let usageSavedAt = 0;
    let settings: { away?: boolean } = {};
    try {
      if (existsSync(settingsFile)) settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
    } catch {
      settings = {};
    }
    if (!cfg.claudeBin && raw.claudeBin !== false) ctx.log.warn('`claude`를 찾지 못해 claude agents 대조를 끕니다 (modules.agents.claudeBin으로 지정할 수 있습니다).');

    const eng = new AgentsEngine(
      {
        now: () => Date.now(),
        log: ctx.log,
        setState: (v) => ctx.setState(v),
        setRequests: (v) => ctx.setSlice('requests', v),
        setUsage: (v) => {
          ctx.setSlice('usage', v);
          // Keep the last gauges across restarts (status-line data only arrives when a session next refreshes).
          const nowMs = Date.now();
          if (nowMs - usageSavedAt > 20_000 && (v.claude || v.codex)) {
            usageSavedAt = nowMs;
            try {
              writeJsonAtomic(usageFile, { claude: v.claude, codex: v.codex });
            } catch {
              /* best-effort */
            }
          }
        },
        hint: (h) => ctx.hint(h),
        attention: (k, a) => ctx.attention(k, a),
        clients: () => ctx.clients(),
        terminals: ctx.platform.terminals,
        exec: (c, a, o) => ctx.platform.exec(c, a, o),
        pidAlive,
        audit: (entry) => appendFileSync(auditFile, JSON.stringify(entry) + '\n', { mode: 0o600 }),
        saveSettings: (s) => writeJsonAtomic(settingsFile, s),
        copyImage: async (path, kind) => {
          const run = ctx.platform.runAppleScript;
          if (!run) throw new Error('이 운영체제에서는 클립보드를 쓸 수 없습니다.');
          const out = await run.call(ctx.platform, CLIPBOARD_SCRIPT, 8000, [path, kind]);
          if (out.trim() !== 'ok') throw new Error('클립보드에 넣지 못했습니다.');
        },
      },
      cfg,
      settings,
    );
    engine = eng;

    ctx.local.http('POST', '/hook', async (req, res, info) => {
      const agent = info.query.get('agent') as AgentKind | null;
      const event = info.query.get('event') ?? '';
      if (!agent || !AGENT_KINDS.includes(agent) || !/^[A-Za-z0-9_-]{1,64}$/.test(event)) {
        info.sendJson(400, { ok: false, error: 'agent/event required' });
        return;
      }
      let payload: unknown;
      try {
        payload = await info.readJson(BODY_LIMIT);
      } catch {
        // Unparsable hook input: never block the agent.
        res.writeHead(204).end();
        return;
      }
      const body = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {};
      if (event === 'statusline') {
        eng.ingestStatusLine(body);
        res.writeHead(204).end();
        return;
      }
      if (header(req, 'x-rz-wait') !== '1') {
        eng.hook(agent, event, body, terminalFromHeaders(req), null);
        res.writeHead(204).end();
        return;
      }
      // Two-phase permission request, so a wedged server can never hold the agent:
      //   1. this POST answers at once: 204 / 200+decision, or 202 {token} when held;
      //   2. the bridge then waits on GET /wait?token=… for the decision.
      const w: Waiter = { token: randomBytes(12).toString('hex'), result: undefined, res: null, timer: null };
      const responder: HookResponder = {
        send(decision) {
          if (w.res) {
            answer(w.res, decision);
            dropWaiter(w);
          } else w.result = decision;
        },
      };
      w.responder = responder;
      eng.hook(agent, event, body, terminalFromHeaders(req), responder);
      if (w.result !== undefined) {
        answer(res, w.result);
        return;
      }
      waiters.set(w.token, w);
      // The bridge must come back for the decision promptly; otherwise it is gone.
      w.timer = setTimeout(() => {
        if (!w.res) {
          dropWaiter(w);
          eng.callerGone(responder);
        }
      }, WAIT_PICKUP_MS);
      w.timer.unref?.();
      info.sendJson(202, { wait: w.token });
    });

    ctx.local.http('GET', '/wait', (_req, res, info) => {
      const w = waiters.get(info.query.get('token') ?? '');
      if (!w) {
        res.writeHead(204).end(); // unknown or already answered: no decision
        return;
      }
      if (w.timer) clearTimeout(w.timer);
      w.timer = null;
      if (w.result !== undefined) {
        answer(res, w.result);
        dropWaiter(w);
        return;
      }
      if (w.res) {
        res.writeHead(409).end();
        return;
      }
      w.res = res;
      res.on('close', () => {
        if (!res.writableEnded && w.res === res) {
          dropWaiter(w);
          if (w.responder) eng.callerGone(w.responder);
        }
      });
    });

    // ---- 사진 보내기: one upload at a time per device
    const inbox = join(ctx.dataDir, 'inbox');
    const uploading = new Set<string>();
    ctx.tablet.http('POST', '/photo', async (req, _res, info) => {
      const refuse = (status: number, reason: string, message: string) => info.sendJson(status, { ok: false, reason, message });
      const key = info.query.get('session');
      if (!key) return refuse(400, 'bad-request', '작업 창이 지정되지 않았습니다.');
      const dev = info.device;
      if (uploading.has(dev.id)) return refuse(409, 'busy', '앞의 사진을 아직 보내는 중입니다.');
      uploading.add(dev.id);
      let saved: { name: string; path: string } | null = null;
      let bytes = 0;
      let outcome = 'failed';
      try {
        eng.photoTarget(key);
        const type = String(req.headers['content-type'] ?? '').toLowerCase();
        const base64 = /^text\/plain\b/.test(type) && /base64/.test(type);
        let body: Buffer;
        try {
          body = await info.readBody(base64 ? Math.ceil((PHOTO_MAX_BYTES * 4) / 3) + 4096 : PHOTO_MAX_BYTES);
        } catch {
          return; // 413 already answered by the core, or the tablet went away
        }
        if (base64) {
          const text = body.toString('latin1').replace(/^data:[^,]{0,100},/, '').replace(/\s+/g, '');
          if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return refuse(400, 'bad-base64', '사진 데이터(base64)가 올바르지 않습니다.');
          body = Buffer.from(text, 'base64');
          if (body.length > PHOTO_MAX_BYTES) return refuse(413, 'too-large', '사진이 너무 큽니다 (최대 12 MB).');
        }
        const kind = sniffImage(body);
        if (!kind.ok) return refuse(kind.reason === 'empty' ? 400 : 415, kind.reason, kind.message);
        bytes = body.length;
        saved = savePhoto(inbox, body, kind.ext, new Date());
        try {
          pruneInbox(inbox, Date.now());
        } catch (err) {
          ctx.log.warn(`사진함 정리 실패: ${(err as Error).message}`);
        }
        const d = await eng.deliverPhoto(key, saved.path, kind.kind);
        outcome = d.delivered;
        const out: Record<string, unknown> = { ok: true, file: saved.name, bytes, delivered: d.delivered };
        if (d.note) out.note = d.note;
        info.sendJson(200, out);
      } catch (err) {
        if (err instanceof PhotoRefused) return refuse(err.status, err.reason, err.message);
        ctx.log.error('사진 처리 실패', err);
        refuse(500, 'internal', '사진을 처리하지 못했습니다.');
      } finally {
        uploading.delete(dev.id);
        if (saved) {
          try {
            appendFileSync(auditFile, JSON.stringify({ ts: new Date().toISOString(), event: 'photo', device: { id: dev.id, name: dev.name }, session: key, file: saved.name, bytes, delivered: outcome }) + '\n', { mode: 0o600 });
          } catch (err) {
            ctx.log.warn(`감사 기록 실패: ${(err as Error).message}`);
          }
        }
      }
    });

    ctx.local.http('GET', '/status', (_req, _res, info) => {
      info.sendJson(200, { ok: true, away: eng.isAway(), ...eng.snapshot() });
    });

    try {
      if (existsSync(usageFile)) eng.restoreUsage(JSON.parse(readFileSync(usageFile, 'utf8')));
    } catch {
      /* a damaged file just means empty gauges until fresh data arrives */
    }

    const reconcileMs = Math.max(1000, Number(raw.reconcileMs) || 2000);
    timers.push(setInterval(() => eng.tick(), 1000));
    timers.push(setInterval(() => void eng.discoverTerminals(), reconcileMs));
    void eng.discoverTerminals();
    if (cfg.claudeBin) {
      timers.push(setInterval(() => void eng.reconcile(), reconcileMs));
      void eng.reconcile();
    }
    if (raw.codexHome !== false) {
      const codexHome = typeof raw.codexHome === 'string' && raw.codexHome ? raw.codexHome : process.env.CODEX_HOME || join(homedir(), '.codex');
      const pollCodex = () => {
        try {
          eng.setCodexUsage(readCodexUsage(codexHome, Date.now()));
        } catch {
          /* best-effort */
        }
      };
      timers.push(setInterval(pollCodex, Math.max(5000, Number(raw.codexUsageMs) || 30_000)));
      pollCodex();
    }
    for (const t of timers) t.unref();
  },

  stop() {
    for (const t of timers) clearInterval(t);
    timers = [];
    engine?.stop(); // answers every held request ("no decision")
    engine = null;
    for (const w of [...waiters.values()]) dropWaiter(w);
  },

  actions: {
    approve: (args, who) => wrap(() => need().decide(args, who, 'allow')),
    deny: (args, who) => wrap(() => need().decide(args, who, 'deny')),
    focus: (args, _who, ctx) => wrap(() => need().focus(args, ctx?.signal)),
    interrupt: (args, _who, ctx) => wrap(() => need().interrupt(args, ctx?.signal)),
    send: (args, _who, ctx) => wrap(() => need().send(args, ctx?.signal)),
    away: (args) => wrap(() => need().setAway(args)),
  },
};

export default agents;
