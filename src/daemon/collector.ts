// SPDX-License-Identifier: Apache-2.0
import type { Clock } from "../core/clock.js";
import { diffRead, fingerprint, type DiffObservation, type KnownItemState } from "../core/diff.js";
import { PR_EVIDENCE_UNITS, type PullRequestEvidence } from "../core/evidence.js";
import { coreFields, isKindSnapshot, settled, snapshotFingerprintInput, type KindSnapshot } from "../core/evidenceKinds.js";
import { ulid } from "../core/ids.js";
import { POST_MERGE_CI_ITEM, type SubscriptionPolicy, type Urgency } from "../core/model.js";
import { safeStatus, type Checkpoint, type ReadInput, type ReadResult, type SourceAdapter, type SourceStatus } from "../core/source.js";
import { ERR, MAX_FRAME_BYTES, RemoteError } from "../protocol/connection.js";
import type { SourceEvidence, StructuredDelivery, StructuredItem, WatchAddParams } from "../protocol/methods.js";
import { json, type Store } from "../store/store.js";
import type { App } from "./app.js";
import type { Logger } from "./log.js";
import { CallBudgets } from "./budget.js";
import { accountRef, readDeadlineMs, RESOLVE_DEADLINE_MS, withDeadline } from "./registry.js";
import type { CheckpointRow, GroupRow, ItemRow, SubscriptionRow } from "./rows.js";

/** A lease outlives the longest read deadline (120 s) with time to commit. */
const LEASE_MS = 2 * 120_000;
const MISSING_SOURCE_RETRY_MS = 3_600_000;
/** Item events carry projections up to this size; larger ones are marked truncated. */
export const MAX_ITEM_PROJECTION_BYTES = 64 * 1024;
const ITEM_OPS: Record<string, StructuredItem["op"] | undefined> = { created: "added", updated: "changed", transition: "changed", removed: "removed" };
const MAX_BACKOFF_MS = 30 * 60_000;
const MAX_READS_PER_ACCOUNT = 4;
const MAX_DIRECT_READS = 16;
const MAX_AUTH_DEFERRALS = 1024;
const AUTH_RETRY_MS = 24 * 3_600_000;
const DEFAULT_RATE_RETRY_S = 60;
/** Provider of rate-limit snapshots in the budgets table, keyed by budget key. */
const BUDGET_PROVIDER = "budget-key";
/** A candidate status is confirmed by a read this soon, not after a full cadence. */
export const STATUS_CONFIRM_MS = 20_000;

interface Captured {
  id: string;
  generation: number;
  activeUntil: number | null;
}

function evidenceRouteKey(input: WatchAddParams["source"]): string {
  return JSON.stringify(typeof input === "string" ? [input] : [input.url, input.type]);
}

function rateLimitedUntil(group: Pick<GroupRow, "last_error" | "next_run_at"> | undefined): number {
  return group?.last_error?.startsWith("rate-limit:") ? group.next_run_at : 0;
}

/**
 * Changes made with the account the watcher reads with are usually the session's own (or the
 * user's, who shares that account): they are batched unless another change sends them sooner.
 * A change is own when its actor is the account, or the source marked it `actorIsSelf` (a plugin
 * whose actor names differ from account names). Changes the source declares with
 * `keepsOwnUrgency` or marks `keepOwnUrgency`, and comments addressing the agent, keep their urgency.
 */
export function ownChange(
  observation: {
    category: string; kind?: string; actor?: string | undefined; actorIsSelf?: boolean | undefined; keepOwnUrgency?: boolean | undefined;
    summary: Record<string, string | number>;
  },
  account: string,
  urgency: Urgency,
  adapter: Pick<SourceAdapter, "keepsOwnUrgency">,
): Urgency {
  if (urgency === "passive") return urgency;
  const own = observation.actorIsSelf === true || (!!observation.actor && observation.actor.toLowerCase() === account.toLowerCase());
  if (!own) return urgency;
  if (observation.keepOwnUrgency || adapter.keepsOwnUrgency?.(observation)) return urgency;
  if (/(^|[^\w@])@copilot\b/i.test(String(observation.summary["quote"] ?? ""))) return urgency;
  return "low";
}

/** Categories whose changes by another person still matter to a finished session. */
const FINISHED_WAKE_CATEGORIES = new Set(["comments", "reviews", "state"]);

/** An actor name that belongs to automation rather than a person. */
export function isAutomation(actor: string | undefined): boolean {
  return !!actor && /(\[bot\]|-bot|^bot)$/i.test(actor.trim());
}

/**
 * A session whose completion record has an outcome is finished, but its sources may still change.
 * Comments, reviews and state changes by another person keep their urgency and wake it; own,
 * automated and routine changes become `low`, which a finished session receives with its next turn.
 */
export function finishedSessionUrgency(
  observation: { category: string; actor?: string | undefined },
  urgency: Urgency,
): Urgency {
  if (urgency === "passive" || urgency === "low") return urgency;
  if (FINISHED_WAKE_CATEGORIES.has(observation.category) && !isAutomation(observation.actor)) return urgency;
  return "low";
}

export class Collector {
  private readonly inFlight = new Map<string, number>();
  /** Set while the daemon drains before a stop: no new leases. */
  draining = false;
  /** Scheduled reads in progress. */
  private readonly reads = new Set<Promise<void>>();
  private directReads = 0;
  private readonly directAuthDeferrals = new Map<string, { until: number; credentialVersion: string | undefined }>();
  private readonly evidenceRoutes = new Map<string, { source: SourceEvidence["source"]; adapter: SourceAdapter; locator: unknown; account: string; budgetKey: string }>();
  private evidenceRouteEpoch = 0;
  readonly owner = ulid();
  readonly budgets = new CallBudgets();
  private readonly budgetKeysChecked = new Set<string>();
  onEvidence: (source: SourceEvidence["source"], result: ReadResult) => void = () => {};

  constructor(
    private readonly app: App,
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly log: Logger,
  ) {}

