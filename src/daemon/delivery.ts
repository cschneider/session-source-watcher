// SPDX-License-Identifier: Apache-2.0
import { settleWithin } from "./collector.js";
import type { Clock } from "../core/clock.js";
import { ulid } from "../core/ids.js";
import { renderPacket, type RenderEvent, type RenderGroup } from "../core/render.js";
import type { ObservationKind, Urgency } from "../core/model.js";
import { safeStatus, type SourceStatus } from "../core/source.js";
import type {
  DeliverParams, DeliveryMode, ProgressReply, ProgressStatus, ReconcileParams, StructuredDelivery, StructuredDeliveryV2,
  StructuredItem, StructuredReconcile, StructuredSupport,
} from "../protocol/methods.js";
import { changeFromPullRequest, isChangeV1, isKindSnapshot, pullRequestFromChange, type KindSnapshot } from "../core/evidenceKinds.js";
import type { PullRequestEvidence } from "../core/evidence.js";
import { json, type Store } from "../store/store.js";
import { coverageText, sourceLabel, watchLabel, type App } from "./app.js";
import type { Logger } from "./log.js";
import type { BindingRow, CheckpointRow, EventRow, GroupRow, PacketRow } from "./rows.js";
import type { Settings } from "./settings.js";

export const DELIVERY_INTERVAL_MS = 5_000;
export const BATCH_MAX_EVENTS = 20;
export const ADMISSION_TIMEOUT_MS = 30_000;
export const RECONCILE_EVERY_MS = 60_000;
export const UNCONFIRMED_CLOSE_MS = 10 * 60_000;
export const RETRY_BASE_MS = 30_000;
export const MAX_ATTEMPTS = 5;

/** The daemon side of a connected harness adapter. */
export interface AdapterLink {
  bindingId: string;
  epoch: number;
  structured: boolean;
  /** Negotiated structured packet version and accepted kinds; absent without a structured receiver. */
  support?: StructuredSupport;
  deliver(params: DeliverParams | StructuredDelivery | StructuredDeliveryV2): Promise<ProgressReply>;
  reconcile(params: ReconcileParams | StructuredReconcile): Promise<ProgressReply>;
}

const RANK: Record<string, number> = { sending: 0, retry: 0, unconfirmed: 0, admitted: 1, consumed: 2, closed: 3 };

type DueEvent = EventRow & {
  item_key: string;
  kind: string;
  category: string;
  summary_json: string;
  previous_json: string | null;
  occurred_at: number | null;
  group_id: string;
  sub_state: string;
  sub_generation: number;
  evidence_json: string | null;
  item_json: string | null;
};

/** What a structured packet stores: snapshot events with their evidence, or one item event. */
type StoredStructured = {
  events: Array<Record<string, unknown> & { id: string; generation: number }>;
  evidence: Array<{ revision: string; snapshot: PullRequestEvidence | KindSnapshot; lastCompleteAt: Record<string, number> }>;
};

/** Whether a receiver with this support can take a stored structured payload. */
export function deliverable(payload: StoredStructured, support: StructuredSupport | undefined): boolean {
  if (!support) return false;
  if (payload.events.some((event) => event["kind"] === "item")) return support.version === 2;
  return payload.evidence.every(({ snapshot }) => {
    if (!isKindSnapshot(snapshot)) return support.version === 1 || (support.accepts["change"] ?? []).includes(1);
    if (support.version === 1) return isChangeV1(snapshot);
    return (support.accepts[snapshot.kind] ?? []).includes(snapshot.kindVersion);
  });
}

