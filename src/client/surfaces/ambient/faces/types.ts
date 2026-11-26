/*
 * The clock-face contract. A face draws ONE clock inside the Ambient clock cell; the Ambient surface owns
 * everything else (measuring the cell, the per-second ticker aligned to host time, the optional shared rAF
 * loop, pausing while hidden, theme change -> remount, the accessible label, persistence of the choice).
 * Faces are plain object factories (ES5, no classes required). See docs/ARCHITECTURE.md "시계 모양".
 */
export interface ClockFaceBox {
  /** integer px of the clock cell's inner box */
  w: number;
  h: number;
}

/** Host-local time (the Mac's zone when known). */
export interface ClockTime {
  h: number; // 0..23
  m: number;
  s: number;
  ms: number; // 0..999 within the second
  epochMs: number;
}

export interface ClockFaceEnv {
  h: (spec: string, attrs?: any, children?: any) => HTMLElement;
  theme: 'light' | 'dark';
  reducedMotion: boolean;
}

export interface ClockFace {
  id: string; // 'flip', 'clockclock', ...
  title: string; // Korean, shown in Settings and the toast: '플립'
  description: string; // Korean, <= 24 characters, one dim line in Settings
  /** Build DOM inside `root` (already sized, absolutely positioned, overflow hidden). No layout reads later. */
  mount(root: HTMLElement, box: ClockFaceBox, t: ClockTime, env: ClockFaceEnv): void;
  /** Once per second, aligned to the host second. animate=false on the first call, after a sleep, when hidden -> shown. */
  tick(t: ClockTime, animate: boolean): void;
  /** The cell size changed (rotation / width bucket): re-layout from the new box. */
  resize(box: ClockFaceBox, t: ClockTime): void;
  /** Remove timers / listeners; the host empties `root` afterwards. */
  unmount(): void;
  /**
   * Optional: faces needing continuous motion declare it; the host then calls frame() from ONE shared rAF loop
   * (capped at 30 fps, paused while hidden). Prefer CSS transitions/animations and leave this undefined.
   */
  frame?(t: ClockTime): void;
}
