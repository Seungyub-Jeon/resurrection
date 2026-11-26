/*
 * Leading + trailing throttle with an injectable clock (the contract wants the
 * fast transport slice at no more than 4 updates per second, ARCHITECTURE §4).
 *
 * poke() runs `fn` right away if the last run was at least `minMs` ago;
 * otherwise exactly one run is scheduled for the end of the interval, so the
 * final value always goes out.
 */
export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

export class Throttle {
  private last = -Infinity;
  private timer: unknown = null;
  runs = 0;

  constructor(
    private minMs: number,
    private fn: () => void,
    private clock: Clock = realClock,
  ) {}

  poke(): void {
    if (this.timer !== null) return; // a trailing run is already queued
    const wait = this.last + this.minMs - this.clock.now();
    if (wait <= 0) this.run();
    else this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.run();
    }, wait);
  }

  /** Run now (drops a queued trailing run). */
  flush(): void {
    this.cancel();
    this.run();
  }

  cancel(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  private run(): void {
    this.last = this.clock.now();
    this.runs++;
    this.fn();
  }
}
