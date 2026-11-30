// SPDX-License-Identifier: Apache-2.0
import type { Clock } from "../core/clock.js";
import { shortId, ulid } from "../core/ids.js";
import type { SubscriptionPolicy, Urgency } from "../core/model.js";
import type { ItemWrite } from "../core/diff.js";
import { ERR, RemoteError } from "../protocol/connection.js";
import type {
  AckParams,
  BindParams,
  PendingView,
  WatchAddParams,
  WatchRef,
  WatchUpdateParams,
  WatchView,
} from "../protocol/methods.js";
import { json, type Store } from "../store/store.js";
import { safeIcon, safeStatus, type IconPart, type SourceStatus } from "../core/source.js";
import type { SourceRegistry } from "./registry.js";
import type { Settings } from "./settings.js";
import type { BindingRow, CheckpointRow, EventRow, GroupRow, ItemRow, PacketRow, SubscriptionRow } from "./rows.js";

export type Actor = { role: "user" } | { role: "agent"; bindingId: string };

export const AGENT_QUOTA = 20;
export const AGENT_DEFAULT_EXPIRY_MS = 7 * 24 * 3_600_000;
export const AGENT_MAX_EXPIRY_MS = 30 * 24 * 3_600_000;
export const MAX_DEFER_MS = 7 * 24 * 3_600_000;
/** How long a removal can be undone. */
export const RESTORE_WINDOW_MS = 60_000;
const REFRESH_INTERVAL_MS = 10_000;

export function watchLabel(id: string): string {
  return `w-${shortId(id)}`;
}

