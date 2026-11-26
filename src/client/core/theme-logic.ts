/*
 * Pure theme decisions (no DOM, no imports: the host test suite loads this).
 * ES5 style: also bundled for the tablet.
 *
 *   mode      what the user picked on the rail: auto | light | dark
 *   resolved  what is actually shown: light | dark
 *
 * `auto` follows the browser's prefers-color-scheme when it really exists
 * (iOS 12 does not have it), otherwise the Mac's wall clock: light 07:00-19:00.
 */
export type ThemeMode = 'auto' | 'light' | 'dark';
export type ThemeName = 'light' | 'dark';

export var DAY_START_MIN = 7 * 60;
export var DAY_END_MIN = 19 * 60;

/** Browser-chrome colour per theme; must equal color-bg in theme-*.json (test/theme.test.mjs checks). */
export var THEME_COLOR = { dark: '#0b0b0c', light: '#ffffff' };

export function isMode(x: any): boolean {
  return x === 'auto' || x === 'light' || x === 'dark';
}

/** auto -> light -> dark -> auto */
export function nextMode(m: ThemeMode): ThemeMode {
  return m === 'auto' ? 'light' : m === 'light' ? 'dark' : 'auto';
}

export function modeLabel(m: ThemeMode): { glyph: string; label: string } {
  if (m === 'light') return { glyph: '○', label: '밝게' };
  if (m === 'dark') return { glyph: '●', label: '어둡게' };
  return { glyph: '◐', label: '자동' };
}

/** Minutes since local midnight on the Mac (tzOffsetMin from the `system` slice) or, lacking it, on this device. */
export function minutesOfDay(ms: number, tzOffsetMin?: any): number {
  var useOffset = typeof tzOffsetMin === 'number' && isFinite(tzOffsetMin) && Math.abs(tzOffsetMin) <= 14 * 60;
  var d = new Date(useOffset ? ms + tzOffsetMin * 60000 : ms);
  return useOffset ? d.getUTCHours() * 60 + d.getUTCMinutes() : d.getHours() * 60 + d.getMinutes();
}

export function isDaytime(ms: number, tzOffsetMin?: any): boolean {
  var m = minutesOfDay(ms, tzOffsetMin);
  return m >= DAY_START_MIN && m < DAY_END_MIN;
}

/** prefers: 'dark' | 'light' when the browser reports a real preference, null when it cannot tell. */
export function resolveTheme(mode: ThemeMode, prefers: ThemeName | null, daytime: boolean): ThemeName {
  if (mode === 'light' || mode === 'dark') return mode;
  if (prefers) return prefers;
  return daytime ? 'light' : 'dark';
}
