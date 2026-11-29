// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { FakeClock } from "../src/core/clock.js";
import { readSettings } from "../src/daemon/settings.js";
import { FakeAdapter, FakeSource, flush, startHarness } from "./helpers.js";

it("loads defaults and validates per-user settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "ssw-settings-"));
  const path = join(dir, "settings.json");
  try {
    assert.deepEqual(readSettings(dir), {
      batchSeconds: 30, lowSeconds: 1800, githubIssuePollSeconds: 120, githubPullRequestPollSeconds: 120,
    });
    writeFileSync(path, JSON.stringify({ batchSeconds: 10, githubIssuePollSeconds: 300 }));
    assert.equal(readSettings(dir).batchSeconds, 10);
    assert.equal(readSettings(dir).githubIssuePollSeconds, 300);
    for (const invalid of ["{", '{"batchSeconds":4}', '{"batchSeconds":31}', '{"lowSeconds":0}', '{"githubIssuePollSeconds":29}', '{"githubPullRequestPollSeconds":"30"}', '{"unknown":1}']) {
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

it("uses configured batch and low-priority wait times", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ssw-settings-"));
  const clock = new FakeClock();
  const source = new FakeSource();
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ batchSeconds: 10, lowSeconds: 15 }));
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
    await adapter.request("watch.ack", { packet: adapter.last().packet, outcome: "handled" });
    source.items.push(source.comment("2", "own", { actor: "tester" }));
    clock.advance(61_000);
    await h.daemon.collect();
    await h.daemon.deliver();
    assert.equal(adapter.delivered.length, 1);
    clock.advance(9_999);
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
