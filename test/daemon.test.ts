// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Connection } from "../src/protocol/connection.js";
import { accessError } from "../src/protocol/client.js";
import { resolvePaths } from "../src/protocol/paths.js";
import type { PendingView, ReconcileParams, WatchView } from "../src/protocol/methods.js";
import type { ObservedItem, SourceStatus, StatusItem } from "../src/core/source.js";
import { FakeAdapter, flush, startHarness, user, type Harness } from "./helpers.js";
import { coverageText } from "../src/daemon/app.js";
import { runRetention } from "../src/daemon/retention.js";
import type { CheckpointRow } from "../src/daemon/rows.js";
import { MIGRATIONS } from "../src/store/schema.js";

let h: Harness;
let adapter: FakeAdapter;

async function addWatch(source = "test://pr", extra: Record<string, unknown> = {}): Promise<WatchView> {
  return adapter.request<WatchView>("watch.add", { source, reason: "waiting for review", ...extra });
}

async function cycle(): Promise<void> {
  await h.daemon.collect();
  await h.daemon.deliver();
  await flush();
}

beforeEach(async () => {
  h = await startHarness();
  adapter = await FakeAdapter.connect(h.paths);
});

afterEach(async () => {
  adapter.close();
  await h.cleanup();
});

describe("first read on watch.add", () => {
  it("returns the source's state from its first read, or returns unread after the wait", async () => {
    const own = await startHarness(undefined, [], { firstReadWaitMs: 2_000 });
    const client = await FakeAdapter.connect(own.paths);
    try {
      const adding = client.request<WatchView & { created: boolean }>("watch.add", { source: "test://ready", reason: "merge when green" });
      await flush();
      await own.daemon.collect();
      const watch = await adding;
      assert.equal(watch.created, true);
      assert.notEqual(watch.checkedAt, null, "the first read completed before watch.add returned");
      assert.match(watch.coverage, /complete/);

      own.daemon.app.firstReadWaitMs = 50;
      const unread = await client.request<WatchView>("watch.add", { source: "test://slow", reason: "no read in time" });
      assert.equal(unread.checkedAt, null, "watch.add does not wait past its limit");

      const again = await client.request<WatchView & { created: boolean }>("watch.add", { source: "test://slow", reason: "repeat" });
      assert.equal(again.created, false, "an existing watch returns at once");
    } finally {
      client.close();
      await own.cleanup();
    }
  });
});