  /** Resolve and read without a group, checkpoints, watch state or delivery. */
  async readEvidence(input: WatchAddParams["source"]): Promise<SourceEvidence> {
    if (this.directReads >= MAX_DIRECT_READS) throw new RemoteError(ERR.refused, "Too many concurrent source reads");
    this.directReads++;
    try {
      const routeEpoch = this.evidenceRouteEpoch;
      const deferred = await this.preflightEvidence(input);
      if (deferred) return deferred;
      const resolved = await this.app.resolveSource(input);
      const { adapter, key, url, locator } = resolved;
      const source = { type: adapter.type, key, url };
      if (!adapter.evidenceKind) throw new RemoteError(ERR.refused, `Source type ${adapter.type} produces no typed evidence`);
      const { account, budgetKey, credentialVersion } = await this.app.resolveAccount(resolved);
      if (adapter.plugin && routeEpoch === this.evidenceRouteEpoch) {
        const key = evidenceRouteKey(input);
        this.evidenceRoutes.delete(key);
        this.evidenceRoutes.set(key, { source, adapter, locator, account, budgetKey });
        const oldest = this.evidenceRoutes.keys().next().value;
        if (this.evidenceRoutes.size > 512 && oldest !== undefined) this.evidenceRoutes.delete(oldest);
      }
      const authKey = JSON.stringify([adapter.type, key, account]);
      const group = this.evidenceGroup(source, account);
      const now = this.clock.now();
      const watchAuthUntil = group?.last_error?.startsWith("auth:") ? group.next_run_at : 0;
      const directAuth = this.directAuthDeferrals.get(authKey);
      const authUntil = Math.max(directAuth?.credentialVersion === credentialVersion ? directAuth?.until ?? 0 : 0, watchAuthUntil);
      if (authUntil > now) {
        const gap = this.app.accountGap(adapter.type, account, budgetKey);
        const message = gap ? `Source authentication is in backoff: ${gap.hint}` : "Source authentication is in backoff";
        return deferredEvidence(source, "auth", message, authUntil, now);
      }
      this.directAuthDeferrals.delete(authKey);
      const retryAt = rateLimitedUntil(group);
      if (retryAt > now) return deferredEvidence(source, "rate-limit", "Source is in rate-limit backoff", retryAt, now);

      const running = this.inFlight.get(account) ?? 0;
      if (running >= MAX_READS_PER_ACCOUNT) throw new RemoteError(ERR.refused, "Too many concurrent reads for this account");
      this.inFlight.set(account, running + 1);
      const controller = new AbortController();
      const deadlineMs = readDeadlineMs(adapter);
      const read = this.readWithBudget(adapter, budgetKey, {
        key, budgetKey, locator, account, now, signal: controller.signal, deadline: now + deadlineMs,
        dueUnits: adapter.units.map((unit) => unit.name), categories: adapter.categories,
        items: new Map(), checkpoints: new Map(), cache: {}, final: false,
        direct: true, structured: true, snapshotRequired: true, cadenceS: adapter.defaults.cadenceS, startedAt: now,
      }, true).finally(() => this.releaseAccount(account));
      let result: Awaited<typeof read>;
      try {
        result = await withDeadline(read, deadlineMs, controller, "Reading source evidence");
      } catch {
        return { source, snapshot: null, error: { kind: "network", message: "Source evidence read timed out" } };
      }
      if ("retryAt" in result) return deferredEvidence(source, "rate-limit", "Source call budget is deferred or exhausted", result.retryAt, now);
      // Plugin auth state is already tracked by the plugin manager and cleared on sign-in.
      if (!adapter.plugin && result.error?.kind === "auth") {
        if (this.directAuthDeferrals.size >= MAX_AUTH_DEFERRALS) {
          const oldest = this.directAuthDeferrals.keys().next().value;
          if (oldest !== undefined) this.directAuthDeferrals.delete(oldest);
        }
        this.directAuthDeferrals.set(authKey, { until: this.clock.now() + AUTH_RETRY_MS, credentialVersion });
      }
      return evidenceView(source, result);
    } finally {
      this.directReads--;
    }
  }

  /** After a sign-in, direct reads that failed authentication retry at once; rate-limit backoff stays. */
  clearAuthDeferrals(): void {
    this.directAuthDeferrals.clear();
  }

  /** Sign-in can change the resource or account selected by a previously canonicalized URL. */
  /** Forget canonicalized routes of a plugin, or of the built-in sources without one. */
  clearEvidenceRoutes(plugin: string | undefined): void {
    this.evidenceRouteEpoch++;
    for (const [key, route] of this.evidenceRoutes) {
      if (route.adapter.plugin === plugin) this.evidenceRoutes.delete(key);
    }
  }

  /** Plugin canonicalization can contact the provider. Use known locators to check current backoff first. */
  private async preflightEvidence(input: WatchAddParams["source"]): Promise<SourceEvidence | undefined> {
    const raw = typeof input === "string" ? input : input.url;
    const type = typeof input === "string" ? undefined : input.type;
    const route = this.evidenceRoutes.get(evidenceRouteKey(input));
    const sources = this.app.sources;
    const now = this.clock.now();
    if (route && sources.has(route.source.type) && sources.get(route.source.type) === route.adapter) {
      const group = this.evidenceGroup(route.source, route.account);
      if (this.evidenceRetryAt(group, route.adapter, route.budgetKey, now) > now) {
        return this.confirmEvidenceBackoff(route.source, route.adapter, route.locator);
      }
    }
    // A canonical URL can be known from a watch even before the first direct read.
    // Its stored locator can help resolve an account; its stored account cannot.
    const groups = this.store.all<GroupRow>("SELECT * FROM collection_groups WHERE source_url = ?", raw).filter((group) => {
      if ((type && type !== group.source_type) || !sources.has(group.source_type)) return false;
      const adapter = sources.get(group.source_type);
      return adapter.plugin && adapter.evidenceKind && adapter.matches?.(raw);
    });
    const group = groups[0];
    if (!group || groups.some((other) => other.source_type !== group.source_type || other.source_key !== group.source_key)) return undefined;
    const adapter = sources.get(group.source_type);
    if (!groups.some((entry) => this.evidenceRetryAt(entry, adapter, Collector.budgetKey(entry), now) > now)) return undefined;
    const source = { type: group.source_type, key: group.source_key, url: group.source_url };
    return this.confirmEvidenceBackoff(source, adapter, json<unknown>(group.locator_json, null));
  }

  private evidenceGroup(source: SourceEvidence["source"], account: string): Pick<GroupRow, "last_error" | "next_run_at"> | undefined {
    return this.store.get<Pick<GroupRow, "last_error" | "next_run_at">>(
      "SELECT last_error, next_run_at FROM collection_groups WHERE source_type = ? AND source_key = ? AND account = ?", source.type, source.key, account,
    );
  }

  private evidenceRetryAt(group: Pick<GroupRow, "last_error" | "next_run_at"> | undefined, adapter: SourceAdapter, budgetKey: string, now: number): number {
    return Math.max(rateLimitedUntil(group), this.budgets.blockedUntil(budgetKey, adapter.budget, now));
  }

  private async confirmEvidenceBackoff(source: SourceEvidence["source"], adapter: SourceAdapter, locator: unknown): Promise<SourceEvidence | undefined> {
    const epoch = this.evidenceRouteEpoch;
    const identity = await this.app.resolveAccount({ adapter, key: source.key, url: source.url, locator }).catch(() => undefined);
    const sources = this.app.sources;
    // A previous locator may be scoped to an old account. Let fresh canonicalization
    // resolve it if unrecognized, or if sign-in or the plugin changed during lookup.
    if (!identity || epoch !== this.evidenceRouteEpoch || !sources.has(source.type) || sources.get(source.type) !== adapter) return undefined;
    const now = this.clock.now();
    const retryAt = this.evidenceRetryAt(this.evidenceGroup(source, identity.account), adapter, identity.budgetKey, now);
    if (retryAt <= now) return undefined;
    return deferredEvidence(source, "rate-limit", "Source is in rate-limit backoff or its call budget is exhausted", retryAt, now);
  }

  private releaseAccount(account: string): void {
    const running = this.inFlight.get(account) ?? 1;
    if (running === 1) this.inFlight.delete(account);
    else this.inFlight.set(account, running - 1);
  }

