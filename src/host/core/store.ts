/*
 * Slice store with a global revision counter.
 *
 * Every effective change bumps `rev` and records it as that slice's revision.
 * Setting a value that serialises identically is a no-op (no rev bump, no event),
 * so modules may call setState on every poll tick without spamming clients.
 */
import type { SliceMap } from '../../shared/protocol.js';

export type StoreListener = (slice: string, value: unknown, rev: number) => void;

interface Entry {
  value: unknown;
  json: string;
  rev: number;
}

export class StateStore {
  private entries = new Map<string, Entry>();
  private listeners = new Set<StoreListener>();
  private _rev = 0;

  get rev(): number {
    return this._rev;
  }

  /** Replace a slice. Returns true when the value changed. Throws on non-JSON values. */
  set(slice: string, value: unknown): boolean {
    if (typeof slice !== 'string' || !slice) throw new TypeError('slice name must be a non-empty string');
    let json: string | undefined;
    try {
      json = JSON.stringify(value === undefined ? null : value);
    } catch (err) {
      throw new TypeError(`slice "${slice}" value is not JSON-serialisable: ${(err as Error).message}`);
    }
    const prev = this.entries.get(slice);
    if (prev && prev.json === json) return false;
    const rev = ++this._rev;
    // Store a detached copy so later mutation by the caller cannot leak in.
    const stored = JSON.parse(json!);
    this.entries.set(slice, { value: stored, json: json!, rev });
    for (const l of this.listeners) l(slice, stored, rev);
    return true;
  }

  /** Remove a slice (used when a module fails). Broadcast as value null. */
  delete(slice: string): void {
    if (!this.entries.has(slice)) return;
    this.set(slice, null);
  }

  get(slice: string): unknown {
    return this.entries.get(slice)?.value;
  }

  /** Revision at which `slice` last changed (0 if never set). */
  sliceRev(slice: string): number {
    return this.entries.get(slice)?.rev ?? 0;
  }

  /** Names of every slice ever set (including ones deleted to null). */
  keys(): string[] {
    return [...this.entries.keys()];
  }

  has(slice: string): boolean {
    return this.entries.has(slice);
  }

  snapshot(): { rev: number; slices: SliceMap } {
    const slices: SliceMap = {};
    for (const [k, e] of this.entries) slices[k] = e.value;
    return { rev: this._rev, slices };
  }

  subscribe(fn: StoreListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}
