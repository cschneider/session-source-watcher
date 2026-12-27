// SPDX-License-Identifier: Apache-2.0
import type { Clock } from "../core/clock.js";
import { shortId, ulid } from "../core/ids.js";
import { POST_MERGE_CI_ITEM, POST_MERGE_CI_LABELS, type PostMergeCIState, type SubscriptionPolicy, type Urgency } from "../core/model.js";
import type { ItemWrite } from "../core/diff.js";
import { ERR, MAX_FRAME_BYTES, RemoteError } from "../protocol/connection.js";
import type {
  AckParams,
  BindParams,
  PendingView,
  PruneParams,
  PruneResult,
  WatchAddParams,
  WatchRef,
  WatchUpdateParams,
  StructuredSupport,
  WatchView,
} from "../protocol/methods.js";
import { json, type Store } from "../store/store.js";
import { readableUrl, safeIcon, safeStatus, type IconPart, type SourceStatus } from "../core/source.js";
import { accountRef, RESOLVE_DEADLINE_MS, withDeadline, type SourceRegistry } from "./registry.js";
import type { AccountRef } from "../core/source.js";
import type { Settings } from "./settings.js";
import type { BindingRow, CheckpointRow, EventRow, GroupRow, ItemRow, ObservationRow, PacketRow, SubscriptionRow } from "./rows.js";

export type Actor = { role: "user" } | { role: "agent"; bindingId: string };

export const AGENT_QUOTA = 20;
export const AGENT_DEFAULT_EXPIRY_MS = 7 * 24 * 3_600_000;
export const AGENT_MAX_EXPIRY_MS = 30 * 24 * 3_600_000;
/** How long a removal can be undone. */
export const RESTORE_WINDOW_MS = 60_000;
const REFRESH_INTERVAL_MS = 10_000;
const UPDATE_FIELDS = { what: 80, detail: 160, quote: 240, actor: 80 } as const;
const MAX_UPDATE_URL_LENGTH = 2_000;

function updatePreview(summary: Record<string, string | number>): NonNullable<WatchView["latestUpdate"]>["summary"] {
  const preview: NonNullable<WatchView["latestUpdate"]>["summary"] = {};
  for (const key of ["what", "detail", "quote", "actor"] as const) {
    const value = summary[key];
    if (typeof value !== "string" || !value) continue;
    const limit = UPDATE_FIELDS[key];
    preview[key] = value.length <= limit ? value : value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
  }
  return preview;
}

function updateUrl(value: string | number | undefined, source: string): string {
  if (typeof value !== "string" || value.length > MAX_UPDATE_URL_LENGTH) return source;
  const url = URL.parse(value);
  return url && (url.protocol === "https:" || url.protocol === "http:") ? value : source;
}

/** A group of an account, named plainly or qualified by server (`<server>/<account>`, see qualifiedAccount). */
const ACCOUNT_MATCH = "(account = ? OR substr(budget_key, instr(budget_key, ':') + 1) = ?)";

export function watchLabel(id: string): string {
  return `w-${shortId(id)}`;
}

export function sourceLabel(key: string, url?: string, type?: string): string {
  if (url && type && !type.includes(".")) return readableUrl(url);
  return key.startsWith("github.com/") ? key.slice("github.com/".length) : key;
}

function toMs(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  return typeof value === "number" ? value : Date.parse(value);
}

