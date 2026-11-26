import { runAppleScript } from './applescript.js';
import { exec } from './exec.js';
import { createMacTerminals, type MacTerminalOptions } from './terminals-macos.js';
import type { Platform } from './types.js';

const LSAPPINFO = '/usr/bin/lsappinfo';

/** Parse `lsappinfo info -only bundleid -only name <asn>` output. */
export function parseLsappinfo(out: string): { bundleId: string; name: string } | null {
  const bundle = /"CFBundleIdentifier"="([^"]*)"/.exec(out);
  const name = /"LSDisplayName"="([^"]*)"/.exec(out);
  if (!bundle && !name) return null;
  return { bundleId: bundle ? bundle[1]! : '', name: name ? name[1]! : '' };
}

/**
 * macOS implementation. `frontmostApp` uses lsappinfo, which needs no
 * Automation permission (System Events would trigger a consent prompt).
 */
export function createMacPlatform(opts: { terminals?: MacTerminalOptions } = {}): Platform {
  return {
    name: 'darwin',
    exec,
    runAppleScript: (source, timeoutMs, args, signal) => runAppleScript(source, timeoutMs, args, 'AppleScript', signal),
    async frontmostApp() {
      const front = await exec(LSAPPINFO, ['front'], { timeoutMs: 3000 });
      const asn = front.stdout.trim();
      if (front.code !== 0 || !asn || !/^ASN:/.test(asn)) return null;
      const info = await exec(LSAPPINFO, ['info', '-only', 'bundleid', '-only', 'name', asn], { timeoutMs: 3000 });
      if (info.code !== 0) return null;
      return parseLsappinfo(info.stdout);
    },
    terminals: createMacTerminals(opts.terminals),
  };
}