/** The wire form of a stored structured payload for a receiver's negotiated version. */
export function structuredParams(payload: StoredStructured, support: StructuredSupport, envelope: { packet: string; epoch: number }): StructuredDelivery | StructuredDeliveryV2 {
  if (support.version === 1) {
    const evidence = payload.evidence.map((entry) => ({ ...entry, snapshot: isChangeV1(entry.snapshot) ? pullRequestFromChange(entry.snapshot) : entry.snapshot }));
    return { ...(payload as unknown as Pick<StructuredDelivery, "events" | "evidence">), evidence: evidence as StructuredDelivery["evidence"], ...envelope, delivery: "structured", schemaVersion: 1 };
  }
  return {
    schemaVersion: 2,
    delivery: "structured",
    ...envelope,
    events: payload.events as unknown as StructuredDeliveryV2["events"],
    evidence: payload.evidence.map((entry) => ({
      ...entry,
      snapshot: isKindSnapshot(entry.snapshot) ? entry.snapshot : changeFromPullRequest(entry.snapshot),
    })),
  };
}

type GapRetry = { attempts: number; due: number };
type GapRecovery = {
  after: string;
  running: boolean;
  preferRetry: boolean;
  retries: Map<string, GapRetry>;
};

export class Delivery {
  private readonly links = new Map<string, AdapterLink>();
  private readonly reconciledAt = new Map<string, number>();
  private readonly running = new Set<string>();
  /** Delivery loops in progress, by lane. */
  private readonly lanes = new Map<string, Promise<void>>();
  /** Set while the daemon drains before a stop: no new sends. */
  draining = false;
  private readonly gapRecovery = new WeakMap<AdapterLink, GapRecovery>();

  constructor(
    private readonly app: App,
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly log: Logger,
    private readonly settings: Settings,
  ) {}

  attach(link: AdapterLink): void {
    this.links.set(link.bindingId, link);
    this.gapRecovery.set(link, { after: "", running: false, preferRetry: false, retries: new Map() });
    this.reconciledAt.delete(`${link.bindingId}:chat`);
    this.reconciledAt.delete(`${link.bindingId}:structured`);
  }

  current(link: AdapterLink): boolean {
    return this.links.get(link.bindingId) === link;
  }

  supportsStructured(bindingId: string): boolean {
    return this.links.get(bindingId)?.structured === true;
  }

  structuredSupport(bindingId: string): StructuredSupport | undefined {
    const link = this.links.get(bindingId);
    return link?.structured ? link.support ?? { version: 1, accepts: {} } : undefined;
  }

  detach(link: AdapterLink): boolean {
    return this.current(link) && this.links.delete(link.bindingId);
  }

  /**
   * Start no new sends and wait up to `ms` for sends in progress to record the receiver's answer,
   * so they are not left unconfirmed. Returns how many are still running.
   */
  async drain(ms: number): Promise<number> {
    this.draining = true;
    await settleWithin([...this.lanes.values()], ms);
    return this.lanes.size;
  }

  /** Run every binding's delivery loop once; resolves when sends settled. */
  async tick(): Promise<void> {
    if (this.draining) return;
    const now = this.clock.now();
    this.housekeeping(now);
    const bindings = this.store.all<BindingRow>("SELECT * FROM bindings WHERE status IN ('connected', 'done')");
    await Promise.all(bindings.flatMap((binding) => [
      this.run(binding.id),
      ...(binding.tier === "message" ? [this.recoverChatGap(binding)] : []),
    ]));
  }

