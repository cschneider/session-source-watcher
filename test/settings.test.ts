// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { FakeClock } from "../src/core/clock.js";
import { readSettings } from "../src/daemon/settings.js";
import { FakeAdapter, FakeSource, flush, startHarness, user } from "./helpers.js";
import type { WatchView } from "../src/protocol/methods.js";

it("loads defaults and validates per-user settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "ssw-settings-"));
  const path = join(dir, "settings.json");
  try {
    assert.deepEqual(readSettings(dir), {
      batchSeconds: 30,
      pollSeconds: {}, activePollSeconds: 30, activeWindowSeconds: 600, pluginSyncHours: 6,
      archivedWatchExpiryDays: 7, completionSignal: true, disconnectedWatchExpiryDays: 14, finishedWatchRetentionDays: 30,
    });
    writeFileSync(path, JSON.stringify({ batchSeconds: 10, githubIssuePollSeconds: 300 }));
    assert.equal(readSettings(dir).batchSeconds, 10);
    assert.equal(readSettings(dir).githubIssuePollSeconds, 300);
    for (const invalid of ["{", '{"batchSeconds":4}', '{"batchSeconds":31}', '{"lowSeconds":15}', '{"githubIssuePollSeconds":29}', '{"githubPullRequestPollSeconds":"30"}', '{"activePollSeconds":29}', '{"activeWindowSeconds":0}', '{"pluginList":"relative.json"}', '{"pluginSyncHours":0}', '{"unknown":1}']) {
      writeFileSync(path, invalid);
      assert.throws(() => readSettings(dir), /Invalid watcher settings/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("applies configured cadence to shared existing watches after restart without bypassing backoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ssw-settings-"));
  const path = join(dir, "settings.json");
  const clock = new FakeClock();
  const source = new FakeSource();
  Object.defineProperty(source, "type", { value: "github.issue" });
  writeFileSync(path, JSON.stringify({ githubIssuePollSeconds: 300 }));
  let h = await startHarness({ dir, clock, source });
  let a = await FakeAdapter.connect(h.paths, "one");
  let b = await FakeAdapter.connect(h.paths, "two");
  try {
    await a.request("watch.add", { source: "test://issue", reason: "first" });
    assert.equal(h.daemon.store.get<{ cadence_s: number }>("SELECT cadence_s FROM collection_groups")!.cadence_s, 300);
    await h.daemon.collect();
    h.daemon.store.run("UPDATE checkpoints SET next_due_at = ?", clock.now() + 300_000);
    await b.request("watch.add", { source: "test://issue", reason: "second", policy: { cadenceS: 45 } });
    assert.equal(h.daemon.store.get<{ cadence_s: number }>("SELECT cadence_s FROM collection_groups")!.cadence_s, 45);
    assert.equal(h.daemon.store.get<{ next_due_at: number }>("SELECT MAX(next_due_at) AS next_due_at FROM checkpoints")!.next_due_at, clock.now());
    await h.daemon.collect();
    a.close();
    b.close();
    await h.daemon.stop();
    writeFileSync(path, JSON.stringify({ githubIssuePollSeconds: 600 }));
    h = await startHarness({ dir, clock, source });
    assert.equal(h.daemon.store.get<{ cadence_s: number }>("SELECT cadence_s FROM collection_groups")!.cadence_s, 45);
    a = await FakeAdapter.connect(h.paths, "one");
    b = await FakeAdapter.connect(h.paths, "two");
    const list = await b.request<{ watches: Array<{ label: string }> }>("watch.list");
    await b.request("watch.remove", { watch: list.watches[0]!.label });
    assert.equal(h.daemon.store.get<{ cadence_s: number }>("SELECT cadence_s FROM collection_groups")!.cadence_s, 600);
    h.daemon.store.run("UPDATE collection_groups SET failures = 1, next_run_at = ?", clock.now() + 900_000);
    a.close();
    b.close();
    await h.daemon.stop();
    writeFileSync(path, JSON.stringify({ githubIssuePollSeconds: 60 }));
    h = await startHarness({ dir, clock, source });
    const group = h.daemon.store.get<{ cadence_s: number; next_run_at: number }>("SELECT cadence_s, next_run_at FROM collection_groups")!;
    assert.equal(group.cadence_s, 60);
    assert.equal(group.next_run_at, clock.now() + 900_000);
  } finally {
    a.close();
    b.close();
    await h.daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("wakes on observed activity, sleeps after ten minutes, and allows a user to wake one watch", async () => {
  const source = new FakeSource();
  Object.defineProperty(source, "type", { value: "github.pull_request" });
  const dir = mkdtempSync(join(tmpdir(), "ssw-sleeping-"));
  const h = await startHarness({ dir, clock: new FakeClock(), source });
  const a = await FakeAdapter.connect(h.paths, "one");
  const b = await FakeAdapter.connect(h.paths, "two");
  const ui = await user(h.paths);
  try {
    const first = await a.request<WatchView>("watch.add", { source: "test://pr", changes: ["comments"] });
    const second = await b.request<WatchView>("watch.add", { source: "test://pr", changes: ["state"] });
    await h.daemon.collect();
    assert.equal(first.polling?.state, "active");
    const group = () => h.daemon.store.get<{ next_run_at: number }>("SELECT next_run_at FROM collection_groups")!;
    assert.equal(group().next_run_at, h.clock.now() + 30_000);

    h.clock.advance(600_000);
    await h.daemon.collect();
    assert.equal(group().next_run_at, h.clock.now() + 300_000);
    let list = await a.request<{ watches: WatchView[] }>("watch.list");
    assert.equal(list.watches[0]?.polling?.state, "sleeping");
    const sleeping = h.clock.now();
    source.items.push(source.comment("1", "A review comment"));
    h.clock.advance(300_000);
    await h.daemon.collect();
    assert.equal(group().next_run_at, h.clock.now() + 30_000);
    list = await a.request<{ watches: WatchView[] }>("watch.list");
    assert.equal(list.watches[0]?.polling?.activeUntil, new Date(h.clock.now() + 600_000).toISOString());
    const other = await b.request<{ watches: WatchView[] }>("watch.list");
    assert.equal(other.watches[0]?.polling?.state, "sleeping", "unsubscribed activity does not wake another watch");
    h.clock.advance(30_000);
    await h.daemon.collect();
    list = await a.request<{ watches: WatchView[] }>("watch.list");
    assert.equal(list.watches[0]?.polling?.activeUntil, new Date(sleeping + 300_000 + 600_000).toISOString(), "unchanged reads do not extend the window");

    source.items.push({ key: "state:1", category: "state", version: "1", projection: { state: "open" }, summary: { what: "state" } });
    h.clock.advance(30_000);
    await h.daemon.collect();
    const stateActivity = await b.request<{ watches: WatchView[] }>("watch.list");
    assert.equal(stateActivity.watches[0]?.polling?.state, "active", "state changes also wake their subscribers");
    h.clock.advance(600_000);
    await h.daemon.collect();
    await assert.rejects(a.request("watch.wake", { watch: first.id }), /user authority/);
    await ui.request("watch.wake", { session: b.bindingId, watch: second.id });
    const woke = await b.request<{ watches: WatchView[] }>("watch.list");
    assert.equal(woke.watches[0]?.polling?.state, "active");
    assert.equal(group().next_run_at, h.clock.now(), "manual wake schedules an immediate read");
    h.clock.advance(600_000);
    await h.daemon.collect();
    await a.request("watch.refresh", {});
    assert.equal((await a.request<{ watches: WatchView[] }>("watch.list")).watches[0]?.polling?.state, "sleeping", "an agent's refresh does not wake");
    await ui.request("watch.refresh", { session: a.bindingId });
    assert.equal((await a.request<{ watches: WatchView[] }>("watch.list")).watches[0]?.polling?.state, "active", "a user's refresh wakes sleeping watches");
  } finally {
    a.close(); b.close(); ui.close();
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("preserves wakes and new subscriptions made while a read is in flight without bypassing backoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ssw-wake-race-"));
  const source = new FakeSource();
  Object.defineProperty(source, "type", { value: "github.issue" });
  const h = await startHarness({ dir, clock: new FakeClock(), source });
  const a = await FakeAdapter.connect(h.paths, "one");
  const b = await FakeAdapter.connect(h.paths, "two");
  const ui = await user(h.paths);
  try {
    const watch = await a.request<WatchView>("watch.add", { source: "test://issue" });
    await h.daemon.collect();
    h.clock.advance(600_000);
    await h.daemon.collect();
    h.clock.advance(300_000);
    source.duringRead = async () => {
      source.duringRead = undefined;
      await ui.request("watch.wake", { session: a.bindingId, watch: watch.id });
      await b.request("watch.add", { source: "test://issue" });
    };
    await h.daemon.collect();
    assert.equal(h.daemon.store.get<{ next_run_at: number }>("SELECT next_run_at FROM collection_groups")!.next_run_at, h.clock.now());
    assert.equal(h.daemon.store.get<{ next_due_at: number }>("SELECT MAX(next_due_at) AS next_due_at FROM checkpoints")!.next_due_at, h.clock.now());
    await h.daemon.collect();
    assert.equal(source.lastInput?.cadenceS, 30);

    h.daemon.store.run("UPDATE collection_groups SET failures = 1, next_run_at = ?", h.clock.now() + 900_000);
    await ui.request("watch.wake", { session: a.bindingId, watch: watch.id });
    assert.equal(h.daemon.store.get<{ next_run_at: number }>("SELECT next_run_at FROM collection_groups")!.next_run_at, h.clock.now() + 900_000);
  } finally {
    a.close(); b.close(); ui.close();
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const action of ["wake", "refresh"] as const) {
  it(`lets a user ${action} retry GitHub auth failures without clearing blocked health prematurely`, async () => {
    const source = new FakeSource();
    Object.defineProperty(source, "type", { value: "github.pull_request" });
    const dir = mkdtempSync(join(tmpdir(), "ssw-auth-retry-"));
    const h = await startHarness({ dir, clock: new FakeClock(), source });
    const a = await FakeAdapter.connect(h.paths, "one");
    const b = await FakeAdapter.connect(h.paths, "two");
    const c = await FakeAdapter.connect(h.paths, "three");
    const ui = await user(h.paths);
    try {
      const watch = await a.request<WatchView>("watch.add", { source: "test://pr" });
      const shared = await b.request<WatchView>("watch.add", { source: "test://pr" });
      await c.request("watch.add", { source: "test://unrelated" });
      await h.daemon.collect();
      h.clock.advance(600_000);
      source.fail = { kind: "auth", message: "GitHub denied access (403)" };
      await h.daemon.collect();
      const failedReads = source.reads;
      const group = () => h.daemon.store.get<{ next_run_at: number }>(
        "SELECT next_run_at FROM collection_groups WHERE source_key = 'test/pr'",
      )!;
      const retryAt = group().next_run_at;
      const list = async () => (await a.request<{ watches: WatchView[] }>("watch.list")).watches[0]!;
      assert.equal((await list()).health, "blocked");
      assert.equal((await list()).polling, undefined, "blocked is not active or sleeping polling");
      h.clock.advance(1_000);
      assert.deepEqual(await a.request("watch.refresh", {}), { refreshed: 0, resumed: 0, suspended: 0 }, "agent cannot bypass auth backoff");
      await h.daemon.collect();
      assert.equal(source.reads, failedReads);

      const retry = (binding: string, id: string) => ui.request(`watch.${action}`,
        action === "wake" ? { session: binding, watch: id } : { session: binding });
      await retry(a.bindingId, watch.id);
      assert.equal(group().next_run_at, h.clock.now());
      assert.equal((await list()).health, "blocked", "scheduling is not proof of restored access");
      await h.daemon.collect();
      assert.equal(source.reads, failedReads + 1, "only the selected session's group is retried");
      assert.equal((await list()).health, "blocked", "another denial restores auth backoff");
      const failedRetryAt = group().next_run_at;
      await retry(b.bindingId, shared.id);
      assert.equal(group().next_run_at, failedRetryAt, "shared group retries are throttled across sessions");
      assert.equal(h.daemon.store.get<{ next_run_at: number }>(
        "SELECT next_run_at FROM collection_groups WHERE source_key = 'test/unrelated'",
      )!.next_run_at, retryAt, "unrelated groups keep their backoff");

      h.clock.advance(10_000);
      source.fail = undefined;
      source.items = [source.comment("1", "Access recovered")];
      await retry(a.bindingId, watch.id);
      await h.daemon.collect();
      assert.equal(source.reads, failedReads + 2);
      assert.equal((await list()).health, "fresh");
      assert.equal((await list()).polling?.state, "active");
      assert.ok(source.lastInput?.dueUnits.includes("comments"), "all evidence units are retried");
      assert.match((await list()).latestUpdate?.summary.quote ?? "", /Access recovered/);

      h.clock.advance(30_000);
      source.fail = { kind: "rate-limit", message: "Try later", retryAfterS: 3600 };
      await h.daemon.collect();
      const limitedAt = group().next_run_at;
      await retry(a.bindingId, watch.id);
      assert.equal(group().next_run_at, limitedAt, "rate-limit backoff cannot be bypassed");
    } finally {
      a.close(); b.close(); c.close(); ui.close();
      await h.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

it("uses the configured batch wait for both batched and low-priority changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ssw-settings-"));
  const clock = new FakeClock();
  const source = new FakeSource();
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ batchSeconds: 10 }));
  const h = await startHarness({ dir, clock, source });
  const adapter = await FakeAdapter.connect(h.paths);
  try {
    await adapter.request("watch.add", { source: "test://batch", reason: "test", policy: { urgency: { comments: "batched" } } });
    await h.daemon.collect();
    source.items = [source.comment("1", "batched")];
    clock.advance(61_000);
    await h.daemon.collect();
    await h.daemon.deliver();
    assert.equal(adapter.delivered.length, 0);
    clock.advance(4_999);
    await h.daemon.deliver();
    assert.equal(adapter.delivered.length, 0);
    clock.advance(1);
    await h.daemon.deliver();
    await flush();
    assert.equal(adapter.delivered.length, 1);
    await adapter.request("packet.progress", { packet: adapter.last().packet, epoch: adapter.epoch, status: "consumed" });
    source.items.push(source.comment("2", "own", { actor: "tester" }));
    clock.advance(61_000);
    await h.daemon.collect();
    await h.daemon.deliver();
    assert.equal(adapter.delivered.length, 1);
    clock.advance(4_999);
    await h.daemon.deliver();
    assert.equal(adapter.delivered.length, 1);
    clock.advance(1);
    await h.daemon.deliver();
    await flush();
    assert.equal(adapter.delivered.length, 2);
  } finally {
    adapter.close();
    await h.daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("applies pollSeconds per source type", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ssw-settings-"));
  const clock = new FakeClock();
  const source = new FakeSource();
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ pollSeconds: { "test.resource": 900 } }));
  const h = await startHarness({ dir, clock, source });
  const a = await FakeAdapter.connect(h.paths, "one");
  try {
    await a.request("watch.add", { source: "test://x" });
    assert.equal(h.daemon.store.get<{ cadence_s: number }>("SELECT cadence_s FROM collection_groups")!.cadence_s, 900);
  } finally {
    a.close();
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
  assert.throws(() => {
    const bad = mkdtempSync(join(tmpdir(), "ssw-settings-"));
    writeFileSync(join(bad, "settings.json"), JSON.stringify({ pollSeconds: { "test.resource": 10 } }));
    readSettings(bad);
  });
});