describe("daemon", () => {
  it("shows a thread's opening message from the baseline independently of newer replies", async () => {
    h.source.evidenceKind = { kind: "thread", kindVersion: 1 };
    const root = h.source.comment("root", "Opening question", {
      summary: { what: "Message", quote: "Opening question", actor: "Reader", url: "https://test.example/pr" },
    });
    h.source.items = [root, h.source.comment("reply", "A later answer")];
    const watch = await addWatch();
    const other = await addWatch("test://other");
    await adapter.request("watch.pause", { watch: other.id });
    const view = async (id = watch.id) =>
      (await adapter.request<{ watches: WatchView[] }>("watch.list")).watches.find((entry) => entry.id === id)!;
    assert.equal((await view()).threadContext, undefined);
    await cycle();
    assert.deepEqual((await view()).threadContext, { quote: "Opening question", actor: "Reader" });
    assert.equal((await view()).latestUpdate, undefined, "the baseline context is not a new update");
    assert.equal((await view(other.id)).threadContext, undefined, "context belongs to its source");

    h.source.items.push(h.source.comment("new", "Newest reply"));
    h.clock.advance(61_000);
    await cycle();
    assert.equal((await view()).latestUpdate?.summary.quote, "Newest reply");
    assert.equal((await view()).threadContext?.quote, "Opening question");
    root.version = "edited";
    root.projection = { body: "edited" };
    root.summary["quote"] = "a".repeat(238) + "\u{1F642}".repeat(10);
    h.clock.advance(61_000);
    await cycle();
    assert.equal((await view()).threadContext?.quote, "a".repeat(238) + "…");
    await adapter.request("watch.pause", { watch: watch.id });
    assert.ok((await view()).threadContext, "paused watches retain their source context");
    await adapter.request("watch.resume", { watch: watch.id });
    h.source.items = h.source.items.filter((item) => item.key !== root.key);
    for (let i = 0; i < 2; i++) {
      h.clock.advance(61_000);
      await cycle();
    }
    assert.equal((await view()).threadContext, undefined, "a removed root is not replaced with a reply");
  });

  it("does not mistake an unrelated source or reply-only thread for a thread root", async () => {
    h.source.items = [h.source.comment("root", "Not a thread", {
      summary: { quote: "Not a thread", url: "https://test.example/pr" },
    })];
    await addWatch();
    await cycle();
    const view = async () => (await adapter.request<{ watches: WatchView[] }>("watch.list")).watches[0]!;
    assert.equal((await view()).threadContext, undefined);
    h.source.evidenceKind = { kind: "thread", kindVersion: 1 };
    h.source.items = [h.source.comment("reply", "Only a reply")];
    for (let i = 0; i < 2; i++) {
      h.clock.advance(61_000);
      await cycle();
    }
    assert.equal((await view()).threadContext, undefined);
  });

  it("keeps the latest source update visible after receipt and unchanged polls", async () => {
    h.source.items = [h.source.comment("1", "baseline")];
    const watch = await addWatch();
    const view = async () => (await adapter.request<{ watches: WatchView[] }>("watch.list")).watches[0]!;
    assert.equal((await view()).latestUpdate, undefined);
    await cycle();
    assert.equal((await view()).latestUpdate, undefined, "a baseline is not a new update");

    h.source.items.push(h.source.comment("2", "latest reply"));
    h.clock.advance(61_000);
    await cycle();
    const latest = (await view()).latestUpdate!;
    assert.equal(latest.url, "https://test.example/c/2");
    assert.equal(latest.summary.quote, "latest reply");
    assert.equal(latest.observedAt, new Date(h.clock.now()).toISOString());
    await adapter.request("packet.progress", { packet: adapter.last().packet, epoch: adapter.epoch, status: "consumed" });
    assert.equal((await adapter.request<PendingView>("watch.pending")).events.length, 0);
    assert.deepEqual((await view()).latestUpdate, latest, "receipt does not clear the latest update");

    h.clock.advance(61_000);
    await cycle();
    assert.deepEqual((await view()).latestUpdate, latest, "unchanged polls do not alter the update or its time");
    await adapter.request("watch.pause", { watch: watch.id });
    assert.deepEqual((await view()).latestUpdate, latest, "paused watches retain their latest update");
  });

  it("selects the latest update by source and category with evidence and source links", async () => {
    const watch = await addWatch("test://pr", { changes: ["comments"] });
    const other = await addWatch("test://other", { changes: ["comments"] });
    await adapter.request("watch.pause", { watch: other.id });
    await cycle();
    h.source.items = [
      h.source.comment("new", "newest in the read", { occurredAt: h.clock.now() }),
      h.source.comment("old", "older in the same read", { occurredAt: h.clock.now() - 1_000 }),
    ];
    h.clock.advance(61_000);
    await cycle();
    const view = async (id: string) => (await adapter.request<{ watches: WatchView[] }>("watch.list")).watches.find((entry) => entry.id === id)!;
    assert.equal((await view(watch.id)).latestUpdate?.url, "https://test.example/c/new");
    assert.equal((await view(other.id)).latestUpdate, undefined, "another source's updates do not leak");

    h.source.items.push({
      key: "state", category: "state", projection: { state: "closed" },
      summary: { what: "state", detail: "Closed" },
    });

    h.clock.advance(61_000);
    await cycle();
    assert.equal((await view(watch.id)).latestUpdate?.url, "https://test.example/c/new", "an unselected state change does not replace the comment");
    const updated = await adapter.request<WatchView>("watch.update", { watch: watch.id, changes: ["state"] });
    assert.equal(updated.latestUpdate?.summary.detail, "Closed");
    assert.equal(updated.latestUpdate?.url, "https://test.example/pr", "updates without evidence URLs link to the source");
    await adapter.request("watch.update", { watch: watch.id, changes: [] });
    assert.equal((await view(watch.id)).latestUpdate, undefined);
  });

  it("returns a bounded linked preview of a delivered long comment", async () => {
    await addWatch();
    await cycle();
    const url = "https://test.example/c/1";
    h.source.items.push(h.source.comment("1", "body", {
      summary: { what: "comment", quote: "a".repeat(238) + "\u{1F642}".repeat(1000), url, extra: "unused" },
    }));
    h.clock.advance(61_000);
    await cycle();
    await adapter.request("packet.progress", { packet: adapter.last().packet, epoch: adapter.epoch, status: "consumed" });
    const { watches } = await adapter.request<{ watches: WatchView[] }>("watch.list");
    assert.deepEqual(watches[0]?.latestUpdate?.summary, { what: "comment", quote: "a".repeat(238) + "…" });
    assert.equal(watches[0]?.latestUpdate?.url, url, "the evidence link is not truncated with the excerpt");
  });

  it("retains the latest update while pruning older delivered history", async () => {
    const watch = await addWatch();
    await cycle();
    for (const id of ["1", "2"]) {
      h.source.items.push(h.source.comment(id, `reply ${id}`));
      h.clock.advance(61_000);
      await cycle();
      await adapter.request("packet.progress", { packet: adapter.last().packet, epoch: adapter.epoch, status: "consumed" });
    }
    h.clock.advance(8 * 86_400_000);
    runRetention(h.daemon.store, h.clock.now());
    assert.equal(h.daemon.store.get<{ n: number }>("SELECT count(*) AS n FROM events")!.n, 0);
    assert.equal(h.daemon.store.get<{ n: number }>("SELECT count(*) AS n FROM observations")!.n, 1);
    const listed = await adapter.request<{ watches: WatchView[] }>("watch.list");
    assert.equal(listed.watches[0]!.latestUpdate?.url, "https://test.example/c/2");
    await adapter.request("watch.remove", { watch: watch.id });
    h.clock.advance(61_000);
    runRetention(h.daemon.store, h.clock.now());
    assert.equal(h.daemon.store.get<{ n: number }>("SELECT count(*) AS n FROM observations")!.n, 0);
  });

  it("rejects a client without the secret", async () => {
    const connection = await new Promise<Connection>((resolve) => {
      const socket = connect(h.paths.socket, () => resolve(new Connection(socket)));
    });
    await flush();
    await assert.rejects(
      connection.request("hello", { protocol: 1, role: "cli", client: "x", proof: "0".repeat(64) }),
      /Authentication failed/,
    );
    connection.close();
  });

  it("baselines, then closes delivery on host receipt without waiting for the agent", async () => {
    h.source.items = [h.source.comment("1", "old comment")];
    const watch = await addWatch();
    assert.equal(watch.origin, "agent");
    assert.ok(watch.expiresAt, "agent watches always expire");
    await cycle();
    assert.equal(adapter.delivered.length, 0, "existing content is the baseline");

    h.source.items.push(h.source.comment("2", "Please fix the cache key"));
    h.clock.advance(61_000);
    await cycle();
    assert.equal(adapter.delivered.length, 1);
    const packet = adapter.last();
    assert.match(packet.text, /Please fix the cache key/);
    assert.match(packet.text, new RegExp(watch.label));
    assert.equal(packet.urgency, "immediate");

    assert.doesNotMatch(packet.text, /watch_ack/);
    await assert.rejects(adapter.request("watch.ack", { packet: packet.packet, outcome: "handled" }), /no assessment is needed/);
    assert.equal((await adapter.request<PendingView>("watch.pending")).events[0]?.state, "admitted");
    await adapter.request("packet.progress", { packet: packet.packet, epoch: adapter.epoch, status: "consumed" });
    const pending = await adapter.request<PendingView>("watch.pending");
    assert.equal(pending.events.length, 0);
    assert.equal(pending.packets.length, 0);
  });

  it("migrates historical assessments and confirmed delivery without hiding uncertain delivery", async () => {
    await addWatch();
    await cycle();
    h.source.items = [h.source.comment("1", "first"), h.source.comment("2", "second")];
    h.clock.advance(61_000);
    await cycle();
    const packet = adapter.last().packet;
    const ids = (await adapter.request<PendingView>("watch.pending")).events.map((event) => event.id);
    assert.equal(ids.length, 2);
    h.daemon.store.run("UPDATE events SET state = 'escalated', packet_id = NULL WHERE id = ?", ids[0]);
    h.daemon.store.run("UPDATE events SET state = 'unacknowledged' WHERE id = ?", ids[1]);
    h.daemon.store.run("UPDATE packets SET state = 'closed', close_reason = 'completed' WHERE id = ?", packet);
    adapter.answer = () => ({ status: "unknown" });
    h.source.items.push(h.source.comment("3", "no receipt"));
    h.clock.advance(61_000);
    await cycle();
    const uncertain = adapter.last().packet;
    h.clock.advance(11 * 60_000);
    await h.daemon.deliver();
    const { dir, clock, source } = h;
    // Apply the delivery-receipt data migration again, as an older database would on upgrade.
    h.daemon.store.db.exec(MIGRATIONS.find((migration) => migration.includes("Old assessments prove receipt"))!);
    adapter.close();
    await h.daemon.stop();
    h = await startHarness({ dir, clock, source });
    adapter = await FakeAdapter.connect(h.paths);
    const pending = await adapter.request<PendingView>("watch.pending");
    assert.deepEqual(pending.events.map((event) => event.state), ["unconfirmed"]);
    assert.equal(pending.events[0]?.packet, uncertain);
    assert.equal((await adapter.request<{ watches: WatchView[] }>("watch.list")).watches[0]?.pending, 0);
  });

  it("reads a source as soon as a hint names it, not at its next cadence", async () => {
    await addWatch();
    await cycle();
    const reads = h.source.reads;
    h.clock.advance(10_000);
    await h.daemon.collector.tick();
    assert.equal(h.source.reads, reads, "not due yet");
    h.source.hintKeys = ["test/pr"];
    h.source.hintCalls = [];
    assert.equal(await h.daemon.hints.tick(), 1);
    assert.ok((h.source.hintCalls[0]?.[0]?.lastReadAt ?? 0) > 0, "the hint compares with the last complete read");
    await h.daemon.collector.tick();
    assert.equal(h.source.reads, reads + 1, "read right after the hint");
    assert.equal(await h.daemon.hints.tick(), 0, "the next hint request waits for the poll interval");
  });

  it("keeps a failing source's backoff when a hint names it", async () => {
    await addWatch();
    await cycle();
    h.source.fail = { kind: "server", message: "down" };
    h.clock.advance(130_000);
    await h.daemon.collector.tick();
    const reads = h.source.reads;
    h.source.fail = undefined;
    h.source.hintKeys = ["test/pr"];
    h.clock.advance(20_000);
    assert.equal(await h.daemon.hints.tick(), 0, "not brought forward");
    await h.daemon.collector.tick();
    assert.equal(h.source.reads, reads, "still backing off");
  });

  it("makes every unit due on refresh", async () => {
    await addWatch();
    await cycle();
    h.daemon.store.run("UPDATE checkpoints SET next_due_at = ?", h.clock.now() + 3_600_000);
    h.clock.advance(1_000);
    await adapter.request("watch.refresh", {});
    await h.daemon.collector.tick();
    assert.ok(h.source.lastInput?.dueUnits.includes("comments"), "comments are read too");
  });

  it("refreshes all of a session's watches at most every ten seconds", async () => {
    await addWatch();
    await cycle();
    const reads = h.source.reads;
    h.clock.advance(5_000);
    assert.deepEqual(await adapter.request("watch.refresh", {}), { refreshed: 1, resumed: 0, suspended: 0 });
    await h.daemon.collector.tick();
    assert.equal(h.source.reads, reads + 1);
    h.clock.advance(5_000);
    assert.deepEqual(await adapter.request("watch.refresh", {}), { refreshed: 0, resumed: 0, suspended: 0 }, "throttled");
  });

  it("keeps one outstanding packet per session", async () => {
    await addWatch();
    await cycle();
    h.source.items = [h.source.comment("1", "first")];
    h.clock.advance(61_000);
    await cycle();
    h.source.items.push(h.source.comment("2", "second"));
    h.clock.advance(61_000);
    await cycle();
    assert.equal(adapter.delivered.length, 1, "second change waits for the first packet");
    const first = adapter.last().packet;
    await adapter.request("packet.progress", { packet: first, epoch: adapter.epoch, status: "consumed" });
    await h.daemon.deliver();
    await flush();
    assert.equal(adapter.delivered.length, 2);
    assert.match(adapter.last().text, /second/);
    const pending = await adapter.request<PendingView>("watch.pending");
    assert.ok(pending.events.every((event) => event.packet !== first), "received updates are not pending");
  });

  it("reconciles an unknown admission instead of resending", async () => {
    adapter.answer = () => ({ status: "unknown", reason: "connection reset" });
    await addWatch();
    await cycle();
    h.source.items = [h.source.comment("1", "change")];
    h.clock.advance(61_000);
    await cycle();
    assert.equal(adapter.delivered.length, 1);
    h.clock.advance(5_000);
    await cycle();
    assert.equal(adapter.delivered.length, 1, "no blind resend");

    adapter.reconcileAnswer = () => ({ status: "consumed" });
    h.clock.advance(61_000);
    await cycle();
    const pending = await adapter.request<PendingView>("watch.pending");
    assert.equal(pending.packets.length, 0);
    assert.equal(pending.events.length, 0);
    assert.equal(adapter.delivered.length, 1);
  });

  it("resends an admitted packet that a reconnected harness reports lost", async () => {
    await addWatch();
    await cycle();
    h.source.items = [h.source.comment("1", "change")];
    h.clock.advance(61_000);
    await cycle();
    assert.equal(adapter.delivered.length, 1);
    const first = adapter.last();
    adapter.close();
    await flush();

    adapter = await FakeAdapter.connect(h.paths);
    const asked: ReconcileParams[] = [];
    adapter.reconcileAnswer = (params) => (asked.push(params), { status: "not-admitted", reason: "queue lost" });
    await cycle();
    assert.equal(asked[0]?.packet, first.packet);
    assert.equal(typeof asked[0]?.sentAt, "number", "the send time is passed for reconciliation");
    h.clock.advance(31_000);
    await cycle();
    assert.equal(adapter.delivered.length, 1, "resent once on the new connection");
    assert.equal(adapter.last().packet, first.packet);
    assert.equal(adapter.last().epoch, adapter.epoch);
    assert.match(adapter.last().text, /change/, "the resend still carries the change");
  });

  it("closes a packet that stays unconfirmed, leaving its events visible", async () => {
    adapter.answer = () => ({ status: "unknown" });
    await addWatch();
    await cycle();
    h.source.items = [h.source.comment("1", "change")];
    h.clock.advance(61_000);
    await cycle();
    h.clock.advance(11 * 60_000);
    await h.daemon.deliver();
    const pending = await adapter.request<PendingView>("watch.pending");
    assert.equal(pending.packets[0]?.closeReason, "unconfirmed");
    assert.equal(pending.events[0]?.state, "unconfirmed");
    await adapter.request("packet.progress", { packet: adapter.last().packet, epoch: adapter.epoch, status: "consumed" });
    assert.equal((await adapter.request<PendingView>("watch.pending")).events.length, 0, "late host proof clears the delivery gap");
  });

  it("recovers a closed gap from host history on reconnect without replaying it", async () => {
    adapter.answer = () => ({ status: "unknown" });
    await addWatch();
    await cycle();
    h.source.items = [h.source.comment("1", "change")];
    h.clock.advance(61_000);
    await cycle();
    const packet = adapter.last().packet;
    adapter.close();
    await flush();
    h.clock.advance(11 * 60_000);
    await h.daemon.deliver();

    adapter = await FakeAdapter.connect(h.paths);
    adapter.reconcileAnswer = () => ({ status: "not-admitted" });
    await h.daemon.deliver();
    assert.equal((await adapter.request<PendingView>("watch.pending")).events[0]?.state, "unconfirmed");
    assert.equal(adapter.delivered.length, 0);
    adapter.close();
    await flush();

    adapter = await FakeAdapter.connect(h.paths);
    adapter.reconcileAnswer = (params) => {
      assert.equal(params.packet, packet);
      return { status: "consumed" };
    };
    await h.daemon.deliver();
    assert.equal((await adapter.request<PendingView>("watch.pending")).events.length, 0);
    assert.equal(adapter.delivered.length, 0);
  });

  it("backs off an inconclusive closed-gap lookup without blocking another gap or replaying either", async () => {
    adapter.answer = () => ({ status: "unknown" });
    await addWatch();
    await cycle();
    h.source.items = [h.source.comment("1", "first change")];
    h.clock.advance(61_000);
    await cycle();
    const first = adapter.last().packet;
    h.clock.advance(11 * 60_000);
    await h.daemon.deliver();
    h.source.items.push(h.source.comment("2", "second change"));
    await cycle();
    const second = adapter.last().packet;
    assert.notEqual(first, second);
    adapter.close();
    await flush();
    h.clock.advance(11 * 60_000);
    await h.daemon.deliver();

    adapter = await FakeAdapter.connect(h.paths);
    const asked: string[] = [];
    adapter.reconcileAnswer = ({ packet }) => {
      asked.push(packet);
      return asked.length === 1 ? { status: "unknown", reason: "history unavailable" } : { status: "consumed" };
    };
    await h.daemon.deliver();
    await h.daemon.deliver();
    await h.daemon.deliver();
    assert.deepEqual(asked, [first, second]);
    assert.equal((await adapter.request<PendingView>("watch.pending")).events.length, 1);

    h.clock.advance(31_000);
    await h.daemon.deliver();
    assert.deepEqual(asked, [first, second, first]);
    assert.equal((await adapter.request<PendingView>("watch.pending")).events.length, 0);
    assert.equal(adapter.delivered.length, 0);
  });

  it("counts an older delivery gap and shows it ahead of a full queue", async () => {
    adapter.answer = () => ({ status: "unknown" });
    const watch = await addWatch();
    await cycle();
    h.source.items = [h.source.comment("gap", "old delivery gap")];
    h.clock.advance(61_000);
    await cycle();
    h.clock.advance(11 * 60_000);
    await h.daemon.deliver();

    for (let i = 0; i < 205; i++) h.source.items.push(h.source.comment(String(i), `new change ${i}`));
    await h.daemon.collect();
    const pending = await adapter.request<PendingView>("watch.pending");
    assert.equal(pending.events.length, 200);
    assert.equal(pending.events[0]?.state, "unconfirmed");
    const { watches } = await adapter.request<{ watches: WatchView[] }>("watch.list");
    assert.equal(watches.find(({ id }) => id === watch.id)?.deliveryGaps, 1);
    assert.equal(watches.find(({ id }) => id === watch.id)?.pending, 205);
  });

  it("retries a packet that was not admitted, with the same ID", async () => {
    let calls = 0;
    adapter.answer = () => (++calls === 1 ? { status: "not-admitted", reason: "busy" } : { status: "admitted", receipt: "m" });
    await addWatch();
    await cycle();
    h.source.items = [h.source.comment("1", "change")];
    h.clock.advance(61_000);
    await cycle();
    h.clock.advance(31_000);
    await h.daemon.deliver();
    await flush();
    assert.equal(adapter.delivered.length, 2);
    assert.equal(adapter.delivered[0]!.packet, adapter.delivered[1]!.packet);
  });

  it("omits a superseded event when retrying a packet with other changes", async () => {
    adapter.answer = () => ({ status: "not-admitted" });
    await addWatch();
    await cycle();
    h.source.items = [h.source.comment("1", "obsolete"), h.source.comment("2", "keep")];
    h.clock.advance(61_000);
    await cycle();
    const packet = adapter.last().packet;
    const events = (await adapter.request<PendingView>("watch.pending")).events;
    const obsolete = events.find((event) => event.summary.quote === "obsolete")!;
    h.daemon.store.run("UPDATE events SET state = 'superseded' WHERE id = ?", obsolete.id);
    h.clock.advance(31_000);
    await h.daemon.deliver();
    await flush();
    assert.equal(adapter.last().packet, packet);
    assert.doesNotMatch(adapter.last().text, /obsolete/);
    assert.match(adapter.last().text, /keep/);
  });

  it("closes a retry packet when all its events were superseded", async () => {
    adapter.answer = () => ({ status: "not-admitted" });
    await addWatch();
    await cycle();
    h.source.items = [h.source.comment("1", "obsolete")];
    h.clock.advance(61_000);
    await cycle();
    const packet = adapter.last().packet;
    const event = (await adapter.request<PendingView>("watch.pending")).events[0]!;
    h.daemon.store.run("UPDATE events SET state = 'superseded' WHERE id = ?", event.id);
    h.clock.advance(31_000);
    await h.daemon.deliver();
    await flush();
    assert.equal(adapter.delivered.length, 1);
    assert.equal(h.daemon.store.get<{ state: string }>("SELECT state FROM packets WHERE id = ?", packet)?.state, "closed");
  });

  it("refuses an agent re-adding a watch the user removed", async () => {
    const watch = await addWatch();
    const cli = await user(h.paths);
    try {
      await cli.request("watch.remove", { session: adapter.bindingId, watch: watch.label });
      await assert.rejects(addWatch(), /user removed/);
      const again = await cli.request<WatchView>("watch.add", { session: adapter.bindingId, source: "test://pr" });
      assert.equal(again.origin, "user");
    } finally {
      cli.close();
    }
  });

  describe("sandbox access diagnostics", () => {
    it("reports denied state and runtime paths without suggesting a bypass", () => {
      const paths = resolvePaths({ SSW_STATE_DIR: "/denied/state" });
      const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
      assert.match(accessError(denied, paths)!.message, /\/denied\/state/);
      assert.match(accessError(denied, paths)!.message, /cannot override/);
      assert.equal(accessError(Object.assign(new Error("missing"), { code: "ENOENT" }), paths), undefined);
    });
  });

  it("undoes a user's removal within a minute, with the watch's state and unsent changes", async () => {
    const watch = await addWatch(undefined, { policy: { urgency: { comments: "batched" } } });
    await cycle();
    h.source.items = [h.source.comment("1", "change")];
    h.clock.advance(61_000);
    await h.daemon.collect();
    const cli = await user(h.paths);
    try {
      await cli.request("watch.remove", { session: adapter.bindingId, watch: watch.label });
      // The tombstone may be written a moment before the removal is recorded.
      h.daemon.store.run("UPDATE tombstones SET removed_at = removed_at - 1");
      let list = await cli.request<{ watches: WatchView[]; removed: Array<{ undoable: boolean; watch?: string; url: string }> }>("watch.list", { session: adapter.bindingId });
      assert.equal(list.watches.length, 0);
      assert.equal(list.removed[0]?.undoable, true);
      assert.equal(list.removed[0]?.url, "https://test.example/pr");
      await assert.rejects(adapter.request("watch.restore", { watch: watch.label }), /no longer be undone/, "the agent cannot undo the user's removal");
      const restored = await cli.request<WatchView>("watch.restore", { session: adapter.bindingId, watch: list.removed[0]!.watch });
      assert.equal(restored.state, "active");
      list = await cli.request("watch.list", { session: adapter.bindingId });
      assert.equal(list.removed.length, 0, "the removal no longer blocks the agent");
      const pending = await adapter.request<PendingView>("watch.pending");
      assert.equal(pending.events.length, 1, "the unsent change is back");
      h.clock.advance(61_000);
      await h.daemon.deliver();
      await flush();
      assert.match(adapter.last().text, /change/, "and it is delivered, not discarded");

      await cli.request("watch.remove", { session: adapter.bindingId, watch: watch.label });
      h.clock.advance(61_000);
      await assert.rejects(cli.request("watch.restore", { session: adapter.bindingId, watch: watch.label }), /no longer be undone/);
    } finally {
      cli.close();
    }
  });

  it("offers Undo only to the actor that removed a watch", async () => {
    const watch = await addWatch(undefined, { policy: { urgency: { comments: "batched" } } });
    await cycle();
    h.source.items = [h.source.comment("1", "later")];
    h.clock.advance(61_000);
    await h.daemon.collect();
    await adapter.request("watch.remove", { watch: watch.label });
    const cli = await user(h.paths);
    try {
      const list = await cli.request<{ removed: Array<{ undoable: boolean }> }>("watch.list", { session: adapter.bindingId });
      assert.equal(list.removed[0]?.undoable, false, "the user cannot undo the agent's removal");
    } finally {
      cli.close();
    }
    await adapter.request("watch.restore", { watch: watch.label });
    const state = h.daemon.store.get<{ state: string }>("SELECT state FROM events")!.state;
    assert.equal(state, "pending");
  });

  it("holds every unsent change of a removed watch until the undo window ends", async () => {
    const watch = await addWatch(undefined, { policy: { urgency: { comments: "batched" } } });
    await cycle();
    h.source.items = Array.from({ length: 600 }, (_, i) => h.source.comment(String(i), `change ${i}`));
    h.clock.advance(61_000);
    await h.daemon.collector.tick();
    const first = h.daemon.store.get<{ id: string }>("SELECT id FROM events ORDER BY id LIMIT 1")!.id;
    h.daemon.store.run("UPDATE events SET created_at = ? WHERE id = ?", h.clock.now() - 30 * 86_400_000, first);
    await adapter.request("watch.remove", { watch: watch.label });
    runRetention(h.daemon.store, h.clock.now());
    await adapter.request("watch.restore", { watch: watch.label });
    const counts = h.daemon.store.get<{ pending: number }>("SELECT count(*) AS pending FROM events WHERE state = 'pending'")!;
    assert.equal(counts.pending, 600, "none is cut off, including the oldest change");

    await adapter.request("watch.remove", { watch: watch.label });
    h.clock.advance(61_000);
    runRetention(h.daemon.store, h.clock.now());
    assert.equal(h.daemon.store.get<{ n: number }>("SELECT count(*) AS n FROM events WHERE state = 'held'")!.n, 0, "discarded after the window");
  });

  it("refuses an adapter acting with user authority", async () => {
    await assert.rejects(adapter.request("watch.wake", { watch: "x" }), /user authority/);
    await assert.rejects(adapter.request("watch.list", { session: "someone-else" }), /own watches/);
  });

  it("invalidates pending events when a watch is paused", async () => {
    const watch = await addWatch(undefined, { policy: { urgency: { comments: "batched" } } });
    await cycle();
    h.source.items = [h.source.comment("1", "change")];
    h.clock.advance(61_000);
    await h.daemon.collect();
    await adapter.request("watch.pause", { watch: watch.label });
    h.clock.advance(120_000);
    await cycle();
    assert.equal(adapter.delivered.length, 0);
    const conflict = adapter.request("watch.resume", { watch: watch.label, expectedRevision: 1 });
    await assert.rejects(conflict, /changed since revision 1/);
  });

  it("exposes the actual scheduled check only for active, unexpired watches", async () => {
    const watch = await addWatch();
    await cycle();
    const list = async () => (await adapter.request<{ watches: WatchView[] }>("watch.list")).watches.find((item) => item.id === watch.id)!;
    const group = h.daemon.store.get<{ id: string; next_run_at: number }>("SELECT id, next_run_at FROM collection_groups")!;
    assert.deepEqual((await list()).nextCheck, { state: "scheduled", at: new Date(group.next_run_at).toISOString() });
    h.daemon.store.run("UPDATE collection_groups SET lease_until = ? WHERE id = ?", h.clock.now() + 60_000, group.id);
    assert.deepEqual((await list()).nextCheck, { state: "checking" });
    h.daemon.store.run("UPDATE collection_groups SET lease_until = NULL, health = 'degraded', next_run_at = ? WHERE id = ?", h.clock.now() + 300_000, group.id);
    assert.deepEqual((await list()).nextCheck, { state: "scheduled", at: new Date(h.clock.now() + 300_000).toISOString() }, "a retry is reported as scheduled");
    await adapter.request("watch.pause", { watch: watch.label });
    assert.equal((await list()).nextCheck, undefined);
    await adapter.request("watch.resume", { watch: watch.label });
    h.daemon.store.run("UPDATE subscriptions SET expires_at = ? WHERE id = ?", h.clock.now(), watch.id);
    assert.equal((await list()).nextCheck, undefined, "an expired deadline is not shown as a future check");
    h.daemon.store.run("UPDATE subscriptions SET expires_at = NULL WHERE id = ?", watch.id);
    h.daemon.store.run("UPDATE collection_groups SET state = 'completed' WHERE id = ?", group.id);
    assert.equal((await list()).nextCheck, undefined);
  });

  it("batches changes by the watching account", async () => {
    await addWatch();
    await cycle();
    h.source.items = [h.source.comment("1", "my reply", { actor: "tester" })];
    h.clock.advance(61_000);
    await cycle();
    h.clock.advance(24_999);
    await cycle();
    assert.equal(adapter.delivered.length, 0, "a low change alone waits");
    h.clock.advance(1);
    await cycle();
    assert.equal(adapter.delivered.length, 1);
    assert.match(adapter.last().text, /my reply/);
  });

  it("sends low changes together with the next urgent one", async () => {
    await addWatch();
    await cycle();
    h.source.items = [h.source.comment("1", "my reply", { actor: "tester" })];
    h.clock.advance(61_000);
    await cycle();
    assert.equal(adapter.delivered.length, 0);
    h.source.items.push(h.source.comment("2", "reviewer asks for a test"));
    h.clock.advance(61_000);
    await cycle();
    assert.equal(adapter.delivered.length, 1, "the urgent change sends the whole batch");
    assert.match(adapter.last().text, /my reply/);
    assert.match(adapter.last().text, /reviewer asks for a test/);
  });

  it("lowers own changes also in a category whose urgency the policy sets", async () => {
    await addWatch(undefined, { policy: { urgency: { comments: "immediate" } } });
    await cycle();
    h.source.items = [h.source.comment("1", "my reply", { actor: "tester" })];
    h.clock.advance(61_000);
    await cycle();
    assert.equal(adapter.delivered.length, 0);
  });

  it("keeps a comment by the watching account that addresses the agent urgent", async () => {
    await addWatch();
    await cycle();
    h.source.items = [h.source.comment("1", "@copilot please also rename the flag", { actor: "Tester" })];
    h.clock.advance(61_000);
    await cycle();
    assert.equal(adapter.delivered.length, 1);
  });

  it("batches non-urgent changes", async () => {
    await addWatch(undefined, { policy: { urgency: { comments: "batched" } } });
    await cycle();
    h.source.items = [h.source.comment("1", "a")];
    h.clock.advance(61_000);
    await cycle();
    assert.equal(adapter.delivered.length, 0, "waits for the batch window");
    h.clock.advance(24_999);
    await cycle();
    assert.equal(adapter.delivered.length, 0, "does not send before the batch deadline");
    h.clock.advance(1);
    await cycle();
    assert.equal(adapter.delivered.length, 1, "sends at 25 seconds, allowing one delivery tick within 30 seconds");
  });

  it("completes the watch after a final sweep on a terminal state", async () => {
    const watch = await addWatch();
    h.source.items = [{ key: "state", category: "state", projection: { state: "open" }, transitionFields: ["state"], summary: { what: "resource", detail: "open" } }];
    await cycle();
    h.source.items = [{ key: "state", category: "state", projection: { state: "closed" }, transitionFields: ["state"], summary: { what: "resource", detail: "closed" } }];
    h.source.terminal = "closed";
    h.clock.advance(61_000);
    await h.daemon.collect();
    await h.daemon.collect();
    await h.daemon.deliver();
    await flush();
    assert.match(adapter.last().text, /open -&gt; closed|open -> closed/);
    const { watches } = await adapter.request<{ watches: WatchView[] }>("watch.list");
    assert.equal(watches.find((w) => w.id === watch.id)?.state, "completed");
    const readsBefore = h.source.reads;
    h.clock.advance(10 * 60_000);
    await h.daemon.collect();
    assert.equal(h.source.reads, readsBefore, "collection stopped");
  });

  it("blocks a collector on authentication failure", async () => {
    await addWatch();
    h.source.fail = { kind: "auth", message: "bad token" };
    await h.daemon.collect();
    const status = await adapter.request<{ collectors: Array<{ health: string }> }>("status");
    assert.equal(status.collectors[0]?.health, "blocked");
  });

  it("reports existing content once with baseline assess", async () => {
    h.source.items = [h.source.comment("1", "open question")];
    const other = await FakeAdapter.connect(h.paths, "session-2");
    try {
      await other.request("watch.add", { source: "test://pr", reason: "first" });
      await h.daemon.collect();
      await addWatch(undefined, { baseline: "assess" });
      await h.daemon.deliver();
      await flush();
      assert.equal(adapter.delivered.length, 1);
      assert.match(adapter.last().text, /open question/);
      assert.equal(other.delivered.length, 0);
    } finally {
      other.close();
    }
  });
});

