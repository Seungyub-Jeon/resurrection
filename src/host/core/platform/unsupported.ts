import { exec } from './exec.js';
import { PlatformError, type Platform } from './types.js';

function unsupported(what: string): Promise<never> {
  return Promise.reject(new PlatformError('unsupported', `이 운영체제(${process.platform})에서는 아직 지원하지 않는 기능입니다: ${what}`));
}

/** Non-macOS platforms: `exec` works everywhere, everything else is a typed "unsupported" error. */
export function createUnsupportedPlatform(name: string = process.platform): Platform {
  return {
    name,
    exec,
    frontmostApp: () => unsupported('frontmostApp'),
    terminals: {
      locate: () => unsupported('terminals.locate'),
      focus: () => unsupported('terminals.focus'),
      sendText: () => unsupported('terminals.sendText'),
      sendKey: () => unsupported('terminals.sendKey'),
    },
  };
}
