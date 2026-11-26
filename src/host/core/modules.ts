/*
 * Module loader, ModuleContext and action dispatch (ARCHITECTURE §6).
 *
 * Modules start in config order. A module that throws in start(), in an
 * action, in a local route or in stop() is isolated: the error is logged,
 * surfaced in the `core` slice / ack, and the server keeps running.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SLICE_CORE, SLICE_DIRECTOR, type AckMsg, type ActMsg, type CoreState } from '../../shared/protocol.js';
import type { Director } from './director.js';
import type { LocalRoutes } from './local.js';
import { logSafe } from './log.js';
import type { StateStore } from './store.js';
import type { TabletRoutes } from './tablet.js';
import type { DeviceInfo, HostModule, Logger, ModuleContext, Platform } from './types.js';

export const MODULE_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const RESERVED_IDS = new Set([SLICE_CORE, SLICE_DIRECTOR, 'api', 'assets', 'local', 'pair', 'ws']);
const ACTION_TIMEOUT_MS = 30_000;

type ModuleStatus = 'starting' | 'running' | 'failed' | 'stopped';

interface Loaded {
  id: string;
  mod: HostModule | null;
  status: ModuleStatus;
  error?: string;
}

export interface ModuleHostDeps {
  store: StateStore;
  director: Director;
  routes: LocalRoutes;
  /** Tablet-zone module routes (/api/m/<id>/*). Optional so embedders and old tests need not pass it. */
  tabletRoutes?: TabletRoutes;
  platform: Platform;
  dataRoot: string;
  log: Logger & { child(scope: string): Logger };
  clients: () => DeviceInfo[];
  /** Directory holding `<id>/index.js` for id-based loading. */
  modulesDir: string;
  /** Give up on an action after this long (default 30 s). Tests shorten it. */
  actionTimeoutMs?: number;
}

export class ModuleHost {
  private loaded = new Map<string, Loaded>();
  private order: string[] = [];

  constructor(private deps: ModuleHostDeps) {
    this.publishStatus();
  }

  /** Load and start modules in order. Entries are ids (from config) or module objects (tests, embedding). */
  async startAll(entries: Array<{ id: string; config: unknown } | { module: HostModule; config: unknown }>): Promise<void> {
    for (const e of entries) {
      if ('module' in e) await this.start(e.module, e.config);
      else await this.startById(e.id, e.config);
    }
  }

  async startById(id: string, config: unknown): Promise<void> {
    if (!MODULE_ID_RE.test(id) || RESERVED_IDS.has(id)) {
      this.fail(id, new Error(`잘못된 모듈 이름입니다: ${id}`));
      return;
    }
    let mod: HostModule;
    try {
      const url = pathToFileURL(join(this.deps.modulesDir, id, 'index.js')).href;
      const ns = (await import(url)) as { default?: HostModule };
      if (!ns.default || typeof ns.default.start !== 'function') throw new Error('기본 내보내기가 HostModule이 아닙니다.');
      mod = ns.default;
      if (mod.id !== id) throw new Error(`모듈 id(${mod.id})가 폴더 이름(${id})과 다릅니다.`);
    } catch (err) {
      this.fail(id, err);
      return;
    }
    await this.start(mod, config);
  }

  async start(mod: HostModule, config: unknown): Promise<void> {
    const id = mod?.id;
    if (typeof id !== 'string' || !MODULE_ID_RE.test(id) || RESERVED_IDS.has(id)) {
      this.fail(String(id), new Error(`잘못된 모듈 이름입니다: ${String(id)}`));
      return;
    }
    if (this.loaded.has(id) && this.loaded.get(id)!.status !== 'failed') {
      this.deps.log.warn(`모듈이 이미 실행 중입니다: ${id}`);
      return;
    }
    const entry: Loaded = { id, mod, status: 'starting' };
    this.loaded.set(id, entry);
    if (!this.order.includes(id)) this.order.push(id);
    this.publishStatus();
    try {
      const ctx = this.makeContext(entry, config);
      await mod.start(ctx);
      if (entry.status === 'starting') entry.status = 'running';
      this.deps.log.debug(`모듈 시작: ${id}`);
    } catch (err) {
      this.fail(id, err);
      try {
        await mod.stop?.();
      } catch {
        /* already failed */
      }
      return;
    }
    this.publishStatus();
  }

  async stopAll(): Promise<void> {
    for (const id of [...this.order].reverse()) {
      const e = this.loaded.get(id);
      if (!e || e.status !== 'running' || !e.mod) continue;
      e.status = 'stopped';
      try {
        await withTimeout(Promise.resolve(e.mod.stop?.()), 5000, `${id}.stop`);
      } catch (err) {
        this.deps.log.error(`모듈 정지 중 오류: ${id}`, err);
      }
      this.deps.routes.drop(id);
      this.deps.tabletRoutes?.drop(id);
      this.deps.director.clearModule(id);
    }
  }

