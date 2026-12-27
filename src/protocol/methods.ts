// SPDX-License-Identifier: Apache-2.0
import type { IconPart, ReadResult, SourceStatus } from "../core/source.js";
import type { PostMergeCIState } from "../core/model.js";
import type { PullRequestEvidence } from "../core/evidence.js";
import type { KindSnapshot } from "../core/evidenceKinds.js";
import { z } from "zod";
import type { SupervisorInfo } from "../daemon/supervisor.js";

const id = z.string().min(1).max(200);
const urgency = z.enum(["immediate", "batched", "low", "passive"]);
const timestamp = z.union([z.number().int().nonnegative(), z.string().datetime({ offset: true })]);

export const helloParams = z.object({
  protocol: z.number().int(),
  role: z.enum(["adapter", "cli", "ui"]),
  client: z.string().min(1).max(100),
  proof: z.string().regex(/^[0-9a-f]{64}$/),
});

export const tier = z.enum(["message", "next-turn", "pull"]);
export type DeliveryMode = "chat" | "structured";

export const bindParams = z.object({
  harness: z.string().min(1).max(50),
  hostId: id,
  nativeSessionId: id,
  label: z.string().max(200).optional(),
  tier,
  capabilities: z.object({
    structuredPackets: z.union([z.literal(1), z.literal(2)]).optional(),
    /** Evidence kinds and versions a `structuredPackets: 2` receiver accepts, such as `{issue: [1]}`. */
    accepts: z.record(z.string().min(1).max(50), z.array(z.number().int().positive()).max(10)).optional(),
  }).optional(),
});

/** The structured capability of a binding: protocol version and, for version 2, the accepted kinds. */
export interface StructuredSupport {
  version: 1 | 2;
  accepts: Record<string, number[]>;
}

export const lifecycleParams = z.object({
  state: z.enum(["connected", "busy", "idle", "disconnected", "archived", "done", "resumed"]),
  /** When the adapter observed the transition, epoch ms; a `busy` sent after a reconnect keeps its turn's start. */
  at: z.number().int().positive().optional(),
});

export const sessionScope = z.object({
  /** User-authority clients name the session; adapters are bound to one. */
  session: id.optional(),
});

export const policyInput = z.object({
  cadenceS: z.number().int().positive().optional(),
  until: z.array(z.string().min(1).max(50)).max(10).optional(),
  urgency: z.record(z.string(), urgency).optional(),
  expiresAt: timestamp.optional(),
  postMergeCI: z.boolean().optional().describe("Follow post-merge CI on pull requests; defaults to true"),
});

export const sourceInput = z.union([
  z.string().min(1).max(2000),
  z.object({ type: z.string().max(100).optional(), url: z.string().min(1).max(2000) }),
]);

export const sourceReadParams = z.object({ source: sourceInput }).strict();
export const sourceObservationParams = z.object({ type: id, key: z.string().min(1).max(2000) }).strict();

export interface SourceEvidence {
  source: { type: string; key: string; url: string };
  /** Null means this read has no usable typed evidence. Never infer absence from null. */
  snapshot: PullRequestEvidence | KindSnapshot | null;
  error?: NonNullable<ReadResult["error"]>;
}

export const watchAddParams = sessionScope.extend({
  source: sourceInput,
  changes: z.array(z.string().min(1).max(50)).max(20).optional(),
  policy: policyInput.optional(),
  reason: z.string().max(200).optional(),
  baseline: z.enum(["current", "assess"]).optional(),
  delivery: z.enum(["chat", "structured"]).optional(),
});

export const pruneParams = sessionScope.extend({
  /** Only list candidates (default); `false` removes them. Agents act on their own agent-added watches only. */
  dryRun: z.boolean().optional(),
  /** Source key or URL, or watch ID. */
  source: z.string().min(1).max(2000).optional(),
  /** Minimum age such as 7d or 12h, measured from the session's archive or disconnect, or the watch's end. */
  olderThan: z.string().regex(/^\s*\d+\s*[smhdw]\s*$/).optional(),
  /** Remove only these previewed candidates (watch labels); a watch that became eligible since is left alone. */
  watches: z.array(z.string().min(1).max(100)).max(10_000).optional(),
});
export type PruneParams = z.infer<typeof pruneParams>;