describe("daemon restart", () => {
  it("reconciles a packet that was being sent when the daemon stopped", async () => {
    let release: (() => void) | undefined;
    adapter.answer = () => {
      return new Promise<never>((resolve) => {
        release = () => resolve({ status: "admitted", receipt: "late" } as never);
      }) as never;
    };
    await addWatch();
    await cycle();
    h.source.items = [h.source.comment("1", "change")];
    h.clock.advance(61_000);
    await h.daemon.collect();
    void h.daemon.deliver();
    await flush();
    assert.equal(adapter.delivered.length, 1);
    adapter.close();
    release?.();
    const { dir, clock, source } = h;
    await h.daemon.stop();

    h = await startHarness({ dir, clock, source });
    adapter = await FakeAdapter.connect(h.paths);
    adapter.reconcileAnswer = () => ({ status: "completed" });
    await h.daemon.deliver();
    await flush();
    assert.equal(adapter.delivered.length, 0, "reconciled, not resent");
    const pending = await adapter.request<PendingView>("watch.pending");
    assert.equal(pending.events.length, 0);
  });
});

describe("daemon regressions", () => {
  it("reports a collector without an active watch as idle, not as scheduled", async () => {
    const watch = await addWatch();
    await cycle();
    let status = await adapter.request<{ collectors: Array<{ state: string; nextRun: string | null }> }>("status");
    assert.equal(status.collectors[0]?.state, "active");
    assert.ok(status.collectors[0]?.nextRun);
    await adapter.request("watch.pause", { watch: watch.id });
    h.clock.advance(3_600_000);
    await h.daemon.collect();
    status = await adapter.request<{ collectors: Array<{ state: string; nextRun: string | null }> }>("status");
    assert.equal(status.collectors[0]?.state, "idle");
    assert.equal(status.collectors[0]?.nextRun, null);
  });

  it("flags a polled collector that stays due past its cadence as overdue, and answers daemon.info", async () => {
    await addWatch();
    await cycle();
    type Status = { release: string; overdueCollectors: number; collectors: Array<{ overdue: boolean }> };
    let status = await adapter.request<Status>("status");
    assert.equal(status.overdueCollectors, 0);
    assert.equal(status.collectors[0]?.overdue, false);
    h.clock.advance(24 * 3_600_000);
    status = await adapter.request<Status>("status");
    assert.equal(status.overdueCollectors, 1);
    assert.equal(status.collectors[0]?.overdue, true);
    assert.equal(typeof status.release, "string");
    const info = await adapter.request<{ release: string; protocol: number; pid: number; clients: number; settings: Record<string, unknown> }>("daemon.info");
    assert.equal(info.protocol, 1);
    assert.equal(info.pid, process.pid);
    assert.ok(info.clients >= 1);
    assert.equal(info.settings["batchSeconds"], 30);
  });

  it("keeps the baseline when the first read of a unit fails", async () => {
    h.source.items = [h.source.comment("1", "existing"), h.source.comment("2", "existing too")];
    h.source.fail = { kind: "server", message: "502" };
    await addWatch();
    await h.daemon.collect();
    h.source.fail = undefined;
    h.clock.advance(5 * 60_000);
    await cycle();
    assert.equal(adapter.delivered.length, 0, "existing content is not reported after a failed first read");
  });

  it("keeps only the latest passive event per item", async () => {
    await addWatch(undefined, { policy: { urgency: { comments: "passive" } } });
    await cycle();
    for (const body of ["v1", "v2", "v3"]) {
      h.source.items = [h.source.comment("1", body)];
      h.clock.advance(61_000);
      await cycle();
    }
    const pending = await adapter.request<PendingView>("watch.pending");
    assert.equal(pending.events.length, 1);
    assert.equal(pending.events[0]?.summary["quote"], "v3");
    assert.equal(adapter.delivered.length, 0, "passive events never wake the session");
  });

  it("completes a watch added after the source reached its terminal state", async () => {
    h.source.items = [{ key: "state", category: "state", projection: { state: "closed" }, summary: { what: "resource", detail: "closed" } }];
    h.source.terminal = "closed";
    const first = await addWatch();
    await h.daemon.collect();
    await h.daemon.collect();
    const other = await FakeAdapter.connect(h.paths, "session-2");
    try {
      const second = await other.request<WatchView>("watch.add", { source: "test://pr", reason: "late" });
      h.clock.advance(61_000);
      await h.daemon.collect();
      await h.daemon.collect();
      const { watches } = await other.request<{ watches: WatchView[] }>("watch.list");
      assert.equal(watches.find((w) => w.id === second.id)?.state, "completed");
      const mine = await adapter.request<{ watches: WatchView[] }>("watch.list");
      assert.equal(mine.watches.find((w) => w.id === first.id)?.state, "completed");
    } finally {
      other.close();
    }
  });

  for (const alreadyClosed of [true, false]) {
    it(`delivers comments after closure when enrolled ${alreadyClosed ? "already closed" : "while open"} with no terminal states`, async () => {
      if (alreadyClosed) h.source.terminal = "closed";
      const persistent = await addWatch("test://pr", { policy: { until: [] } });
      const ordinary = await FakeAdapter.connect(h.paths, "session-2");
      try {
        await ordinary.request("watch.add", { source: "test://pr", reason: "ordinary watch" });
        await cycle();
        h.source.terminal = "closed";
        h.clock.advance(61_000);
        await cycle();
        await cycle();
        assert.equal((await ordinary.request<{ watches: WatchView[] }>("watch.list")).watches[0]?.state, "completed");
        assert.equal((await adapter.request<{ watches: WatchView[] }>("watch.list")).watches[0]?.state, "active");

        h.source.items.push(h.source.comment("renewed", "New request after closure"));
        h.clock.advance(61_000);
        await cycle();
        h.clock.advance(31_000);
        await cycle();
        assert.match(adapter.last().text, /New request after closure/);
        assert.equal(ordinary.delivered.length, 0);

        const paused = await adapter.request<WatchView>("watch.pause", { watch: persistent.id });
        const addAgain = await addWatch("test://pr", { policy: { until: [] } });
        assert.equal(addAgain.id, paused.id);
        assert.equal(addAgain.state, "paused");
        const owner = await user(h.paths);
        try {
          await owner.request("watch.remove", { session: adapter.bindingId, watch: persistent.id });
          await assert.rejects(addWatch("test://pr", { policy: { until: [] } }), /user removed/);
        } finally {
          owner.close();
        }
      } finally {
        ordinary.close();
      }
    });
  }
});