  /**
   * Stop taking leases and wait up to `ms` for scheduled reads in progress to commit. Returns how
   * many are still running; their leases are released when the next daemon starts.
   */
  async drain(ms: number): Promise<number> {
    this.draining = true;
    await settleWithin([...this.reads], ms);
    return this.reads.size;
  }

  /** Run every due collection group once; resolves when their reads committed. */
  async tick(): Promise<number> {
    if (this.draining) return 0;
    const now = this.clock.now();
    this.expireSubscriptions(now);
    const groups = this.store.all<GroupRow>(
      `SELECT g.* FROM collection_groups g
       WHERE g.state <> 'completed' AND g.next_run_at <= ? AND (g.lease_until IS NULL OR g.lease_until < ?)
         AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.group_id = g.id AND s.state = 'active')
       ORDER BY g.next_run_at`,
      now,
      now,
    );
    const reads: Promise<void>[] = [];
    for (const group of groups) {
      if (this.app.sourceDisabled(group.source_type)) continue;
      const running = this.inFlight.get(group.account) ?? 0;
      if (running >= MAX_READS_PER_ACCOUNT) continue;
      const leased = this.store.run(
        "UPDATE collection_groups SET lease_owner = ?, lease_until = ? WHERE id = ? AND (lease_until IS NULL OR lease_until < ?)",
        this.owner,
        now + LEASE_MS,
        group.id,
        now,
      );
      if (!leased) continue;
      this.inFlight.set(group.account, running + 1);
      const read: Promise<void> = this.read(group).finally(() => {
        this.releaseAccount(group.account);
        this.reads.delete(read);
      });
      this.reads.add(read);
      reads.push(read);
    }
    await Promise.all(reads);
    return reads.length;
  }

  private expireSubscriptions(now: number): void {
    const expired = this.store.all<SubscriptionRow>(
      "SELECT * FROM subscriptions WHERE state IN ('active', 'paused') AND expires_at IS NOT NULL AND expires_at <= ?",
      now,
    );
    for (const bindingId of this.app.sweepLifecycle(now)) this.app.emit("watches", bindingId);
    if (!expired.length) return;
    this.store.tx(() => {
      for (const subscription of expired) {
        this.store.run(
          "UPDATE subscriptions SET state = 'expired', end_reason = 'expires-at', ended_at = ?, generation = generation + 1, revision = revision + 1 WHERE id = ?",
          now, subscription.id,
        );
        this.store.run(
          "UPDATE events SET state = 'invalidated' WHERE subscription_id = ? AND state = 'pending' AND packet_id IS NULL",
          subscription.id,
        );
        this.app.refreshCadence(subscription.group_id);
      }
    });
    for (const subscription of expired) this.app.emit("watches", subscription.binding_id);
  }

  private budgetFactor(group: GroupRow): number {
    const budget = this.store.get<{ remaining: number | null; rate_limit: number | null; reset_at: number | null }>(
      "SELECT remaining, rate_limit, reset_at FROM budgets WHERE provider = ? AND account = ?",
      BUDGET_PROVIDER, Collector.budgetKey(group),
    );
    if (!budget || budget.remaining === null || !budget.rate_limit || (budget.reset_at !== null && budget.reset_at < this.clock.now())) return 1;
    const share = budget.remaining / budget.rate_limit;
    if (group.state === "final-sweep") return 1;
    if (share < 0.05) return 4;
    if (share < 0.2) return 2;
    return 1;
  }

  /** Budget key of a group; rows from before budget keys use the type and account. */
  static budgetKey(group: Pick<GroupRow, "source_type" | "account" | "budget_key">): string {
    return group.budget_key ?? `${group.source_type}:${group.account}`;
  }

  /**
   * Collectors enrolled by an older daemon can carry a default budget key (`<type>:<account>`)
   * where their source now returns its own, such as one per server and account. Ask the source
   * once per daemon run and keep its key when the account is unchanged.
   */
  /** Refresh the default budget keys of every live plugin collector, as after an upgrade; one at a time. */
  async refreshBudgetKeys(): Promise<number> {
    let refreshed = 0;
    const groups = this.store.all<GroupRow>(
      `SELECT * FROM collection_groups g WHERE state <> 'completed'
         AND (budget_key IS NULL OR budget_key = source_type || ':' || account)
         AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.group_id = g.id AND s.state IN ('active', 'paused', 'suspended'))`);
    for (const group of groups) {
      if (!this.app.sources.has(group.source_type) || this.app.sourceDisabled(group.source_type)) continue;
      const after = await this.refreshBudgetKey(group, this.app.sources.get(group.source_type));
      if (after.budget_key !== group.budget_key) refreshed++;
    }
    return refreshed;
  }

  private async refreshBudgetKey(group: GroupRow, adapter: SourceAdapter): Promise<GroupRow> {
    if (!adapter.plugin || this.budgetKeysChecked.has(group.id)) return group;
    if (group.budget_key !== null && group.budget_key !== `${group.source_type}:${group.account}`) return group;
    this.budgetKeysChecked.add(group.id);
    try {
      const controller = new AbortController();
      const ref = accountRef(adapter, await withDeadline(adapter.resolveAccount(json(group.locator_json, {}), controller.signal), RESOLVE_DEADLINE_MS, controller, "Resolving the account"));
      if (ref.account !== group.account || ref.budgetKey === group.budget_key) return group;
      this.store.run("UPDATE collection_groups SET budget_key = ? WHERE id = ?", ref.budgetKey, group.id);
      return { ...group, budget_key: ref.budgetKey };
    } catch {
      return group;
    }
  }

  /** Postpone a group without reading it; its checkpoints and coverage stay as they are. */
  private postpone(group: GroupRow, until: number, error?: string): void {
    this.store.run(
      "UPDATE collection_groups SET next_run_at = ?, lease_owner = NULL, lease_until = NULL, health = COALESCE(?, health), last_error = COALESCE(?, last_error) WHERE id = ?",
      until, error ? "blocked" : null, error ?? null, group.id,
    );
  }

