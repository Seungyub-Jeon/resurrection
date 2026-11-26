/*
 * Burn-in mitigation (ARCHITECTURE §3): dark theme (CSS), a 1–2 px shift of
 * the whole frame every few minutes, and dimming after a period without input
 * (deeper at night). Urgent attention lifts the dimming. The first tap on a
 * dimmed screen only wakes it.
 */
import { cls } from './dom';
import { now } from './env';
import { onActivity, press } from './input';
import { shiftFrame } from './shell';

var SHIFT_EVERY = 3 * 60 * 1000;
var DIM_AFTER = 10 * 60 * 1000;
// Small closed loop of offsets so the average position stays centred.
var OFFSETS = [
  [0, 0],
  [1, 0],
  [2, 1],
  [1, 2],
  [0, 1],
  [-1, 2],
  [-2, 1],
  [-1, 0],
  [-2, -1],
  [-1, -2],
  [0, -1],
  [1, -2],
  [2, -1],
];

export interface BurnInDeps {
  frame: HTMLElement;
  dimmer: HTMLElement;
  /** True while something urgent needs the user. */
  urgent: () => boolean;
}

export class BurnIn {
  private deps: BurnInDeps;
  private step = 0;
  private lastActivity = now();
  private dimmed = false;
  private shiftPaused = false;

  constructor(deps: BurnInDeps) {
    this.deps = deps;
    var self = this;
    onActivity(function () {
      self.lastActivity = now();
    });
    // The dimmer sits above everything; when visible it swallows the waking tap.
    press(deps.dimmer, {
      onTap: function () {
        self.lastActivity = now();
        self.apply();
      },
    });
    setInterval(function () {
      if (self.shiftPaused) return;
      self.step = (self.step + 1) % OFFSETS.length;
      shiftFrame(deps.frame, OFFSETS[self.step][0], OFFSETS[self.step][1]);
    }, SHIFT_EVERY);
    setInterval(function () {
      self.apply();
    }, 5000);
  }

  /** Overlays that need a still frame (the clock-face picker) pause the shift. */
  pauseShift(on: boolean): void {
    this.shiftPaused = on;
  }

  apply(): void {
    var idle = now() - this.lastActivity > DIM_AFTER;
    var dim = idle && !this.deps.urgent();
    var hour = new Date().getHours();
    var night = hour >= 22 || hour < 7;
    if (dim !== this.dimmed) this.dimmed = dim;
    cls(this.deps.dimmer, 'is-on', dim);
    cls(this.deps.dimmer, 'is-night', dim && night);
  }
}