describe("coverageText", () => {
  const row = (unit: string, at: string) =>
    ({ group_id: "g", unit, coverage: "complete", cursor: null, last_full_at: null, complete_through: Date.parse(at), gap_from: null, last_error: null, next_due_at: 0 }) as CheckpointRow;

  it("shows when each part of a source was last read", () => {
    const text = coverageText([
      row("state", "2027-01-04T09:47:00Z"),
      row("reviews", "2027-01-04T09:43:00Z"),
      row("comments.issue", "2027-01-04T09:47:00Z"),
      row("comments.review", "2027-01-04T09:47:00Z"),
    ]);
    assert.equal(text, "complete, read state, comments 09:47Z; reviews 09:43Z");
  });

  it("uses one time when every part was read together", () => {
    assert.equal(coverageText([row("state", "2027-01-04T09:47:00Z"), row("checks", "2027-01-04T09:47:00Z")]), "complete, read 09:47Z");
  });
});

describe("source status", () => {
  const state = (value: string): ObservedItem => ({ key: "s", category: "state", projection: { value }, summary: { what: "state", detail: value } });
  const status = (items: ReadonlyMap<string, StatusItem>): SourceStatus => {
    const value = String(items.get("s")?.projection["value"] ?? "waiting");
    return value === "ready"
      ? { state: "ready", label: "Ready", summary: "all good", turn: "session", tone: "active", icon: [] }
      : { state: "waiting", label: "Waiting", turn: "others", tone: "active", icon: [] };
  };
  const statusEvents = async () => (await adapter.request<PendingView>("watch.pending")).events.filter((e) => e.summary["what"] === "status");

  it("confirms a candidate status with a read soon after, not a full cadence later", async () => {
    h.source.statusOf = status;
    h.source.items = [{ ...state("waiting"), summary: { what: "state", detail: "waiting", urgency: "passive" } }];
    await addWatch();
    await cycle();
    h.source.items = [{ ...state("ready"), summary: { what: "state", detail: "ready", urgency: "passive" } }];
    h.clock.advance(61_000);
    await cycle();
    h.clock.advance(21_000);
    await cycle();
    const view = (await adapter.request<{ watches: WatchView[] }>("watch.list")).watches[0]!;
    assert.equal(view.status?.state, "ready");
  });

  it("takes the first status as baseline and reports a change seen by two complete reads", async () => {
    h.source.statusOf = status;
    h.source.items = [{ ...state("waiting"), summary: { what: "state", detail: "waiting", urgency: "passive" } }];
    await addWatch();
    await cycle();
    let view = (await adapter.request<{ watches: WatchView[] }>("watch.list")).watches[0]!;
    assert.equal(view.status?.state, "waiting");

    h.source.items = [{ ...state("ready"), summary: { what: "state", detail: "ready", urgency: "passive" } }];
    h.clock.advance(61_000);
    await cycle();
    view = (await adapter.request<{ watches: WatchView[] }>("watch.list")).watches[0]!;
    assert.equal(view.status?.state, "waiting", "one read is not enough");
    assert.equal((await statusEvents()).length, 0);

    h.source.partial = true;
    h.clock.advance(61_000);
    await cycle();
    assert.equal((await statusEvents()).length, 0, "a partial read does not count");

    h.source.partial = false;
    h.clock.advance(61_000);
    await cycle();
    view = (await adapter.request<{ watches: WatchView[] }>("watch.list")).watches[0]!;
    assert.equal(view.status?.state, "ready");
    assert.equal(view.status?.summary, "all good");
    const events = await statusEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0]!.urgency, "batched", "the session's turn wakes the session");
    assert.equal(events[0]!.summary["detail"], "Ready");
  });

  it("supersedes a pending status only after a newer status is confirmed", async () => {
    h.source.statusOf = status;
    h.source.items = [state("waiting")];
    await addWatch();
    await cycle();
    h.source.items = [state("ready"), h.source.comment("1", "Please review")];
    h.clock.advance(61_000);
    await cycle();
    h.clock.advance(61_000);
    await cycle();
    h.clock.advance(31_000);
    await cycle();
    const old = (await statusEvents()).find((event) => event.summary.detail === "Ready");
    assert.ok(old);

    h.source.items = [state("waiting"), h.source.comment("1", "Please review")];
    h.clock.advance(61_000);
    await cycle();
    assert.ok((await statusEvents()).some((event) => event.id === old.id), "one read does not supersede");
    h.clock.advance(61_000);
    await cycle();
    const pending = await adapter.request<PendingView>("watch.pending");
    assert.ok(!pending.events.some((event) => event.id === old.id));
    assert.ok(pending.history.some((event) => event.id === old.id && event.summary.detail === "Ready"));
    assert.ok(pending.events.some((event) => event.summary.what === "comment"), "comments remain pending");
    assert.equal(h.daemon.store.get<{ state: string }>("SELECT state FROM events WHERE id = ?", old.id)?.state, "superseded");
    // Simulate an existing database created before status supersession was added.
    h.daemon.store.run("UPDATE events SET state = 'unacknowledged' WHERE id = ?", old.id);
    const { dir, clock, source } = h;
    adapter.close();
    await h.daemon.stop();
    h = await startHarness({ dir, clock, source });
    adapter = await FakeAdapter.connect(h.paths);
    const restored = await adapter.request<PendingView>("watch.pending");
    assert.ok(restored.history.some((event) => event.id === old.id));
    assert.ok(restored.events.some((event) => event.summary.what === "comment"));
  });

  it("does not restore an obsolete held status when another session confirmed a newer one", async () => {
    h.source.statusOf = status;
    h.source.items = [state("waiting")];
    const watch = await addWatch();
    const other = await FakeAdapter.connect(h.paths, "session-2");
    try {
      await other.request("watch.add", { source: "test://pr", reason: "waiting" });
      await h.daemon.collect();
      h.source.items = [state("ready"), h.source.comment("1", "Keep this comment")];
      h.clock.advance(61_000);
      await h.daemon.collect();
      h.clock.advance(21_000);
      await h.daemon.collect();
      const old = (await statusEvents()).find((event) => event.summary.detail === "Ready");
      assert.ok(old);
      await adapter.request("watch.remove", { watch: watch.label });
      h.source.items = [state("waiting"), h.source.comment("1", "Keep this comment")];
      await other.request("watch.refresh", {});
      await h.daemon.collect();
      h.clock.advance(21_000);
      await h.daemon.collect();
      await adapter.request("watch.restore", { watch: watch.label });
      const restored = await adapter.request<PendingView>("watch.pending");
      assert.ok(restored.history.some((event) => event.id === old.id));
      assert.ok(!restored.events.some((event) => event.id === old.id));
      assert.ok(restored.events.some((event) => event.summary.what === "comment"), "other held events survive");
    } finally {
      other.close();
    }
  });
});