function iso(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

function refuse(message: string, code: number = ERR.refused): RemoteError {
  return new RemoteError(code, message);
}

/** Changes to bindings and watches; listeners wake the collector and delivery. */
export type ChangeListener = (kind: "watches" | "events" | "binding", bindingId?: string) => void;

export class App {
  private readonly listeners: ChangeListener[] = [];
  private readonly lastRefresh = new Map<string, number>();
  private readonly lastAuthRetry = new Map<string, number>();

  constructor(
    readonly store: Store,
    readonly sources: SourceRegistry,
    readonly clock: Clock,
    readonly settings: Settings,
  ) {}

  private defaultCadence(type: string, fallback: number): number {
    return this.settings.pollSeconds[type] ?? fallback;
  }

  usesActivePolling(type: string): boolean {
    return this.sources.has(type) && this.sources.get(type).activePolling === true;
  }

  onChange(listener: ChangeListener): void {
    this.listeners.push(listener);
  }

  emit(kind: "watches" | "events" | "binding", bindingId?: string): void {
    for (const listener of this.listeners) listener(kind, bindingId);
    this.viewChanged();
  }

  /** How long `add` waits for a new chat watch's first read; 0 returns at once. */
  firstReadWaitMs = 0;

  private viewRevision = 0;
  private readonly viewWaiters = new Set<() => void>();

  /** Something a watch list shows may have changed: wake clients waiting in `watch.changed`. */
  viewChanged(): void {
    this.viewRevision++;
    for (const wake of [...this.viewWaiters]) wake();
  }

  /**
   * Resolve with the view revision once it is newer than `after`, or after `timeoutMs`. Watch-list
   * clients wait here instead of polling, so a read's result shows as soon as it is committed.
   */
  waitForViewChange(after: number, timeoutMs: number): Promise<number> {
    if (after !== this.viewRevision) return Promise.resolve(this.viewRevision);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.viewWaiters.delete(done);
        resolve(this.viewRevision);
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      this.viewWaiters.add(done);
    });
  }

  private audit(actor: Actor | "system", action: string, subscriptionId: string | null, detail: unknown): void {
    const name = actor === "system" ? "system" : actor.role === "user" ? "user" : `agent:${actor.bindingId}`;
    this.store.run(
      "INSERT INTO audit (id, at, actor, action, subscription_id, detail_json) VALUES (?, ?, ?, ?, ?, ?)",
      ulid(),
      this.clock.now(),
      name,
      action,
      subscriptionId,
      JSON.stringify(detail ?? {}),
    );
  }

  // ---- bindings -------------------------------------------------------

  bind(params: BindParams): { bindingId: string; epoch: number } {
    const now = this.clock.now();
    return this.store.tx(() => {
      const existing = this.store.get<BindingRow>(
        "SELECT * FROM bindings WHERE harness = ? AND host_id = ? AND native_session_id = ?",
        params.harness,
        params.hostId,
        params.nativeSessionId,
      );
      if (existing) {
        this.store.run(
          `UPDATE bindings SET status = CASE WHEN status IN ('archived', 'done') THEN status ELSE 'connected' END,
             status_since = CASE WHEN status IN ('archived', 'done', 'connected') THEN status_since ELSE ? END,
             tier = ?, label = COALESCE(?, label), connection_epoch = connection_epoch + 1, last_seen_at = ?, revision = revision + 1
           WHERE id = ?`,
          now,
          params.tier,
          params.label,
          now,
          existing.id,
        );
        return { bindingId: existing.id, epoch: existing.connection_epoch + 1 };
      }
      const id = ulid(now);
      this.store.run(
        `INSERT INTO bindings (id, harness, host_id, native_session_id, label, tier, status, busy, connection_epoch, last_seen_at, revision, status_since)
         VALUES (?, ?, ?, ?, ?, ?, 'connected', 0, 1, ?, 1, ?)`,
        id,
        params.harness,
        params.hostId,
        params.nativeSessionId,
        params.label,
        params.tier,
        now,
        now,
      );
      return { bindingId: id, epoch: 1 };
    });
  }

  /**
   * Applies a session state. A done session continues on a new turn (`busy`) or when the completion
   * record reopens (`resumed` from the completion signal); an adapter's `resumed` only reconciles
   * archiving and leaves a done session done, so reconnects and reopened windows keep it done.
   */
  lifecycle(bindingId: string, state: "connected" | "busy" | "idle" | "disconnected" | "archived" | "done" | "resumed", origin: "adapter" | "completion" = "adapter", at?: number): void {
    const now = this.clock.now();
    // A turn starts when the adapter observed it, never in the future.
    const turnStart = Math.min(at ?? now, now);
    if (state === "resumed" && origin === "adapter" &&
      this.store.get<{ status: string }>("SELECT status FROM bindings WHERE id = ?", bindingId)?.status === "done") {
      this.store.run("UPDATE bindings SET last_seen_at = ? WHERE id = ?", now, bindingId);
      this.emit("binding", bindingId);
      return;
    }
    // Archived sessions keep their watches suspended. Done sessions keep watching, since their
    // sources may still change; both share the archived expiry clock.
    const resume = () => {
      this.store.run("UPDATE bindings SET status = 'connected', status_since = CASE WHEN status = 'connected' THEN status_since ELSE ? END, last_seen_at = ? WHERE id = ?", now, now, bindingId);
      this.store.run("UPDATE subscriptions SET state = 'active', revision = revision + 1 WHERE binding_id = ? AND state = 'suspended'", bindingId);
    };
    let watchesChanged = state === "archived" || state === "done" || state === "resumed";
    this.store.tx(() => {
      switch (state) {
        case "busy":
          // A new turn in a done session means it continues.
          if (this.store.get<{ status: string }>("SELECT status FROM bindings WHERE id = ?", bindingId)?.status === "done") {
            resume();
            watchesChanged = true;
          }
          this.store.run("UPDATE bindings SET busy = 1, turn_started_at = ?, last_seen_at = ? WHERE id = ?", turnStart, now, bindingId);
          break;
        case "idle":
          this.store.run("UPDATE bindings SET busy = 0, last_seen_at = ? WHERE id = ?", now, bindingId);
          break;
        case "connected":
          this.store.run("UPDATE bindings SET status = 'connected', status_since = CASE WHEN status = 'connected' THEN status_since ELSE ? END, last_seen_at = ? WHERE id = ? AND status NOT IN ('archived', 'done')", now, now, bindingId);
          break;
        case "disconnected":
          this.store.run(
            `UPDATE bindings SET status = CASE WHEN status IN ('archived', 'done') THEN status ELSE 'disconnected' END,
               status_since = CASE WHEN status IN ('archived', 'done', 'disconnected') THEN status_since ELSE ? END, busy = 0, last_seen_at = ? WHERE id = ?`,
            now,
            now,
            bindingId,
          );
          break;
        case "archived":
        case "done":
          // Archiving a done session keeps the expiry clock it started when it was marked done.
          this.store.run(
            "UPDATE bindings SET status = ?, status_since = CASE WHEN status IN ('archived', 'done') THEN status_since ELSE ? END, busy = 0, last_seen_at = ? WHERE id = ?",
            state, now, now, bindingId,
          );
          if (state === "archived") {
            this.store.run("UPDATE subscriptions SET state = 'suspended', revision = revision + 1 WHERE binding_id = ? AND state = 'active'", bindingId);
          } else {
            this.activateSuspended(bindingId, now);
          }
          break;
        case "resumed":
          resume();
          break;
      }
    });
    this.emit("binding", bindingId);
    if (watchesChanged) this.emit("watches", bindingId);
  }

  resolveBinding(actor: Actor, session: string | undefined): BindingRow {
    if (actor.role === "agent") {
      const binding = this.store.get<BindingRow>("SELECT * FROM bindings WHERE id = ?", actor.bindingId);
      if (!binding) throw refuse("This session is not bound to the watcher.", ERR.unauthorized);
      if (session !== undefined && session !== binding.id && session !== binding.native_session_id) {
        throw refuse("A session can only manage its own watches.", ERR.unauthorized);
      }
      return binding;
    }
    if (!session) {
      const bindings = this.store.all<BindingRow>("SELECT * FROM bindings WHERE status <> 'ended' ORDER BY last_seen_at DESC");
      if (bindings.length === 1) return bindings[0]!;
      throw refuse("Name the session with --session; see `ssw sessions`.", ERR.params);
    }
    const matches = this.store.all<BindingRow>(
      "SELECT * FROM bindings WHERE id = ? OR native_session_id = ? OR (length(?) >= 8 AND (id LIKE ? || '%' OR native_session_id LIKE ? || '%'))",
      session,
      session,
      session,
      session,
      session,
    );
    if (matches.length !== 1) throw refuse(matches.length ? `Session "${session}" is ambiguous.` : `No session "${session}".`, ERR.notFound);
    return matches[0]!;
  }

  sessions(): Array<{ id: string; harness: string; session: string; label: string | null; status: string; lastSeen: string | null; watches: number }> {
    return this.store
      .all<BindingRow & { watches: number }>(
        `SELECT b.*, (SELECT count(*) FROM subscriptions s WHERE s.binding_id = b.id AND s.state <> 'removed') AS watches
         FROM bindings b ORDER BY last_seen_at DESC`,
      )
      .map((b) => ({
        id: b.id,
        harness: b.harness,
        session: b.native_session_id,
        label: b.label,
        status: b.status,
        lastSeen: iso(b.last_seen_at),
        watches: b.watches,
      }));
  }

  // ---- watches --------------------------------------------------------

  private findSubscription(binding: BindingRow, watch: string): SubscriptionRow {
    const suffix = watch.startsWith("w-") ? watch.slice(2).toUpperCase() : watch.toUpperCase();
    const rows = this.store.all<SubscriptionRow>(
      "SELECT * FROM subscriptions WHERE binding_id = ? AND state <> 'removed' AND (id = ? OR id LIKE '%' || ?)",
      binding.id,
      watch,
      suffix,
    );
    if (rows.length !== 1) throw refuse(rows.length ? `Watch "${watch}" is ambiguous.` : `No watch "${watch}" in this session.`, ERR.notFound);
    return rows[0]!;
  }

  private checkRevision(subscription: SubscriptionRow, expected: number | undefined): void {
    if (expected !== undefined && expected !== subscription.revision) {
      throw new RemoteError(ERR.conflict, `Watch changed since revision ${expected}; current revision is ${subscription.revision}.`, this.view(subscription));
    }
  }

  async resolveSource(source: WatchAddParams["source"]) {
    const raw = typeof source === "string" ? source : source.url;
    const type = typeof source === "string" ? undefined : source.type;
    // Canonicalization of a plugin source runs in another process and may read the provider.
    const controller = new AbortController();
    let resolved: Awaited<ReturnType<SourceRegistry["resolve"]>>;
    try {
      resolved = await withDeadline(this.sources.resolve(raw, type, controller.signal), RESOLVE_DEADLINE_MS, controller, "Resolving the source");
    } catch (error) {
      throw refuse(error instanceof Error ? error.message : String(error), ERR.params);
    }
    const disabled = this.sourceDisabled(resolved.adapter.type);
    if (disabled) throw refuse(disabled);
    return resolved;
  }

  async resolveAccount({ adapter, locator, url }: Awaited<ReturnType<SourceRegistry["resolve"]>>): Promise<AccountRef> {
    const controller = new AbortController();
    try {
      return accountRef(adapter, await withDeadline(adapter.resolveAccount(locator, controller.signal), RESOLVE_DEADLINE_MS, controller, "Resolving the account"));
    } catch (error) {
      throw refuse(`Cannot read ${url}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async add(actor: Actor, params: WatchAddParams): Promise<WatchView & { created: boolean }> {
    const binding = this.resolveBinding(actor, params.session);
    const resolved = await this.resolveSource(params.source);
    const { adapter, key, locator, url } = resolved;
    const delivery = params.delivery ?? "chat";
    const support = delivery === "structured" && actor.role === "agent" ? this.structuredSupport(binding.id) : undefined;
    if (delivery === "structured") {
      if (actor.role !== "agent" || !support) {
        throw refuse("Structured delivery requires a bound adapter with a registered receiver.");
      }
      if (params.baseline === "assess") throw refuse("Structured delivery delivers snapshots, not historical assessment.");
      const gap = structuredGap(adapter.type, adapter.evidenceKind, support);
      if (gap) throw refuse(gap);
    }
    const { account, budgetKey } = await this.resolveAccount(resolved);

    const changes = params.changes ?? [...adapter.categories];
    const unknown = changes.filter((change) => !adapter.categories.includes(change));
    if (unknown.length) throw refuse(`Unknown change categories: ${unknown.join(", ")}. Use ${adapter.categories.join(", ")}.`, ERR.params);

    const policy: SubscriptionPolicy = {};
    if (params.policy?.cadenceS !== undefined) policy.cadenceS = Math.max(adapter.defaults.minCadenceS, params.policy.cadenceS);
    policy.until = params.policy?.until ?? [...adapter.defaults.until];
    if (params.policy?.urgency) policy.urgency = params.policy.urgency as Record<string, Urgency>;
    if (params.policy?.postMergeCI !== undefined) policy.postMergeCI = params.policy.postMergeCI;

    const now = this.clock.now();
    let expiresAt = toMs(params.policy?.expiresAt);
    if (expiresAt !== undefined && (!Number.isFinite(expiresAt) || expiresAt <= now)) throw refuse("expiresAt must be in the future.", ERR.params);
    if (actor.role === "agent") {
      const max = Math.min(AGENT_MAX_EXPIRY_MS, adapter.maxExpiryS !== undefined ? adapter.maxExpiryS * 1000 : Infinity);
      expiresAt = Math.min(expiresAt ?? now + Math.min(AGENT_DEFAULT_EXPIRY_MS, max), now + max);
    }

    const result = this.store.tx(() => {
      if (delivery === "structured" && (!this.structuredAvailable(binding.id) ||
          this.store.get<BindingRow>("SELECT * FROM bindings WHERE id = ?", binding.id)?.connection_epoch !== binding.connection_epoch)) {
        throw refuse("The structured receiver disconnected during enrollment.");
      }
      let group = this.store.get<GroupRow>(
        "SELECT * FROM collection_groups WHERE source_type = ? AND source_key = ? AND account = ?",
        adapter.type,
        key,
        account,
      );
      if (!group) {
        const id = ulid(now);
        this.store.run(
          `INSERT INTO collection_groups (id, source_type, source_key, source_url, locator_json, account, state, cadence_s, next_run_at, health, budget_key)
           VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, 'stale', ?)`,
          id,
          adapter.type,
          key,
          url,
          JSON.stringify(locator),
          account,
          this.defaultCadence(adapter.type, adapter.defaults.cadenceS),
          now,
          budgetKey,
        );
        group = this.store.get<GroupRow>("SELECT * FROM collection_groups WHERE id = ?", id)!;
      } else if (group.budget_key !== budgetKey) {
        this.store.run("UPDATE collection_groups SET budget_key = ? WHERE id = ?", budgetKey, group.id);
      }
      if (group.state === "completed" || group.health === "blocked") {
        this.store.run(
          "UPDATE collection_groups SET state = 'active', terminal = NULL, completed_at = NULL, health = 'stale', failures = 0, next_run_at = ? WHERE id = ?",
          now,
          group.id,
        );
      }

      const existing = this.store.get<SubscriptionRow>(
        "SELECT * FROM subscriptions WHERE binding_id = ? AND group_id = ? AND state <> 'removed'",
        binding.id,
        group.id,
      );
      if (existing && existing.delivery !== delivery) {
        throw refuse(`A ${existing.delivery} watch already exists for this source in this binding.`, ERR.conflict);
      }
      const expired = existing && (existing.state === "expired" ||
        (existing.expires_at !== null && existing.expires_at <= now && ["active", "paused"].includes(existing.state)));
      if (existing && !expired && (delivery === "structured" || existing.state !== "completed")) {
        return { subscription: existing, created: false };
      }
      if (existing) this.store.run("UPDATE subscriptions SET state = 'removed', generation = generation + 1, end_reason = 'replaced', ended_at = ? WHERE id = ?", now, existing.id);

      const tombstone = this.store.get<{ removed_by: string }>(
        "SELECT removed_by FROM tombstones WHERE binding_id = ? AND group_id = ?",
        binding.id,
        group.id,
      );
      if (actor.role === "agent" && tombstone?.removed_by === "user") {
        throw refuse(`The user removed the watch on ${sourceLabel(key, group.source_url, group.source_type)}. Ask the user before watching it again.`);
      }
      if (actor.role === "agent") {
        const count = this.store.get<{ n: number }>(
          "SELECT count(*) AS n FROM subscriptions WHERE binding_id = ? AND origin = 'agent' AND state IN ('active', 'paused', 'suspended')",
          binding.id,
        )!.n;
        if (count >= AGENT_QUOTA) throw refuse(`This session already has ${AGENT_QUOTA} agent-created watches. Remove some first.`);
      }
      this.store.run("DELETE FROM tombstones WHERE binding_id = ? AND group_id = ?", binding.id, group.id);

      const id = ulid(now);
      const hasRead = this.store.get<{ n: number }>("SELECT count(*) AS n FROM checkpoints WHERE group_id = ?", group.id)!.n > 0;
      this.store.run(
        `INSERT INTO subscriptions (id, binding_id, group_id, changes_json, policy_json, origin, reason, baseline, state, generation, revision, baselined_at, expires_at, created_at, active_until, delivery, structured_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, NULL, ?, ?, ?, ?, ?)`,
        id,
        binding.id,
        group.id,
        JSON.stringify(changes),
        JSON.stringify(policy),
        actor.role,
        params.reason,
        params.baseline ?? "current",
        this.liveState(binding.id),
        expiresAt,
        now,
        this.usesActivePolling(adapter.type) ? now + this.settings.activeWindowSeconds * 1000 : null,
        delivery,
        support?.version ?? null,
      );
      // A source that reports items at baseline needs a read made for this watch, not stored
      // items from an earlier one (such as a run's previous attempt before a re-run).
      if (hasRead && !adapter.baselineItems && !adapter.plugin) this.completeBaseline(id);
      this.refreshCadence(group.id);
      // Plugin and structured watches need a read that actually includes the new subscription.
      if (adapter.plugin || this.usesActivePolling(adapter.type) || delivery === "structured") this.scheduleWake(group.id, now);
      this.audit(actor, "watch.add", id, { source: key, changes, reason: params.reason });
      return { subscription: this.store.get<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", id)!, created: true };
    });
    this.emit("watches", binding.id);
    if (result.created) this.emit("events", binding.id);
    // Changes are reported against the first read, so a state that already holds when the watch
    // starts (checks passed, ready to merge) never becomes an update. Return that read instead.
    if (result.created && result.subscription.delivery === "chat") await this.awaitFirstRead(result.subscription.id);
    const subscription = this.store.get<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", result.subscription.id) ?? result.subscription;
    const view = this.view(subscription);
    if (adapter.plugin && result.created && delivery === "chat") {
      // The shared display status is debounced and may still describe an earlier read.
      delete view.status;
      const status = safeStatus(json<SourceStatus | undefined>(subscription.first_read_status_json, undefined));
      if (status) view.status = status;
      view.icon = status?.icon.length ? [...status.icon] : safeIcon(adapter.icon);
      view.checkedAt = iso(subscription.first_read_at);
    }
    return { ...view, created: result.created };
  }

  /** Wait, up to `firstReadWaitMs` of wall time, until the watch's source has a completed read. */
  private async awaitFirstRead(subscriptionId: string): Promise<void> {
    const deadline = Date.now() + this.firstReadWaitMs;
    for (;;) {
      const subscription = this.store.get<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", subscriptionId);
      if (!subscription || subscription.state !== "active" || this.view(subscription).checkedAt !== null) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await this.waitForViewChange(this.viewRevision, remaining);
    }
  }

  /** Record the baseline of a subscription; with `assess`, existing items become events once. */
  completeBaseline(subscriptionId: string): void {
    const now = this.clock.now();
    const subscription = this.store.get<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", subscriptionId);
    if (!subscription || subscription.delivery !== "chat" || subscription.baselined_at !== null) return;
    const group = this.store.get<GroupRow>("SELECT * FROM collection_groups WHERE id = ?", subscription.group_id)!;
    const adapter = this.sources.has(group.source_type) ? this.sources.get(group.source_type) : undefined;
    let selected: Set<string> | undefined;
    if (subscription.baseline !== "assess" && adapter?.baselineItems) {
      const rows = this.store.all<ItemRow>("SELECT * FROM items WHERE group_id = ? AND removed = 0", group.id);
      selected = new Set(adapter.baselineItems(new Map(rows.map((row) => [row.item_key, {
        projection: json<Record<string, unknown>>(row.projection_json, {}),
        summary: json<Record<string, string | number>>(row.summary_json, {}),
      }]))));
    }
    if (adapter && (subscription.baseline === "assess" || selected?.size)) {
      const changes = json<string[]>(subscription.changes_json, []);
      const policy = json<SubscriptionPolicy>(subscription.policy_json, {});
      const items = this.store.all<ItemRow>("SELECT * FROM items WHERE group_id = ? AND removed = 0", group.id)
        .filter((item) => !selected || selected.has(item.item_key));
      for (const item of items) {
        if (item.item_key === POST_MERGE_CI_ITEM && policy.postMergeCI === false) continue;
        const summary = json<Record<string, string | number>>(item.summary_json, {});
        const category = String(summary["category"] ?? "");
        if (!category || !changes.includes(category)) continue;
        let observation = this.store.get<{ id: string }>(
          "SELECT id FROM observations WHERE group_id = ? AND item_key = ? AND revision = ? AND kind = 'existing'",
          group.id,
          item.item_key,
          item.revision,
        );
        if (!observation) {
          const id = ulid(now);
          this.store.run(
            `INSERT INTO observations (id, group_id, item_key, revision, kind, category, observed_at, summary_json)
             VALUES (?, ?, ?, ?, 'existing', ?, ?, ?)`,
            id,
            group.id,
            item.item_key,
            item.revision,
            category,
            now,
            item.summary_json,
          );
          observation = { id };
        }
        const urgency = policy.urgency?.[category] ?? adapter.urgency(category, summary, "existing");
        this.store.run(
          `INSERT OR IGNORE INTO events (id, subscription_id, generation, observation_id, urgency, state, created_at)
           VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
          ulid(now),
          subscription.id,
          subscription.generation,
          observation.id,
          urgency === "passive" ? "batched" : urgency,
          now,
        );
      }
    }
    this.store.run("UPDATE subscriptions SET baselined_at = ? WHERE id = ?", now, subscription.id);
  }

  /** The state a watch takes when it becomes live: archived sessions keep theirs suspended. */
  private liveState(bindingId: string): "active" | "suspended" {
    const status = this.store.get<{ status: string }>("SELECT status FROM bindings WHERE id = ?", bindingId)?.status;
    return status === "archived" ? "suspended" : "active";
  }

  /** Make a session's suspended watches active again and read them soon. Returns how many changed. */
  private activateSuspended(bindingId: string, now: number): number {
    const rows = this.store.all<SubscriptionRow>("SELECT * FROM subscriptions WHERE binding_id = ? AND state = 'suspended'", bindingId);
    if (!rows.length) return 0;
    this.store.run("UPDATE subscriptions SET state = 'active', revision = revision + 1 WHERE binding_id = ? AND state = 'suspended'", bindingId);
    for (const groupId of new Set(rows.map((row) => row.group_id))) {
      this.reopenGroup(groupId, now);
      this.store.run("UPDATE collection_groups SET next_run_at = ? WHERE id = ? AND state = 'active'", now, groupId);
      this.refreshCadence(groupId);
    }
    return rows.length;
  }

  /** A completed group polls again once one of its watches is live again. */
  reopenGroup(groupId: string, now: number): void {
    this.store.run(
      "UPDATE collection_groups SET state = 'active', terminal = NULL, completed_at = NULL, health = 'stale', failures = 0, next_run_at = ? WHERE id = ? AND state = 'completed'",
      now, groupId,
    );
  }

  /**
   * Expire watches of sessions archived or disconnected for too long, and complete groups no
   * watch needs once removals can no longer be undone. Returns the bindings whose watches changed.
   */
  sweepLifecycle(now: number): Set<string> {
    const day = 86_400_000;
    const affected = new Set<string>();
    const rules: Array<[string, string, string, number]> = [
      // Paused watches stay paused when the session is archived or done, but expire on the same clock.
      ["archived", "'active', 'suspended', 'paused'", "session-archived", this.settings.archivedWatchExpiryDays],
      ["done", "'active', 'suspended', 'paused'", "session-done", this.settings.archivedWatchExpiryDays],
      ["disconnected", "'active', 'paused'", "session-gone", this.settings.disconnectedWatchExpiryDays],
    ];
    this.store.tx(() => {
      // Done sessions keep watching; this lifts the suspension earlier releases applied to them.
      for (const { id } of this.store.all<{ id: string }>(
        "SELECT DISTINCT b.id FROM bindings b JOIN subscriptions s ON s.binding_id = b.id WHERE b.status = 'done' AND s.state = 'suspended'",
      )) {
        if (this.activateSuspended(id, now)) affected.add(id);
      }
      for (const [status, states, reason, days] of rules) {
        const rows = this.store.all<SubscriptionRow>(
          `SELECT s.* FROM subscriptions s JOIN bindings b ON b.id = s.binding_id
           WHERE b.status = ? AND COALESCE(b.status_since, b.last_seen_at) <= ? AND s.state IN (${states})`,
          status, now - days * day,
        );
        for (const subscription of rows) {
          this.store.run(
            "UPDATE subscriptions SET state = 'expired', end_reason = ?, ended_at = ?, generation = generation + 1, revision = revision + 1 WHERE id = ?",
            reason, now, subscription.id,
          );
          this.invalidateUnsent(subscription.id);
          this.audit({ role: "user" }, "watch.expire", subscription.id, { reason });
          this.refreshCadence(subscription.group_id);
          affected.add(subscription.binding_id);
        }
      }
      this.store.run(
        `UPDATE collection_groups SET state = 'completed', completed_at = ?, lease_owner = NULL, lease_until = NULL
         WHERE state <> 'completed'
           AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.group_id = collection_groups.id
             AND (s.state IN ('active', 'paused', 'suspended') OR COALESCE(s.ended_at, s.created_at) > ?))`,
        now, now - RESTORE_WINDOW_MS,
      );
    });
    return affected;
  }

  /** Watches no longer needed: of long-archived or disconnected sessions, or already finished. */
  prune(actor: Actor, params: PruneParams): PruneResult {
    const dryRun = params.dryRun ?? true;
    // An agent prunes only its own session's agent-added watches, like watch.remove; by source is CLI/UI only.
    if (actor.role === "agent" && params.source !== undefined) throw refuse("Only the user can prune by source.", ERR.unauthorized);
    const agentOnly = actor.role === "agent";
    const binding = actor.role === "agent" || params.session !== undefined ? this.resolveBinding(actor, params.session) : undefined;
    const now = this.clock.now();
    const before = now - (params.olderThan ? parseDuration(params.olderThan) : 0);
    const rows = this.store.all<SubscriptionRow & { b_status: string; since: number; source_key: string; source_url: string; source_type: string }>(
      `SELECT s.*, b.status AS b_status, COALESCE(b.status_since, b.last_seen_at) AS since, g.source_key, g.source_url, g.source_type
       FROM subscriptions s JOIN bindings b ON b.id = s.binding_id JOIN collection_groups g ON g.id = s.group_id
       WHERE s.state <> 'removed' AND (? IS NULL OR s.binding_id = ?) AND (? = 0 OR s.origin = 'agent')
         AND (? IS NULL OR g.source_key = ? OR g.source_url = ? OR s.id = ? OR s.id LIKE '%' || upper(?))
       ORDER BY s.created_at`,
      binding?.id ?? null, binding?.id ?? null, agentOnly ? 1 : 0,
      params.source ?? null, params.source ?? null, params.source ?? null, params.source ?? null,
      (params.source ?? "").replace(/^w-/, ""),
    );
    const candidates: PruneResult["candidates"] = {};
    const chosen: Array<[typeof rows[number], string]> = [];
    for (const row of rows) {
      let reason: string | undefined;
      let since = row.since;
      if (row.state === "expired" || row.state === "completed") {
        reason = "finished";
        since = row.ended_at ?? row.created_at;
      } else if (row.b_status === "archived") reason = "session-archived";
      else if (row.b_status === "done") reason = "session-done";
      else if (row.b_status === "disconnected") reason = "session-gone";
      if (!reason || since > before) continue;
      if (!dryRun && params.watches && !params.watches.includes(watchLabel(row.id))) continue;
      (candidates[reason] ??= []).push({
        watch: watchLabel(row.id), session: row.binding_id, source: sourceLabel(row.source_key, row.source_url, row.source_type),
        state: row.state, ...(row.end_reason ? { endReason: row.end_reason } : {}), since: iso(since)!,
      });
      chosen.push([row, reason]);
    }
    if (dryRun) return { dryRun, candidates, removed: 0 };
    const bindings = new Set<string>();
    this.store.tx(() => {
      for (const [row, reason] of chosen) {
        this.removeSubscription(actor, row.binding_id, row, `pruned:${reason}`);
        bindings.add(row.binding_id);
      }
    });
    for (const id of bindings) this.emit("watches", id);
    return { dryRun, candidates, removed: chosen.length };
  }

  refreshCadence(groupId: string): void {
    const group = this.store.get<GroupRow>("SELECT * FROM collection_groups WHERE id = ?", groupId);
    // A watch of an uninstalled plugin type keeps its cadence until the type returns.
    if (!group || !this.sources.has(group.source_type)) return;
    const adapter = this.sources.get(group.source_type);
    const policies = this.store
      .all<{ policy_json: string }>("SELECT policy_json FROM subscriptions WHERE group_id = ? AND state = 'active'", groupId)
      .map((row) => json<SubscriptionPolicy>(row.policy_json, {}));
    const defaultCadence = this.defaultCadence(group.source_type, adapter.defaults.cadenceS);
    const cadence = Math.max(adapter.defaults.minCadenceS,
      policies.length ? Math.min(...policies.map((policy) => policy.cadenceS ?? defaultCadence)) : defaultCadence);
    this.store.run("UPDATE collection_groups SET cadence_s = ? WHERE id = ?", cadence, groupId);
    if (cadence < group.cadence_s) {
      const now = this.clock.now();
      this.store.run("UPDATE collection_groups SET next_run_at = MIN(next_run_at, ?) WHERE id = ? AND failures = 0", now, groupId);
      this.store.run("UPDATE checkpoints SET next_due_at = MIN(next_due_at, ?) WHERE group_id = ?", now, groupId);
    }
  }

  private scheduleWake(groupId: string, now: number): void {
    this.store.run("UPDATE collection_groups SET next_run_at = MIN(next_run_at, ?) WHERE id = ? AND failures = 0", now, groupId);
    this.store.run("UPDATE checkpoints SET next_due_at = MIN(next_due_at, ?) WHERE group_id = ?", now, groupId);
  }

  /** A user retries a source that failed authentication: its account's sign-in gap is cleared once. */
  retryAccount: (type: string, account: string, budgetKey: string | null) => void = () => {};

  private retryAuth(groupId: string, now: number): number {
    if ((this.lastAuthRetry.get(groupId) ?? -Infinity) > now - REFRESH_INTERVAL_MS) return 0;
    const group = this.store.get<{ source_type: string; account: string; budget_key: string | null }>(
      `SELECT source_type, account, budget_key FROM collection_groups WHERE id = ? AND state <> 'completed'
         AND (last_error LIKE 'auth:%' OR last_error LIKE 'denied:%')`, groupId);
    const scheduled = group ? this.store.run("UPDATE collection_groups SET next_run_at = ? WHERE id = ?", now, groupId) : 0;
    if (scheduled && group) {
      this.retryAccount(group.source_type, group.account, group.budget_key);
      this.lastAuthRetry.set(groupId, now);
      this.store.run("UPDATE checkpoints SET next_due_at = ? WHERE group_id = ?", now, groupId);
    }
    return scheduled;
  }

  wake(actor: Actor, params: WatchRef): WatchView {
    const binding = this.resolveBinding(actor, params.session);
    const view = this.store.tx(() => {
      const subscription = this.findSubscription(binding, params.watch);
      this.checkRevision(subscription, params.expectedRevision);
      const group = this.store.get<GroupRow>("SELECT * FROM collection_groups WHERE id = ?", subscription.group_id)!;
      if (subscription.state !== "active" || !this.usesActivePolling(group.source_type)) {
        throw refuse("Only active watches whose source supports active polling can be woken.");
      }
      const now = this.clock.now();
      this.store.run("UPDATE subscriptions SET active_until = ?, revision = revision + 1 WHERE id = ?",
        now + this.settings.activeWindowSeconds * 1000, subscription.id);
      this.scheduleWake(group.id, now);
      this.retryAuth(group.id, now);
      this.audit(actor, "watch.wake", subscription.id, {});
      return this.view(this.store.get<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", subscription.id)!);
    });
    this.emit("watches", binding.id);
    return view;
  }

  update(actor: Actor, params: WatchUpdateParams): WatchView {
    const binding = this.resolveBinding(actor, params.session);
    const view = this.store.tx(() => {
      const subscription = this.findSubscription(binding, params.watch);
      this.checkRevision(subscription, params.expectedRevision);
      const group = this.store.get<GroupRow>("SELECT * FROM collection_groups WHERE id = ?", subscription.group_id)!;
      if (!this.sources.has(group.source_type)) throw refuse(`Source type ${group.source_type} is not installed; pause or remove the watch instead.`);
      const adapter = this.sources.get(group.source_type);
      const changes = params.changes ?? json<string[]>(subscription.changes_json, []);
      const unknown = changes.filter((change) => !adapter.categories.includes(change));
      if (unknown.length) throw refuse(`Unknown change categories: ${unknown.join(", ")}.`, ERR.params);
      const policy = json<SubscriptionPolicy>(subscription.policy_json, {});
      let expiresAt = subscription.expires_at;
      if (params.policy) {
        if (params.policy.cadenceS !== undefined) policy.cadenceS = Math.max(adapter.defaults.minCadenceS, params.policy.cadenceS);
        if (params.policy.until) policy.until = params.policy.until;
        if (params.policy.urgency) policy.urgency = params.policy.urgency as Record<string, Urgency>;
        if (params.policy.postMergeCI !== undefined) policy.postMergeCI = params.policy.postMergeCI;
        const requested = toMs(params.policy.expiresAt);
        if (requested !== undefined) {
          const now = this.clock.now();
          if (!Number.isFinite(requested) || requested <= now) throw refuse("expiresAt must be in the future.", ERR.params);
          const max = Math.min(AGENT_MAX_EXPIRY_MS, adapter.maxExpiryS !== undefined ? adapter.maxExpiryS * 1000 : Infinity);
          expiresAt = actor.role === "agent" ? Math.min(requested, now + max) : requested;
        }
      }
      this.store.run(
        `UPDATE subscriptions SET changes_json = ?, policy_json = ?, reason = COALESCE(?, reason), expires_at = ?,
           evidence_fingerprint = CASE WHEN state = 'expired' AND delivery = 'structured' THEN NULL ELSE evidence_fingerprint END,
           end_reason = CASE WHEN state = 'expired' THEN NULL ELSE end_reason END,
           ended_at = CASE WHEN state = 'expired' THEN NULL ELSE ended_at END,
           state = CASE WHEN state = 'expired' THEN ? ELSE state END, revision = revision + 1 WHERE id = ?`,
        JSON.stringify(changes),
        JSON.stringify(policy),
        params.reason,
        expiresAt,
        this.liveState(subscription.binding_id),
        subscription.id,
      );
      // Renewing an expired watch makes it live again, so its group, completed meanwhile, polls again.
      if (subscription.state === "expired") this.reopenGroup(group.id, this.clock.now());
      this.refreshCadence(group.id);
      if (subscription.state === "expired" && subscription.delivery === "structured") this.scheduleWake(group.id, this.clock.now());
      if (params.policy?.postMergeCI !== undefined && subscription.state === "active") this.scheduleWake(group.id, this.clock.now());
      this.audit(actor, "watch.update", subscription.id, { changes, policy });
      return this.view(this.store.get<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", subscription.id)!);
    });
    this.emit("watches", binding.id);
    return view;
  }

  private invalidateUnsent(subscriptionId: string): void {
    this.store.run(
      "UPDATE events SET state = 'invalidated' WHERE subscription_id = ? AND state = 'pending' AND packet_id IS NULL",
      subscriptionId,
    );
  }

  setPaused(actor: Actor, params: WatchRef, paused: boolean): WatchView {
    const binding = this.resolveBinding(actor, params.session);
    const view = this.store.tx(() => {
      const subscription = this.findSubscription(binding, params.watch);
      this.checkRevision(subscription, params.expectedRevision);
      if (paused && subscription.state === "active") {
        this.store.run("UPDATE subscriptions SET state = 'paused', generation = generation + 1, revision = revision + 1 WHERE id = ?", subscription.id);
        this.invalidateUnsent(subscription.id);
      } else if (!paused && subscription.state === "paused") {
        this.store.run("UPDATE subscriptions SET state = ?, revision = revision + 1, evidence_fingerprint = NULL WHERE id = ?",
          this.liveState(subscription.binding_id), subscription.id);
        if (subscription.delivery === "structured") this.scheduleWake(subscription.group_id, this.clock.now());
      } else if (!paused && subscription.state === "suspended" && actor.role === "user") {
        // The user resumes a watch an archived session suspended; it reads right away.
        const now = this.clock.now();
        this.store.run("UPDATE subscriptions SET state = 'active', revision = revision + 1 WHERE id = ?", subscription.id);
        this.reopenGroup(subscription.group_id, now);
        this.store.run("UPDATE collection_groups SET next_run_at = ? WHERE id = ? AND state = 'active'", now, subscription.group_id);
      } else {
        throw refuse(`Watch ${watchLabel(subscription.id)} is ${subscription.state}.`);
      }
      this.refreshCadence(subscription.group_id);
      this.audit(actor, paused ? "watch.pause" : "watch.resume", subscription.id, {});
      return this.view(this.store.get<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", subscription.id)!);
    });
    this.emit("watches", binding.id);
    return view;
  }

  remove(actor: Actor, params: WatchRef): { removed: string } {
    const binding = this.resolveBinding(actor, params.session);
    const label = this.store.tx(() => {
      const subscription = this.findSubscription(binding, params.watch);
      this.checkRevision(subscription, params.expectedRevision);
      return this.removeSubscription(actor, binding.id, subscription, "removed");
    });
    this.emit("watches", binding.id);
    return { removed: label };
  }

  /** Remove a watch so that the same kind of actor can restore it within the undo window. */
  private removeSubscription(actor: Actor, bindingId: string, subscription: SubscriptionRow, reason: string): string {
    {
      this.store.run(
        "UPDATE subscriptions SET state = 'removed', generation = generation + 1, revision = revision + 1, end_reason = ?, ended_at = ? WHERE id = ?",
        reason, this.clock.now(), subscription.id,
      );
      // Unsent changes are held, not discarded, so Undo can bring all of them back; retention
      // discards them once the undo window has passed.
      this.store.run(
        "UPDATE events SET state = 'held' WHERE subscription_id = ? AND state = 'pending' AND packet_id IS NULL",
        subscription.id,
      );
      this.store.run(
        `INSERT INTO tombstones (binding_id, group_id, removed_by, removed_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (binding_id, group_id) DO UPDATE SET removed_by = excluded.removed_by, removed_at = excluded.removed_at`,
        bindingId,
        subscription.group_id,
        actor.role,
        this.clock.now(),
      );
      this.refreshCadence(subscription.group_id);
      this.audit(actor, "watch.remove", subscription.id, { previous: subscription.state, previousReason: subscription.end_reason, previousEndedAt: subscription.ended_at, reason });
      return watchLabel(subscription.id);
    }
  }

  /**
   * Undo a removal made by the same kind of actor within a minute: the watch returns in its
   * previous state with its unsent changes, and the removal no longer blocks the agent.
   */
  restore(actor: Actor, params: WatchRef): WatchView {
    const binding = this.resolveBinding(actor, params.session);
    const now = this.clock.now();
    const view = this.store.tx(() => {
      const suffix = params.watch.startsWith("w-") ? params.watch.slice(2).toUpperCase() : params.watch.toUpperCase();
      const subscription = this.store.get<SubscriptionRow>(
        "SELECT * FROM subscriptions WHERE binding_id = ? AND state = 'removed' AND (id = ? OR id LIKE '%' || ?) ORDER BY id DESC LIMIT 1",
        binding.id,
        params.watch,
        suffix,
      );
      if (!subscription) throw refuse(`No removed watch "${params.watch}" in this session.`, ERR.notFound);
      const name = actor.role === "user" ? "user" : `agent:${actor.bindingId}`;
      const removal = this.store.get<{ at: number; actor: string; detail_json: string }>(
        "SELECT at, actor, detail_json FROM audit WHERE subscription_id = ? AND action = 'watch.remove' ORDER BY at DESC, id DESC LIMIT 1",
        subscription.id,
      );
      if (!removal || removal.at < now - RESTORE_WINDOW_MS || removal.actor !== name) {
        throw refuse(`The removal of ${watchLabel(subscription.id)} can no longer be undone.`, ERR.refused);
      }
      const detail = json<{ previous?: string; previousReason?: string | null; previousEndedAt?: number | null }>(removal.detail_json, {});
      const recorded = ["active", "paused", "suspended", "completed", "expired"].includes(detail.previous ?? "") ? detail.previous! : "active";
      const previous = recorded === "active" ? this.liveState(binding.id) : recorded;
      const live = ["active", "paused", "suspended"].includes(previous);
      this.store.run(
        "UPDATE subscriptions SET state = ?, generation = generation + 1, revision = revision + 1, end_reason = ?, ended_at = ? WHERE id = ?",
        previous, live ? null : detail.previousReason ?? null, live ? null : detail.previousEndedAt ?? subscription.ended_at, subscription.id,
      );
      if (live) this.reopenGroup(subscription.group_id, now);
      const generation = this.store.get<{ generation: number }>("SELECT generation FROM subscriptions WHERE id = ?", subscription.id)!.generation;
      this.store.run(
        `UPDATE events SET state = 'superseded'
         WHERE subscription_id = ? AND state IN ('held', 'pending', 'queued', 'delivered', 'unacknowledged')
           AND observation_id IN (
             SELECT o.id FROM observations o JOIN collection_groups g ON g.id = o.group_id
             WHERE o.group_id = ? AND o.item_key = 'status' AND o.kind = 'transition'
               AND json_extract(o.summary_json, '$.what') = 'status'
               AND o.revision < json_extract(g.status_json, '$.revision')
           )`,
        subscription.id, subscription.group_id,
      );
      // Held events take the watch's new generation so delivery can pick them up.
      this.store.run(
        "UPDATE events SET generation = ?, state = 'pending' WHERE subscription_id = ? AND state = 'held'",
        generation,
        subscription.id,
      );
      // The watch is removed only once at a time, so the tombstone belongs to this removal.
      this.store.run("DELETE FROM tombstones WHERE binding_id = ? AND group_id = ?", binding.id, subscription.group_id);
      this.refreshCadence(subscription.group_id);
      if (subscription.delivery === "structured" && previous === "active") {
        // A packet from the removed generation may have been invalidated rather than held.
        this.store.run("UPDATE subscriptions SET evidence_fingerprint = NULL WHERE id = ?", subscription.id);
        this.scheduleWake(subscription.group_id, now);
      }
      this.audit(actor, "watch.restore", subscription.id, { state: previous });
      return this.view(this.store.get<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", subscription.id)!);
    });
    this.emit("watches", binding.id);
    return view;
  }

  structuredAvailable: (bindingId: string) => boolean = () => false;
  structuredSupport: (bindingId: string) => StructuredSupport | undefined = () => undefined;
  /** The sign-in gap of an account read by a plugin source; set by the plugin manager. */
  /** Why a source type's reads and new watches are refused, or undefined when it is enabled. */
  sourceDisabled: (type: string) => string | undefined = () => undefined;
  accountGap: (type: string, account: string, budgetKey?: string | null) => { plugin: string; hint: string; message?: string } | undefined = () => undefined;

  /** Read watches of source types that were missing, such as a reinstalled plugin's, right away. */
  wakeInstalled(types: readonly string[]): void {
    if (!types.length) return;
    for (const type of types) {
      for (const { id } of this.store.all<{ id: string }>("SELECT id FROM collection_groups WHERE source_type = ? AND state <> 'completed'", type)) {
        this.refreshCadence(id);
      }
    }
    const marks = types.map(() => "?").join(", ");
    const woken = this.store.run(
      `UPDATE collection_groups SET next_run_at = ?, failures = 0, health = 'stale', last_error = NULL
       WHERE source_type IN (${marks}) AND state <> 'completed' AND last_error LIKE 'unavailable: source type %'`,
      this.clock.now(), ...types,
    );
    if (woken) this.emit("watches");
  }

  /** Bring reads of these types and account forward, as after a sign-in. */
  wakeAccount(types: readonly string[], account: string): void {
    if (!types.length) return;
    const now = this.clock.now();
    const marks = types.map(() => "?").join(", ");
    this.store.tx(() => {
      this.store.run(
        `UPDATE collection_groups SET next_run_at = ?, failures = 0, health = CASE WHEN health = 'blocked' THEN 'stale' ELSE health END
         WHERE source_type IN (${marks}) AND ${ACCOUNT_MATCH} AND state <> 'completed'`,
        now, ...types, account, account,
      );
      this.store.run(
        `UPDATE checkpoints SET next_due_at = ? WHERE group_id IN (SELECT id FROM collection_groups WHERE source_type IN (${marks}) AND ${ACCOUNT_MATCH})`,
        now, ...types, account, account,
      );
    });
    this.emit("watches");
  }

  view(subscription: SubscriptionRow): WatchView {
    const group = this.store.get<GroupRow>("SELECT * FROM collection_groups WHERE id = ?", subscription.group_id)!;
    const firstReadPending = subscription.first_read_at === null && subscription.state === "active" &&
      this.sources.has(group.source_type) && !!this.sources.get(group.source_type).plugin;
    const changes = json<string[]>(subscription.changes_json, []);
    const policy = json<SubscriptionPolicy>(subscription.policy_json, {});
    const latest = changes.length ? this.store.get<Pick<ObservationRow, "observed_at" | "kind" | "category" | "summary_json">>(
      `SELECT observed_at, kind, category, summary_json FROM observations
       WHERE group_id = ? AND category IN (${changes.map(() => "?").join(",")})
         AND (subscription_id IS NULL OR subscription_id = ?)
         AND (? OR item_key <> ?)
         AND kind IN ('created', 'updated', 'removed', 'transition')
       ORDER BY observed_at DESC, occurred_at DESC, id DESC LIMIT 1`,
      group.id, ...changes, subscription.id, policy.postMergeCI !== false ? 1 : 0, POST_MERGE_CI_ITEM,
    ) : undefined;
    const latestSummary = latest ? json<Record<string, string | number>>(latest.summary_json, {}) : undefined;
    const threadRoot = this.sources.has(group.source_type) && this.sources.get(group.source_type).evidenceKind?.kind === "thread"
      ? this.store.get<Pick<ItemRow, "summary_json">>(
        `SELECT summary_json FROM items WHERE group_id = ? AND removed = 0
         AND json_extract(summary_json, '$.url') = ?
         AND json_type(summary_json, '$.quote') = 'text' AND json_extract(summary_json, '$.quote') <> ''
         ORDER BY item_key LIMIT 1`,
        group.id, group.source_url,
      ) : undefined;
    const rootPreview = threadRoot ? updatePreview(json<Record<string, string | number>>(threadRoot.summary_json, {})) : undefined;
    const checkpoints = this.store.all<CheckpointRow>("SELECT * FROM checkpoints WHERE group_id = ?", group.id);
    const counts = this.store.get<{ pending: number; deliveryGaps: number }>(
      `SELECT count(*) FILTER (WHERE state IN ('pending', 'queued', 'delivered')) AS pending,
              count(*) FILTER (WHERE state = 'unacknowledged') AS deliveryGaps
       FROM events WHERE subscription_id = ? AND urgency <> 'passive'`,
      subscription.id,
    )!;
    const pr = this.store.get<ItemRow>("SELECT * FROM items WHERE group_id = ? AND item_key = 'pr'", group.id);
    const prProjection = pr ? json<Record<string, unknown>>(pr.projection_json, {}) : undefined;
    const headRef = String(prProjection?.["headRef"] ?? "") || undefined;
    const prSummary = pr ? json<Record<string, unknown>>(pr.summary_json, {}) : undefined;
    const headRepo = String(prSummary?.["headRepo"] ?? "") || undefined;
    const commitCount = prSummary?.["commitCount"];
    const lastRead = checkpoints.reduce<number | null>((max, row) => (row.complete_through !== null && (max === null || row.complete_through > max) ? row.complete_through : max), null);
    // The status kept by the collector, which only changes after complete reads.
    const stored = group.status_json ? safeStatus(json<SourceStatus>(group.status_json, undefined as never)) : undefined;
    let icon: IconPart[] = [];
    try {
      icon = safeIcon(this.sources.get(group.source_type).icon);
    } catch {
      icon = [];
    }
    // The authoritative PR lifecycle stays visible even when a separate CI read has a gap.
    const merged = group.source_type === "github.pull_request" && prProjection?.["state"] === "merged";
    const status: SourceStatus | undefined = merged && stored?.state !== "merged"
      ? { state: "merged", label: "Merged", tone: "done", turn: "none", icon } : stored;
    const ciRow = merged && policy.postMergeCI !== false
      ? this.store.get<Pick<ItemRow, "projection_json">>("SELECT projection_json FROM items WHERE group_id = ? AND item_key = ? AND removed = 0", group.id, POST_MERGE_CI_ITEM)
      : undefined;
    const ci = ciRow ? json<Record<string, unknown>>(ciRow.projection_json, {}) : undefined;
    const ciState = ci?.["state"];
    const postMergeCI: WatchView["postMergeCI"] = typeof ciState === "string" && Object.hasOwn(POST_MERGE_CI_LABELS, ciState) ? {
      state: ciState as PostMergeCIState,
      label: POST_MERGE_CI_LABELS[ciState as PostMergeCIState],
      ...(typeof ci?.["sha"] === "string" && ci["sha"] ? { sha: ci["sha"] } : {}),
      ...(typeof ci?.["branch"] === "string" && ci["branch"] ? { branch: ci["branch"] } : {}),
      ...(typeof ci?.["target"] === "string" && ci["target"].startsWith("https://") ? { url: ci["target"] } : {}),
    } : undefined;
    const signIn = this.accountGap(group.source_type, group.account, group.budget_key);
    const disabled = group.state !== "completed" ? this.sourceDisabled(group.source_type) : undefined;
    let coverage = coverageText(checkpoints);
    if (disabled) coverage = `source disabled: ${disabled}`;
    else if (signIn) coverage = `sign-in required for ${group.account}: ${signIn.hint}`;
    else if (!this.sources.has(group.source_type)) coverage = `unavailable: source type ${group.source_type} is not installed`;
    else if (firstReadPending) coverage = group.health === "degraded" ? `first read pending; ${coverage}` : "first read pending";
    return {
      id: subscription.id,
      label: watchLabel(subscription.id),
      source: { type: group.source_type, key: group.source_key, url: group.source_url },
      ...(signIn ? { signIn: { plugin: signIn.plugin, account: group.account, hint: signIn.hint, ...(signIn.message ? { message: signIn.message } : {}) } } : {}),
      changes,
      delivery: subscription.delivery,
      ...(subscription.delivery === "structured" ? {
        structuredBaseline: subscription.baselined_at === null ? "unverified" : "verified",
        ...(() => {
          const support = this.structuredSupport(subscription.binding_id);
          if (!support) return { deliveryGap: "Structured receiver is not connected" };
          let kind: { kind: string; kindVersion: number } | undefined;
          try {
            kind = this.sources.get(group.source_type).evidenceKind;
          } catch {
            kind = undefined;
          }
          const gap = subscription.structured_version === 2 && support.version === 1
            ? "Structured receiver negotiated only pull request packets"
            : structuredGap(group.source_type, kind, support);
          return gap ? { deliveryGap: gap } : {};
        })(),
      } : {}),
      origin: subscription.origin as "user" | "agent",
      reason: subscription.reason,
      ...(subscription.end_reason && ["expired", "completed", "removed"].includes(subscription.state) ? { endReason: subscription.end_reason } : {}),
      state: subscription.state,
      health: group.health,
      ...watchProblem(group.last_error),
      revision: subscription.revision,
      expiresAt: iso(subscription.expires_at),
      until: policy.until ?? [],
      checkedAt: iso(firstReadPending ? null : lastRead),
      ...(!firstReadPending && rootPreview?.quote ? { threadContext: {
        quote: rootPreview.quote,
        ...(rootPreview.actor ? { actor: rootPreview.actor } : {}),
      } } : {}),
      ...(!firstReadPending && latest && latestSummary ? { latestUpdate: {
        observedAt: new Date(latest.observed_at).toISOString(),
        kind: latest.kind,
        category: latest.category,
        summary: updatePreview(latestSummary),
        url: updateUrl(latestSummary["url"], group.source_url),
      } } : {}),
      ...(!disabled && subscription.state === "active" && group.health !== "blocked" && this.usesActivePolling(group.source_type)
        ? { polling: subscription.active_until !== null && subscription.active_until > this.clock.now()
            ? { state: "active" as const, activeUntil: new Date(subscription.active_until).toISOString() }
            : { state: "sleeping" as const } }
        : {}),
      ...(!disabled && subscription.state === "active" && group.state !== "completed" &&
        (subscription.expires_at === null || subscription.expires_at > this.clock.now())
        ? { nextCheck: group.lease_until !== null && group.lease_until > this.clock.now()
            ? { state: "checking" as const }
            : { state: "scheduled" as const, at: new Date(group.next_run_at).toISOString() } }
        : {}),
      coverage,
      ...counts,
      headRef,
      headRepo,
      ...(typeof commitCount === "number" ? { commitCount } : {}),
      ...(postMergeCI ? { postMergeCI } : {}),
      ...(!firstReadPending && status ? { status } : {}),
      icon: !firstReadPending && status?.icon.length ? [...status.icon] : icon,
    };
  }

  list(
    actor: Actor,
    session?: string,
  ): { watches: WatchView[]; removed: Array<{ source: string; url: string; removedBy: string; removedAt: string | null; watch?: string; undoable: boolean }>; latestUpdatesOmitted?: number; threadContextsOmitted?: number } {
    const binding = this.resolveBinding(actor, session);
    const actorName = actor.role === "user" ? "user" : `agent:${actor.bindingId}`;
    const watches = this.store
      .all<SubscriptionRow>("SELECT * FROM subscriptions WHERE binding_id = ? AND state <> 'removed' ORDER BY created_at", binding.id)
      .map((row) => this.view(row));
    const removed = this.store
      .all<{ source_key: string; source_url: string; source_type: string; removed_by: string; removed_at: number; watch: string | null; removal_actor: string | null }>(
        `SELECT g.source_key, g.source_url, g.source_type, t.removed_by, t.removed_at, w.id AS watch,
           (SELECT a.actor FROM audit a WHERE a.subscription_id = w.id AND a.action = 'watch.remove' ORDER BY a.at DESC, a.id DESC LIMIT 1) AS removal_actor
         FROM tombstones t JOIN collection_groups g ON g.id = t.group_id
         LEFT JOIN subscriptions w ON w.id = (SELECT s.id FROM subscriptions s WHERE s.binding_id = t.binding_id AND s.group_id = t.group_id AND s.state = 'removed' ORDER BY s.id DESC LIMIT 1)
         WHERE t.binding_id = ? AND t.removed_at >= ? ORDER BY t.removed_at DESC LIMIT 20`,
        binding.id,
        this.clock.now() - RESTORE_WINDOW_MS,
      )
      .map((row) => ({
        source: sourceLabel(row.source_key, row.source_url, row.source_type),
        url: row.source_url,
        removedBy: row.removed_by,
        removedAt: iso(row.removed_at),
        ...(row.watch ? { watch: row.watch } : {}),
        // Only the kind of actor asking may undo its own removal.
        undoable: !!row.watch && row.removed_at >= this.clock.now() - RESTORE_WINDOW_MS && row.removal_actor === actorName,
      }));
    const result = { watches, removed };
    // Reserve room for the JSON-RPC envelope. If previews would overflow the frame, keep the watches.
    const budget = MAX_FRAME_BYTES - 1024;
    let remaining = budget - Buffer.byteLength(JSON.stringify(result));
    if (remaining >= 0) return result;
    let latestUpdatesOmitted = 0;
    let threadContextsOmitted = 0;
    for (let i = watches.length - 1; i >= 0 && remaining < 0; i--) {
      const watch = watches[i]!;
      if (watch.latestUpdate) {
        remaining += Buffer.byteLength(`,"latestUpdate":${JSON.stringify(watch.latestUpdate)}`);
        delete watch.latestUpdate;
        latestUpdatesOmitted++;
      }
      if (remaining < 0 && watch.threadContext) {
        remaining += Buffer.byteLength(`,"threadContext":${JSON.stringify(watch.threadContext)}`);
        delete watch.threadContext;
        threadContextsOmitted++;
      }
    }
    return { ...result, ...(latestUpdatesOmitted ? { latestUpdatesOmitted } : {}), ...(threadContextsOmitted ? { threadContextsOmitted } : {}) };
  }

  pending(actor: Actor, session?: string): PendingView {
    const binding = this.resolveBinding(actor, session);
    const events = this.store
      .all<EventRow & { kind: string; category: string; summary_json: string; close_reason: string | null; packet_state: string | null }>(
        `SELECT e.*, o.kind, o.category, o.summary_json, p.close_reason, p.state AS packet_state FROM events e
           JOIN subscriptions s ON s.id = e.subscription_id
           JOIN observations o ON o.id = e.observation_id
           LEFT JOIN packets p ON p.id = e.packet_id
         WHERE s.binding_id = ? AND e.state IN ('pending', 'queued', 'delivered', 'unacknowledged')
         ORDER BY CASE WHEN e.urgency = 'passive' THEN 2 WHEN e.state = 'unacknowledged' THEN 0 ELSE 1 END,
                  e.created_at DESC
         LIMIT 200`,
        binding.id,
      )
      .map((row) => ({
        id: row.id,
        watch: watchLabel(row.subscription_id),
        state: row.state === "unacknowledged" ? (row.close_reason === "undeliverable" ? "undeliverable" : "unconfirmed") :
          row.packet_state === "unconfirmed" ? "reconciling" : row.state === "delivered" ? "admitted" : row.state,
        urgency: row.urgency,
        kind: row.kind,
        category: row.category,
        summary: json<Record<string, string | number>>(row.summary_json, {}),
        packet: row.packet_id,
        deferUntil: iso(row.defer_until),
      }));
    const history = this.store
      .all<EventRow & { summary_json: string }>(
        `SELECT e.*, o.summary_json FROM events e
           JOIN subscriptions s ON s.id = e.subscription_id
           JOIN observations o ON o.id = e.observation_id
         WHERE s.binding_id = ? AND e.state = 'superseded' AND o.item_key = 'status'
           AND o.kind = 'transition' AND json_extract(o.summary_json, '$.what') = 'status'
         ORDER BY e.created_at DESC LIMIT 200`,
        binding.id,
      )
      .map((row) => ({
        id: row.id,
        watch: watchLabel(row.subscription_id),
        summary: json<Record<string, string | number>>(row.summary_json, {}),
      }));
    const packets = this.store
      .all<PacketRow>(
        "SELECT * FROM packets WHERE binding_id = ? AND (state <> 'closed' OR close_reason IN ('unconfirmed', 'undeliverable')) ORDER BY created_at DESC LIMIT 20",
        binding.id,
      )
      .map((row) => ({ id: row.id, state: row.state, title: row.title, closeReason: row.close_reason }));
    return { events, packets, history };
  }

  // The protocol-1 acknowledgment is only a structured receiver's delivery receipt.
  ack(actor: Actor & { role: "agent" }, params: AckParams): { assessed: number; packetClosed: boolean } {
    const packet = params.packet
      ? this.store.get<PacketRow>("SELECT * FROM packets WHERE id = ? AND binding_id = ?", params.packet, actor.bindingId)
      : undefined;
    if (params.packet && !packet) throw refuse(`No watcher message ${params.packet} in this session.`, ERR.notFound);
    if (packet?.delivery !== "structured" || params.chatOnly) throw refuse("Chat delivery is confirmed by the session host; no assessment is needed.");
    if (params.outcome !== "handled" || !params.events?.length || !this.structuredAvailable(actor.bindingId)) {
      throw refuse("A structured delivery receipt requires exact event IDs and an active structured receiver.", ERR.params);
    }
    const ids = new Set(params.events);
    const payload = JSON.parse(packet.structured_json!) as { events: { id: string }[] };
    if (ids.size !== params.events.length || ids.size !== payload.events.length || payload.events.some(({ id }) => !ids.has(id))) {
      throw refuse("A structured delivery receipt must cover the entire packet.", ERR.params);
    }
    if (packet.state === "closed") return { assessed: 0, packetClosed: false };
    this.store.tx(() => {
      this.store.run("UPDATE events SET state = 'acknowledged' WHERE packet_id = ? AND state IN ('queued', 'delivered')", packet.id);
      this.store.run("UPDATE packets SET state = 'closed', close_reason = 'delivered', closed_at = ? WHERE id = ?", this.clock.now(), packet.id);
    });
    this.emit("events", actor.bindingId);
    return { assessed: ids.size, packetClosed: true };
  }

  // ---- own writes -----------------------------------------------------

  /**
   * Read every active watch of a session now, as the panel's refresh button asks. Sources backing
   * off after a rate limit keep their retry time. Only a user can retry authentication
   * failures; a refresh within ten seconds of the previous one does nothing.
   */
  refresh(actor: Actor, session: string | undefined): { refreshed: number; resumed: number; suspended: number } {
    const binding = this.resolveBinding(actor, session);
    const now = this.clock.now();
    const refreshKey = `${actor.role}:${binding.id}`;
    const countSuspended = () =>
      this.store.get<{ n: number }>("SELECT count(*) AS n FROM subscriptions WHERE binding_id = ? AND state = 'suspended'", binding.id)!.n;
    if ((this.lastRefresh.get(refreshKey) ?? 0) > now - REFRESH_INTERVAL_MS) return { refreshed: 0, resumed: 0, suspended: countSuspended() };
    this.lastRefresh.set(refreshKey, now);
    // A user's refresh asks for current data, so it lifts an archived session's suspension; user
    // pauses stay. An agent's refresh leaves suspended watches as they are.
    let woken = 0;
    const resumed = actor.role === "user" ? this.store.tx(() => this.activateSuspended(binding.id, now)) : 0;
    if (resumed) this.audit(actor, "watch.resume", null, { session: binding.id, reason: "refresh", watches: resumed });
    // A user's refresh also wakes sleeping watches of sources that poll faster while active.
    if (actor.role === "user") {
      this.store.tx(() => {
        for (const row of this.store.all<{ id: string; group_id: string; source_type: string }>(
          `SELECT s.id, s.group_id, g.source_type FROM subscriptions s JOIN collection_groups g ON g.id = s.group_id
           WHERE s.binding_id = ? AND s.state = 'active' AND g.state = 'active' AND (s.active_until IS NULL OR s.active_until <= ?)`,
          binding.id, now,
        )) {
          if (!this.usesActivePolling(row.source_type)) continue;
          this.store.run("UPDATE subscriptions SET active_until = ?, revision = revision + 1 WHERE id = ?",
            now + this.settings.activeWindowSeconds * 1000, row.id);
          this.scheduleWake(row.group_id, now);
          woken++;
        }
      });
    }
    let refreshed = this.store.run(
      `UPDATE collection_groups SET next_run_at = ?
       WHERE state = 'active'
         AND id IN (SELECT group_id FROM subscriptions WHERE binding_id = ? AND state = 'active')
         AND (failures = 0 OR (last_error NOT LIKE 'rate-limit:%' AND last_error NOT LIKE 'auth:%'))`,
      now,
      binding.id,
    );
    if (actor.role === "user") {
      const groups = this.store.all<{ id: string }>(
        `SELECT DISTINCT g.id FROM collection_groups g JOIN subscriptions s ON s.group_id = g.id
         WHERE s.binding_id = ? AND s.state = 'active' AND g.state <> 'completed'
           AND g.last_error LIKE 'auth:%'`,
        binding.id,
      );
      for (const group of groups) refreshed += this.retryAuth(group.id, now);
    }
    // Every unit, not only the state: checks and comments may not be due yet.
    this.store.run(
      `UPDATE checkpoints SET next_due_at = ?
       WHERE group_id IN (SELECT g.id FROM collection_groups g JOIN subscriptions s ON s.group_id = g.id
                          WHERE s.binding_id = ? AND s.state = 'active' AND g.next_run_at = ?)`,
      now,
      binding.id,
      now,
    );
    if (refreshed || resumed || woken) this.emit("watches");
    return { refreshed, resumed, suspended: countSuspended() };
  }

  status(): Record<string, unknown> {
    const count = (sql: string) => this.store.get<{ n: number }>(sql)!.n;
    const now = this.clock.now();
    const collectors = this.store.all<{ source_key: string; source_url: string; source_type: string; health: string; state: string; next_run_at: number; last_error: string | null; account: string; polled: number; cadence_s: number; lease_until: number | null }>(
      `SELECT g.source_key, g.source_url, g.source_type, g.health, g.state, g.next_run_at, g.last_error, g.account, g.cadence_s, g.lease_until,
              EXISTS (SELECT 1 FROM subscriptions s WHERE s.group_id = g.id AND s.state = 'active') AS polled
       FROM collection_groups g WHERE g.state <> 'completed' ORDER BY g.source_key`,
    ).map((row) => {
      // A disabled source's collectors are not polled on purpose: neither due nor overdue.
      const polled = !!row.polled && !this.sourceDisabled(row.source_type);
      return {
      source: sourceLabel(row.source_key, row.source_url, row.source_type),
      type: row.source_type,
      account: row.account,
      state: polled ? row.state : row.polled ? "disabled" : "idle",
      health: row.health,
      nextRun: polled ? iso(row.next_run_at) : null,
      // Due for longer than a cadence (at least a minute) with no live lease: the scheduler is not picking it up.
      overdue: polled && row.next_run_at < now - Math.max(row.cadence_s * 1000, 60_000) && !(row.lease_until !== null && row.lease_until >= now),
      error: row.last_error,
    };
    });
    return {
      sessions: count("SELECT count(*) AS n FROM bindings WHERE status = 'connected'"),
      watches: count("SELECT count(*) AS n FROM subscriptions WHERE state = 'active'"),
      liveWatches: count("SELECT count(*) AS n FROM subscriptions WHERE state IN ('active', 'paused', 'suspended')"),
      watchingSessions: count("SELECT count(DISTINCT binding_id) AS n FROM subscriptions WHERE state IN ('active', 'paused', 'suspended')"),
      expiredWatches: Object.fromEntries(this.store.all<{ reason: string; n: number }>(
        "SELECT COALESCE(end_reason, 'unknown') AS reason, count(*) AS n FROM subscriptions WHERE state = 'expired' GROUP BY 1",
      ).map((row) => [row.reason, row.n])),
      // The collector polls only groups with an active watch; any other group is idle until one resumes.
      collectors,
      overdueCollectors: collectors.filter((c) => c.overdue).length,
      budgets: this.store.all("SELECT provider, account, remaining, rate_limit AS limit_, reset_at FROM budgets"),
      openPackets: count("SELECT count(*) AS n FROM packets WHERE state <> 'closed'"),
    };
  }
}


/** Why a structured receiver cannot take a source type's evidence, or undefined if it can. */
export function structuredGap(type: string, kind: { kind: string; kindVersion: number } | undefined, support: StructuredSupport): string | undefined {
  if (support.version === 1) {
    return kind?.kind === "change" && kind.kindVersion === 1 ? undefined : "Structured packets version 1 support pull request snapshots only.";
  }
  if (!kind) return `Source type ${type} produces no structured evidence.`;
  return (support.accepts[kind.kind] ?? []).includes(kind.kindVersion) ? undefined
    : `The structured receiver does not accept ${kind.kind} evidence version ${kind.kindVersion}.`;
}

export function coverageText(checkpoints: CheckpointRow[]): string {
  if (!checkpoints.length) return "not read yet";
  const hhmm = (ms: number | null) => (ms === null ? "?" : `${new Date(ms).toISOString().slice(11, 16)}Z`);
  const gaps = checkpoints.filter((row) => row.coverage !== "complete");
  if (!gaps.length) {
    // Parts of a source are read on different cadences; show when each was last complete.
    const byPart = new Map<string, number | null>();
    for (const row of checkpoints) {
      const part = row.unit.split(".")[0]!;
      const prev = byPart.get(part);
      byPart.set(part, prev === undefined ? row.complete_through : prev === null || row.complete_through === null ? null : Math.min(prev, row.complete_through));
    }
    const byTime = new Map<string, string[]>();
    for (const [part, at] of byPart) byTime.set(hhmm(at), [...(byTime.get(hhmm(at)) ?? []), part]);
    const times = [...byTime].sort(([a], [b]) => b.localeCompare(a));
    return times.length === 1
      ? `complete, read ${times[0]![0]}`
      : `complete, read ${times.map(([at, parts]) => `${parts.join(", ")} ${at}`).join("; ")}`;
  }
  const units = gaps.map((row) => row.unit).join(", ");
  const since = gaps.reduce<number | null>((min, row) => (row.gap_from !== null && (min === null || row.gap_from < min) ? row.gap_from : min), null);
  return `partial, ${units} unavailable since ${hhmm(since)}`;
}

export type { ItemWrite };

/** Parse a duration such as 90s, 30m, 12h or 7d into milliseconds. */
export function parseDuration(text: string): number {
  const match = /^(\d+)\s*([smhdw])$/.exec(text.trim());
  if (!match) throw refuse(`Invalid duration "${text}"; use a number with s, m, h, d or w.`);
  const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[match[2] as "s" | "m" | "h" | "d" | "w"];
  return Number(match[1]) * unit;
}

/**
 * A read failure the user should see on the watch: a refused resource, or an error that retrying
 * will not fix (`server`, `not-found`). Transient failures (network, rate limits) stay in `health`.
 */
function watchProblem(lastError: string | null): { problem?: { kind: "denied" | "failed"; message: string } } {
  const match = /^([a-z-]+):\s*(.*)$/s.exec(lastError ?? "");
  if (!match) return {};
  const [, kind, message] = match;
  if (kind === "denied") return { problem: { kind: "denied", message: message!.trim() } };
  if (kind === "server" || kind === "not-found") return { problem: { kind: "failed", message: message!.trim() } };
  return {};
}
