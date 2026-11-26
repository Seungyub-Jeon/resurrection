import { createMacPlatform } from './macos.js';
import { createUnsupportedPlatform } from './unsupported.js';
import type { Platform } from './types.js';

export * from './types.js';
export { exec } from './exec.js';
export { mapAppleScriptError } from './applescript.js';

/** Pick the implementation for the running OS. */
export function createPlatform(osName: string = process.platform): Platform {
  if (osName === 'darwin') return createMacPlatform();
  return createUnsupportedPlatform(osName);
}
