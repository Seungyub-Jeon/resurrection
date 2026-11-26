/*
 * `system` — reference host module.
 *
 * Slices:
 *   system        {hostName, devices, frontmost, frontmostError, startedAt, tzOffsetMin}
 *   system.clock  {serverTime}   (aux slice, refreshed every 30 s; clients tick locally)
 *
 * Shows the pattern every module follows: default-export a HostModule whose
 * id equals its folder name, publish state with ctx.setState / ctx.setSlice,
 * tolerate platform failures, and clean up timers in stop().
 */
import { hostname } from 'node:os';
import { logSafe } from '../../core/log.js';
import type { HostModule, ModuleContext } from '../../core/types.js';

interface SystemConfig {
  /** Frontmost-app poll interval (default 2000 ms, minimum 500). */
  pollMs?: number;
}

export interface SystemState {
  hostName: string;
  devices: number;
  frontmost: { bundleId: string; name: string } | null;
  frontmostError: string | null;
  startedAt: number;
  tzOffsetMin: number;
}

let timers: NodeJS.Timeout[] = [];

function friendlyHostName(): string {
  return hostname().replace(/\.local$/, '');
}

const system: HostModule = {
  id: 'system',

  start(ctx: ModuleContext) {
    const cfg = (ctx.config ?? {}) as SystemConfig;
    const pollMs = Math.max(500, Number(cfg.pollMs) || 2000);
    const state: SystemState = {
      hostName: friendlyHostName(),
      devices: ctx.clients().length,
      frontmost: null,
      frontmostError: null,
      startedAt: Date.now(),
      tzOffsetMin: -new Date().getTimezoneOffset(),
    };
    ctx.setState(state);
    ctx.setSlice('clock', { serverTime: Date.now() });

    let busy = false;
    let failures = 0;
    const poll = async () => {
      if (busy) return; // never stack slow probes
      busy = true;
      try {
        state.frontmost = await ctx.platform.frontmostApp();
        state.frontmostError = null;
        failures = 0;
      } catch (err) {
        failures++;
        state.frontmost = null;
        state.frontmostError = err instanceof Error ? err.message : String(err);
        if (failures === 1) ctx.log.warn(`맨 앞 앱을 알 수 없습니다: ${logSafe(state.frontmostError, 300)}`);
      } finally {
        busy = false;
      }
      state.devices = ctx.clients().length;
      state.tzOffsetMin = -new Date().getTimezoneOffset();
      // The store ignores identical values, so this only broadcasts real changes.
      ctx.setState(state);
    };

    timers.push(setInterval(() => void poll(), pollMs));
    timers.push(setInterval(() => ctx.setSlice('clock', { serverTime: Date.now() }), 30_000));
    for (const t of timers) t.unref();
    void poll();
  },

  stop() {
    for (const t of timers) clearInterval(t);
    timers = [];
  },

  actions: {
    /** Returns the current server time; handy for checking the action path end to end. */
    ping() {
      return { serverTime: Date.now() };
    },
  },
};

export default system;
