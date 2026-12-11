// SPDX-License-Identifier: Apache-2.0
import type { Clock } from "../core/clock.js";
import type { HintGroup } from "../core/source.js";
import type { Store } from "../store/store.js";
import type { App } from "./app.js";
import type { Logger } from "./log.js";

const RETRY_AFTER_ERROR_MS = 5 * 60_000;
const HINT_TIMEOUT_MS = 15_000;
/** A source named by a pushed change is read early at most once per this interval. */
export const CHANGE_KEY_INTERVAL_MS = 30_000;
/** Pushed changes per source type and minute; more are dropped and found by regular polling. */
export const CHANGE_KEYS_PER_MINUTE = 120;

/**
 * Asks sources that offer hints which watched sources changed, and brings their next read
 * forward. Stateless across restarts: a hint is compared with each source's last complete read.
 */
export class Hints {
  private readonly nextAt = new Map<string, number>();
  private readonly changedAt = new Map<string, number>();
  private readonly window = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly app: App,
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly log: Logger,
  ) {}

  async tick(): Promise<number> {
    let poked = 0;
    for (const adapter of this.app.sources.all()) {
      if (!adapter.hints || this.app.sourceDisabled(adapter.type)) continue;
      const now = this.clock.now();
      if ((this.nextAt.get(adapter.type) ?? 0) > now) continue;
      const rows = this.store.all<{ source_key: string; locator_json: string; account: string; budget_key: string | null; read_at: number | null }>(
        `SELECT g.source_key, g.locator_json, g.account, g.budget_key,
           (SELECT c.complete_through FROM checkpoints c WHERE c.group_id = g.id AND c.unit = 'state') AS read_at
         FROM collection_groups g
         WHERE g.source_type = ? AND g.state = 'active'
           AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.group_id = g.id AND s.state = 'active')`,
        adapter.type,
      );
      if (!rows.length) {
        this.nextAt.set(adapter.type, now + 60_000);
        continue;
      }
      const groups: HintGroup[] = rows.map((row) => ({
        key: row.source_key,
        locator: JSON.parse(row.locator_json) as unknown,
        account: row.account,
        ...(row.budget_key ? { budgetKey: row.budget_key } : {}),
        lastReadAt: row.read_at ?? 0,
      }));
      try {
        const result = await adapter.hints(groups, AbortSignal.timeout(HINT_TIMEOUT_MS), now);
        this.nextAt.set(adapter.type, Math.max(result.nextAt, now + 10_000));
        for (const key of result.due) poked += this.poke(adapter.type, key, now);
        if (result.due.length) this.log.info(`hints: ${adapter.type} read now: ${result.due.join(", ")}`);
      } catch (error) {
        this.nextAt.set(adapter.type, now + RETRY_AFTER_ERROR_MS);
        this.log.warn(`hints: ${adapter.type} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return poked;
  }

  /** Bring an active, healthy group's next read forward to now. */
  private poke(type: string, key: string, now: number, account?: string): number {
    // A group backing off after a failure or a rate limit keeps its retry time.
    return this.store.run(
      `UPDATE collection_groups SET next_run_at = ? WHERE source_type = ? AND source_key = ? AND state = 'active' AND failures = 0 AND next_run_at > ?
         AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.group_id = collection_groups.id AND s.state = 'active')${account !== undefined ? " AND account = ?" : ""}`,
      now, type, key, now, ...(account !== undefined ? [account] : []),
    );
  }

  /**
   * A source pushed that some of its watched sources probably changed (plugin `sources.changed`).
   * Rate-limited per key and per type; dropped hints only cost latency, since polling continues.
   */
  changed(type: string, keys: readonly string[], account?: string): number {
    if (this.app.sourceDisabled(type)) return 0;
    const now = this.clock.now();
    let window = this.window.get(type);
    if (!window || now - window.start >= 60_000) {
      window = { start: now, count: 0 };
      this.window.set(type, window);
    }
    let poked = 0;
    const read: string[] = [];
    let dropped = 0;
    for (const key of new Set(keys)) {
      const id = `${type}\0${key}`;
      if (now - (this.changedAt.get(id) ?? -Infinity) < CHANGE_KEY_INTERVAL_MS) continue;
      if (window.count >= CHANGE_KEYS_PER_MINUTE) {
        dropped++;
        continue;
      }
      window.count++;
      this.changedAt.set(id, now);
      const count = this.poke(type, key, now, account);
      if (count) read.push(key);
      poked += count;
    }
    if (this.changedAt.size > 10_000) {
      for (const [id, at] of this.changedAt) if (now - at >= CHANGE_KEY_INTERVAL_MS) this.changedAt.delete(id);
    }
    if (read.length) this.log.info(`hints: ${type} changed, read now: ${read.join(", ")}`);
    if (dropped) this.log.warn(`hints: ${type} sent more than ${CHANGE_KEYS_PER_MINUTE} changes per minute; ${dropped} dropped`);
    return poked;
  }
}