it("wakes a watch-list client waiting in watch.changed when a read is committed", async () => {
  const h = await startHarness();
  const client = await FakeAdapter.connect(h.paths);
  try {
    const first = await client.request<{ revision: number }>("watch.changed", { after: -1 });
    const waiting = client.request<{ revision: number }>("watch.changed", { after: first.revision, timeoutMs: 20_000 });
    let settled = false;
    void waiting.then(() => (settled = true));
    await flush();
    assert.equal(settled, false, "nothing changed yet");
    await client.request("watch.add", { source: "test://changed" });
    const next = await waiting;
    assert.ok(next.revision > first.revision);
    const timedOut = await client.request<{ revision: number }>("watch.changed", { after: next.revision, timeoutMs: 50 });
    assert.ok(timedOut.revision >= next.revision, "a quiet wait returns after its timeout");
  } finally {
    client.close();
    await h.cleanup();
  }
});

describe("watch lifecycle cleanup", () => {
  const DAY = 86_400_000;
  type Listed = { watches: WatchView[]; removed: Array<{ watch?: string }> };
  async function userWatch(cli: Connection, source = "test://pr"): Promise<WatchView> {
    return cli.request<WatchView>("watch.add", { session: adapter.bindingId, source });
  }
  const listed = async (cli: Connection) => cli.request<Listed>("watch.list", { session: adapter.bindingId });
  const groupState = () => h.daemon.store.get<{ state: string }>("SELECT state FROM collection_groups")?.state;

  it("expires an archived session's watches after 7 days, and resuming before that reactivates them", async () => {
    const cli = await user(h.paths);
    try {
      await userWatch(cli);
      await adapter.request("session.lifecycle", { state: "archived" });
      h.clock.advance(6 * DAY);
      await h.daemon.collect();
      assert.equal((await listed(cli)).watches[0]?.state, "suspended");
      await adapter.request("session.lifecycle", { state: "resumed" });
      assert.equal((await listed(cli)).watches[0]?.state, "active");
      await adapter.request("session.lifecycle", { state: "archived" });
      h.clock.advance(7 * DAY + 1000);
      await h.daemon.collect();
      const watch = (await listed(cli)).watches[0]!;
      assert.equal(watch.state, "expired");
      assert.equal(watch.endReason, "session-archived");
      const status = await cli.request<{ expiredWatches: Record<string, number> }>("status");
      assert.equal(status.expiredWatches["session-archived"], 1);
    } finally {
      cli.close();
    }
  });

  it("keeps a done session's watches active, suspends them when archived, and expires them on the archived clock", async () => {
    const cli = await user(h.paths);
    try {
      await userWatch(cli);
      await adapter.request("session.lifecycle", { state: "done" });
      assert.equal((await listed(cli)).watches[0]?.state, "active");
      h.clock.advance(3 * DAY);
      await adapter.request("session.lifecycle", { state: "busy" });
      assert.equal((await listed(cli)).watches[0]?.state, "active");
      await adapter.request("session.lifecycle", { state: "done" });
      h.clock.advance(5 * DAY);
      await adapter.request("session.lifecycle", { state: "archived" });
      assert.equal((await listed(cli)).watches[0]?.state, "suspended");
      h.clock.advance(2 * DAY + 1000);
      await h.daemon.collect();
      const watch = (await listed(cli)).watches[0]!;
      assert.equal(watch.state, "expired", "archiving a done session keeps its expiry clock");
      assert.equal(watch.endReason, "session-archived");
    } finally {
      cli.close();
    }
  });

  it("expires a paused watch of an archived or done session on the same clock, and keeps it paused on resume", async () => {
    const cli = await user(h.paths);
    try {
      const watch = await userWatch(cli);
      await cli.request("watch.pause", { session: adapter.bindingId, watch: watch.label });
      await adapter.request("session.lifecycle", { state: "archived" });
      h.clock.advance(DAY);
      await adapter.request("session.lifecycle", { state: "resumed" });
      assert.equal((await listed(cli)).watches[0]?.state, "paused", "resuming does not reactivate a paused watch");
      await adapter.request("session.lifecycle", { state: "done" });
      const preview = await cli.request<{ candidates: Record<string, Array<{ state: string }>> }>("watch.prune", { session: adapter.bindingId });
      assert.equal(preview.candidates["session-done"]?.[0]?.state, "paused");
      h.clock.advance(7 * DAY - 1000);
      await h.daemon.collect();
      assert.equal((await listed(cli)).watches[0]?.state, "paused");
      h.clock.advance(2000);
      await h.daemon.collect();
      const expired = (await listed(cli)).watches[0]!;
      assert.equal(expired.state, "expired");
      assert.equal(expired.endReason, "session-done");
    } finally {
      cli.close();
    }
  });

  it("expires the watches of a session disconnected for 14 days", async () => {
    const cli = await user(h.paths);
    try {
      await userWatch(cli);
      await adapter.request("session.lifecycle", { state: "disconnected" });
      h.clock.advance(13 * DAY);
      await h.daemon.collect();
      assert.equal((await listed(cli)).watches[0]?.state, "active");
      h.clock.advance(DAY + 1000);
      await h.daemon.collect();
      const watch = (await listed(cli)).watches[0]!;
      assert.equal(watch.state, "expired");
      assert.equal(watch.endReason, "session-gone");
    } finally {
      cli.close();
    }
  });

  it("completes a group no watch needs once the undo window passed, and reopens it when a watch returns", async () => {
    const watch = await addWatch();
    await cycle();
    await adapter.request("watch.remove", { watch: watch.label });
    await h.daemon.collect();
    assert.equal(groupState(), "active", "a removal that can be undone keeps the group");
    assert.equal((await adapter.request<Listed>("watch.list")).removed.length, 1);
    h.clock.advance(61_000);
    await h.daemon.collect();
    assert.equal(groupState(), "completed");
    assert.equal((await adapter.request<Listed>("watch.list")).removed.length, 0, "a removal that can no longer be undone is hidden");
    const again = await addWatch();
    assert.equal(again.state, "active");
    assert.equal(groupState(), "active");
    h.source.items = [h.source.comment("9", "new")];
    h.clock.advance(61_000);
    await cycle();
    assert.ok(h.daemon.store.get<{ n: number }>("SELECT count(*) AS n FROM checkpoints")!.n > 0, "the reopened group is read again");
  });

  it("restores a watch removed by prune within the undo window, reopening its group", async () => {
    const cli = await user(h.paths);
    try {
      await userWatch(cli);
      await adapter.request("session.lifecycle", { state: "archived" });
      h.clock.advance(2 * DAY);
      const preview = await cli.request<{ candidates: Record<string, unknown[]> }>("watch.prune", { session: adapter.bindingId });
      assert.equal(preview.candidates["session-archived"]?.length, 1);
      // The only watch is user-added, so the agent's own prune finds and removes nothing.
      const agentRun = await adapter.request<{ removed: number; candidates: Record<string, unknown[]> }>("watch.prune", { dryRun: false });
      assert.equal(agentRun.removed, 0);
      assert.deepEqual(agentRun.candidates, {});
      await assert.rejects(adapter.request("watch.prune", { source: "test://pr" }), /by source/);
      assert.equal((await cli.request<{ candidates: Record<string, unknown[]> }>("watch.prune", { olderThan: "3d" })).candidates["session-archived"], undefined);
      const applied = await cli.request<{ removed: number }>("watch.prune", { dryRun: false, olderThan: "1d" });
      assert.equal(applied.removed, 1);
      const removed = (await listed(cli)).removed[0]!;
      const restored = await cli.request<WatchView>("watch.restore", { session: adapter.bindingId, watch: removed.watch });
      assert.equal(restored.state, "suspended");
      assert.equal(restored.endReason, undefined);
    } finally {
      cli.close();
    }
  });

  it("lets an agent prune only its own session's agent-added watches, undoably", async () => {
    const cli = await user(h.paths);
    const other = await FakeAdapter.connect(h.paths, "session-2");
    try {
      const mine = await addWatch("test://a", { policy: { expiresAt: new Date(h.clock.now() + 60_000).toISOString() } });
      await userWatch(cli, "test://b");
      await other.request("watch.add", { source: "test://c", reason: "other", policy: { expiresAt: new Date(h.clock.now() + 60_000).toISOString() } });
      h.clock.advance(61_000);
      await h.daemon.collect();
      const preview = await adapter.request<{ dryRun: boolean; candidates: Record<string, Array<{ watch: string }>> }>("watch.prune", {});
      assert.equal(preview.dryRun, true);
      assert.deepEqual(preview.candidates["finished"]?.map((c) => c.watch), [mine.label], "user-added and other sessions' watches are not candidates");
      await assert.rejects(adapter.request("watch.prune", { session: other.bindingId }), /own watches/);
      const applied = await adapter.request<{ removed: number }>("watch.prune", { dryRun: false });
      assert.equal(applied.removed, 1);
      const list = await adapter.request<{ watches: WatchView[]; removed: Array<{ watch?: string; undoable: boolean }> }>("watch.list");
      assert.deepEqual(list.watches.map((w) => w.source.key), ["test/b"]);
      assert.equal(list.removed[0]?.undoable, true);
      const restored = await adapter.request<WatchView>("watch.restore", { watch: list.removed[0]!.watch });
      assert.equal(restored.state, "expired");
      assert.equal((await other.request<{ watches: WatchView[] }>("watch.list")).watches.length, 1);
    } finally {
      other.close();
      cli.close();
    }
  });

  it("deletes finished watches and completed groups after 30 days but keeps a user tombstone's group", async () => {
    const cli = await user(h.paths);
    try {
      await addWatch("test://a");
      await userWatch(cli, "test://b");
      await cycle();
      const watches = (await listed(cli)).watches;
      const a = watches.find((w) => w.source.key === "test/a");
      const b = watches.find((w) => w.source.key === "test/b");
      await adapter.request("watch.remove", { watch: a!.label });
      await cli.request("watch.remove", { session: adapter.bindingId, watch: b!.label });
      h.clock.advance(61_000);
      await h.daemon.collect();
      runRetention(h.daemon.store, h.clock.now());
      assert.equal(h.daemon.store.get<{ n: number }>("SELECT count(*) AS n FROM subscriptions")!.n, 2, "kept within 30 days");
      h.clock.advance(31 * DAY);
      runRetention(h.daemon.store, h.clock.now());
      const store = h.daemon.store;
      assert.equal(store.get<{ n: number }>("SELECT count(*) AS n FROM subscriptions")!.n, 0);
      assert.deepEqual(store.all<{ source_key: string }>("SELECT source_key FROM collection_groups").map((g) => g.source_key), ["test/b"]);
      assert.equal(store.get<{ n: number }>("SELECT count(*) AS n FROM tombstones")!.n, 1);
      assert.equal(store.get<{ n: number }>("SELECT count(*) AS n FROM observations")!.n, 0);
      await assert.rejects(addWatch("test://b"), /user removed/, "agents still cannot re-add a source the user removed");
    } finally {
      cli.close();
    }
  });

  it("clears the conditional-request cache of a group kept for a user tombstone, so a new watch reads it afresh", async () => {
    const cli = await user(h.paths);
    try {
      const watch = await userWatch(cli, "test://b");
      await cycle();
      h.daemon.store.run(`UPDATE collection_groups SET cache_json = '{"etag":"W/1"}', status_json = '{"revision":1}'`);
      await cli.request("watch.remove", { session: adapter.bindingId, watch: watch.label });
      h.clock.advance(61_000);
      await h.daemon.collect();
      h.clock.advance(31 * DAY);
      runRetention(h.daemon.store, h.clock.now());
      const group = h.daemon.store.get<{ cache_json: string; status_json: string | null }>("SELECT cache_json, status_json FROM collection_groups")!;
      assert.deepEqual({ ...group }, { cache_json: "{}", status_json: null });
    } finally {
      cli.close();
    }
  });

  it("renews an expired watch with watch.update: its completed group polls again and the old end reason is gone", async () => {
    const watch = await addWatch("test://pr", { policy: { expiresAt: new Date(h.clock.now() + 60_000).toISOString() } });
    await cycle();
    h.clock.advance(61_000);
    await h.daemon.collect();
    h.clock.advance(61_000);
    await h.daemon.collect();
    assert.equal(groupState(), "completed");
    const renewed = await adapter.request<WatchView>("watch.update", { watch: watch.label,
      policy: { expiresAt: new Date(h.clock.now() + 3_600_000).toISOString() } });
    assert.equal(renewed.state, "active");
    assert.equal(renewed.endReason, undefined);
    assert.equal(groupState(), "active");
    const reads = h.source.reads;
    h.clock.advance(61_000);
    await h.daemon.collect();
    assert.ok(h.source.reads > reads, "the renewed watch is read again");
  });

  it("keeps a watch resumed, added or renewed in an archived session suspended, so it expires on the archived clock", async () => {
    const cli = await user(h.paths);
    try {
      const watch = await userWatch(cli);
      await cli.request("watch.pause", { session: adapter.bindingId, watch: watch.label });
      await adapter.request("session.lifecycle", { state: "archived" });
      const resumed = await cli.request<WatchView>("watch.resume", { session: adapter.bindingId, watch: watch.label });
      assert.equal(resumed.state, "suspended");
      const added = await userWatch(cli, "test://other");
      assert.equal(added.state, "suspended");
      h.clock.advance(7 * DAY + 1000);
      await h.daemon.collect();
      assert.deepEqual((await listed(cli)).watches.map((w) => w.state), ["expired", "expired"]);
    } finally {
      cli.close();
    }
  });

  it("restores a pruned finished watch with its original end time", async () => {
    const watch = await addWatch("test://a", { policy: { expiresAt: new Date(h.clock.now() + 60_000).toISOString() } });
    h.clock.advance(61_000);
    await h.daemon.collect();
    const endedAt = h.daemon.store.get<{ ended_at: number }>("SELECT ended_at FROM subscriptions")!.ended_at;
    h.clock.advance(10 * DAY);
    assert.equal((await adapter.request<{ removed: number }>("watch.prune", { dryRun: false, olderThan: "7d" })).removed, 1);
    await adapter.request("watch.restore", { watch: watch.label });
    assert.equal(h.daemon.store.get<{ ended_at: number }>("SELECT ended_at FROM subscriptions")!.ended_at, endedAt);
    const preview = await adapter.request<{ candidates: Record<string, unknown[]> }>("watch.prune", { olderThan: "7d" });
    assert.equal(preview.candidates["finished"]?.length, 1, "still as old as before the prune");
  });

  it("does not call prune --apply a dry run when it asks to confirm the removal", async () => {
    const cli = await user(h.paths);
    try {
      await userWatch(cli);
      await adapter.request("session.lifecycle", { state: "archived" });
      h.clock.advance(2 * DAY);
    } finally {
      cli.close();
    }
    const result = await new Promise<{ stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(process.cwd(), ".test-build/src/cli/main.js"), "prune", "--apply"], {
        env: { ...process.env, SSW_STATE_DIR: h.paths.stateDir }, stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("exit", () => resolve({ stdout, stderr }));
    });
    assert.match(result.stdout, /session-archived \(1\)/, result.stderr);
    assert.doesNotMatch(result.stdout, /Dry run/);
  });

  it("applies prune only to the confirmed watches, not to ones that became eligible since the preview", async () => {
    const cli = await user(h.paths);
    try {
      const first = await userWatch(cli, "test://a");
      await userWatch(cli, "test://b");
      await adapter.request("session.lifecycle", { state: "archived" });
      h.clock.advance(2 * DAY);
      const applied = await cli.request<{ removed: number }>("watch.prune", { dryRun: false, watches: [first.label] });
      assert.equal(applied.removed, 1);
      assert.deepEqual((await listed(cli)).watches.map((w) => w.source.key), ["test/b"]);
    } finally {
      cli.close();
    }
  });
});

