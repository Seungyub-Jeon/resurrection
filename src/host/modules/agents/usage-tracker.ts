/*
 * Usage gauges held by the engine: the status-line feed (Claude), the Codex rollout
 * poll, and values restored from disk after a restart. Publishes through `setUsage`.
 */
import { parseStatusLine, usageReasons, type AgentUsage, type UsageState } from './usage.js';

const SAVED_MAX_AGE_MS = 7 * 86_400_000;

export class UsageTracker {
  private usage: UsageState = { claude: null, codex: null, agy: null, reasons: usageReasons({ claude: null, codex: null, agy: null }) };

  constructor(
    private now: () => number,
    private setUsage: (v: UsageState) => void,
  ) {}

  /** Publish the current value (used once at start so the slice exists). */
  publish(): void {
    this.setUsage(this.usage);
  }

  /** Fold one status-line payload into the Claude gauge; returns the session id and context percent it carried. */
  ingestStatusLine(payload: unknown): { sessionId: string | null; contextPct: number | null } {
    const d = parseStatusLine(payload);
    const prev = this.usage.claude;
    const next: AgentUsage = {
      updatedAt: this.now(),
      contextPct: d.contextPct ?? prev?.contextPct ?? null,
      costUsd: d.costUsd ?? prev?.costUsd ?? null,
      limits: d.limits.length ? d.limits : (prev?.limits ?? []),
      source: 'statusline',
    };
    this.replace({ ...this.usage, claude: next });
    return { sessionId: d.sessionId, contextPct: d.contextPct };
  }

  /**
   * Seed gauges from the last values saved before a restart, so the panel is not empty until the next
   * status-line refresh. Windows whose reset time has passed are dropped; live data replaces this at once.
   */
  restore(saved: unknown): void {
    if (!saved || typeof saved !== 'object') return;
    const now = this.now();
    const pick = (v: unknown): AgentUsage | null => {
      if (!v || typeof v !== 'object') return null;
      const o = v as Partial<AgentUsage>;
      if (typeof o.updatedAt !== 'number' || now - o.updatedAt > SAVED_MAX_AGE_MS || !Array.isArray(o.limits)) return null;
      const limits = o.limits.filter(
        (l) => l && typeof l.key === 'string' && typeof l.label === 'string' && typeof l.pct === 'number' && (l.resetsAt === null || (typeof l.resetsAt === 'number' && l.resetsAt > now)),
      );
      if (!limits.length) return null;
      return { updatedAt: o.updatedAt, contextPct: null, costUsd: null, limits, source: 'saved' };
    };
    const s = saved as { claude?: unknown; codex?: unknown };
    this.replace({ ...this.usage, claude: this.usage.claude ?? pick(s.claude), codex: this.usage.codex ?? pick(s.codex) });
  }

  setCodex(u: AgentUsage | null): void {
    // A poll that finds nothing (no recent rollout) must not erase a value we already have.
    if (!u && this.usage.codex) return;
    this.replace({ ...this.usage, codex: u });
  }

  private replace(next: UsageState): void {
    this.usage = next;
    this.usage.reasons = usageReasons(this.usage);
    this.setUsage(this.usage);
  }
}