  private async read(group: GroupRow): Promise<void> {
    const now = this.clock.now();
    if (!this.app.sources.has(group.source_type)) {
      // A removed plugin's watches keep their state and show the gap until it is installed again.
      this.postpone(group, now + MISSING_SOURCE_RETRY_MS, `unavailable: source type ${group.source_type} is not installed`);
      this.log.warn(`read ${group.source_key}: source type ${group.source_type} is not installed`);
      return;
    }
    const adapter = this.app.sources.get(group.source_type);
    group = await this.refreshBudgetKey(group, adapter);
    const subscriptions = this.store.all<SubscriptionRow>("SELECT * FROM subscriptions WHERE group_id = ? AND state = 'active'", group.id);
    const captured: Captured[] = subscriptions.map((s) => ({ id: s.id, generation: s.generation, activeUntil: s.active_until }));
    const categories = [...new Set(subscriptions.flatMap((s) => json<string[]>(s.changes_json, [])))];
    const checkpointRows = this.store.all<CheckpointRow>("SELECT * FROM checkpoints WHERE group_id = ?", group.id);
    const checkpoints = new Map<string, Checkpoint>(
      checkpointRows.map((row) => [
        row.unit,
        { unit: row.unit, coverage: row.coverage as Checkpoint["coverage"], cursor: row.cursor ?? undefined, lastFullAt: row.last_full_at ?? undefined, nextDueAt: row.next_due_at },
      ]),
    );
    // The final sweep and a structured watch without a snapshot read every unit.
    const snapshotRequired = subscriptions.some((subscription) => subscription.delivery === "structured" && subscription.evidence_fingerprint === null);
    const firstReadPending = adapter.plugin && subscriptions.some((subscription) => subscription.first_read_at === null);
    const dueUnits = adapter.units
      .map((unit) => unit.name)
      .filter((unit) => group.state === "final-sweep" || snapshotRequired || firstReadPending || unit === "state" ||
        unit === POST_MERGE_CI_ITEM || (checkpoints.get(unit)?.nextDueAt ?? 0) <= now);
    if (!dueUnits.length) {
      // Woken before any unit is due: nothing to read, so wait for the earliest unit.
      const next = Math.min(...adapter.units.map((unit) => checkpoints.get(unit.name)?.nextDueAt ?? now));
      return this.postpone(group, Math.max(now + 1000, next));
    }
    const items = this.loadItems(group.id);
    let cadenceS = this.cadence(group, adapter, subscriptions, now);
    if (!firstReadPending && !this.app.usesActivePolling(group.source_type) && group.terminal && group.state === "active") cadenceS *= 10;

    const deadlineMs = readDeadlineMs(adapter);
    const result = await this.readWithBudget(adapter, Collector.budgetKey(group), {
      key: group.source_key,
      budgetKey: Collector.budgetKey(group),
      locator: json(group.locator_json, {}),
      account: group.account,
      dueUnits,
      categories,
      items,
      checkpoints,
      cache: json<Record<string, string>>(group.cache_json, {}),
      final: group.state === "final-sweep",
      structured: subscriptions.some((subscription) => subscription.delivery === "structured"),
      ...(adapter.type === "github.pull_request" ? { postMergeCI: subscriptions.some((subscription) =>
        json<SubscriptionPolicy>(subscription.policy_json, {}).postMergeCI !== false) } : {}),
      snapshotRequired,
      cadenceS,
      now,
      startedAt: subscriptions.length ? Math.min(...subscriptions.map((subscription) => subscription.created_at)) : now,
      signal: AbortSignal.timeout(deadlineMs),
      deadline: now + deadlineMs,
    });
    if ("retryAt" in result) return this.postpone(group, result.retryAt);
    if (!result.error) this.directAuthDeferrals.delete(JSON.stringify([group.source_type, group.source_key, group.account]));
    try {
      const affected = this.commit(group, adapter, captured, result, cadenceS);
      for (const bindingId of affected) this.app.emit("events", bindingId);
    } catch (error) {
      this.log.error(`commit failed for ${group.source_key}: ${error instanceof Error ? error.message : String(error)}`);
      this.store.run("UPDATE collection_groups SET lease_owner = NULL, lease_until = NULL WHERE id = ?", group.id);
    }
  }

  private async readWithBudget(adapter: SourceAdapter, budgetKey: string, input: ReadInput<unknown>, direct = false): Promise<ReadResult | { retryAt: number }> {
    const deferred = this.budgets.deferredUntil(budgetKey, input.now);
    if (deferred) return { retryAt: deferred };
    let allowance: number | undefined;
    if (adapter.budget) {
      const reservation = this.budgets.reserve(budgetKey, adapter.budget, input.now);
      if (!reservation.allowance) return { retryAt: reservation.resetAt };
      allowance = reservation.allowance;
    }
    let result: ReadResult;
    try {
      result = await adapter.read({ ...input, ...(allowance !== undefined ? { callAllowance: allowance } : {}) });
    } catch (error) {
      result = { units: {}, cache: input.cache, error: { kind: "server", message: error instanceof Error ? error.message : String(error) } };
    }
    if (allowance !== undefined) {
      // A read that failed without a count keeps its whole reservation for the hour.
      this.budgets.settle(budgetKey, allowance, result.calls, this.clock.now());
    }
    if (result.error?.kind === "rate-limit") {
      const retryAfterS = result.error.retryAfterS ?? (direct ? DEFAULT_RATE_RETRY_S : 0);
      const now = this.clock.now();
      if (retryAfterS > 0) this.budgets.defer(budgetKey, now + retryAfterS * 1000, now);
    }
    return result;
  }

  private cadence(group: GroupRow, adapter: SourceAdapter, subscriptions: SubscriptionRow[], now: number): number {
    const active = this.app.usesActivePolling(group.source_type) &&
      subscriptions.some((subscription) => subscription.active_until !== null && subscription.active_until > now);
    const minCadence = adapter.defaults.minCadenceS;
    return (active ? Math.max(minCadence, Math.min(group.cadence_s, this.app.settings.activePollSeconds)) : group.cadence_s) * this.budgetFactor(group);
  }

  loadItems(groupId: string): Map<string, KnownItemState> {
    return new Map(
      this.store.all<ItemRow>("SELECT * FROM items WHERE group_id = ?", groupId).map((row) => [
        row.item_key,
        {
          key: row.item_key,
          unit: row.unit,
          revision: row.revision,
          fingerprint: row.fingerprint,
          version: row.version ?? undefined,
          projection: json<Record<string, unknown>>(row.projection_json, {}),
          summary: json<Record<string, string | number>>(row.summary_json, {}),
          missingCount: row.missing_count,
          removed: row.removed === 1,
        },
      ]),
    );
  }

  /**
   * Recompute the source's status after a read. Only reads that leave every unit complete count,
   * and a new state must be seen by two such reads before it replaces the current one, so a
   * partial read or a brief flip never produces a status change. Returns the change, if any.
   */
  private evaluateStatus(group: GroupRow, adapter: SourceAdapter, reported: SourceStatus | undefined): (DiffObservation & { urgency?: Urgency }) | undefined {
    if (!adapter.status && !reported) return undefined;
    const incomplete = this.store.get<{ n: number }>(
      "SELECT count(*) AS n FROM checkpoints WHERE group_id = ? AND unit <> ? AND (coverage <> 'complete' OR complete_through IS NULL)",
      group.id, adapter.type === "github.pull_request" ? POST_MERGE_CI_ITEM : "",
    )!.n;
    if (incomplete) return undefined;
    const items = new Map(
      [...this.loadItems(group.id).values()].filter((item) => !item.removed).map((item) => [item.key, { projection: item.projection, summary: item.summary }]),
    );
    let next: SourceStatus | undefined;
    try {
      next = safeStatus(adapter.status ? adapter.status(items) : reported);
    } catch {
      next = undefined;
    }
    if (!next) return undefined;
    const stored = group.status_json ? json<SourceStatus & { revision?: number }>(group.status_json, undefined as never) : undefined;
    const save = (status: SourceStatus, revision: number, candidate: string | null) =>
      this.store.run("UPDATE collection_groups SET status_json = ?, status_candidate = ? WHERE id = ?", JSON.stringify({ ...status, revision }), candidate, group.id);
    if (!stored) {
      save(next, 0, null); // the first status is the baseline
      return undefined;
    }
    const revision = stored.revision ?? 0;
    if (stored.state === next.state) {
      save(next, revision, null); // same state: refresh label, summary and icon without an event
      return undefined;
    }
    if (group.status_candidate !== next.state) {
      this.store.run("UPDATE collection_groups SET status_candidate = ? WHERE id = ?", next.state, group.id);
      return undefined;
    }
    save(next, revision + 1, null);
    return {
      itemKey: "status",
      unit: "status",
      revision: revision + 1,
      kind: "transition",
      category: "state",
      version: next.state,
      summary: { what: "status", detail: next.label, ...(next.summary ? { quote: next.summary } : {}), url: group.source_url, turn: next.turn },
      previous: { detail: stored.label },
      ...(next.urgency ? { urgency: next.urgency } : {}),
    };
  }

