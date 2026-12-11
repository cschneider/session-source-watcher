// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { installPlugin, pluginStateDir } from "../src/plugin/install.js";
import type { PendingView, WatchView } from "../src/protocol/methods.js";
import { FakeAdapter, startHarness, type Harness } from "./helpers.js";

const source = "fixture://records/one";
const verified = { terminal: "verified" };
type Read = { final: boolean; dueUnits: string[]; now: number; gate?: string };
type Script = { terminal?: string; coverage?: string; gate?: string; notify?: boolean; status?: string };

describe("source plugin terminal contract (protocol 1)", { timeout: 15_000 }, () => {
  let original: Harness;
  let h: Harness;
  let dir: string;
  let client: FakeAdapter;

  beforeEach(async () => {
    original = h = await startHarness();
    installPlugin(h.paths, join(process.cwd(), "test/fixtures/plugins/terminal-contract"), []);
    await h.daemon.plugins.reload();
    dir = pluginStateDir(h.paths, "terminal-contract");
    client = await FakeAdapter.connect(h.paths);
  });

  afterEach(async () => {
    await h.cleanup();
    if (original !== h) await original.cleanup();
  });

  function reads(): Read[] {
    const log = join(dir, "reads.log");
    return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Read) : [];
  }

  function script(step: Script): void {
    writeFileSync(join(dir, "read.json"), JSON.stringify(step));
  }

  async function waitFor<T>(check: () => T | undefined | Promise<T | undefined>, message: string): Promise<T> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const value = await check();
      if (value) return value;
      assert.ok(Date.now() < deadline, message);
      await setTimeout(10);
    }
  }

  async function read(final: boolean, step: Script = verified): Promise<void> {
    const count = reads().length;
    script(step);
    await h.daemon.collect();
    const log = reads();
    assert.equal(log.length, count + 1, "exactly one plugin read");
    assert.equal(log.at(-1)?.final, final, "plugin receives the expected read phase");
    if (final) assert.deepEqual(log.at(-1)?.dueUnits, ["state", "details"], "final read covers every unit");
  }

  async function duringRead(final: boolean, step: Script, change: () => Promise<void>): Promise<void> {
    const gate = `release-${reads().length}`;
    script({ ...step, gate });
    const collecting = h.daemon.collect();
    try {
      const started = await waitFor(() => reads().find((entry) => entry.gate === gate), "plugin read did not start");
      assert.equal(started.final, final);
      await change();
    } finally {
      writeFileSync(join(dir, gate), "");
      await collecting;
    }
  }

  const add = (adapter = client, policy = {}): Promise<WatchView> => adapter.request("watch.add", { source, policy });
  const list = async (adapter = client) => (await adapter.request<{ watches: WatchView[] }>("watch.list")).watches;
  const pending = async (adapter = client) => (await adapter.request<PendingView>("watch.pending")).events;

  async function quiet(adapter = client, state = "active"): Promise<void> {
    const [watch] = await list(adapter);
    assert.equal(watch?.state, state);
    assert.notEqual(watch?.latestUpdate?.summary.detail, "Record verified", "no other subscriber's verification appears in this view");
    assert.deepEqual(await pending(adapter), [], "no success event is queued");
    await h.daemon.deliver();
    assert.equal(adapter.delivered.length, 0, "no success packet is delivered");
  }

  async function completed(adapter = client): Promise<string> {
    assert.equal((await list(adapter))[0]?.state, "completed");
    const events = await pending(adapter);
    assert.equal(events.length, 1, "closure and one success transition are visible before delivery");
    assert.equal(events[0]?.kind, "transition");
    assert.equal(events[0]?.summary.detail, "Record verified");
    return events[0]!.id;
  }

  async function restart(): Promise<void> {
    const { dir: state, clock, source: fake } = h;
    await h.daemon.stop();
    h = await startHarness({ dir: state, clock, source: fake });
    client = await FakeAdapter.connect(h.paths);
  }

  it("returns either a captured fresh first read or explicitly pending, even with shared checkpoints", async () => {
    assert.equal((await add()).checkedAt, null);
    await read(false, {});
    const earlier = (await list())[0]?.checkedAt;
    assert.ok(earlier);
    h.clock.advance(1);

    const waiting = await FakeAdapter.connect(h.paths, "waiting");
    const unread = await add(waiting);
    assert.equal(unread.checkedAt, null);
    assert.match(unread.coverage, /first read pending/);
    assert.equal(unread.status, undefined);

    const fast = await FakeAdapter.connect(h.paths, "fast");
    h.daemon.app.firstReadWaitMs = 6_000;
    const adding = add(fast);
    await waitFor(async () => (await list(fast))[0], "watch was not enrolled");
    await read(false, { status: "pending" });
    const fresh = new Date(h.clock.now()).toISOString();
    const enrolled = await adding;
    assert.equal(enrolled.checkedAt, fresh);
    assert.equal(enrolled.status?.state, "pending", "enrollment returns the covering read's status, even before the shared display debounces");
    assert.deepEqual(enrolled.icon, [{ shape: "circle", attrs: { cx: 8, cy: 8, r: 3 } }]);
    assert.equal((await list(waiting))[0]?.checkedAt, fresh);
  });

  it("keeps an already-matching baseline quiet and commits one deliberate verification transition on a final read", async () => {
    await add();
    await read(false, { ...verified, notify: true });
    await quiet();
    await duringRead(true, { ...verified, notify: true }, () => quiet());
    await completed();
    await h.daemon.deliver();
    assert.match(client.last().text, /Record verified/);
    h.clock.advance(600_000);
    await h.daemon.collect();
    assert.equal(reads().length, 2, "no collection after closure");
  });

  it("reports a source that had already finished once when the watch is added, without a terminal event", async () => {
    await add();
    await read(false, verified);
    await quiet();
    await read(true, verified);
    assert.equal((await list())[0]?.state, "completed");
    const events = await pending();
    assert.equal(events.length, 1, "one finish report");
    assert.equal(events[0]?.kind, "transition");
    assert.equal(events[0]?.summary.what, "finished");
  });

  it("reports an already-finished source once to a watch that keeps following it with until: []", async () => {
    await add(client, { until: [] });
    await read(false, verified);
    await read(true, verified);
    assert.equal((await list())[0]?.state, "active", "until: [] keeps the watch");
    const first = await pending();
    assert.equal(first.length, 1);
    assert.equal(first[0]?.summary.what, "finished");
    h.clock.advance(600_000);
    await h.daemon.collect();
    await h.daemon.collect();
    assert.equal((await pending()).length, 1, "reported once");
  });

  it("does not report a finish without a terminal event to a watch that saw the source open", async () => {
    await add();
    await read(false, {});
    h.clock.advance(600_000);
    await read(false, verified);
    await read(true, verified);
    assert.equal((await list())[0]?.state, "completed");
    assert.deepEqual(await pending(), []);
  });

  it("does not give a subscriber joining during the final read its checkedAt, success, or closure", async () => {
    await add();
    await read(false);
    const late = await FakeAdapter.connect(h.paths, "late");
    await duringRead(true, { ...verified, notify: true }, async () => {
      assert.equal((await add(late)).checkedAt, null);
      await quiet(late);
    });
    await completed();
    await quiet(late);
    assert.equal((await list(late))[0]?.checkedAt, null);
    await read(false);
    await quiet(late);
    await read(true, { ...verified, notify: true });
    await completed(late);
  });

  it("requires a new final observation in a group kept active by an until: [] subscriber", async () => {
    await add(client, { until: [] });
    await read(false);
    await read(true);
    // Added after the source finished: told once, and the watch keeps following it.
    const told = await pending();
    assert.deepEqual(told.map((event) => event.summary.what), ["finished"]);
    assert.equal((await list())[0]?.state, "active");
    const late = await FakeAdapter.connect(h.paths, "late");
    await add(late);
    // Let even a daemon that did not bring the new subscriber's read forward run its poll.
    h.clock.advance(660_000);
    await read(false);
    await quiet(late);
    await read(true, { ...verified, notify: true });
    await completed(late);
    assert.deepEqual((await pending()).map((event) => event.id), told.map((event) => event.id), "no completion or second report for until: []");
  });

  for (const [scenario, rejected] of Object.entries({
    contradictory: { terminal: "superseded" },
    partial: { ...verified, coverage: "partial" },
    omitted: { ...verified, coverage: "omitted" },
    failed: { ...verified, coverage: "failed" },
    thrown: { coverage: "error" },
  })) {
    it(`stays open and waits to retry after a ${scenario} final sweep`, async () => {
      await add();
      await read(false);
      await read(true, { ...rejected, notify: true });
      await quiet();
      const { nextCheck } = (await list())[0]!;
      assert.equal(nextCheck?.state, "scheduled");
      assert.ok(Date.parse(nextCheck.at) > h.clock.now());
      if (scenario !== "contradictory") assert.equal(Date.parse(nextCheck.at) - h.clock.now(), 120_000);
      await h.daemon.collect();
      assert.equal(reads().length, 2, "no immediate retry");
      h.clock.advance(120_000);
      await read(false);
      await quiet();
      await read(true, { ...verified, notify: true });
      await completed();
    });
  }

  it("does not confirm using a final scan chunk combined with earlier observations", async () => {
    await add();
    await read(false, { ...verified, coverage: "scan-start" });
    await read(true, { ...verified, coverage: "scan-end", notify: true });
    await quiet();
    h.clock.advance(120_000);
    await read(false);
    await read(true, { ...verified, notify: true });
    await completed();
  });

  it("fences an expiry at commit time and a removal during the final read", async () => {
    await add(client, { expiresAt: new Date(h.clock.now() + 1).toISOString() });
    const removed = await FakeAdapter.connect(h.paths, "removed");
    const watch = await add(removed);
    await read(false);
    await duringRead(true, { ...verified, notify: true }, async () => {
      await removed.request("watch.remove", { watch: watch.id });
      h.clock.advance(1);
    });
    await quiet(client, "expired");
    assert.deepEqual(await list(removed), []);
    assert.deepEqual(await pending(removed), []);
    assert.equal(removed.delivered.length, 0);
  });

  it("recovers a nominated sweep and its one durable success across restart and reconnect", async () => {
    await add();
    await read(false);
    await quiet();
    await restart();
    await quiet();

    client.close();
    await read(true, { ...verified, notify: true });
    await h.daemon.deliver();
    await restart();
    const eventId = await completed();
    await h.daemon.deliver();
    const packet = client.last();
    assert.match(packet.text, /Record verified/);
    assert.equal(client.delivered.length, 1);

    client.close();
    client = await FakeAdapter.connect(h.paths);
    const reconciled: string[] = [];
    client.reconcileAnswer = (params) => {
      reconciled.push(params.packet);
      return { status: "completed" };
    };
    await h.daemon.deliver();
    assert.deepEqual(reconciled, [packet.packet]);
    assert.equal(client.delivered.length, 0, "receipt reconciled without a duplicate send");
    assert.deepEqual(await pending(), []);
    assert.equal(h.daemon.store.get<{ state: string }>("SELECT state FROM events WHERE id = ?", eventId)?.state, "acknowledged");
    h.clock.advance(600_000);
    await h.daemon.collect();
    assert.equal(reads().length, 2, "restart did not replay the sweep");
  });
});
