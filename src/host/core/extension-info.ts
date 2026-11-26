/*
 * The Chrome extension shipped in this repository (extension/): where its folder
 * is and which version its manifest declares. The server reads the version once
 * at start ("wantVersion") so it can tell an extension that still runs an older
 * build (loaded before a `git pull`) to reload itself.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
/** dist/src/host/core → <project>/extension (the folder to load in chrome://extensions). */
export const EXTENSION_DIR = join(here, '..', '..', '..', '..', 'extension');

const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,19}$/;

/** A version string as shown to people: short and plain, or '' when it is not one. */
export function cleanVersion(v: unknown): string {
  return typeof v === 'string' && VERSION_RE.test(v) ? v : '';
}

/** `version` from `<dir>/manifest.json`, or '' when it cannot be read. */
export function readManifestVersion(dir: string = EXTENSION_DIR): string {
  try {
    const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { version?: unknown };
    return cleanVersion(m.version);
  } catch {
    return '';
  }
}

let cached: string | null = null;

/** The repository extension's version, read once per process ('' when unreadable). */
export function extensionWantVersion(): string {
  if (cached === null) cached = readManifestVersion();
  return cached;
}