export function sourceLabel(key: string): string {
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

  constructor(
    readonly store: Store,
    readonly sources: SourceRegistry,
    readonly clock: Clock,
    readonly settings: Settings,
  ) {}

  private defaultCadence(type: string, fallback: number): number {
    if (type === "github.issue") return this.settings.githubIssuePollSeconds;
    if (type === "github.pull_request") return this.settings.githubPullRequestPollSeconds;
    return fallback;
  }

  onChange(listener: ChangeListener): void {
    this.listeners.push(listener);
  }

  emit(kind: "watches" | "events" | "binding", bindingId?: string): void {
    for (const listener of this.listeners) listener(kind, bindingId);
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
          `UPDATE bindings SET status = CASE WHEN status = 'archived' THEN 'archived' ELSE 'connected' END,
             tier = ?, label = COALESCE(?, label), connection_epoch = connection_epoch + 1, last_seen_at = ?, revision = revision + 1
           WHERE id = ?`,
          params.tier,
          params.label,
          now,
          existing.id,
        );
        return { bindingId: existing.id, epoch: existing.connection_epoch + 1 };
      }
      const id = ulid(now);
      this.store.run(
        `INSERT INTO bindings (id, harness, host_id, native_session_id, label, tier, status, busy, connection_epoch, last_seen_at, revision)
         VALUES (?, ?, ?, ?, ?, ?, 'connected', 0, 1, ?, 1)`,
        id,
        params.harness,
        params.hostId,
        params.nativeSessionId,
        params.label,
        params.tier,
        now,
      );
      return { bindingId: id, epoch: 1 };
    });
  }

  lifecycle(bindingId: string, state: "connected" | "busy" | "idle" | "disconnected" | "archived" | "resumed"): void {
    const now = this.clock.now();
    this.store.tx(() => {
      switch (state) {
        case "busy":
        case "idle":
          this.store.run("UPDATE bindings SET busy = ?, last_seen_at = ? WHERE id = ?", state === "busy" ? 1 : 0, now, bindingId);
          break;
        case "connected":
          this.store.run("UPDATE bindings SET status = 'connected', last_seen_at = ? WHERE id = ? AND status <> 'archived'", now, bindingId);
          break;
        case "disconnected":
          this.store.run(
            "UPDATE bindings SET status = CASE WHEN status = 'archived' THEN 'archived' ELSE 'disconnected' END, busy = 0, last_seen_at = ? WHERE id = ?",
            now,
            bindingId,
          );
          break;
        case "archived":
          this.store.run("UPDATE bindings SET status = 'archived', busy = 0, last_seen_at = ? WHERE id = ?", now, bindingId);
          this.store.run("UPDATE subscriptions SET state = 'suspended', revision = revision + 1 WHERE binding_id = ? AND state = 'active'", bindingId);
          break;
        case "resumed":
          this.store.run("UPDATE bindings SET status = 'connected', last_seen_at = ? WHERE id = ?", now, bindingId);
          this.store.run("UPDATE subscriptions SET state = 'active', revision = revision + 1 WHERE binding_id = ? AND state = 'suspended'", bindingId);
          break;
      }
    });
    this.emit("binding", bindingId);
    if (state === "archived" || state === "resumed") this.emit("watches", bindingId);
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

  async add(actor: Actor, params: WatchAddParams): Promise<WatchView & { created: boolean }> {
    const binding = this.resolveBinding(actor, params.session);
    const raw = typeof params.source === "string" ? params.source : params.source.url;
    const type = typeof params.source === "string" ? undefined : params.source.type;
    let resolved: ReturnType<SourceRegistry["resolve"]>;
    try {
      resolved = this.sources.resolve(raw, type);
    } catch (error) {
      throw refuse(error instanceof Error ? error.message : String(error), ERR.params);
    }
    const { adapter, key, locator, url } = resolved;
    const delivery = params.delivery ?? "chat";
    if (delivery === "structured") {
      if (actor.role !== "agent" || !this.structuredAvailable(binding.id)) {
        throw refuse("Structured delivery requires a bound adapter with a registered receiver.");
      }
      if (adapter.type !== "github.pull_request" || params.baseline === "assess") {
        throw refuse("Structured delivery supports GitHub pull request snapshots, not historical assessment.");
      }
    }
    let account: string;
    try {
      account = await adapter.resolveAccount(locator);
    } catch (error) {
      throw refuse(`Cannot read ${url}: ${error instanceof Error ? error.message : String(error)}`);
    }

    const changes = params.changes ?? [...adapter.categories];
    const unknown = changes.filter((change) => !adapter.categories.includes(change));
    if (unknown.length) throw refuse(`Unknown change categories: ${unknown.join(", ")}. Use ${adapter.categories.join(", ")}.`, ERR.params);

    const policy: SubscriptionPolicy = {};
    if (params.policy?.cadenceS !== undefined) policy.cadenceS = Math.max(adapter.defaults.minCadenceS, params.policy.cadenceS);
    policy.until = params.policy?.until ?? [...adapter.defaults.until];
    if (params.policy?.urgency) policy.urgency = params.policy.urgency as Record<string, Urgency>;

    const now = this.clock.now();
    let expiresAt = toMs(params.policy?.expiresAt);
    if (expiresAt !== undefined && (!Number.isFinite(expiresAt) || expiresAt <= now)) throw refuse("expiresAt must be in the future.", ERR.params);
    if (actor.role === "agent") {
      expiresAt = Math.min(expiresAt ?? now + AGENT_DEFAULT_EXPIRY_MS, now + AGENT_MAX_EXPIRY_MS);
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
          `INSERT INTO collection_groups (id, source_type, source_key, source_url, locator_json, account, state, cadence_s, next_run_at, health)
           VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, 'stale')`,
          id,
          adapter.type,
          key,
          url,
          JSON.stringify(locator),
          account,
          this.defaultCadence(adapter.type, adapter.defaults.cadenceS),
          now,
        );
        group = this.store.get<GroupRow>("SELECT * FROM collection_groups WHERE id = ?", id)!;
      } else if (group.state === "completed" || group.health === "blocked") {
        this.store.run(
          "UPDATE collection_groups SET state = 'active', terminal = NULL, health = 'stale', failures = 0, next_run_at = ? WHERE id = ?",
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
      if (existing) this.store.run("UPDATE subscriptions SET state = 'removed', generation = generation + 1 WHERE id = ?", existing.id);

      const tombstone = this.store.get<{ removed_by: string }>(
        "SELECT removed_by FROM tombstones WHERE binding_id = ? AND group_id = ?",
        binding.id,
        group.id,
      );
      if (actor.role === "agent" && tombstone?.removed_by === "user") {
        throw refuse(`The user removed the watch on ${sourceLabel(key)}. Ask the user before watching it again.`);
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
        `INSERT INTO subscriptions (id, binding_id, group_id, changes_json, policy_json, origin, reason, baseline, state, generation, revision, baselined_at, expires_at, created_at, active_until, delivery)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, 1, NULL, ?, ?, ?, ?)`,
        id,
        binding.id,
        group.id,
        JSON.stringify(changes),
        JSON.stringify(policy),
        actor.role,
        params.reason,
        params.baseline ?? "current",
        expiresAt,
        now,
        adapter.type.startsWith("github.") ? now + this.settings.activeWindowSeconds * 1000 : null,
        delivery,
      );
      if (hasRead) this.completeBaseline(id);
      this.refreshCadence(group.id);
      if (adapter.type.startsWith("github.")) this.scheduleWake(group.id, now);
      this.audit(actor, "watch.add", id, { source: key, changes, reason: params.reason });
      return { subscription: this.store.get<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", id)!, created: true };
    });
    this.emit("watches", binding.id);
    if (result.created) this.emit("events", binding.id);
    return { ...this.view(result.subscription), created: result.created };
  }

  /** Record the baseline of a subscription; with `assess`, existing items become events once. */
  completeBaseline(subscriptionId: string): void {
    const now = this.clock.now();
    const subscription = this.store.get<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", subscriptionId);
    if (!subscription || subscription.delivery !== "chat" || subscription.baselined_at !== null) return;
    if (subscription.baseline === "assess") {
      const group = this.store.get<GroupRow>("SELECT * FROM collection_groups WHERE id = ?", subscription.group_id)!;
      const adapter = this.sources.get(group.source_type);
      const changes = json<string[]>(subscription.changes_json, []);
      const policy = json<SubscriptionPolicy>(subscription.policy_json, {});
      const items = this.store.all<ItemRow>("SELECT * FROM items WHERE group_id = ? AND removed = 0", group.id);
      for (const item of items) {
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

  refreshCadence(groupId: string): void {
    const group = this.store.get<GroupRow>("SELECT * FROM collection_groups WHERE id = ?", groupId);
    if (!group) return;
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

  wake(actor: Actor, params: WatchRef): WatchView {
    const binding = this.resolveBinding(actor, params.session);
    const view = this.store.tx(() => {
      const subscription = this.findSubscription(binding, params.watch);
      this.checkRevision(subscription, params.expectedRevision);
      const group = this.store.get<GroupRow>("SELECT * FROM collection_groups WHERE id = ?", subscription.group_id)!;
      if (subscription.state !== "active" || !group.source_type.startsWith("github.")) {
        throw refuse("Only active GitHub watches can be woken.");
      }
      const now = this.clock.now();
      this.store.run("UPDATE subscriptions SET active_until = ?, revision = revision + 1 WHERE id = ?",
        now + this.settings.activeWindowSeconds * 1000, subscription.id);
      this.scheduleWake(group.id, now);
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
        const requested = toMs(params.policy.expiresAt);
        if (requested !== undefined) {
          const now = this.clock.now();
          if (!Number.isFinite(requested) || requested <= now) throw refuse("expiresAt must be in the future.", ERR.params);
          expiresAt = actor.role === "agent" ? Math.min(requested, now + AGENT_MAX_EXPIRY_MS) : requested;
        }
      }
      this.store.run(
        `UPDATE subscriptions SET changes_json = ?, policy_json = ?, reason = COALESCE(?, reason), expires_at = ?,
           evidence_fingerprint = CASE WHEN state = 'expired' AND delivery = 'structured' THEN NULL ELSE evidence_fingerprint END,
           state = CASE WHEN state = 'expired' THEN 'active' ELSE state END, revision = revision + 1 WHERE id = ?`,
        JSON.stringify(changes),
        JSON.stringify(policy),
        params.reason,
        expiresAt,
        subscription.id,
      );
      this.refreshCadence(group.id);
      if (subscription.state === "expired" && subscription.delivery === "structured") this.scheduleWake(group.id, this.clock.now());
      this.audit(actor, "watch.update", subscription.id, { changes, policy });
      return this.view(this.store.get<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", subscription.id)!);
    });
    this.emit("watches", binding.id);
    return view;
  }

  private invalidateUnsent(subscriptionId: string): void {
    this.store.run(
      "UPDATE events SET state = 'invalidated' WHERE subscription_id = ? AND state IN ('pending', 'deferred') AND packet_id IS NULL",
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
        this.store.run("UPDATE subscriptions SET state = 'active', revision = revision + 1, evidence_fingerprint = NULL WHERE id = ?", subscription.id);
        if (subscription.delivery === "structured") this.scheduleWake(subscription.group_id, this.clock.now());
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
      this.store.run("UPDATE subscriptions SET state = 'removed', generation = generation + 1, revision = revision + 1 WHERE id = ?", subscription.id);
      // Unsent changes are held, not discarded, so Undo can bring all of them back; retention
      // discards them once the undo window has passed.
      this.store.run(
        "UPDATE events SET state = 'held' WHERE subscription_id = ? AND state IN ('pending', 'deferred') AND packet_id IS NULL",
        subscription.id,
      );
      this.store.run(
        `INSERT INTO tombstones (binding_id, group_id, removed_by, removed_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (binding_id, group_id) DO UPDATE SET removed_by = excluded.removed_by, removed_at = excluded.removed_at`,
        binding.id,
        subscription.group_id,
        actor.role,
        this.clock.now(),
      );
      this.refreshCadence(subscription.group_id);
      this.audit(actor, "watch.remove", subscription.id, { previous: subscription.state });
      return watchLabel(subscription.id);
    });
    this.emit("watches", binding.id);
    return { removed: label };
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
      const detail = json<{ previous?: string }>(removal.detail_json, {});
      const previous = ["active", "paused", "completed", "expired"].includes(detail.previous ?? "") ? detail.previous! : "active";
      this.store.run("UPDATE subscriptions SET state = ?, generation = generation + 1, revision = revision + 1 WHERE id = ?", previous, subscription.id);
      const generation = this.store.get<{ generation: number }>("SELECT generation FROM subscriptions WHERE id = ?", subscription.id)!.generation;
      this.store.run(
        `UPDATE events SET state = 'superseded'
         WHERE subscription_id = ? AND state IN ('held', 'pending', 'deferred', 'queued', 'delivered', 'unacknowledged', 'escalated')
           AND observation_id IN (
             SELECT o.id FROM observations o JOIN collection_groups g ON g.id = o.group_id
             WHERE o.group_id = ? AND o.item_key = 'status' AND o.kind = 'transition'
               AND json_extract(o.summary_json, '$.what') = 'status'
               AND o.revision < json_extract(g.status_json, '$.revision')
           )`,
        subscription.id, subscription.group_id,
      );
      // Held events take the watch's new generation, or delivery would discard them, and keep a
      // deferral that has not expired yet.
      this.store.run(
        `UPDATE events SET generation = ?,
           state = CASE WHEN defer_until IS NOT NULL AND defer_until > ? THEN 'deferred' ELSE 'pending' END
         WHERE subscription_id = ? AND state = 'held'`,
        generation,
        now,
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

  view(subscription: SubscriptionRow): WatchView {
    const group = this.store.get<GroupRow>("SELECT * FROM collection_groups WHERE id = ?", subscription.group_id)!;
    const checkpoints = this.store.all<CheckpointRow>("SELECT * FROM checkpoints WHERE group_id = ?", group.id);
    const pending = this.store.get<{ n: number }>(
      "SELECT count(*) AS n FROM events WHERE subscription_id = ? AND urgency <> 'passive' AND state IN ('pending', 'deferred', 'queued', 'delivered', 'escalated', 'unacknowledged')",
      subscription.id,
    )!.n;
    const pr = this.store.get<ItemRow>("SELECT * FROM items WHERE group_id = ? AND item_key = 'pr'", group.id);
    const headRef = pr ? String(json<Record<string, unknown>>(pr.projection_json, {})["headRef"] ?? "") || undefined : undefined;
    const prSummary = pr ? json<Record<string, unknown>>(pr.summary_json, {}) : undefined;
    const headRepo = String(prSummary?.["headRepo"] ?? "") || undefined;
    const commitCount = prSummary?.["commitCount"];
    const lastRead = checkpoints.reduce<number | null>((max, row) => (row.complete_through !== null && (max === null || row.complete_through > max) ? row.complete_through : max), null);
    const policy = json<SubscriptionPolicy>(subscription.policy_json, {});
    // The status kept by the collector, which only changes after complete reads.
    const stored = group.status_json ? safeStatus(json<SourceStatus>(group.status_json, undefined as never)) : undefined;
    let icon: IconPart[] = [];
    try {
      icon = safeIcon(this.sources.get(group.source_type).icon);
    } catch {
      icon = [];
    }
    let status = stored;
    if (stored && group.source_type === "github.issue") {
      const adapter = this.sources.get(group.source_type);
      if (adapter.status) {
        const items = new Map(this.store.all<ItemRow>("SELECT * FROM items WHERE group_id = ? AND item_key = 'issue' AND removed = 0", group.id)
          .map((item) => [item.item_key, { projection: json<Record<string, unknown>>(item.projection_json, {}), summary: json<Record<string, string | number>>(item.summary_json, {}) }]));
        const refreshed = safeStatus(adapter.status(items));
        if (refreshed?.state === stored.state) status = { ...stored, icon: refreshed.icon };
      }
    }
    return {
      id: subscription.id,
      label: watchLabel(subscription.id),
      source: { type: group.source_type, key: group.source_key, url: group.source_url },
      changes: json<string[]>(subscription.changes_json, []),
      delivery: subscription.delivery,
      ...(subscription.delivery === "structured" ? {
        structuredBaseline: subscription.baselined_at === null ? "unverified" : "verified",
        ...(!this.structuredAvailable(subscription.binding_id) ? { deliveryGap: "Structured receiver is not connected" } : {}),
      } : {}),
      origin: subscription.origin as "user" | "agent",
      reason: subscription.reason,
      state: subscription.state,
      health: group.health,
      revision: subscription.revision,
      expiresAt: iso(subscription.expires_at),
      until: policy.until ?? [],
      checkedAt: iso(lastRead),
      ...(subscription.state === "active" && group.source_type.startsWith("github.")
        ? { polling: subscription.active_until !== null && subscription.active_until > this.clock.now()
            ? { state: "active" as const, activeUntil: new Date(subscription.active_until).toISOString() }
            : { state: "sleeping" as const } }
        : {}),
      ...(subscription.state === "active" && group.state !== "completed" &&
        (subscription.expires_at === null || subscription.expires_at > this.clock.now())
        ? { nextCheck: group.lease_until !== null && group.lease_until > this.clock.now()
            ? { state: "checking" as const }
            : { state: "scheduled" as const, at: new Date(group.next_run_at).toISOString() } }
        : {}),
      coverage: coverageText(checkpoints),
      pending,
      headRef,
      headRepo,
      ...(typeof commitCount === "number" ? { commitCount } : {}),
      ...(status ? { status } : {}),
      icon: status?.icon.length ? [...status.icon] : icon,
    };
  }

  list(
    actor: Actor,
    session?: string,
  ): { watches: WatchView[]; removed: Array<{ source: string; url: string; removedBy: string; removedAt: string | null; watch?: string; undoable: boolean }> } {
    const binding = this.resolveBinding(actor, session);
    const actorName = actor.role === "user" ? "user" : `agent:${actor.bindingId}`;
    const watches = this.store
      .all<SubscriptionRow>("SELECT * FROM subscriptions WHERE binding_id = ? AND state <> 'removed' ORDER BY created_at", binding.id)
      .map((row) => this.view(row));
    const removed = this.store
      .all<{ source_key: string; source_url: string; removed_by: string; removed_at: number; watch: string | null; removal_actor: string | null }>(
        `SELECT g.source_key, g.source_url, t.removed_by, t.removed_at, w.id AS watch,
           (SELECT a.actor FROM audit a WHERE a.subscription_id = w.id AND a.action = 'watch.remove' ORDER BY a.at DESC, a.id DESC LIMIT 1) AS removal_actor
         FROM tombstones t JOIN collection_groups g ON g.id = t.group_id
         LEFT JOIN subscriptions w ON w.id = (SELECT s.id FROM subscriptions s WHERE s.binding_id = t.binding_id AND s.group_id = t.group_id AND s.state = 'removed' ORDER BY s.id DESC LIMIT 1)
         WHERE t.binding_id = ? ORDER BY t.removed_at DESC LIMIT 20`,
        binding.id,
      )
      .map((row) => ({
        source: sourceLabel(row.source_key),
        url: row.source_url,
        removedBy: row.removed_by,
        removedAt: iso(row.removed_at),
        ...(row.watch ? { watch: row.watch } : {}),
        // Only the kind of actor asking may undo its own removal.
        undoable: !!row.watch && row.removed_at >= this.clock.now() - RESTORE_WINDOW_MS && row.removal_actor === actorName,
      }));
    return { watches, removed };
  }

  pending(actor: Actor, session?: string): PendingView {
    const binding = this.resolveBinding(actor, session);
    const events = this.store
      .all<EventRow & { kind: string; category: string; summary_json: string; occurred_at: number | null }>(
        `SELECT e.*, o.kind, o.category, o.summary_json, o.occurred_at FROM events e
           JOIN subscriptions s ON s.id = e.subscription_id
           JOIN observations o ON o.id = e.observation_id
         WHERE s.binding_id = ? AND e.state IN ('pending', 'deferred', 'queued', 'delivered', 'escalated', 'unacknowledged')
         ORDER BY CASE WHEN e.state IN ('escalated', 'unacknowledged') THEN 0 WHEN e.urgency <> 'passive' THEN 1 ELSE 2 END,
                  e.created_at DESC
         LIMIT 200`,
        binding.id,
      )
      .map((row) => ({
        id: row.id,
        watch: watchLabel(row.subscription_id),
        state: row.state,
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

  // ---- assessments ----------------------------------------------------

  ack(actor: Actor & { role: "agent" }, params: AckParams): { assessed: number; packetClosed: boolean } {
    const now = this.clock.now();
    const packet = params.packet
      ? this.store.get<PacketRow>("SELECT * FROM packets WHERE id = ? AND binding_id = ?", params.packet, actor.bindingId)
      : undefined;
    if (params.packet && !packet) throw refuse(`No watcher message ${params.packet} in this session.`, ERR.notFound);
    if (packet?.delivery === "structured" && (params.chatOnly || !params.events?.length || !this.structuredAvailable(actor.bindingId))) {
      throw refuse("Structured acknowledgment requires exact event IDs and an active structured receiver.", ERR.params);
    }
    let deferUntil: number | undefined;
    if (params.outcome === "deferred") {
      deferUntil = toMs(params.deferUntil);
      if (deferUntil === undefined || !Number.isFinite(deferUntil) || deferUntil <= now) throw refuse("deferred requires a future deferUntil.", ERR.params);
      if (deferUntil > now + MAX_DEFER_MS) throw refuse("deferUntil may be at most seven days ahead.", ERR.params);
    }
    const result = this.store.tx(() => {
      const candidates = packet ? this.store.all<EventRow>("SELECT * FROM events WHERE packet_id = ?", packet.id) : [];
      const wanted = params.events ? new Set(params.events) : undefined;
      if (wanted) {
        // Deferred events belong to no message until they are resent; they can be assessed early by ID.
        const known = new Set(candidates.map((event) => event.id));
        for (const id of wanted) {
          if (known.has(id)) continue;
          const deferred = this.store.get<EventRow>(
            `SELECT e.* FROM events e JOIN subscriptions s ON s.id = e.subscription_id
             WHERE e.id = ? AND s.binding_id = ? AND e.state = 'deferred' AND (s.delivery = 'chat' OR ? = 1)`,
            id,
            actor.bindingId,
            !params.chatOnly && this.structuredAvailable(actor.bindingId) ? 1 : 0,
          );
          if (deferred) {
            candidates.push(deferred);
            known.add(id);
          }
        }
        const foreign = [...wanted].filter((id) => !known.has(id));
        if (foreign.length) {
          throw refuse(packet ? `Events not in message ${packet.id} and not deferred: ${foreign.join(", ")}` : `No deferred events ${foreign.join(", ")} in this session.`, ERR.params);
        }
      }
      let assessed = 0;
      for (const event of candidates) {
        if (wanted && !wanted.has(event.id)) continue;
        if (!["queued", "delivered", "unacknowledged", "deferred"].includes(event.state)) continue;
        const state = params.outcome === "handled" || params.outcome === "dismissed" ? "acknowledged" : params.outcome;
        this.store.run(
          "UPDATE events SET state = ?, defer_until = ?, packet_id = CASE WHEN ? = 'deferred' THEN NULL ELSE packet_id END WHERE id = ?",
          state,
          deferUntil,
          state,
          event.id,
        );
        this.store.run(
          "INSERT INTO assessments (id, event_id, packet_id, outcome, defer_until, actor, note, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          ulid(now),
          event.id,
          packet?.id ?? null,
          params.outcome,
          deferUntil,
          `agent:${actor.bindingId}`,
          params.note,
          now,
        );
        assessed++;
      }
      if (!packet) return { assessed, packetClosed: false };
      const open = this.store.get<{ n: number }>(
        "SELECT count(*) AS n FROM events WHERE packet_id = ? AND state IN ('queued', 'delivered')",
        packet.id,
      )!.n;
      let packetClosed = false;
      if (open === 0 && packet.state !== "closed") {
        this.store.run("UPDATE packets SET state = 'closed', close_reason = 'assessed', closed_at = ? WHERE id = ?", now, packet.id);
        packetClosed = true;
      }
      return { assessed, packetClosed };
    });
    this.emit("events", actor.bindingId);
    return result;
  }

  resolveEscalation(actor: Actor, event: string, session: string | undefined, note?: string): { resolved: string } {
    const binding = this.resolveBinding(actor, session);
    this.store.tx(() => {
      const row = this.store.get<EventRow>(
        "SELECT e.* FROM events e JOIN subscriptions s ON s.id = e.subscription_id WHERE e.id = ? AND s.binding_id = ?",
        event,
        binding.id,
      );
      if (!row) throw refuse(`No event ${event} in this session.`, ERR.notFound);
      if (!["escalated", "unacknowledged"].includes(row.state)) throw refuse(`Event ${event} is ${row.state}.`);
      this.store.run("UPDATE events SET state = 'acknowledged' WHERE id = ?", event);
      this.store.run(
        "INSERT INTO assessments (id, event_id, packet_id, outcome, actor, note, at) VALUES (?, ?, ?, 'resolved', ?, ?, ?)",
        ulid(),
        event,
        row.packet_id,
        actor.role === "user" ? "user" : `agent:${actor.bindingId}`,
        note,
        this.clock.now(),
      );
    });
    this.emit("events", binding.id);
    return { resolved: event };
  }

  // ---- own writes -----------------------------------------------------

  /**
   * Read every active watch of a session now, as the panel's refresh button asks. Sources backing
   * off after a rate limit or an authentication failure keep their retry time; a refresh within
   * ten seconds of the previous one does nothing.
   */
  refresh(actor: Actor, session: string | undefined): { refreshed: number } {
    const binding = this.resolveBinding(actor, session);
    const now = this.clock.now();
    if ((this.lastRefresh.get(binding.id) ?? 0) > now - REFRESH_INTERVAL_MS) return { refreshed: 0 };
    this.lastRefresh.set(binding.id, now);
    const refreshed = this.store.run(
      `UPDATE collection_groups SET next_run_at = ?
       WHERE state = 'active'
         AND id IN (SELECT group_id FROM subscriptions WHERE binding_id = ? AND state = 'active')
         AND (failures = 0 OR (last_error NOT LIKE 'rate-limit:%' AND last_error NOT LIKE 'auth:%'))`,
      now,
      binding.id,
    );
    // Every unit, not only the state: checks and comments may not be due yet.
    this.store.run(
      `UPDATE checkpoints SET next_due_at = ?
       WHERE group_id IN (SELECT g.id FROM collection_groups g JOIN subscriptions s ON s.group_id = g.id
                          WHERE s.binding_id = ? AND s.state = 'active' AND g.next_run_at = ?)`,
      now,
      binding.id,
      now,
    );
    if (refreshed) this.emit("watches");
    return { refreshed };
  }

  status(): Record<string, unknown> {
    const count = (sql: string) => this.store.get<{ n: number }>(sql)!.n;
    return {
      sessions: count("SELECT count(*) AS n FROM bindings WHERE status = 'connected'"),
      watches: count("SELECT count(*) AS n FROM subscriptions WHERE state = 'active'"),
      collectors: this.store.all<{ source_key: string; health: string; state: string; next_run_at: number; last_error: string | null; account: string }>(
        "SELECT source_key, health, state, next_run_at, last_error, account FROM collection_groups WHERE state <> 'completed' ORDER BY source_key",
      ).map((row) => ({
        source: sourceLabel(row.source_key),
        account: row.account,
        state: row.state,
        health: row.health,
        nextRun: iso(row.next_run_at),
        error: row.last_error,
      })),
      budgets: this.store.all("SELECT provider, account, remaining, rate_limit AS limit_, reset_at FROM budgets"),
      openPackets: count("SELECT count(*) AS n FROM packets WHERE state <> 'closed'"),
    };
  }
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
