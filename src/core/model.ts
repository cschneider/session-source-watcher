// SPDX-License-Identifier: Apache-2.0

/**
 * How soon a change reaches the session. immediate: right away, with everything pending.
 * batched and low: within 30 seconds by default, or earlier with a more urgent change.
 * passive: never on its own; the source's status summarizes it.
 */
export type Urgency = "immediate" | "batched" | "low" | "passive";
export type Tier = "message" | "next-turn" | "pull";
export type Origin = "user" | "agent";

export type SubscriptionState = "active" | "paused" | "suspended" | "completed" | "expired" | "removed";

export type EventState =
  | "pending"
  | "suppressed"
  | "superseded"
  | "queued"
  | "delivered"
  | "deferred"
  | "acknowledged"
  | "escalated"
  | "unacknowledged"
  /** Unsent change of a removed watch, kept while the removal can be undone. */
  | "held"
  | "invalidated";

export type PacketState = "sending" | "retry" | "unconfirmed" | "admitted" | "consumed" | "closed";
export type CloseReason = "assessed" | "completed" | "invalidated" | "undeliverable" | "unconfirmed";

export type Outcome = "handled" | "dismissed" | "deferred" | "escalated";

export type ObservationKind = "created" | "updated" | "removed" | "transition" | "existing";

export interface SubscriptionPolicy {
  cadenceS?: number;
  until?: string[];
  urgency?: Record<string, Urgency>;
  postMergeCI?: boolean;
}

export const POST_MERGE_CI_LABELS = {
  waiting: "Waiting for CI",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  unreported: "No post-merge CI reported",
  unavailable: "Post-merge CI could not be verified",
  skipped: "Skipped or neutral",
} as const;

export type PostMergeCIState = keyof typeof POST_MERGE_CI_LABELS;
export const POST_MERGE_CI_ITEM = "post-merge-ci";

/** Terminal event states: the event needs nothing more from the session. */
export const CLOSED_EVENT_STATES: readonly EventState[] = [
  "acknowledged",
  "suppressed",
  "superseded",
  "invalidated",
];