  private async recoverChatGap(binding: BindingRow): Promise<void> {
    const link = this.links.get(binding.id);
    if (!link || link.epoch !== binding.connection_epoch) return;
    const recovery = this.gapRecovery.get(link);
    if (!recovery || recovery.running) return;
    const closedGaps = `SELECT * FROM packets WHERE binding_id = ? AND delivery = 'chat' AND state = 'closed'
         AND close_reason IN ('unconfirmed', 'undeliverable')`;
    const fresh = () => this.store.get<PacketRow>(`${closedGaps} AND id > ? ORDER BY id LIMIT 1`, binding.id, recovery.after);
    const retry = () => {
      const now = this.clock.now();
      for (const [id, entry] of recovery.retries) {
        if (entry.due > now) continue;
        const packet = this.store.get<PacketRow>(`${closedGaps} AND id = ?`, binding.id, id);
        if (packet) return packet;
        recovery.retries.delete(id);
      }
    };
    const packet = recovery.preferRetry ? retry() ?? fresh() : fresh() ?? retry();
    if (!packet) {
      if (!recovery.retries.size) this.gapRecovery.delete(link);
      return;
    }
    const previous = recovery.retries.get(packet.id);
    recovery.retries.delete(packet.id);
    if (!previous) recovery.after = packet.id;
    recovery.preferRetry = !previous;
    recovery.running = true;
    try {
      const status = await this.reconcile(link, packet);
      const attempts = (previous?.attempts ?? 0) + 1;
      if (status === "unknown" && attempts < MAX_ATTEMPTS) {
        recovery.retries.set(packet.id, { attempts, due: this.clock.now() + RETRY_BASE_MS * 2 ** (attempts - 1) });
      }
    } finally {
      recovery.running = false;
    }
  }

  private housekeeping(now: number): void {
    this.store.tx(() => {
      const stale = this.store.all<PacketRow>(
        "SELECT * FROM packets WHERE delivery = 'chat' AND state = 'unconfirmed' AND COALESCE(sent_at, created_at) <= ?",
        now - UNCONFIRMED_CLOSE_MS,
      );
      for (const packet of stale) this.close(packet.id, "unconfirmed", now);
    });
  }

  async run(bindingId: string): Promise<void> {
    await Promise.all([this.runLane(bindingId, "chat"), this.runLane(bindingId, "structured")]);
  }