export interface PruneCandidate {
  watch: string;
  session: string;
  source: string;
  state: string;
  endReason?: string;
  since: string;
}

/** Result of `watch.prune`: candidates by reason (`session-archived`, `session-gone`, `finished`). */
export interface PruneResult {
  dryRun: boolean;
  candidates: Record<string, PruneCandidate[]>;
  removed: number;
}

export const watchRef = sessionScope.extend({
  watch: id,
  expectedRevision: z.number().int().nonnegative().optional(),
});

export const watchUpdateParams = watchRef.extend({
  changes: z.array(z.string().min(1).max(50)).max(20).optional(),
  policy: policyInput.optional(),
  reason: z.string().max(200).optional(),
});

export const ackParams = z
  .object({
    /** The message the events arrived in; optional for deferred events, which belong to none until resent. */
    packet: id.optional(),
    events: z.array(id).max(200).optional(),
    chatOnly: z.boolean().optional(),
    outcome: z.enum(["handled", "dismissed", "deferred", "escalated"]),
    deferUntil: timestamp.optional(),
    note: z.string().max(500).optional(),
  })
  .refine((params) => params.packet !== undefined || params.events?.length, { message: "packet or events is required" });




export const progressStatus = z.enum(["admitted", "not-admitted", "unknown", "consumed", "completed", "cancelled"]);

export const progressParams = z.object({
  packet: id,
  epoch: z.number().int().nonnegative(),
  status: progressStatus,
  receipt: z.string().max(200).optional(),
  reason: z.string().max(500).optional(),
});

export type HelloParams = z.infer<typeof helloParams>;
export type BindParams = z.infer<typeof bindParams>;
export type WatchAddParams = z.infer<typeof watchAddParams>;
export type WatchUpdateParams = z.infer<typeof watchUpdateParams>;
export type WatchRef = z.infer<typeof watchRef>;
export type AckParams = z.infer<typeof ackParams>;
export type ProgressParams = z.infer<typeof progressParams>;
export type ProgressStatus = z.infer<typeof progressStatus>;

/** Daemon to adapter. */
export interface DeliverParams {
  packet: string;
  epoch: number;
  title: string;
  text: string;
  urgency: "immediate" | "batched" | "low" | "passive";
}

export interface StructuredDelivery {
  schemaVersion: 1;
  delivery: "structured";
  packet: string;
  epoch: number;
  events: Array<{
    id: string;
    watch: string;
    generation: number;
    source: WatchView["source"];
    kind: "initial" | "snapshot" | "coverage-gap" | "terminal";
    category: "state";
    observedAt: number;
    evidenceRevision: string;
  }>;
  evidence: Array<{
    revision: string;
    snapshot: PullRequestEvidence;
    /** Complete reads for the same head, independent of the current coverage. */
    lastCompleteAt: Partial<Record<Exclude<keyof PullRequestEvidence, "type" | "observedAt">, number>>;
  }>;
}

export interface ReconcileParams {
  packet: string;
  epoch: number;
  /** When the packet was last sent (ms since epoch), if it was sent. */
  sentAt?: number;
}

/** An item change of a structured watch: immutable content captured when the observation was committed. */
export interface StructuredItem {
  op: "added" | "changed" | "removed";
  key: string;
  unit: string;
  category: string;
  version?: string;
  itemRevision: number;
  actor?: string;
  occurredAt?: number;
  summary: Record<string, string | number>;
  projection: Record<string, unknown>;
  projectionTruncated?: true;
}

/** Kind-based packets for receivers that negotiated `structuredPackets: 2`. */
export interface StructuredDeliveryV2 {
  schemaVersion: 2;
  delivery: "structured";
  packet: string;
  epoch: number;
  events: Array<{
    id: string;
    watch: string;
    generation: number;
    source: WatchView["source"];
    category: string;
    observedAt: number;
  } & (
    | { kind: "initial" | "snapshot" | "coverage-gap" | "terminal"; evidenceRevision: string }
    | { kind: "item"; item: StructuredItem }
  )>;
  evidence: Array<{
    revision: string;
    snapshot: KindSnapshot;
    /** Last complete read time per core field. */
    lastCompleteAt: Record<string, number>;
  }>;
}

export type StructuredReconcile = ReconcileParams & { schemaVersion: 1 | 2; delivery: "structured" };

export interface ProgressReply {
  status: ProgressStatus;
  receipt?: string;
  reason?: string;
}

