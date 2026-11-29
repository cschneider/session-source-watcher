// SPDX-License-Identifier: Apache-2.0

/**
 * How soon a change reaches the session. immediate: right away, with everything pending.
 * batched: within 30 seconds by default. low: within half an hour by default, or earlier with a more urgent change.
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
}

/** Terminal event states: the event needs nothing more from the session. */
export const CLOSED_EVENT_STATES: readonly EventState[] = [
  "acknowledged",
  "suppressed",
  "superseded",
  "invalidated",
];
