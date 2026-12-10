// SPDX-License-Identifier: Apache-2.0
import type { Store } from "../store/store.js";
import { RESTORE_WINDOW_MS } from "./app.js";

const DAY = 24 * 3_600_000;

/** Delete old records in dependency order. */
export function runRetention(store: Store, now: number): void {
  store.tx(() => {
    // 1. Closed packets whose events need nothing more, with those events.
    const packets = store.all<{ id: string }>(
      `SELECT p.id FROM packets p WHERE p.state = 'closed' AND p.closed_at < ?
         AND NOT EXISTS (SELECT 1 FROM events e WHERE e.packet_id = p.id AND e.state NOT IN ('acknowledged', 'suppressed', 'superseded', 'invalidated'))`,
      now - 7 * DAY,
    );
    for (const packet of packets) {
      store.run("DELETE FROM events WHERE packet_id = ?", packet.id);
      store.run("DELETE FROM packets WHERE id = ?", packet.id);
    }
    // Keep delivery gaps for 30 days without treating expiration as receipt.
    store.run(
      "UPDATE events SET state = 'invalidated' WHERE state = 'unacknowledged' AND created_at < ?",
      now - 30 * DAY,
    );
    // Passive events are informational and summarized by the source status; they expire after a day.
    store.run("UPDATE events SET state = 'invalidated' WHERE urgency = 'passive' AND state = 'pending' AND created_at < ?", now - DAY);
    // Events that never reached a packet and are closed.
    store.run(
      "DELETE FROM events WHERE packet_id IS NULL AND state IN ('suppressed', 'superseded', 'invalidated', 'acknowledged') AND created_at < ?",
      now - 7 * DAY,
    );
    // Keep the latest group update and each watch's latest scoped update after delivery expires.
    store.run(
      `DELETE FROM observations WHERE observed_at < ?
         AND NOT EXISTS (SELECT 1 FROM events e WHERE e.observation_id = observations.id)
         AND id IS NOT (SELECT latest.id FROM observations latest
           WHERE latest.group_id = observations.group_id AND latest.category = observations.category
             AND latest.subscription_id IS observations.subscription_id
             AND latest.kind IN ('created', 'updated', 'removed', 'transition')
             AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.group_id = latest.group_id AND s.state <> 'removed'
               AND (latest.subscription_id IS NULL OR latest.subscription_id = s.id))
           ORDER BY latest.observed_at DESC, latest.occurred_at DESC, latest.id DESC LIMIT 1)`,
      now - 7 * DAY,
    );
    // 3. Expected writes and audit entries.
    // Changes held for a removed watch are discarded once its removal can no longer be undone.
    store.run(
      `UPDATE events SET state = 'invalidated' WHERE state = 'held'
         AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.id = events.subscription_id AND s.state = 'removed'
           AND EXISTS (SELECT 1 FROM audit a WHERE a.subscription_id = s.id AND a.action = 'watch.remove' AND a.at >= ?))`,
      now - RESTORE_WINDOW_MS,
    );
    store.run("DELETE FROM expected_writes WHERE expires_at < ?", now);
    store.run("DELETE FROM audit WHERE at < ?", now - 30 * DAY);
  });
}