describe("finished sessions", () => {
  const state = (label: string) =>
    h.daemon.store.get<{ state: string }>("SELECT state FROM subscriptions WHERE id LIKE '%' || upper(?)", label.replace(/^w-/, ""))!.state;

  it("wakes a done session for another person's comment, not for automation or its own changes", async () => {
    await addWatch();
    await cycle();
    await adapter.request("session.lifecycle", { state: "done" });
    h.source.items = [
      h.source.comment("1", "build passed", { actor: "ci-runner[bot]" }),
      h.source.comment("2", "my note", { actor: "tester" }),
    ];
    h.clock.advance(61_000);
    await cycle();
    h.clock.advance(120_000);
    await cycle();
    assert.equal(adapter.delivered.length, 0, "automated and own changes wait for the next turn");
    h.source.items.push(h.source.comment("3", "The customer is still unhappy", { actor: "support" }));
    h.clock.advance(61_000);
    await cycle();
    assert.equal(adapter.delivered.length, 1);
    assert.match(adapter.last().text, /still unhappy/);
    assert.match(adapter.last().text, /my note/, "held changes go out with it");
  });

  it("tells a done session about its source finishing only with its next turn", async () => {
    h.source.items = [{ key: "state", category: "state", projection: { state: "open" }, transitionFields: ["state"], summary: { what: "resource", detail: "open" } }];
    await addWatch();
    await cycle();
    await adapter.request("session.lifecycle", { state: "done" });
    h.source.items = [{ key: "state", category: "state", projection: { state: "closed" }, transitionFields: ["state"], summary: { what: "resource", detail: "closed" } }];
    h.source.terminal = "closed";
    h.clock.advance(61_000);
    await cycle();
    h.clock.advance(61_000);
    await cycle();
    assert.equal(adapter.delivered.length, 0);
    const held = h.daemon.store.get<{ n: number }>("SELECT count(*) AS n FROM events WHERE state = 'pending' AND urgency = 'low'")!.n;
    assert.ok(held > 0, "the finish is held, not dropped");
    await adapter.request("session.lifecycle", { state: "busy" });
    await h.daemon.deliver();
    await flush();
    assert.equal(adapter.delivered.length, 1, "it goes out once the session continues");
  });

  it("lets a user refresh resume an archived session's suspended watches, but not an agent's", async () => {
    const watch = await addWatch();
    const paused = await addWatch("test://other");
    await adapter.request("watch.pause", { watch: paused.label });
    await adapter.request("session.lifecycle", { state: "archived" });
    assert.equal(state(watch.label), "suspended");
    assert.deepEqual(await adapter.request("watch.refresh", {}), { refreshed: 0, resumed: 0, suspended: 1 });
    assert.equal(state(watch.label), "suspended");
    const cli = await user(h.paths);
    try {
      const result = await cli.request<{ resumed: number; suspended: number }>("watch.refresh", { session: adapter.bindingId });
      assert.equal(result.resumed, 1);
      assert.equal(result.suspended, 0);
      assert.equal(state(watch.label), "active");
      assert.equal(state(paused.label), "paused", "user pauses stay");
    } finally {
      cli.close();
    }
  });

  it("lets a user resume a single suspended watch", async () => {
    const watch = await addWatch();
    await adapter.request("session.lifecycle", { state: "archived" });
    const cli = await user(h.paths);
    try {
      const listed = await cli.request<{ watches: WatchView[] }>("watch.list", { session: adapter.bindingId });
      await cli.request("watch.resume", { session: adapter.bindingId, watch: watch.label, expectedRevision: listed.watches[0]!.revision });
      assert.equal(state(watch.label), "active");
    } finally {
      cli.close();
    }
  });

  it("reactivates watches an earlier release suspended for a done session", async () => {
    const watch = await addWatch();
    await adapter.request("session.lifecycle", { state: "done" });
    h.daemon.store.run("UPDATE subscriptions SET state = 'suspended'");
    await h.daemon.collect();
    assert.equal(state(watch.label), "active");
  });
});
