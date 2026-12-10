// SPDX-License-Identifier: Apache-2.0

const HOUR_MS = 3_600_000;

interface Window {
  start: number;
  used: number;
  reserved: number;
  deferredUntil: number;
}

/**
 * Provider-call accounting per budget key and hour. A read reserves its allowance before it is
 * sent, so concurrent reads cannot spend the same quota; the unused part is released when the
 * reply arrives, and a read that timed out or failed keeps its full reservation for the hour.
 */
export class CallBudgets {
  private readonly windows = new Map<string, Window>();

  private window(key: string, now: number): Window {
    let window = this.windows.get(key);
    if (!window || now - window.start >= HOUR_MS) {
      window = { start: now, used: 0, reserved: 0, deferredUntil: window?.deferredUntil ?? 0 };
      this.windows.set(key, window);
    }
    return window;
  }

  /** When reads with this key may start again after a rate limit; 0 if not deferred. */
  deferredUntil(key: string, now: number): number {
    const until = this.windows.get(key)?.deferredUntil ?? 0;
    return until > now ? until : 0;
  }

  /** Check whether a read could reserve any calls without changing accounting. */
  blockedUntil(key: string, limit: { callsPerHour: number } | undefined, now: number): number {
    const window = this.windows.get(key);
    if (!window) return 0;
    const reset = window.start + HOUR_MS;
    const exhaustedUntil = limit && now < reset && window.used + window.reserved >= limit.callsPerHour ? reset : 0;
    return Math.max(exhaustedUntil, this.deferredUntil(key, now));
  }

  defer(key: string, until: number, now: number): void {
    const window = this.window(key, now);
    window.deferredUntil = Math.max(window.deferredUntil, until);
  }

  /** Reserve up to `perRead` calls; 0 means the read must wait until `resetAt`. */
  reserve(key: string, limit: { callsPerHour: number; callsPerRead?: number }, now: number): { allowance: number; resetAt: number } {
    const window = this.window(key, now);
    const remaining = Math.max(0, limit.callsPerHour - window.used - window.reserved);
    const perRead = limit.callsPerRead ?? Math.max(1, Math.ceil(limit.callsPerHour / 20));
    const allowance = Math.min(remaining, perRead);
    window.reserved += allowance;
    return { allowance, resetAt: window.start + HOUR_MS };
  }

  /** Settle a reservation: `calls` were spent; without a count the whole allowance is kept. */
  settle(key: string, allowance: number, calls: number | undefined, now: number): void {
    const window = this.windows.get(key);
    if (!window || now - window.start >= HOUR_MS) return;
    window.reserved = Math.max(0, window.reserved - allowance);
    window.used += calls === undefined ? allowance : Math.min(allowance, Math.max(0, calls));
  }

  snapshot(now: number): Array<{ budgetKey: string; used: number; reserved: number; resetAt: number; deferredUntil: number | null }> {
    return [...this.windows].map(([budgetKey, window]) => ({
      budgetKey,
      used: window.used,
      reserved: window.reserved,
      resetAt: window.start + HOUR_MS,
      deferredUntil: window.deferredUntil > now ? window.deferredUntil : null,
    }));
  }
}
