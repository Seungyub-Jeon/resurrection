/*
 * Built client assets (dist/client/app.js, app.css) held in memory, with a
 * build ID derived from their content. When the files change on disk the
 * build ID changes and tablets reload (via a fresh `hello`).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { INDEX_TEMPLATE_VERSION } from './pages.js';

export interface Asset {
  body: Buffer;
  gzip: Buffer;
  type: string;
}

export class Assets {
  build = 'missing';
  files = new Map<string, Asset>();
  /** Home-screen icons written by the client build (dist/client/icon-*.png). */
  icons = new Map<string, Buffer>();
  private watcher: FSWatcher | null = null;
  private debounce: NodeJS.Timeout | null = null;

  constructor(private dir: string) {
    this.reload();
  }

  /** Re-read assets; returns true when the build ID changed. */
  reload(): boolean {
    const next = new Map<string, Asset>();
    const hash = createHash('sha256').update('tpl:' + INDEX_TEMPLATE_VERSION);
    for (const [name, type] of [
      ['app.js', 'application/javascript; charset=utf-8'],
      ['app.css', 'text/css; charset=utf-8'],
    ] as const) {
      const p = join(this.dir, name);
      if (!existsSync(p)) continue;
      const body = readFileSync(p);
      hash.update(name).update(body);
      next.set(name, { body, gzip: gzipSync(body, { level: 9 }), type });
    }
    const icons = new Map<string, Buffer>();
    for (const name of ['icon-180.png', 'icon-192.png', 'icon-512.png']) {
      const p = join(this.dir, name);
      if (existsSync(p)) icons.set(name, readFileSync(p));
    }
    this.icons = icons;
    const build = next.size ? hash.digest('hex').slice(0, 12) : 'missing';
    const changed = build !== this.build;
    this.files = next;
    this.build = build;
    return changed;
  }

  /** Gzip bytes a first load transfers (app.js + app.css). */
  gzipBytes(): number {
    let n = 0;
    for (const a of this.files.values()) n += a.gzip.length;
    return n;
  }

  /** Watch the asset folder; `onChange` fires after the build ID changed. */
  watch(onChange: (build: string) => void): void {
    if (this.watcher || !existsSync(this.dir)) return;
    try {
      this.watcher = watch(this.dir, () => {
        if (this.debounce) clearTimeout(this.debounce);
        this.debounce = setTimeout(() => {
          this.debounce = null;
          try {
            if (this.reload()) onChange(this.build);
          } catch {
            /* half-written file; the next event will retry */
          }
        }, 300);
      });
      this.watcher.unref();
    } catch {
      this.watcher = null;
    }
  }

  close(): void {
    if (this.debounce) clearTimeout(this.debounce);
    this.watcher?.close();
    this.watcher = null;
  }
}