export interface WatchView {
  id: string;
  label: string;
  source: { type: string; key: string; url: string };
  changes: string[];
  delivery?: DeliveryMode;
  deliveryGap?: string;
  structuredBaseline?: "unverified" | "verified";
  origin: "user" | "agent";
  reason: string | null;
  /** Why the watch stopped: session-archived, session-gone, expires-at, source-finished, removed, pruned:<reason>, replaced. */
  endReason?: string;
  state: string;
  health: string;
  /**
   * Why this watch's resource cannot be read while its connection works: `denied` when the
   * provider refuses this resource (GitHub 403), with the provider's reason; `failed` when its
   * last read failed with an error retrying will not fix, with the source's message. A
   * connection-wide sign-in problem is reported on the connection instead.
   */
  problem?: { kind: "denied" | "failed"; message: string };
  revision: number;
  expiresAt: string | null;
  until: string[];
  checkedAt: string | null;
  /** Opening message of a thread, identified by its canonical source URL, not its latest reply. */
  threadContext?: { quote: string; actor?: string };
  /** Latest observed change in the watch's selected categories, independent of delivery state. */
  latestUpdate?: {
    observedAt: string;
    kind: string;
    category: string;
    summary: Partial<Record<"what" | "detail" | "quote" | "actor", string>>;
    url: string;
  };
  polling?: { state: "active" | "sleeping"; activeUntil?: string } | undefined;
  /** The collector's schedule; notifications can bring the read forward. */
  nextCheck?: { state: "scheduled"; at: string } | { state: "checking" } | undefined;
  coverage: string;
  pending: number;
  deliveryGaps?: number;
  headRef?: string | undefined;
  /** owner/repo of the head branch, which differs from the pull request's repository for forks. */
  headRepo?: string | undefined;
  /** Total commits reported by the provider for this pull request, when known. */
  commitCount?: number;
  /** Separate from the PR's merged lifecycle status. */
  postMergeCI?: { state: PostMergeCIState; label: string; sha?: string; branch?: string; url?: string };
  /** Display state reported by the source, validated by the daemon. */
  status?: SourceStatus | undefined;
  /** Icon of the current status, or of the source type before the first read. */
  icon: IconPart[];
  /** The plugin account this watch is read with needs sign-in; no changes are recorded until it is ready. */
  signIn?: { plugin: string; account: string; hint: string; message?: string };
}

export const pluginRef = z.object({ name: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/) });

export interface PendingView {
  history: Array<{ id: string; watch: string; summary: Record<string, string | number> }>;
  events: Array<{
    id: string;
    watch: string;
    state: string;
    urgency: string;
    kind: string;
    category: string;
    summary: Record<string, string | number>;
    packet: string | null;
    deferUntil: string | null;
  }>;
  packets: Array<{ id: string; state: string; title: string; closeReason: string | null }>;
}

/** Result of `daemon.info`. */
export interface DaemonInfo {
  release: string;
  protocol: number;
  pid: number;
  node: string;
  startedAt: string;
  uptimeS: number;
  clients: number;
  /** Effective settings after defaults (settings.json). */
  settings: Record<string, unknown>;
  /** How the daemon was started, and so what `daemon.restart` and `daemon.stop` do. */
  supervisor: SupervisorInfo;
}

/** `daemon.stop` and `daemon.restart`: how long to let reads and sends in progress finish (default 10 s). */
export const shutdownParams = z.object({ drainMs: z.number().int().min(0).max(60_000).optional() }).strict();

/** Result of `daemon.stop` and `daemon.restart`, sent before the daemon drains and exits. */
export interface DaemonShutdown {
  action: "stop" | "restart";
  /** False when a stop or restart was already in progress; `action` is the one in progress. */
  started: boolean;
  pid: number;
  drainMs: number;
  supervisor: SupervisorInfo;
}

/** Result of `plugins.sync`: what each listed plugin did, and whether the plugins were reloaded. */
export interface PluginSyncResult {
  list: string;
  outcomes: Array<{ repo: string; result: "installed" | "upgraded" | "current" | "failed"; name?: string; version?: string; previous?: string; error?: string }>;
  reloaded: boolean;
}

