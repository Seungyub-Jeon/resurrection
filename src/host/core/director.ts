/*
 * Director (ARCHITECTURE §7): picks the surface the tablet should show and
 * keeps the attention list. Publishes the `director` slice.
 *
 *   surface = pinned ?? highest-priority hint's surface ?? 'ambient'
 *   urgent  = no pin && some hint is up
 *
 * A hint means "the user is needed on this surface" (agents: a request waits
 * for an answer). Tablets move by themselves only while `urgent` (and come
 * back when it ends), so modules must not hint for anything less. Ties
 * between hints go to the most recently raised one. Attention is independent
 * of surface choice; it is sorted urgent-first, then oldest-first.
 */
import { existsSync, readFileSync } from 'node:fs';
import {
  DEFAULT_SURFACE,
  SLICE_DIRECTOR,
  type Attention,
  type DirectorAttention,
  type DirectorHint,
  type DirectorState,
  type SurfaceHint,
} from '../../shared/protocol.js';
import { writeJsonAtomic } from './config.js';
import type { StateStore } from './store.js';

export const SURFACE_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

export class Director {
  private hints = new Map<string, DirectorHint & { at: number }>();
  private attention = new Map<string, DirectorAttention>();
  private pinned: string | null = null;
  private seq = 0;

  constructor(
    private store: StateStore,
    private persistFile: string | null = null,
    private now: () => number = Date.now,
  ) {
    if (persistFile && existsSync(persistFile)) {
      try {
        const saved = JSON.parse(readFileSync(persistFile, 'utf8')) as { pinned?: unknown };
        if (typeof saved.pinned === 'string' && SURFACE_ID_RE.test(saved.pinned)) this.pinned = saved.pinned;
      } catch {
        /* ignore a corrupt file; pin is a convenience */
      }
    }
    this.publish();
  }

  /** Set or clear the hint of `module`. */
  hint(module: string, h: SurfaceHint | null): void {
    if (h === null || h === undefined) {
      if (this.hints.delete(module)) this.publish();
      return;
    }
    validateHint(h);
    this.hints.set(module, { module, surface: h.surface, priority: h.priority, reason: String(h.reason ?? ''), at: ++this.seq });
    this.publish();
  }

  /** Raise, update or clear an attention item. */
  raise(module: string, key: string, a: Attention | null): void {
    if (typeof key !== 'string' || !key) throw new TypeError('attention key must be a non-empty string');
    const id = `${module}\u0000${key}`;
    if (a === null || a === undefined) {
      if (this.attention.delete(id)) this.publish();
      return;
    }
    validateAttention(a);
    const prev = this.attention.get(id);
    const item: DirectorAttention = {
      key,
      module,
      title: a.title,
      surface: a.surface,
      level: a.level,
      since: prev ? prev.since : this.now(),
    };
    if (a.detail !== undefined) item.detail = String(a.detail);
    this.attention.set(id, item);
    this.publish();
  }

  /** Drop everything a module contributed (module stopped or failed). */
  clearModule(module: string): void {
    let changed = this.hints.delete(module);
    for (const [id, a] of this.attention) {
      if (a.module === module) {
        this.attention.delete(id);
        changed = true;
      }
    }
    if (changed) this.publish();
  }

  /** `director.pin {surface | null}`. */
  pin(surface: string | null): DirectorState {
    if (surface !== null && (typeof surface !== 'string' || !SURFACE_ID_RE.test(surface))) {
      throw new Error('잘못된 서피스 이름입니다.');
    }
    this.pinned = surface;
    if (this.persistFile) {
      try {
        writeJsonAtomic(this.persistFile, { pinned: surface });
      } catch {
        /* persisting the pin is best-effort */
      }
    }
    this.publish();
    return this.state();
  }

  state(): DirectorState {
    const hints = [...this.hints.values()].sort((a, b) => b.priority - a.priority || b.at - a.at);
    const attention = [...this.attention.values()].sort(
      (a, b) => (a.level === b.level ? 0 : a.level === 'urgent' ? -1 : 1) || a.since - b.since || (a.key < b.key ? -1 : 1),
    );
    const surface = this.pinned ?? (hints[0] ? hints[0].surface : DEFAULT_SURFACE);
    return {
      surface,
      pinned: this.pinned,
      urgent: this.pinned === null && hints.length > 0,
      hints: hints.map(({ at: _at, ...h }) => h),
      attention,
    };
  }

  private publish(): void {
    this.store.set(SLICE_DIRECTOR, this.state());
  }
}

function validateHint(h: SurfaceHint): void {
  if (!h || typeof h !== 'object') throw new TypeError('hint must be an object');
  if (typeof h.surface !== 'string' || !SURFACE_ID_RE.test(h.surface)) throw new TypeError('hint.surface must be a surface id');
  if (typeof h.priority !== 'number' || !Number.isFinite(h.priority)) throw new TypeError('hint.priority must be a finite number');
}

function validateAttention(a: Attention): void {
  if (!a || typeof a !== 'object') throw new TypeError('attention must be an object');
  if (typeof a.title !== 'string' || !a.title) throw new TypeError('attention.title must be a non-empty string');
  if (typeof a.surface !== 'string' || !SURFACE_ID_RE.test(a.surface)) throw new TypeError('attention.surface must be a surface id');
  if (a.level !== 'info' && a.level !== 'urgent') throw new TypeError("attention.level must be 'info' or 'urgent'");
}
