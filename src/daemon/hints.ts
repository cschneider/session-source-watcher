// SPDX-License-Identifier: Apache-2.0
import type { Clock } from "../core/clock.js";
import type { HintGroup } from "../core/source.js";
import type { Store } from "../store/store.js";
import type { App } from "./app.js";
import type { Logger } from "./log.js";

const RETRY_AFTER_ERROR_MS = 5 * 60_000;
const HINT_TIMEOUT_MS = 15_000;

/**
 * Asks sources that offer hints which watched sources changed, and brings their next read
 * forward. Stateless across restarts: a hint is compared with each source's last complete read.
 */
export class Hints {
  private readonly nextAt = new Map<string, number>();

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
      const rows = this.store.all<{ source_key: string; locator_json: string; account: string; read_at: number | null }>(
        `SELECT g.source_key, g.locator_json, g.account,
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
        lastReadAt: row.read_at ?? 0,
      }));
      try {
        const result = await adapter.hints(groups, AbortSignal.timeout(HINT_TIMEOUT_MS), now);
        this.nextAt.set(adapter.type, Math.max(result.nextAt, now + 10_000));
        for (const key of result.due) {
          poked += this.store.run(
            // A group backing off after a failure or a rate limit keeps its retry time.
            "UPDATE collection_groups SET next_run_at = ? WHERE source_type = ? AND source_key = ? AND state = 'active' AND failures = 0 AND next_run_at > ?",
            now,
            adapter.type,
            key,
            now,
          );
        }
        if (result.due.length) this.log.info(`hints: ${adapter.type} read now: ${result.due.join(", ")}`);
      } catch (error) {
        this.nextAt.set(adapter.type, now + RETRY_AFTER_ERROR_MS);
        this.log.warn(`hints: ${adapter.type} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return poked;
  }
}