  private async runLane(bindingId: string, mode: DeliveryMode): Promise<void> {
    const lane = `${bindingId}:${mode}`;
    if (this.draining || this.running.has(lane)) return;
    this.running.add(lane);
    const run = (async () => {
      try {
        await this.step(bindingId, mode, lane);
      } catch (error) {
        this.log.error(`delivery ${lane}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this.running.delete(lane);
        this.lanes.delete(lane);
      }
    })();
    this.lanes.set(lane, run);
    await run;
  }

  private async step(bindingId: string, mode: DeliveryMode, lane: string): Promise<void> {
    const link = this.links.get(bindingId);
    const binding = this.store.get<BindingRow>("SELECT * FROM bindings WHERE id = ?", bindingId);
    // A finished session still receives chat changes that matter; see assemble.
    const finished = binding?.status === "done" && mode === "chat";
    if (!link || !binding || (binding.status !== "connected" && !finished) || link.epoch !== binding.connection_epoch ||
        (mode === "chat" ? binding.tier !== "message" : !link.structured)) return;
    const now = this.clock.now();
    const open = this.store.get<PacketRow>("SELECT * FROM packets WHERE binding_id = ? AND delivery = ? AND state <> 'closed'", bindingId, mode);

    if (open) {
      const last = this.reconciledAt.get(lane);
      const needsReconcile =
        last === undefined || ((open.state === "unconfirmed" || open.state === "admitted") &&
          now - last >= RECONCILE_EVERY_MS);
      if (needsReconcile && open.state !== "retry") {
        this.reconciledAt.set(lane, now);
        await this.reconcile(link, open);
        return;
      }
      if (open.state === "retry" && (open.next_attempt_at ?? 0) <= now) await this.retry(link, open);
      return;
    }
    this.reconciledAt.set(lane, now);
    const packet = this.assemble(bindingId, mode, now, link, finished);
    if (packet) await this.send(link, packet);
  }

  private dueEvents(bindingId: string, mode: DeliveryMode): DueEvent[] {
    return this.store.all<DueEvent>(
      `SELECT e.*, o.item_key, o.kind, o.category, o.summary_json, o.previous_json, o.occurred_at, o.group_id,
              s.state AS sub_state, s.generation AS sub_generation, o.evidence_json, o.item_json
       FROM events e
         JOIN subscriptions s ON s.id = e.subscription_id
         JOIN observations o ON o.id = e.observation_id
       WHERE s.binding_id = ? AND s.delivery = ? AND e.state = 'pending' AND e.urgency <> 'passive' AND e.packet_id IS NULL
       ORDER BY e.created_at, e.id`,
      bindingId,
      mode,
    );
  }

  /** Mark superseded intermediate snapshot states; returns the events still due. */
  private coalesce(events: DueEvent[]): DueEvent[] {
    const latest = new Map<string, DueEvent>();
    for (const event of events) latest.set(`${event.subscription_id}|${event.item_key}`, event);
    const kept: DueEvent[] = [];
    for (const event of events) {
      const last = latest.get(`${event.subscription_id}|${event.item_key}`)!;
      const summary = json<Record<string, string | number>>(event.summary_json, {});
      if (last !== event && summary["intermediate"] === 1) {
        this.store.run("UPDATE events SET state = 'superseded' WHERE id = ?", event.id);
        continue;
      }
      kept.push(event);
    }
    return kept;
  }

  private coalesceStructured(events: DueEvent[]): DueEvent[] {
    const nextIntermediate = new Map<string, boolean>();
    const kept: DueEvent[] = [];
    for (const event of [...events].reverse()) {
      const intermediate = event.kind === "snapshot" && json<{ intermediate?: number }>(event.summary_json, {}).intermediate === 1;
      if (intermediate && nextIntermediate.get(event.subscription_id)) {
        this.store.run("UPDATE events SET state = 'superseded' WHERE id = ?", event.id);
      } else {
        kept.push(event);
      }
      nextIntermediate.set(event.subscription_id, intermediate);
    }
    return kept.reverse();
  }

  /** The stored packet payload of a structured event, or undefined if it has none. */
  private structuredPayload(event: DueEvent): StoredStructured | undefined {
    if (event.item_json) {
      const subscription = this.store.get<{ binding_id: string; group_id: string }>("SELECT binding_id, group_id FROM subscriptions WHERE id = ?", event.subscription_id)!;
      const group = this.store.get<GroupRow>("SELECT * FROM collection_groups WHERE id = ?", subscription.group_id)!;
      const item = json<StructuredItem>(event.item_json, undefined as never);
      const observedAt = this.store.get<{ observed_at: number }>("SELECT observed_at FROM observations WHERE id = ?", event.observation_id)!.observed_at;
      return {
        events: [{
          id: event.id, watch: event.subscription_id, generation: event.generation,
          source: { type: group.source_type, key: group.source_key, url: group.source_url },
          kind: "item", category: item.category, observedAt, item,
        }],
        evidence: [],
      };
    }
    const payload = JSON.parse(event.evidence_json ?? "null") as StoredStructured | null;
    return payload && payload.events.length === 1 ? payload : undefined;
  }

  private assemble(bindingId: string, mode: DeliveryMode, now: number, link?: AdapterLink, finished = false): PacketRow | undefined {
    return this.store.tx(() => {
      let events = this.dueEvents(bindingId, mode).filter((event) => {
        const valid = (event.sub_state === "active" || event.sub_state === "completed") && event.sub_generation === event.generation;
        if (!valid) this.store.run("UPDATE events SET state = 'invalidated' WHERE id = ?", event.id);
        return valid;
      });
      if (mode === "structured") {
        // Events wait, in order per watch, until a receiver that accepts their kind is connected.
        const blocked = new Set<string>();
        let chosen: { event: DueEvent; payload: StoredStructured } | undefined;
        for (const event of this.coalesceStructured(events)) {
          if (blocked.has(event.subscription_id)) continue;
          const payload = this.structuredPayload(event);
          if (!payload) throw new Error("Missing structured event evidence");
          if (deliverable(payload, link?.support ?? (link?.structured ? { version: 1, accepts: {} } : undefined))) {
            chosen = { event, payload };
            break;
          }
          blocked.add(event.subscription_id);
        }
        if (!chosen) return undefined;
        const { event, payload } = chosen;
        const id = ulid(now);
        payload.events[0]!.generation = event.generation;
        const title = payload.events[0]!["kind"] === "item" ? "Structured item change" : isKindSnapshot(payload.evidence[0]?.snapshot)
          ? "Structured source snapshot" : "Structured pull request snapshot";
        this.store.run(
          `INSERT INTO packets (id, binding_id, state, title, text, urgency, attempts, created_at, delivery, structured_json)
           VALUES (?, ?, 'sending', ?, '', 'immediate', 0, ?, 'structured', ?)`,
          id, bindingId, title, now, JSON.stringify(payload),
        );
        this.store.run("UPDATE events SET state = 'queued', packet_id = ? WHERE id = ?", id, event.id);
        return this.store.get<PacketRow>("SELECT * FROM packets WHERE id = ?", id);
      }

      events = this.coalesce(events);
      if (!events.length) return undefined;
      // A finished session wakes only for changes that kept their urgency; `low` ones wait for its next turn.
      if (finished && events.every((event) => event.urgency === "low")) return undefined;
      // The most urgent pending change decides when the whole batch is sent.
      const firstOf = (urgency: string) => Math.min(...events.filter((event) => event.urgency === urgency).map((event) => event.created_at));
      const due =
        events.some((event) => event.urgency === "immediate") ||
        (!finished && events.length >= BATCH_MAX_EVENTS) ||
        now - firstOf("batched") >= this.settings.batchSeconds * 1000 - DELIVERY_INTERVAL_MS ||
        (!finished && now - firstOf("low") >= this.settings.batchSeconds * 1000 - DELIVERY_INTERVAL_MS);
      if (!due) return undefined;

      const id = ulid(now);
      const rendered = this.render(id, events);
      if (!rendered.included.length) return undefined;
      const urgency: Urgency = rendered.included.some((event) => event.urgency === "immediate") ? "immediate" : "batched";
      this.store.run(
        `INSERT INTO packets (id, binding_id, state, title, text, urgency, attempts, created_at) VALUES (?, ?, 'sending', ?, ?, ?, 0, ?)`,
        id,
        bindingId,
        rendered.title,
        rendered.text,
        urgency,
        now,
      );
      for (const event of rendered.included) this.store.run("UPDATE events SET state = 'queued', packet_id = ? WHERE id = ?", id, event.id);
      return this.store.get<PacketRow>("SELECT * FROM packets WHERE id = ?", id);
    });
  }

  private render(packetId: string, events: DueEvent[]): { title: string; text: string; included: DueEvent[] } {
    const groups: RenderGroup[] = [];
    const seen = new Set<string>();
    const renderEvents: RenderEvent[] = [];
    for (const event of events) {
      const group = this.store.get<GroupRow>("SELECT * FROM collection_groups WHERE id = ?", event.group_id)!;
      const label = watchLabel(event.subscription_id);
      const title = group.status_json ? safeStatus(json<SourceStatus>(group.status_json, undefined as never))?.title : undefined;
      const name = title ? `${title} (${sourceLabel(group.source_key, group.source_url, group.source_type)})` : sourceLabel(group.source_key, group.source_url, group.source_type);
      if (!seen.has(label)) {
        seen.add(label);
        const checkpoints = this.store.all<CheckpointRow>("SELECT * FROM checkpoints WHERE group_id = ?", group.id);
        groups.push({ watchLabel: label, sourceType: group.source_type, sourceLabel: name, coverage: coverageText(checkpoints) });
      }
      renderEvents.push({
        eventId: event.id,
        watchLabel: label,
        sourceType: group.source_type,
        sourceLabel: name,
        sourceHost: new URL(group.source_url).host,
        kind: event.kind as ObservationKind,
        urgency: event.urgency as Urgency,
        summary: json(event.summary_json, {}),
        previous: event.previous_json ? json(event.previous_json, {}) : undefined,
        occurredAt: event.occurred_at ?? undefined,
      });
    }
    const rendered = renderPacket(packetId, groups, renderEvents);
    const included = new Set(rendered.includedEventIds);
    return { title: rendered.title, text: rendered.text, included: events.filter((event) => included.has(event.id)) };
  }

  private async send(link: AdapterLink, packet: PacketRow): Promise<void> {
    const now = this.clock.now();
    this.store.run(
      "UPDATE packets SET state = 'sending', attempts = attempts + 1, connection_epoch = ?, sent_at = ? WHERE id = ?",
      link.epoch,
      now,
      packet.id,
    );
    let reply: ProgressReply;
    try {
      const envelope = { packet: packet.id, epoch: link.epoch };
      let params: DeliverParams | StructuredDelivery | StructuredDeliveryV2;
      if (packet.delivery === "structured") {
        const payload = JSON.parse(packet.structured_json!) as StoredStructured;
        const support = this.structuredSupport(link.bindingId);
        // A receiver reconnected with a version that cannot take this packet: keep it unconfirmed.
        if (!support || !deliverable(payload, support)) throw new Error("The structured receiver does not accept this packet");
        params = structuredParams(payload, support, envelope);
      } else {
        params = { ...envelope, title: packet.title, text: packet.text, urgency: packet.urgency as Urgency };
      }
      reply = await withTimeout(link.deliver(params), ADMISSION_TIMEOUT_MS);
    } catch (error) {
      reply = { status: "unknown", reason: error instanceof Error ? error.message : String(error) };
    }
    this.progress(link.bindingId, link.epoch, packet.id, reply.status, reply.receipt);
  }

  private async reconcile(link: AdapterLink, packet: PacketRow): Promise<ProgressStatus> {
    if (packet.state === "sending") this.store.run("UPDATE packets SET state = 'unconfirmed' WHERE id = ? AND state = 'sending'", packet.id);
    let reply: ProgressReply;
    try {
      const envelope = { packet: packet.id, epoch: link.epoch, ...(packet.sent_at ? { sentAt: packet.sent_at } : {}) };
      const params: ReconcileParams | StructuredReconcile = packet.delivery === "structured"
        ? { ...envelope, schemaVersion: this.structuredSupport(link.bindingId)?.version ?? 1, delivery: "structured" }
        : envelope;
      reply = await withTimeout(link.reconcile(params), ADMISSION_TIMEOUT_MS);
    } catch (error) {
      reply = { status: "unknown", reason: error instanceof Error ? error.message : String(error) };
    }
    this.progress(link.bindingId, link.epoch, packet.id, reply.status, reply.receipt);
    return reply.status;
  }

  private async retry(link: AdapterLink, packet: PacketRow): Promise<void> {
    const now = this.clock.now();
    const rerendered = this.store.tx(() => {
      const events = this.store.all<DueEvent>(
        `SELECT e.*, o.item_key, o.kind, o.category, o.summary_json, o.previous_json, o.occurred_at, o.group_id,
                s.state AS sub_state, s.generation AS sub_generation
         FROM events e JOIN subscriptions s ON s.id = e.subscription_id JOIN observations o ON o.id = e.observation_id
         WHERE e.packet_id = ? AND e.state = 'queued' ORDER BY e.created_at, e.id`,
        packet.id,
      );
      const valid = events.filter((event) => {
        const ok = (event.sub_state === "active" || event.sub_state === "completed") && event.sub_generation === event.generation;
        if (!ok) this.store.run("UPDATE events SET state = 'invalidated', packet_id = NULL WHERE id = ?", event.id);
        return ok;
      });
      if (!valid.length) {
        this.close(packet.id, "invalidated", now);
        return undefined;
      }
      if (packet.delivery === "structured") return packet;
      const rendered = this.render(packet.id, valid);
      this.store.run("UPDATE packets SET title = ?, text = ? WHERE id = ?", rendered.title, rendered.text, packet.id);
      return this.store.get<PacketRow>("SELECT * FROM packets WHERE id = ?", packet.id);
    });
    if (rerendered) await this.send(link, rerendered);
  }

  /** Confirm chat delivery at the host's message event, not at turn completion. */
  progress(bindingId: string, epoch: number, packetId: string, status: ProgressStatus, receipt?: string): void {
    const now = this.clock.now();
    const changed = this.store.tx(() => {
      const binding = this.store.get<BindingRow>("SELECT * FROM bindings WHERE id = ?", bindingId);
      const packet = this.store.get<PacketRow>("SELECT * FROM packets WHERE id = ? AND binding_id = ?", packetId, bindingId);
      if (!binding || !packet || binding.connection_epoch !== epoch ||
          (packet.delivery === "structured" && !this.supportsStructured(bindingId))) return false;
      const confirmedChat = packet.delivery === "chat" && (status === "consumed" || status === "completed");
      if (packet.state === "closed" && !(confirmedChat && ["unconfirmed", "undeliverable"].includes(packet.close_reason ?? ""))) return false;
      if (confirmedChat) {
        this.store.run(
          "UPDATE packets SET state = 'closed', close_reason = 'delivered', closed_at = ?, consumed_at = COALESCE(consumed_at, ?) WHERE id = ?",
          now, now, packetId,
        );
        this.store.run("UPDATE events SET state = 'acknowledged' WHERE packet_id = ? AND state IN ('queued', 'delivered', 'unacknowledged')", packetId);
        return true;
      }
      // An admission by an earlier connection is no evidence for this one: a
      // restarted harness may have lost its queue, so it can be downgraded.
      const rank = packet.state === "admitted" && packet.connection_epoch !== epoch ? 0 : (RANK[packet.state] ?? 0);
      switch (status) {
        case "cancelled":
          if (packet.delivery !== "chat") return false;
          this.close(packetId, "undeliverable", now);
          return true;
        case "admitted":
          if (rank >= 1) return false;
          this.store.run("UPDATE packets SET state = 'admitted', receipt = COALESCE(?, receipt), admitted_at = ?, connection_epoch = ? WHERE id = ?",
            receipt, now, epoch, packetId);
          this.store.run("UPDATE events SET state = 'delivered' WHERE packet_id = ? AND state = 'queued'", packetId);
          return true;
        case "consumed":
        case "completed":
          return false;
        case "not-admitted":
          if (rank >= 1) return false;
          this.store.run("UPDATE events SET state = 'queued' WHERE packet_id = ? AND state = 'delivered'", packetId);
          if (packet.delivery === "chat" && packet.attempts >= MAX_ATTEMPTS) {
            this.close(packetId, "undeliverable", now);
          } else {
            this.store.run(
              "UPDATE packets SET state = 'retry', next_attempt_at = ? WHERE id = ?",
              now + RETRY_BASE_MS * 2 ** Math.max(0, Math.min(MAX_ATTEMPTS, packet.attempts) - 1),
              packetId,
            );
          }
          return true;
        case "unknown":
          if (rank >= 1) return false;
          this.store.run("UPDATE packets SET state = 'unconfirmed' WHERE id = ?", packetId);
          return true;
      }
    });
    if (changed) this.app.emit("events", bindingId);
  }

  private close(packetId: string, reason: string, now: number): void {
    this.store.run("UPDATE packets SET state = 'closed', close_reason = ?, closed_at = ? WHERE id = ? AND state <> 'closed'", reason, now, packetId);
    this.store.run(
      "UPDATE events SET state = ? WHERE packet_id = ? AND state IN ('queued', 'delivered')",
      reason === "invalidated" ? "invalidated" : "unacknowledged", packetId,
    );
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
