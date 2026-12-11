// SPDX-License-Identifier: Apache-2.0

/**
 * Schema versions whose migration is additive: it only adds nullable or defaulted columns, tables or
 * indexes and backfills them, so a release that knows only the previous schema still works on the
 * result. Every other migration raises the minimum compatible schema to its own version.
 */
export const ADDITIVE: ReadonlySet<number> = new Set([14, 15]);

/** The lowest schema a release must know to use a database at `version`. */
export function minimumSchema(version: number): number {
  let minimum = version;
  while (minimum > 0 && ADDITIVE.has(minimum)) minimum--;
  return minimum;
}

/** Meta key holding the minimum compatible schema the newest migration recorded. */
export const MINIMUM_KEY = "schema.minimum";

/** Ordered migrations; index + 1 is the schema version. */
export const MIGRATIONS: readonly string[] = [
  `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE bindings (
  id TEXT PRIMARY KEY,
  harness TEXT NOT NULL,
  host_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  label TEXT,
  tier TEXT NOT NULL,
  status TEXT NOT NULL,
  busy INTEGER NOT NULL DEFAULT 0,
  connection_epoch INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  UNIQUE (harness, host_id, native_session_id)
);

CREATE TABLE collection_groups (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL,
  source_key TEXT NOT NULL,
  source_url TEXT NOT NULL,
  locator_json TEXT NOT NULL,
  account TEXT NOT NULL,
  state TEXT NOT NULL,
  terminal TEXT,
  cadence_s INTEGER NOT NULL,
  next_run_at INTEGER NOT NULL,
  lease_owner TEXT,
  lease_until INTEGER,
  failures INTEGER NOT NULL DEFAULT 0,
  health TEXT NOT NULL,
  last_error TEXT,
  cache_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE (source_type, source_key, account)
);

CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY,
  binding_id TEXT NOT NULL REFERENCES bindings(id),
  group_id TEXT NOT NULL REFERENCES collection_groups(id),
  changes_json TEXT NOT NULL,
  policy_json TEXT NOT NULL,
  origin TEXT NOT NULL,
  reason TEXT,
  baseline TEXT NOT NULL,
  state TEXT NOT NULL,
  generation INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  baselined_at INTEGER,
  expires_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX one_live_subscription
  ON subscriptions (binding_id, group_id) WHERE state <> 'removed';

CREATE TABLE tombstones (
  binding_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  removed_by TEXT NOT NULL,
  removed_at INTEGER NOT NULL,
  PRIMARY KEY (binding_id, group_id)
);

CREATE TABLE checkpoints (
  group_id TEXT NOT NULL REFERENCES collection_groups(id),
  unit TEXT NOT NULL,
  coverage TEXT NOT NULL,
  cursor TEXT,
  last_full_at INTEGER,
  complete_through INTEGER,
  gap_from INTEGER,
  last_error TEXT,
  next_due_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, unit)
);

CREATE TABLE items (
  group_id TEXT NOT NULL REFERENCES collection_groups(id),
  item_key TEXT NOT NULL,
  unit TEXT NOT NULL,
  revision INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  projection_json TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  missing_count INTEGER NOT NULL DEFAULT 0,
  removed INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, item_key)
);

CREATE TABLE observations (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES collection_groups(id),
  item_key TEXT NOT NULL,
  revision INTEGER NOT NULL,
  kind TEXT NOT NULL,
  category TEXT NOT NULL,
  version TEXT,
  actor TEXT,
  occurred_at INTEGER,
  observed_at INTEGER NOT NULL,
  summary_json TEXT NOT NULL,
  previous_json TEXT,
  UNIQUE (group_id, item_key, revision, kind)
);

CREATE TABLE expected_writes (
  id TEXT PRIMARY KEY,
  binding_id TEXT NOT NULL REFERENCES bindings(id),
  group_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  change TEXT NOT NULL,
  version TEXT,
  reported_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_by TEXT
);
CREATE INDEX expected_by_binding ON expected_writes (binding_id, group_id, item_key);

CREATE TABLE packets (
  id TEXT PRIMARY KEY,
  binding_id TEXT NOT NULL REFERENCES bindings(id),
  state TEXT NOT NULL,
  close_reason TEXT,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  urgency TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  connection_epoch INTEGER,
  receipt TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  admitted_at INTEGER,
  consumed_at INTEGER,
  closed_at INTEGER
);
CREATE UNIQUE INDEX one_open_packet
  ON packets (binding_id) WHERE state <> 'closed';

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id),
  generation INTEGER NOT NULL,
  observation_id TEXT NOT NULL REFERENCES observations(id),
  urgency TEXT NOT NULL,
  state TEXT NOT NULL,
  packet_id TEXT REFERENCES packets(id),
  defer_until INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (subscription_id, observation_id)
);
CREATE INDEX events_by_state ON events (state, subscription_id);
CREATE INDEX events_by_packet ON events (packet_id);

CREATE TABLE assessments (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  packet_id TEXT,
  outcome TEXT NOT NULL,
  defer_until INTEGER,
  actor TEXT NOT NULL,
  note TEXT,
  at INTEGER NOT NULL
);

CREATE TABLE audit (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  subscription_id TEXT,
  detail_json TEXT NOT NULL
);

CREATE TABLE budgets (
  provider TEXT NOT NULL,
  account TEXT NOT NULL,
  remaining INTEGER,
  rate_limit INTEGER,
  reset_at INTEGER,
  PRIMARY KEY (provider, account)
);
`,
  `
-- The source's current status, and a different status seen by the last complete read.
ALTER TABLE collection_groups ADD COLUMN status_json TEXT;
ALTER TABLE collection_groups ADD COLUMN status_candidate TEXT;
`,
  `
ALTER TABLE subscriptions ADD COLUMN active_until INTEGER;
`,
  `
ALTER TABLE subscriptions ADD COLUMN delivery TEXT NOT NULL DEFAULT 'chat' CHECK (delivery IN ('chat', 'structured'));
ALTER TABLE subscriptions ADD COLUMN evidence_fingerprint TEXT;
ALTER TABLE subscriptions ADD COLUMN evidence_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscriptions ADD COLUMN evidence_clock_json TEXT;
ALTER TABLE observations ADD COLUMN evidence_json TEXT;
ALTER TABLE packets ADD COLUMN delivery TEXT NOT NULL DEFAULT 'chat' CHECK (delivery IN ('chat', 'structured'));
ALTER TABLE packets ADD COLUMN structured_json TEXT;
DROP INDEX one_open_packet;
CREATE UNIQUE INDEX one_open_packet ON packets (binding_id, delivery) WHERE state <> 'closed';
`,
  `
-- Old assessments prove receipt; a failed handoff does not.
UPDATE events SET state = 'acknowledged', defer_until = NULL
 WHERE state IN ('deferred', 'escalated') OR (state = 'held' AND defer_until IS NOT NULL)
    OR (state IN ('queued', 'delivered', 'unacknowledged') AND packet_id IN (
      SELECT id FROM packets WHERE consumed_at IS NOT NULL OR close_reason = 'completed'
    ));
UPDATE packets SET state = 'closed', close_reason = 'delivered',
    closed_at = COALESCE(closed_at, consumed_at, admitted_at, created_at)
 WHERE state = 'consumed' OR close_reason = 'completed';
UPDATE events SET state = 'invalidated'
 WHERE state = 'unacknowledged' AND packet_id IN (
   SELECT id FROM packets WHERE close_reason = 'invalidated'
 );
`,
  `
-- Sources share provider limits per budget key; items keep the provider version for plugins
-- that resume after a restart, and checkpoints the projection format their items were read in.
ALTER TABLE collection_groups ADD COLUMN budget_key TEXT;
ALTER TABLE items ADD COLUMN version TEXT;
ALTER TABLE checkpoints ADD COLUMN projection_version INTEGER;
`,
  `
-- Structured watches record the packet version they were enrolled with; observations keep the
-- immutable item payload that kind-based packets deliver.
ALTER TABLE subscriptions ADD COLUMN structured_version INTEGER;
UPDATE subscriptions SET structured_version = 1 WHERE delivery = 'structured';
ALTER TABLE observations ADD COLUMN item_json TEXT;
`,
  `
-- Sign-in state of accounts that plugins read with.
CREATE TABLE plugin_accounts (
  plugin TEXT NOT NULL,
  account TEXT NOT NULL,
  state TEXT NOT NULL,
  message TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin, account)
);
`,
  `
CREATE INDEX observations_by_latest ON observations (group_id, category, observed_at DESC, occurred_at DESC, id DESC);
`,
  `
-- A shared checkpoint cannot establish that a read included a particular subscription.
ALTER TABLE subscriptions ADD COLUMN first_read_at INTEGER;
ALTER TABLE subscriptions ADD COLUMN first_read_status_json TEXT;
-- A terminal transition is visible only to the subscription it confirmed.
ALTER TABLE observations ADD COLUMN subscription_id TEXT REFERENCES subscriptions(id);
`,
  `
-- Why and when a watch stopped, when a session entered its current status, and when a group completed.
ALTER TABLE subscriptions ADD COLUMN end_reason TEXT;
ALTER TABLE subscriptions ADD COLUMN ended_at INTEGER;
-- A removal is audited; when an older watch expired or completed is unknown, so its retention starts now.
UPDATE subscriptions SET ended_at = COALESCE((SELECT max(at) FROM audit a WHERE a.subscription_id = subscriptions.id AND a.action = 'watch.remove'), created_at)
 WHERE state = 'removed';
UPDATE subscriptions SET ended_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE state IN ('expired', 'completed');
ALTER TABLE bindings ADD COLUMN status_since INTEGER;
UPDATE bindings SET status_since = last_seen_at;
ALTER TABLE collection_groups ADD COLUMN completed_at INTEGER;
UPDATE collection_groups SET completed_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE state = 'completed';
`,
  `
-- A GitHub 403 refuses one resource and no longer counts as a sign-in failure with a day of backoff:
-- collectors held by one are read again at once and classified anew.
UPDATE collection_groups SET health = 'stale', failures = 0, last_error = NULL, next_run_at = 0
 WHERE last_error = 'auth: GitHub denied access (403)' AND state <> 'completed';
`,
  `
-- A sign-in alert raised by a legacy GitHub 403 is not a sign-in problem; drop it with the collector error.
UPDATE meta SET value = (SELECT coalesce(json_group_object(key, json(value)), '{}') FROM json_each(meta.value)
                          WHERE coalesce(json_extract(value, '$.message'), '') NOT LIKE 'GitHub denied access (403)%')
 WHERE key = 'connection.alerts' AND json_valid(value);
`,
  `
-- The completion outcome the watcher last applied to a session: NULL until first seen, '' without an outcome.
ALTER TABLE bindings ADD COLUMN completion_outcome TEXT;
`,
  `
-- When the session's current turn started; a completion outcome recorded before it belongs to an earlier turn.
ALTER TABLE bindings ADD COLUMN turn_started_at INTEGER;
`,
];