  /** Apply one read atomically. Returns the bindings that received events. */
  commit(group: GroupRow, adapter: SourceAdapter, captured: Captured[], result: ReadResult, cadenceS: number): Set<string> {
    const now = this.clock.now();
    if (adapter.plugin) this.expireSubscriptions(now);
    const affected = new Set<string>();
    const observed = this.store.tx(() => {
      const current = this.store.get<GroupRow>("SELECT * FROM collection_groups WHERE id = ?", group.id)!;
      const completePluginRead = !!adapter.plugin && !result.error && adapter.units.every(({ name }) => {
        if (adapter.type === "github.pull_request" && name === POST_MERGE_CI_ITEM) return true;
        const outcome = result.units[name]?.outcome;
        return outcome === "full" || outcome === "delta" || outcome === "unchanged";
      });
      const known = this.loadItems(group.id);
      // A unit stays a baseline until one of its reads has completed.
      const completedUnits = new Set(
        this.store
          .all<{ unit: string }>("SELECT unit FROM checkpoints WHERE group_id = ? AND complete_through IS NOT NULL", group.id)
          .map((r) => r.unit),
      );
      const baselineUnits = new Set(Object.keys(result.units).filter((unit) => !completedUnits.has(unit)));
      const projectionVersions = new Map(
        this.store.all<{ unit: string; projection_version: number | null }>("SELECT unit, projection_version FROM checkpoints WHERE group_id = ?", group.id)
          .map((row) => [row.unit, row.projection_version]),
      );
      const rebaselineUnits = new Set(adapter.projectionVersion === undefined ? [] : Object.keys(result.units).filter((unit) =>
        projectionVersions.has(unit) && projectionVersions.get(unit) !== adapter.projectionVersion));
      const diff = diffRead(result.units, known, baselineUnits, rebaselineUnits);

      for (const item of diff.items) {
        this.store.run(
          `INSERT INTO items (group_id, item_key, unit, revision, fingerprint, projection_json, summary_json, missing_count, removed, last_seen_at, version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (group_id, item_key) DO UPDATE SET unit = excluded.unit, revision = excluded.revision,
             fingerprint = excluded.fingerprint, projection_json = excluded.projection_json, summary_json = excluded.summary_json,
             missing_count = excluded.missing_count, removed = excluded.removed, last_seen_at = excluded.last_seen_at,
             version = excluded.version`,
          group.id,
          item.key,
          item.unit,
          item.revision,
          item.fingerprint,
          JSON.stringify(item.projection),
          JSON.stringify(item.summary),
          item.missingCount,
          item.removed ? 1 : 0,
          now,
          item.version ?? null,
        );
      }

      for (const [unit, outcome] of Object.entries(result.units)) {
        const complete = outcome.outcome === "unchanged" || outcome.outcome === "full" || outcome.outcome === "delta";
        const nextDue = now + (result.nextDueS?.[unit] ?? cadenceS) * 1000;
        this.store.run(
          `INSERT INTO checkpoints (group_id, unit, coverage, cursor, last_full_at, complete_through, gap_from, last_error, next_due_at, projection_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (group_id, unit) DO UPDATE SET
             coverage = excluded.coverage,
             cursor = CASE WHEN excluded.coverage = 'partial' THEN COALESCE(checkpoints.cursor, excluded.cursor)
                           ELSE COALESCE(excluded.cursor, checkpoints.cursor) END,
             last_full_at = COALESCE(excluded.last_full_at, checkpoints.last_full_at),
             complete_through = COALESCE(excluded.complete_through, checkpoints.complete_through),
             gap_from = CASE WHEN excluded.coverage = 'complete' THEN NULL ELSE COALESCE(checkpoints.gap_from, excluded.gap_from) END,
             last_error = excluded.last_error,
             next_due_at = excluded.next_due_at,
             projection_version = CASE WHEN excluded.last_full_at IS NOT NULL THEN excluded.projection_version
                                       ELSE COALESCE(checkpoints.projection_version, excluded.projection_version) END`,
          group.id,
          unit,
          complete ? "complete" : outcome.outcome === "partial" ? "partial" : "failed",
          "cursor" in outcome && outcome.cursor !== undefined ? outcome.cursor : null,
          outcome.outcome === "full" ? now : null,
          complete ? now : null,
          complete ? null : now,
          outcome.outcome === "failed" ? outcome.error.slice(0, 500) : null,
          outcome.outcome === "failed" || outcome.outcome === "partial" ? Math.min(nextDue, now + cadenceS * 1000) : nextDue,
          adapter.projectionVersion ?? null,
        );
      }

      const statusObservation = this.evaluateStatus(current, adapter, result.status);
      const observations: DiffObservation[] = [...diff.observations, ...(statusObservation ? [statusObservation] : [])];

      const subscriptions = captured
        .map((c) => ({ captured: c, row: this.store.get<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", c.id) }))
        .filter((entry): entry is { captured: Captured; row: SubscriptionRow } => !!entry.row && entry.row.state === "active" && entry.row.generation === entry.captured.generation);

      const activePolling = this.app.usesActivePolling(group.source_type);
      const wokeDuringRead = (activePolling || !!adapter.plugin) &&
        this.store.all<SubscriptionRow>("SELECT * FROM subscriptions WHERE group_id = ? AND state = 'active'", group.id).some((subscription) => {
          const before = captured.find((entry) => entry.id === subscription.id);
          return !before || (activePolling && (subscription.active_until ?? 0) > (before.activeUntil ?? 0));
        });
      const awakened = new Set<string>();
      for (const observation of observations) {
        const observationId = ulid(now);
        this.store.run(
          `INSERT INTO observations (id, group_id, item_key, revision, kind, category, version, actor, occurred_at, observed_at, summary_json, previous_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          observationId,
          group.id,
          observation.itemKey,
          observation.revision,
          observation.kind,
          observation.category,
          observation.version,
          observation.actor,
          observation.occurredAt,
          now,
          JSON.stringify(observation.summary),
          observation.previous ? JSON.stringify(observation.previous) : null,
        );
        const item = itemPayload(observation, diff.items.find((write) => write.key === observation.itemKey)?.projection ?? known.get(observation.itemKey)?.projection);
        if (item) {
          this.store.run("UPDATE observations SET item_json = ? WHERE id = ?", JSON.stringify(item), observationId);
          // Kind-based structured watches receive item changes as immutable item events.
          for (const { row } of subscriptions) {
            if (row.delivery !== "structured" || row.structured_version !== 2 || !json<string[]>(row.changes_json, []).includes(observation.category)) continue;
            if (observation.itemKey === POST_MERGE_CI_ITEM && json<SubscriptionPolicy>(row.policy_json, {}).postMergeCI === false) continue;
            if (adapter.activePolling) awakened.add(row.id);
            this.store.run(
              `INSERT INTO events (id, subscription_id, generation, observation_id, urgency, state, created_at)
               VALUES (?, ?, ?, ?, 'immediate', 'pending', ?)`,
              ulid(now), row.id, row.generation, observationId, now,
            );
            affected.add(row.binding_id);
          }
        }
        for (const { row } of subscriptions) {
          if (row.delivery !== "chat") continue;
          if (adapter.plugin && row.baselined_at === null) continue;
          const changes = json<string[]>(row.changes_json, []);
          if (!changes.includes(observation.category)) continue;
          const policy = json<SubscriptionPolicy>(row.policy_json, {});
          if (observation.itemKey === POST_MERGE_CI_ITEM && policy.postMergeCI === false) continue;
          if (activePolling) awakened.add(row.id);
          const configured = policy.urgency?.[observation.category] ?? observation.urgency ?? adapter.urgency(observation.category, observation.summary, observation.kind);
          const rated = adapter.batchOwnChanges === false ? configured : ownChange(observation, group.account, configured, adapter);
          // The change that finishes the source does not wake a finished session either.
          const finishing = !!result.terminal && observation.category === "state" && observation.kind === "transition";
          const urgency = this.finished(row.binding_id) ? (finishing && rated !== "passive" ? "low" : finishedSessionUrgency(observation, rated)) : rated;
          if (observation.itemKey === "status" && observation.unit === "status" &&
              observation.kind === "transition" && observation.summary.what === "status") {
            this.store.run(
              `UPDATE events SET state = 'superseded'
               WHERE subscription_id = ? AND state IN ('pending', 'queued', 'delivered', 'unacknowledged')
                 AND observation_id IN (SELECT id FROM observations WHERE group_id = ? AND item_key = 'status'
                   AND kind = 'transition' AND json_extract(summary_json, '$.what') = 'status' AND revision < ?)`,
              row.id,
              group.id,
              observation.revision,
            );
          }
          // A newer change supersedes passive events of the same item that were never sent.
          this.store.run(
            `UPDATE events SET state = 'superseded'
             WHERE subscription_id = ? AND urgency = 'passive' AND state = 'pending' AND packet_id IS NULL
               AND observation_id IN (SELECT id FROM observations WHERE group_id = ? AND item_key = ?)`,
            row.id,
            group.id,
            observation.itemKey,
          );
          this.store.run(
            `INSERT INTO events (id, subscription_id, generation, observation_id, urgency, state, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ulid(now),
            row.id,
            row.generation,
            observationId,
            urgency,
            "pending",
            now,
          );
          affected.add(row.binding_id);
        }
      }

      for (const id of awakened) {
        this.store.run("UPDATE subscriptions SET active_until = MAX(COALESCE(active_until, 0), ?) WHERE id = ?", now + this.app.settings.activeWindowSeconds * 1000, id);
      }

      for (const { row } of subscriptions) {
        if (completePluginRead && row.first_read_at === null) {
          const firstStatus = safeStatus(result.status);
          this.store.run("UPDATE subscriptions SET first_read_at = ?, first_read_status_json = ? WHERE id = ?",
            now, firstStatus ? JSON.stringify(firstStatus) : null, row.id);
          affected.add(row.binding_id);
        }
        if (row.delivery === "structured") {
          // Pull requests keep their fallback of unavailable evidence; other sources keep the
          // previous revision when a read returned none, such as an unchanged result.
          const evidence = result.evidence;
          if (evidence && this.recordEvidence(current, row, evidence, now)) {
            affected.add(row.binding_id);
            this.store.run("UPDATE subscriptions SET active_until = MAX(COALESCE(active_until, 0), ?) WHERE id = ?",
              now + this.app.settings.activeWindowSeconds * 1000, row.id);
          }
        } else if (row.baselined_at === null && (!adapter.plugin || completePluginRead) &&
          !(adapter.baselineItems && Object.values(result.units).some((unit) => unit.outcome === "failed"))) {
          this.app.completeBaseline(row.id);
          affected.add(row.binding_id);
        }
      }

      const covered = subscriptions.map((s) => s.row);
      const failedSweep = !!adapter.plugin && group.state === "final-sweep" && !completePluginRead;
      if (adapter.plugin) this.applyPluginTerminal(group, current, adapter, result, completePluginRead, covered, affected, now);
      else this.applyTerminal(current, result, covered, affected);

      const failures = result.error || failedSweep ? current.failures + 1 : 0;
      const anyGap = Object.values(result.units).some((u) => u.outcome === "partial" || u.outcome === "failed");
      let health = anyGap || result.error || failedSweep ? "degraded" : "fresh";
      const liveSubscriptions = this.store.all<SubscriptionRow>("SELECT * FROM subscriptions WHERE group_id = ? AND state = 'active'", group.id);
      let nextCadence = this.cadence(current, adapter, liveSubscriptions, now);
      if (!activePolling && current.terminal && current.state === "active" && !wokeDuringRead) nextCadence *= 10;
      if (wokeDuringRead) {
        this.store.run("UPDATE checkpoints SET next_due_at = MIN(next_due_at, ?) WHERE group_id = ?", now, group.id);
      } else if (nextCadence < cadenceS) {
        this.store.run("UPDATE checkpoints SET next_due_at = MIN(next_due_at, ?) WHERE group_id = ?",
          now + nextCadence * 1000, group.id);
      }
      let nextRun = now + (activePolling ? nextCadence * 1000 : jitter(nextCadence * 1000));
      if (result.error) {
        if (result.error.kind === "auth") {
          health = "blocked";
          nextRun = now + AUTH_RETRY_MS;
        } else if (result.error.kind === "denied") {
          // Only this resource is refused; access can return (a permitted network, granted access),
          // so it backs off like a failing read instead of waiting a day like a sign-in.
          health = "blocked";
          nextRun = now + Math.min(MAX_BACKOFF_MS, cadenceS * 1000 * 2 ** failures);
        } else if (result.error.retryAfterS) {
          nextRun = now + result.error.retryAfterS * 1000;
        } else {
          nextRun = now + Math.min(MAX_BACKOFF_MS, cadenceS * 1000 * 2 ** failures);
        }
      } else if (failedSweep) {
        nextRun = now + Math.min(MAX_BACKOFF_MS, cadenceS * 1000 * 2 ** failures);
      }
      if (!failures && wokeDuringRead) nextRun = now;
      const dueTimes = this.store
        .all<{ next_due_at: number }>("SELECT next_due_at FROM checkpoints WHERE group_id = ? AND unit <> 'state'", group.id)
        .map((r) => r.next_due_at);
      if (!failures && dueTimes.length) nextRun = Math.min(nextRun, Math.max(now + adapter.defaults.minCadenceS * 1000, Math.min(...dueTimes)));
      const after = this.store.get<GroupRow>("SELECT * FROM collection_groups WHERE id = ?", group.id)!;
      // The final sweep runs right away, but a failing one backs off like any read.
      if (after.state === "final-sweep" && !failures) nextRun = now;
      else if (!failures && after.status_candidate) nextRun = Math.min(nextRun, now + STATUS_CONFIRM_MS);
      this.store.run(
        `UPDATE collection_groups SET cache_json = ?, failures = ?, health = ?, last_error = ?, next_run_at = ?, lease_owner = NULL, lease_until = NULL
         WHERE id = ?`,
        JSON.stringify(result.cache),
        failures,
        health,
        result.error ? `${result.error.kind}: ${result.error.message}`.slice(0, 500) : null,
        nextRun,
        group.id,
      );
      if (result.rateLimit) {
        this.store.run(
          `INSERT INTO budgets (provider, account, remaining, rate_limit, reset_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (provider, account) DO UPDATE SET remaining = excluded.remaining, rate_limit = excluded.rate_limit, reset_at = excluded.reset_at`,
          BUDGET_PROVIDER, Collector.budgetKey(group),
          result.rateLimit.remaining,
          result.rateLimit.limit,
          result.rateLimit.resetAt,
        );
      }
      return subscriptions.length > 0;
    });
    if (observed && result.evidence) {
      this.onEvidence({ type: group.source_type, key: group.source_key, url: group.source_url }, result);
    }
    if (result.error) this.log.warn(`read ${group.source_key}: ${result.error.kind} ${result.error.message}`);
    this.app.viewChanged();
    return affected;
  }

  private recordEvidence(group: GroupRow, watch: SubscriptionRow, snapshot: PullRequestEvidence | KindSnapshot, now: number): boolean {
    const kindBased = isKindSnapshot(snapshot);
    const fields: readonly string[] = kindBased ? coreFields(snapshot.kind, snapshot.kindVersion) : PR_EVIDENCE_UNITS;
    const record = snapshot as unknown as Record<string, { coverage: string; value?: unknown }>;
    const observedAt = snapshot.observedAt;
    const hash = fingerprint(JSON.parse(snapshotFingerprintInput(snapshot)) as Record<string, unknown>);
    const previous = json<{ head?: string; times?: Record<string, number>; state?: string; complete?: boolean }>(watch.evidence_clock_json, {});
    const headField = record["headSha"];
    const head = headField?.coverage === "complete" ? String(headField.value) : undefined;
    const stateField = record["state"];
    const state = stateField?.coverage === "complete" ? String(stateField.value) : undefined;
    const times = { ...previous.times };
    // Review and mergeability results belong to one head; a new head clears their read times.
    if ((!kindBased || snapshot.kind === "change") && (!head || head !== previous.head)) {
      delete times["mergeability"];
      delete times["reviewDecision"];
    }
    for (const field of fields) {
      if (record[field]?.coverage === "complete") times[field] = observedAt;
    }
    const complete = fields.every((field) => kindBased ? settled(record[field]) : record[field]?.coverage === "complete");
    this.store.run("UPDATE subscriptions SET evidence_clock_json = ? WHERE id = ?",
      JSON.stringify({ head, times, state: state ?? previous.state, complete }), watch.id);
    if (hash === watch.evidence_fingerprint) return false;
    const initial = complete && watch.baselined_at === null;
    const source = { type: group.source_type, key: group.source_key, url: group.source_url };
    const kind = initial ? "initial" : state && state !== "open" && state !== previous.state ? "terminal" : complete ? "snapshot" : "coverage-gap";
    const intermediate = kind === "snapshot" && previous.complete && head === previous.head && state === previous.state;
    const revision = watch.evidence_revision + 1;
    const evidenceRevision = `${watch.id}:${revision}`;
    const eventId = ulid(now);
    const observationId = ulid(now);
    const payload: Pick<StructuredDelivery, "events" | "evidence"> = {
      events: [{ id: eventId, watch: watch.id, generation: watch.generation, source, kind, category: "state", observedAt, evidenceRevision }],
      evidence: [{ revision: evidenceRevision, snapshot: snapshot as PullRequestEvidence, lastCompleteAt: times }],
    };
    this.store.run(
      `INSERT INTO observations (id, group_id, item_key, revision, kind, category, observed_at, summary_json, evidence_json)
       VALUES (?, ?, ?, ?, ?, 'state', ?, ?, ?)`,
      observationId, group.id, `evidence:${watch.id}`, revision, kind, observedAt,
      JSON.stringify({ what: kindBased ? `${snapshot.kind} evidence` : "pull request evidence", detail: kind, url: group.source_url, ...(intermediate ? { intermediate: 1 } : {}) }),
      JSON.stringify(payload),
    );
    this.store.run(
      `INSERT INTO events (id, subscription_id, generation, observation_id, urgency, state, created_at)
       VALUES (?, ?, ?, ?, 'immediate', 'pending', ?)`,
      eventId, watch.id, watch.generation, observationId, now,
    );
    this.store.run(
      "UPDATE subscriptions SET evidence_fingerprint = ?, evidence_revision = ?, baselined_at = COALESCE(baselined_at, ?) WHERE id = ?",
      hash, revision, initial ? observedAt : null, watch.id,
    );
    return true;
  }

  private applyTerminal(group: GroupRow, result: ReadResult, subscriptions: SubscriptionRow[], affected: Set<string>): void {
    if (result.error && !Object.keys(result.units).length) return;
    const terminal = result.terminal ?? null;
    if (!terminal) {
      if (group.terminal) this.store.run("UPDATE collection_groups SET terminal = NULL, state = 'active' WHERE id = ?", group.id);
      return;
    }
    if (group.state === "active" && group.terminal !== terminal) {
      this.store.run("UPDATE collection_groups SET terminal = ?, state = 'final-sweep' WHERE id = ?", terminal, group.id);
      return;
    }
    // After the final sweep, or in an active group whose terminal state is already
    // known (a member with a different condition keeps it read), matching
    // subscriptions complete, including ones added later.
    this.completeTerminal(group.id, this.matchTerminal(subscriptions, terminal, result.postMergeCIPending), affected);
  }

  private applyPluginTerminal(readGroup: GroupRow, current: GroupRow, adapter: SourceAdapter, result: ReadResult,
    complete: boolean, subscriptions: SubscriptionRow[], affected: Set<string>, now: number): void {
    const { terminal, terminalEvent } = result;
    const matching = terminal ? this.matchTerminal(subscriptions, terminal, result.postMergeCIPending) : [];

    if (readGroup.state !== "final-sweep") {
      if (!result.error && terminal && ((!result.postMergeCIPending && terminal !== current.terminal) || matching.length)) {
        this.store.run("UPDATE collection_groups SET terminal = ?, state = 'final-sweep' WHERE id = ?", terminal, current.id);
        // Watches whose first read finds the source already finished: the final read reports the
        // finish once, also to watches that keep following it with until: [].
        for (const subscription of subscriptions) {
          if (subscription.delivery !== "chat" || subscription.first_read_at !== null) continue;
          this.store.run(
            `INSERT OR IGNORE INTO observations (id, group_id, item_key, revision, kind, category, observed_at, summary_json, subscription_id)
             VALUES (?, ?, ?, ?, 'finished-on-add', '', ?, '{}', ?)`,
            ulid(now), current.id, `finished:${subscription.id}`, subscription.generation, now, subscription.id,
          );
        }
      } else if (complete && !terminal && current.terminal) {
        this.store.run("UPDATE collection_groups SET terminal = NULL, state = 'active' WHERE id = ?", current.id);
      }
      return;
    }

    if (!complete || !terminal || terminal !== readGroup.terminal || terminal !== current.terminal || current.state !== "final-sweep") {
      this.store.run("UPDATE collection_groups SET terminal = NULL, state = 'active' WHERE id = ?", current.id);
      return;
    }

    // The confirmation belongs only to generations captured before the final read started.
    // Store their transitions with completion in the same transaction, before delivery runs.
    // Watches that keep following the source (until: []) get only the report of a finish they
    // were added after.
    for (const subscription of subscriptions) {
      if (subscription.delivery !== "chat") continue;
      const completes = matching.includes(subscription);
      const marker = this.store.get<{ id: string }>(
        "SELECT id FROM observations WHERE group_id = ? AND item_key = ? AND kind = 'finished-on-add'", current.id, `finished:${subscription.id}`);
      if (!completes && !marker) continue;
      const changes = json<string[]>(subscription.changes_json, []);
      // A watch added to a source that had already finished hears about the finish once, even
      // when the source sends no terminal event.
      const finished = (!terminalEvent || !completes) && marker
        ? finishedEvent(adapter, changes, terminal, current, result.finishedReport) : undefined;
      // Reported once: a watch that stays active must not hear about the same finish again.
      if (marker && !completes) this.store.run("UPDATE observations SET kind = 'finished-on-add-reported' WHERE id = ?", marker.id);
      const event: { category: string; summary: Record<string, string | number>; urgency?: Urgency } | undefined =
        completes && terminalEvent && changes.includes(terminalEvent.category) ? terminalEvent : finished;
      if (event) {
        const { category, summary } = event;
        const policy = json<SubscriptionPolicy>(subscription.policy_json, {});
        const configured = policy.urgency?.[category] ?? event.urgency ?? adapter.urgency(category, summary, "transition");
        // A finished session learns that its source finished with its next turn; the panel shows it now.
        const urgency = this.finished(subscription.binding_id) && configured !== "passive" ? "low" : configured;
        const observation = ulid(now);
        this.store.run(
          `INSERT INTO observations (id, group_id, item_key, revision, kind, category, version, observed_at, summary_json, subscription_id)
           VALUES (?, ?, ?, ?, 'transition', ?, ?, ?, ?, ?)`,
          observation, current.id, `terminal:${subscription.id}`, subscription.generation, category, terminal, now, JSON.stringify(summary), subscription.id,
        );
        this.store.run(
          `INSERT INTO events (id, subscription_id, generation, observation_id, urgency, state, created_at)
           VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
          ulid(now), subscription.id, subscription.generation, observation, urgency, now,
        );
      }
    }
    this.completeTerminal(current.id, matching, affected);
  }

  /** The session's completion record has an outcome. */
  private finished(bindingId: string): boolean {
    return this.store.get<{ status: string }>("SELECT status FROM bindings WHERE id = ?", bindingId)?.status === "done";
  }

  private matchTerminal(subscriptions: SubscriptionRow[], terminal: string, postMergeCIPending = false): SubscriptionRow[] {
    return subscriptions.filter((subscription) => {
      const policy = json<SubscriptionPolicy>(subscription.policy_json, {});
      return policy.until?.includes(terminal) && (!postMergeCIPending || policy.postMergeCI === false);
    });
  }

  private completeTerminal(groupId: string, subscriptions: SubscriptionRow[], affected: Set<string>): void {
    for (const subscription of subscriptions) {
      this.store.run(
        "UPDATE subscriptions SET state = 'completed', end_reason = 'source-finished', ended_at = ?, revision = revision + 1 WHERE id = ?",
        this.clock.now(), subscription.id,
      );
      affected.add(subscription.binding_id);
    }
    const remaining = this.store.get<{ n: number }>(
      "SELECT count(*) AS n FROM subscriptions WHERE group_id = ? AND state IN ('active', 'paused', 'suspended')", groupId,
    )!.n;
    this.store.run("UPDATE collection_groups SET state = ?, completed_at = ? WHERE id = ?", remaining ? "active" : "completed", remaining ? null : this.clock.now(), groupId);
    this.app.refreshCadence(groupId);
  }
}

export function evidenceView(source: SourceEvidence["source"], result: ReadResult): SourceEvidence {
  const view: SourceEvidence = { source, snapshot: result.evidence ?? null };
  if (result.error) view.error = { ...result.error, message: result.error.message.slice(0, 500) };
  if (Buffer.byteLength(JSON.stringify(view)) <= MAX_FRAME_BYTES - 1024) return view;
  return { source, snapshot: null, error: { kind: "server", message: "Typed evidence exceeds the IPC size limit" } };
}

/** The generic report of a finish: the status the source last showed, or the terminal state. */
function finishedEvent(adapter: SourceAdapter, changes: readonly string[], terminal: string, group: GroupRow,
  report: ReadResult["finishedReport"]): { category: string; summary: Record<string, string | number>; urgency?: Urgency } | undefined {
  // The source's own report, such as a failed run with its failing jobs, when the watch selected its category.
  if (report && changes.includes(report.category)) return report;
  const category = changes.includes("state") ? "state" : adapter.units.map((unit) => unit.category).find((candidate) => changes.includes(candidate));
  if (!category) return undefined;
  const label = group.status_json ? safeStatus(json<SourceStatus>(group.status_json, undefined as never))?.label : undefined;
  return { category, summary: { what: "finished", detail: label ?? terminal } };
}

function deferredEvidence(source: SourceEvidence["source"], kind: "auth" | "rate-limit", message: string, retryAt: number, now: number): SourceEvidence {
  return { source, snapshot: null, error: { kind, message, retryAfterS: Math.ceil((retryAt - now) / 1000) } };
}

function jitter(ms: number): number {
  return Math.round(ms * (0.9 + Math.random() * 0.2));
}

/** The immutable payload of an item change; status changes are not items. */
function itemPayload(observation: DiffObservation, projection: Record<string, unknown> | undefined): StructuredItem | undefined {
  const op = ITEM_OPS[observation.kind];
  if (!op || observation.itemKey === "status" || observation.unit === "status") return undefined;
  const content = projection ?? {};
  const truncated = Buffer.byteLength(JSON.stringify(content)) > MAX_ITEM_PROJECTION_BYTES;
  return {
    op,
    key: observation.itemKey,
    unit: observation.unit,
    category: observation.category,
    ...(observation.version !== undefined ? { version: observation.version } : {}),
    itemRevision: observation.revision,
    ...(observation.actor ? { actor: observation.actor } : {}),
    ...(observation.occurredAt !== undefined ? { occurredAt: observation.occurredAt } : {}),
    summary: observation.summary,
    projection: truncated ? {} : content,
    ...(truncated ? { projectionTruncated: true as const } : {}),
  };
}

/** Wait until every promise settled or `ms` passed. */
export async function settleWithin(promises: Array<Promise<unknown>>, ms: number): Promise<void> {
  if (!promises.length) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.allSettled(promises),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
}