/** `sources.enable`, `sources.disable` and `sources.accountsReload`: `github` or a plugin name (`plugin:github` for a plugin named github). */
export const sourceRef = z.object({ id: z.string().regex(/^(plugin:)?[a-z][a-z0-9-]{0,39}$/) }).strict();

/** `connections.authorize` and `connections.authorize.cancel`: a `connections.list` ID. */
export const connectionRef = z.object({ id: z.string().min(1).max(500) }).strict();

/**
 * A step of a running `connections.authorize`, for the user to act on. Sent only to the client
 * that started it; never logged or persisted, and never carries a token.
 */
export type AuthorizeProgressStep =
  | { kind: "device_code"; verificationUri: string; userCode: string; expiresAt: number }
  | { kind: "browser"; url: string }
  /** A command for the user to run in a terminal; the daemon does not run it. */
  | { kind: "command"; argv: string[]; label?: string }
  | { kind: "waiting"; message: string }
  | { kind: "done" }
  | { kind: "failed"; message: string };

/** `connection.authorize.progress` notification: `id` is the connection, `authorization` what `connections.authorize` returned. */
export interface ConnectionAuthorizeProgress {
  id: string;
  authorization: string;
  step: AuthorizeProgressStep;
}

/** Result of `connections.authorize`; steps follow as `connection.authorize.progress`, ending with `done` or `failed`. */
export interface ConnectionAuthorizeStarted {
  id: string;
  authorization: string;
}

/** One entry of `sources.list`: a plugin built into the daemon (GitHub) or an installed plugin. */
export interface SourceView {
  id: string;
  kind: "builtin" | "plugin";
  label: string;
  /** Plugin version; null for plugins built into the daemon. */
  version: string | null;
  /** `running` or `disabled` for built-in plugins; the process state for installed plugins. */
  state: string;
  enabled: boolean;
  types: string[];
  disabledReason?: string;
  error?: string;
  /** Command that signs in. */
  signIn?: string;
  /** Number of entries of `connections.list` for this source. */
  connections: number;
}

/** One entry of `connections.list`: one source read with one account. */
export interface ConnectionView {
  /** `<source>:<key>`: the source's own budget key without its prefix (GitHub: `<host>/<login>`), else the account. */
  id: string;
  source: string;
  label: string;
  /** The server `accounts.describe` names, or the one in the connection key; otherwise null. */
  server: string | null;
  account: string;
  /** The scopes `accounts.describe` names, such as GitHub's github-accounts.json scopes. */
  covers: string[];
  /** How the account signs in, from a plugin's `accounts.describe`. */
  signIn?: { authorize: boolean; command?: string[] | undefined; help?: string | undefined };
  types: string[];
  /** `tokenPresent` is no longer set; credential checks are the plugin's and appear as `state` and `message`. */
  auth: { state: "ready" | "signin_required" | "denied" | "unknown" | "none"; message: string | null; lastOkAt: string | null; tokenPresent?: boolean };
  /** The provider's last rate-limit snapshot for the budget key, else the calls used and reserved this hour against it. */
  budget: { used: number; remaining: number | null; limit: number | null; resetAt: string | null } | null;
  /**
   * Collectors with a live watch by source type. `active`, `sleeping`, `idle`, `done` and `disabled`
   * (source disabled) partition them; `blocked`, `degraded` and `overdue` count polled collectors
   * with that condition.
   */
  counts: { byType: Record<string, { active: number; sleeping: number; idle: number; done: number; disabled: number; blocked: number; degraded: number; overdue: number }> };
  /** Active, paused and suspended watches. */
  watches: number;
  /** Present while the connection needs sign-in or is denied access. */
  problem?: ConnectionProblem;
}

/** A sign-in problem of a connection; `since` is when it started, `fix` the command or step that fixes it. */
export interface ConnectionProblem {
  state: "signin_required" | "denied";
  message: string | null;
  since: string;
  fix: string | null;
}

/**
 * `connection.changed` notification to clients that called `connections.observe`: a problem started,
 * is still there a day later (`reminder`), or was fixed (`recovered`). One per transition.
 */
export interface ConnectionChange {
  kind: "problem" | "reminder" | "recovered";
  id: string;
  source: string;
  label: string;
  /** The connection's `auth.state` now. */
  state: ConnectionView["auth"]["state"];
  message: string | null;
  fix: string | null;
  /** When the problem started. */
  since: string;
  /** Live watches read through the connection. */
  watches: number;
}
