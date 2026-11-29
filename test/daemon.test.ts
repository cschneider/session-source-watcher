// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { connect } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Connection } from "../src/protocol/connection.js";
import type { PendingView, ReconcileParams, WatchView } from "../src/protocol/methods.js";
import type { ObservedItem, SourceStatus, StatusItem } from "../src/core/source.js";
import { FakeAdapter, flush, startHarness, user, type Harness } from "./helpers.js";
import { coverageText, writeMatches } from "../src/daemon/app.js";
import { runRetention } from "../src/daemon/retention.js";
import type { CheckpointRow } from "../src/daemon/rows.js";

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

describe("daemon", () => {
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

  it("baselines, then delivers a change and closes the packet on acknowledgement", async () => {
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

    const ack = await adapter.request<{ assessed: number; packetClosed: boolean }>("watch.ack", { packet: packet.packet, outcome: "handled" });
    assert.deepEqual(ack, { assessed: 1, packetClosed: true });
    const pending = await adapter.request<PendingView>("watch.pending");
    assert.equal(pending.events.length, 0);
  });

  it("assesses deferred events early by ID, with or without their original packet", async () => {
    await addWatch();
    await cycle();
    h.source.items = [h.source.comment("1", "first"), h.source.comment("2", "second")];
    h.clock.advance(61_000);
    await cycle();
    const packet = adapter.last().packet;
    const ids = (await adapter.request<PendingView>("watch.pending")).events.map((event) => event.id);
    assert.equal(ids.length, 2);
    const later = new Date(h.clock.now() + 3_600_000).toISOString();
    await adapter.request("watch.ack", { packet, outcome: "deferred", deferUntil: later });
    await assert.rejects(adapter.request("watch.ack", { events: ["01ZZZZZZZZZZZZZZZZZZZZZZZZ"], outcome: "handled" }), /No deferred events/);

    const withPacket = await adapter.request<{ assessed: number }>("watch.ack", { packet, events: [ids[0]], outcome: "handled" });
    assert.equal(withPacket.assessed, 1, "the original packet is accepted");
    const withoutPacket = await adapter.request<{ assessed: number }>("watch.ack", { events: [ids[1]], outcome: "dismissed" });
    assert.equal(withoutPacket.assessed, 1);
    assert.equal((await adapter.request<PendingView>("watch.pending")).events.length, 0);
    h.clock.advance(3_700_000);
    await cycle();
    assert.equal(adapter.delivered.length, 1, "assessed events are not resent");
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

  it("reads a source soon after the session's own write", async () => {
    await addWatch();
    await cycle();
    const reads = h.source.reads;
    h.clock.advance(10_000);
    await adapter.request("writes.report", { writes: [{ source: "test://pr", item: "pr", change: "state" }] });
    h.clock.advance(4_000);
    await h.daemon.collector.tick();
    assert.equal(h.source.reads, reads, "not before five seconds");
    h.clock.advance(1_500);
    await h.daemon.collector.tick();
    assert.equal(h.source.reads, reads + 1, "well before the cadence");
  });

  it("keeps the quick follow-up of an own write reported while a read runs", async () => {
    await addWatch();
    await cycle();
    h.clock.advance(130_000);
    h.source.duringRead = async () => {
      await adapter.request("writes.report", { writes: [{ source: "test://pr", item: "pr", change: "state" }] });
    };
    await h.daemon.collector.tick();
    h.source.duringRead = undefined;
    const next = h.daemon.store.get<{ next_run_at: number }>("SELECT next_run_at FROM collection_groups")!.next_run_at;
    assert.ok(next <= h.clock.now() + 5_000, "the read's own schedule does not override the follow-up");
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
    assert.deepEqual(await adapter.request("watch.refresh", {}), { refreshed: 1 });
    await h.daemon.collector.tick();
    assert.equal(h.source.reads, reads + 1);
    h.clock.advance(5_000);
    assert.deepEqual(await adapter.request("watch.refresh", {}), { refreshed: 0 }, "throttled");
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
    await adapter.request("packet.progress", { packet: adapter.last().packet, epoch: adapter.epoch, status: "completed" });
    await h.daemon.deliver();
    await flush();
    assert.equal(adapter.delivered.length, 2);
    assert.match(adapter.last().text, /second/);
    const pending = await adapter.request<PendingView>("watch.pending");
    assert.ok(pending.events.some((event) => event.state === "unacknowledged"), "completion without assessment is visible");
  });

  it("suppresses the session's own write, reported before or after the poll", async () => {
    await addWatch();
    await cycle();
    await adapter.request("writes.report", { writes: [{ source: "test://pr", item: "comment:10", change: "create" }] });
    h.source.items = [h.source.comment("10", "my own reply")];
    h.clock.advance(61_000);
    await h.daemon.collect();
    // Late report: the poll already recorded the change.
    h.source.items.push(h.source.comment("11", "another own reply"));
    h.clock.advance(61_000);
    await h.daemon.collect();
    await adapter.request("writes.report", { writes: [{ source: "test://pr", item: "comment:11", change: "create" }] });
    await h.daemon.deliver();
    await flush();
    assert.equal(adapter.delivered.length, 0);

    h.source.items.push(h.source.comment("12", "someone else"));
    h.clock.advance(61_000);
    await cycle();
    assert.equal(adapter.delivered.length, 1);
    assert.match(adapter.last().text, /someone else/);
    assert.doesNotMatch(adapter.last().text, /own reply/);
  });

  it("does not suppress the same write for another session", async () => {
    const other = await FakeAdapter.connect(h.paths, "session-2");
    try {
      await addWatch();
      await other.request("watch.add", { source: "test://pr", reason: "also waiting" });
      await cycle();
      await adapter.request("writes.report", { writes: [{ source: "test://pr", item: "comment:5", change: "create" }] });
      h.source.items = [h.source.comment("5", "reply from session one")];
      h.clock.advance(61_000);
      await cycle();
      assert.equal(adapter.delivered.length, 0);
      assert.equal(other.delivered.length, 1);
    } finally {
      other.close();
    }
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
    assert.equal(pending.packets[0]?.state, "consumed");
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
    assert.equal(pending.events[0]?.state, "unacknowledged");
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

  it("keeps a deferral and offers Undo only to the actor that removed a watch", async () => {
    const watch = await addWatch(undefined, { policy: { urgency: { comments: "batched" } } });
    await cycle();
    h.source.items = [h.source.comment("1", "later")];
    h.clock.advance(61_000);
    await h.daemon.collect();
    const later = h.clock.now() + 3_600_000;
    h.daemon.store.run("UPDATE events SET state = 'deferred', defer_until = ?", later);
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
    assert.equal(state, "deferred");
  });

  it("holds every unsent change of a removed watch until the undo window ends", async () => {
    const watch = await addWatch(undefined, { policy: { urgency: { comments: "batched" } } });
    await cycle();
    // Many unsent changes, and an old deferred one that retention would otherwise delete.
    h.source.items = Array.from({ length: 600 }, (_, i) => h.source.comment(String(i), `change ${i}`));
    h.clock.advance(61_000);
    await h.daemon.collector.tick();
    const first = h.daemon.store.get<{ id: string }>("SELECT id FROM events ORDER BY id LIMIT 1")!.id;
    h.daemon.store.run("UPDATE events SET state = 'deferred', defer_until = ?, created_at = ? WHERE id = ?", h.clock.now() + 3_600_000, h.clock.now() - 30 * 86_400_000, first);
    await adapter.request("watch.remove", { watch: watch.label });
    runRetention(h.daemon.store, h.clock.now());
    await adapter.request("watch.restore", { watch: watch.label });
    const counts = h.daemon.store.get<{ pending: number; deferred: number }>(
      "SELECT sum(state = 'pending') AS pending, sum(state = 'deferred') AS deferred FROM events",
    )!;
    assert.equal(counts.pending, 599, "none is cut off");
    assert.equal(counts.deferred, 1, "the old deferred change survives retention");

    await adapter.request("watch.remove", { watch: watch.label });
    h.clock.advance(61_000);
    runRetention(h.daemon.store, h.clock.now());
    assert.equal(h.daemon.store.get<{ n: number }>("SELECT count(*) AS n FROM events WHERE state = 'held'")!.n, 0, "discarded after the window");
  });

  it("refuses an adapter acting with user authority", async () => {
    await assert.rejects(adapter.request("escalation.resolve", { event: "x" }), /user authority/);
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

  it("batches non-urgent changes", async () => {
    await addWatch(undefined, { policy: { urgency: { comments: "batched" } } });
    await cycle();
    h.source.items = [h.source.comment("1", "a")];
    h.clock.advance(61_000);
    await cycle();
    assert.equal(adapter.delivered.length, 0, "waits for the batch window");
    h.clock.advance(61_000);
    await cycle();
    assert.equal(adapter.delivered.length, 1);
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
    assert.equal(pending.events[0]?.state, "unacknowledged");
  });
});

describe("daemon regressions", () => {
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

describe("writeMatches", () => {
  it("matches a push only to the commit it wrote", () => {
    assert.equal(writeMatches("push", undefined, "updated", "abc1234def"), false, "a push of unknown commit explains nothing");
    assert.equal(writeMatches("push", "abc1234", "updated", "abc1234def"), true);
    assert.equal(writeMatches("push", "fff0000", "updated", "abc1234def"), false);
    assert.equal(writeMatches("state", undefined, "transition", "2027-01-04T10:00:00Z"), true);
    assert.equal(writeMatches("state", undefined, "updated", "2027-01-04T10:00:00Z"), false);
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
});
