/*
 * Surface registry (ARCHITECTURE §8).
 *
 *   registerSurface({
 *     id: 'ambient', title: '대기', slices: ['system', 'director'],
 *     mount: function (root, api) { … },          // build DOM once
 *     update: function (slices, changed) { … },   // patch only what changed
 *     unmount: function () { … }                  // clear timers / listeners
 *   });
 *
 * Only the visible surface is mounted. update() runs right after mount() with
 * every subscribed slice listed in `changed`, then on each change.
 */
import type { Dom } from './dom';
import type { Input } from './input';
import type { Store } from './store';

export type ActCallback = (err: Error | null, result?: any) => void;

export interface SurfaceApi {
  /** Invoke a host module action; cb(err, result) once the server acks (or on timeout/offline). */
  act(module: string, name: string, args: any, cb?: ActCallback): void;
  store: Store;
  dom: Dom;
  /** Tap / long-press helpers bound to Touch Events with mouse fallback. */
  input: Input;
  /** Per-surface persistent UI state (localStorage, survives the periodic reload). */
  ui: { get(key: string): any; set(key: string, value: any): void };
  /** Server time estimate in epoch ms (local clock corrected by the server's offset). */
  serverNow(): number;
  /** Connection status as shown on the rail. */
  connection(): { state: 'connecting' | 'online' | 'offline'; stale: boolean; mode: 'ws' | 'poll' };
  /** Shell services for core surfaces (Settings) and for overlays that must hold the screen (clock-face picker). */
  core: CoreApi;
}

export interface CoreApi {
  theme(): { mode: 'auto' | 'light' | 'dark'; resolved: 'light' | 'dark' };
  setTheme(mode: 'auto' | 'light' | 'dark'): void;
  /** The surface the director has pinned for every tablet (null = automatic switching). */
  pinned(): string | null;
  /** The surface that was shown before Settings was opened. */
  previous(): string | null;
  setPin(surface: string | null, cb?: (err: Error | null) => void): void;
  reconnect(): void;
  reload(): void;
  /**
   * Take a named hold: while any hold is active the director cannot switch this tablet to another surface (the
   * surface shown when the first hold was taken stays). A hold NEVER touches the user's manual selection or pin;
   * release(token) just ends it (idempotent), and the user's state is exactly what it was.
   */
  hold(token: string): void;
  release(token: string): void;
  /** Show a one-line notice in the shell for a few seconds; works on any surface (use for results that outlive a surface). */
  notify(msg: string, kind?: 'error'): void;
  /** Treat the surface on screen as the user's own choice (e.g. they just confirmed something on it): it stays after holds end. */
  stay(): void;
  /** While true the burn-in frame shift pauses. */
  pauseBurnIn(on: boolean): void;
  build(): string;
}

export interface SurfaceDef {
  id: string;
  title: string;
  /** Short Korean label (defaults to title). */
  short?: string;
  /** Latin, tracked masthead label, e.g. 'AGENTS'. */
  label?: string;
  /** The home surface: not a nav cell; the RZ wordmark cell opens it instead. At most one. */
  home?: boolean;
  /** A core surface (Settings): not a nav cell, never chosen by the director, and the director cannot pull the user out of it. */
  system?: boolean;
  slices: string[];
  mount(root: HTMLElement, api: SurfaceApi): void;
  update?(slices: { [name: string]: any }, changed: string[]): void;
  unmount?(): void;
  /** Error recovery: drop transient state (overlays, timers, holds) WITHOUT a remount. Must be safe from any state. */
  reset?(): void;
}

var registry: SurfaceDef[] = [];

export function registerSurface(def: SurfaceDef): void {
  if (!def || typeof def.id !== 'string' || typeof def.mount !== 'function') throw new Error('invalid surface');
  for (var i = 0; i < registry.length; i++) {
    if (registry[i].id === def.id) {
      registry[i] = def;
      return;
    }
  }
  registry.push(def);
}

export function getSurface(id: string): SurfaceDef | null {
  for (var i = 0; i < registry.length; i++) if (registry[i].id === id) return registry[i];
  return null;
}

export function listSurfaces(): SurfaceDef[] {
  return registry.slice();
}