  /** Execute an `act` message and build its ack. Never rejects. */
  async dispatch(msg: ActMsg, who: DeviceInfo): Promise<AckMsg> {
    const id = msg.id;
    // The timeout only rejects the promise; the signal tells the action itself to stop, so work that is
    // still running (a slow osascript, say) cannot finish — and type something — long after the tablet saw "timeout".
    const abort = new AbortController();
    try {
      const result = await withTimeout(this.invoke(msg, who, abort.signal), this.deps.actionTimeoutMs ?? ACTION_TIMEOUT_MS, `${msg.module}.${msg.name}`, () => abort.abort());
      return result === undefined ? { t: 'ack', id, ok: true } : { t: 'ack', id, ok: true, result: toJsonSafe(result) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!(err instanceof ActionRejected)) this.deps.log.warn(`액션 실패 ${logSafe(msg.module, 64)}.${logSafe(msg.name, 64)}: ${logSafe(message, 500)}`);
      return { t: 'ack', id, ok: false, error: message };
    }
  }

  status(): CoreState {
    return {
      modules: this.order.map((id) => {
        const e = this.loaded.get(id)!;
        const s: CoreState['modules'][number] = { id, ok: e.status === 'running' || e.status === 'starting' };
        if (e.error) s.error = e.error;
        return s;
      }),
    };
  }

  private async invoke(msg: ActMsg, who: DeviceInfo, signal: AbortSignal): Promise<unknown> {
    if (typeof msg.module !== 'string' || typeof msg.name !== 'string') throw new ActionRejected('잘못된 액션입니다.');
    if (msg.module === SLICE_DIRECTOR) {
      if (msg.name !== 'pin') throw new ActionRejected(`알 수 없는 액션입니다: director.${msg.name}`);
      const args = (msg.args ?? {}) as { surface?: unknown };
      const surface = args && typeof args === 'object' ? args.surface : undefined;
      if (surface !== null && typeof surface !== 'string') throw new ActionRejected('surface 값이 필요합니다 (문자열 또는 null).');
      return this.deps.director.pin(surface);
    }
    const e = this.loaded.get(msg.module);
    if (!e || !e.mod) throw new ActionRejected(`알 수 없는 모듈입니다: ${msg.module}`);
    if (e.status !== 'running') throw new ActionRejected(`모듈이 실행 중이 아닙니다: ${msg.module}`);
    const actions = e.mod.actions;
    const fn = actions && Object.prototype.hasOwnProperty.call(actions, msg.name) ? actions[msg.name] : undefined;
    if (typeof fn !== 'function') throw new ActionRejected(`알 수 없는 액션입니다: ${msg.module}.${msg.name}`);
    return await fn.call(e.mod, msg.args, who, { signal });
  }

  private makeContext(entry: Loaded, config: unknown): ModuleContext {
    const { store, director, routes, platform, dataRoot, log } = this.deps;
    const id = entry.id;
    const alive = () => entry.status === 'starting' || entry.status === 'running';
    const dataDir = join(dataRoot, id);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const router = routes.routerFor(id);
    const tabletRouter = this.deps.tabletRoutes?.routerFor(id) ?? null;
    return {
      setState: (value) => {
        if (alive()) store.set(id, value);
      },
      setSlice: (name, value) => {
        if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) throw new TypeError(`잘못된 보조 슬라이스 이름입니다: ${name}`);
        if (alive()) store.set(`${id}.${name}`, value);
      },
      getState: () => {
        const v = store.get(id);
        return v === undefined ? undefined : structuredClone(v);
      },
      hint: (h) => {
        if (alive()) director.hint(id, h);
      },
      attention: (key, a) => {
        if (alive()) director.raise(id, key, a);
      },
      local: {
        http: (method, pattern, handler) => router.http(method, pattern, handler),
        ws: (pattern, handler, opts) => router.ws(pattern, handler, opts),
      },
      tablet: {
        http: (method, pattern, handler) => {
          if (!tabletRouter) throw new Error('Resurrection에는 태블릿 모듈 경로가 없습니다.');
          tabletRouter.http(method, pattern, handler);
        },
      },
      platform,
      config: config ?? {},
      dataDir,
      log: log.child(id),
      clients: () => this.deps.clients(),
    };
  }

  private fail(id: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    this.deps.log.error(`모듈 실패: ${id}: ${message}`);
    const prev = this.loaded.get(id);
    // Mutate in place: the module's context closes over this object, and a
    // failed module's late setState/hint calls must become no-ops.
    if (prev) {
      prev.status = 'failed';
      prev.error = message;
    } else {
      this.loaded.set(id, { id, mod: null, status: 'failed', error: message });
    }
    if (!this.order.includes(id)) this.order.push(id);
    this.deps.routes.drop(id);
    this.deps.tabletRoutes?.drop(id);
    this.deps.director.clearModule(id);
    // A dead module's last state must not linger on the tablets: clear `<id>` and `<id>.*`.
    for (const k of this.deps.store.keys()) if (k === id || k.startsWith(id + '.')) this.deps.store.delete(k);
    this.publishStatus();
  }

  private publishStatus(): void {
    this.deps.store.set(SLICE_CORE, this.status());
  }
}

/** An expected, user-facing action refusal (not logged as a failure). */
export class ActionRejected extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number, what: string, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => {
      onTimeout?.();
      reject(new Error(`시간 초과: ${what}`));
    }, ms);
    t.unref();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

function toJsonSafe(v: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(v));
  } catch {
    return null;
  }
}
