// SPDX-License-Identifier: Apache-2.0
import type { Store } from "../store/store.js";
import { RESTORE_WINDOW_MS } from "./app.js";

const DAY = 24 * 3_600_000;

/** Delete old records in dependency order. */
export function runRetention(store: Store, now: number, finishedRetentionDays = 30): void {
  store.tx(() => {
    deleteFinished(store, now - finishedRetentionDays * DAY);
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

/**
 * Delete watches that ended (removed, expired, completed) before the cutoff, and completed
 * collection groups no watch refers to any more. A watch whose events are still in an open
 * packet or awaiting acknowledgment stays until delivery has finished. A group with a user
 * tombstone keeps its row (without items, checkpoints or observations), because the tombstone
 * names the group and stops agents from watching that source again.
 */
function deleteFinished(store: Store, cutoff: number): void {
  const done = "('acknowledged', 'suppressed', 'superseded', 'invalidated')";
  const subscriptions = store.all<{ id: string }>(
    `SELECT s.id FROM subscriptions s
     WHERE s.state IN ('removed', 'expired', 'completed') AND COALESCE(s.ended_at, s.created_at) < ?
       AND NOT EXISTS (SELECT 1 FROM events e LEFT JOIN packets p ON p.id = e.packet_id
         WHERE e.subscription_id = s.id AND (e.state NOT IN ${done} OR (p.id IS NOT NULL AND p.state <> 'closed')))`,
    cutoff,
  );
  for (const { id } of subscriptions) {
    store.run("DELETE FROM events WHERE subscription_id = ?", id);
    // Observations scoped to this watch; one another watch's event still points at stays, unscoped.
    store.run("DELETE FROM observations WHERE subscription_id = ? AND NOT EXISTS (SELECT 1 FROM events e WHERE e.observation_id = observations.id)", id);
    store.run("UPDATE observations SET subscription_id = NULL WHERE subscription_id = ?", id);
    store.run("DELETE FROM subscriptions WHERE id = ?", id);
  }
  // Agent tombstones enforce nothing once their undo window has passed; user tombstones stay.
  store.run("DELETE FROM tombstones WHERE removed_by <> 'user' AND removed_at < ?", cutoff);
  const groups = store.all<{ id: string; kept: number }>(
    `SELECT g.id, EXISTS (SELECT 1 FROM tombstones t WHERE t.group_id = g.id) AS kept FROM collection_groups g
     WHERE g.state = 'completed' AND COALESCE(g.completed_at, 0) < ?
       AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.group_id = g.id)`,
    cutoff,
  );
  for (const group of groups) {
    store.run("DELETE FROM events WHERE observation_id IN (SELECT id FROM observations WHERE group_id = ?)", group.id);
    store.run("DELETE FROM observations WHERE group_id = ?", group.id);
    store.run("DELETE FROM items WHERE group_id = ?", group.id);
    store.run("DELETE FROM checkpoints WHERE group_id = ?", group.id);
    store.run("DELETE FROM expected_writes WHERE group_id = ?", group.id);
    // A kept group's conditional-request cache and status belonged to the deleted items; a new
    // watch of it must read the source afresh rather than get "not modified".
    if (group.kept) store.run("UPDATE collection_groups SET cache_json = '{}', status_json = NULL, status_candidate = NULL WHERE id = ?", group.id);
    else store.run("DELETE FROM collection_groups WHERE id = ?", group.id);
  }
}
