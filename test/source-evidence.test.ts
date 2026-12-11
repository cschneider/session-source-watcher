// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { it } from "node:test";
import { unavailableSnapshot } from "../src/core/evidenceKinds.js";
import { ERR, RemoteError } from "../src/protocol/connection.js";
import type { SourceEvidence, WatchView } from "../src/protocol/methods.js";
import { FakeAdapter, flush, startHarness, user } from "./helpers.js";

const input = { source: "test://example" };
const identity = { type: "test.resource", key: "test/example" };

it("reads and observes typed evidence without a watch or changes to a chat watch", async (t) => {
  const h = await startHarness();
  t.after(() => h.cleanup());
  const cli = await user(h.paths);
  const adapter = await FakeAdapter.connect(h.paths);
  h.source.evidenceKind = { kind: "issue", kindVersion: 1 };
  const read = h.source.read.bind(h.source);
  h.source.read = async (request) => ({ ...await read(request), evidence: unavailableSnapshot("issue", 1, request.now, "fixture") });
  const observations: SourceEvidence[] = [];
  cli.onNotification = (method, params) => {
    if (method === "source.evidence") observations.push(params as SourceEvidence);
  };

  await assert.rejects(adapter.request("source.read", input), { code: ERR.unauthorized });
  await assert.rejects(adapter.request("source.observe", identity), { code: ERR.unauthorized });
  assert.deepEqual(await cli.request("source.observe", identity), { ok: true });
  const first = await cli.request<SourceEvidence>("source.read", input);
  assert.deepEqual(first.source, { ...identity, url: "https://test.example/example" });
  assert.deepEqual(first.snapshot, unavailableSnapshot("issue", 1, h.clock.now(), "fixture"));
  assert.equal(h.source.lastInput?.snapshotRequired, true);
  assert.equal(h.source.lastInput?.structured, true);
  assert.equal(h.source.lastInput?.checkpoints.size, 0);
  assert.equal(await h.daemon.collector.tick(), 0);
  assert.equal(observations.length, 0, "direct reads never publish to observers");
  for (const table of ["subscriptions", "collection_groups", "observations", "events", "packets"]) {
    assert.deepEqual(h.daemon.store.all(`SELECT * FROM ${table}`), [], table);
  }

  const watch = await adapter.request<WatchView>("watch.add", { ...input, changes: ["state"], policy: { cadenceS: 90, until: [] } });
  assert.equal(await h.daemon.collector.tick(), 1);
  await flush();
  assert.equal(observations.length, 1);
  assert.deepEqual(observations[0], first);
  assert.equal(h.source.lastInput?.structured, false);
  assert.deepEqual(h.source.lastInput?.categories, ["state"]);
  assert.equal(h.source.lastInput?.cadenceS, 90);

  const watchState = () => adapter.request("watch.list");
  const groupState = () => h.daemon.store.all("SELECT * FROM collection_groups");
  for (const method of ["watch.pause", "watch.remove"]) {
    await adapter.request(method, { watch: watch.id });
    const listing = await watchState();
    const groups = groupState();
    assert.ok((await cli.request<SourceEvidence>("source.read", input)).snapshot);
    assert.deepEqual(await watchState(), listing);
    assert.deepEqual(groupState(), groups);
    assert.equal(await h.daemon.collector.tick(), 0);
  }
  await h.daemon.deliver();
  assert.deepEqual(adapter.delivered, []);
  assert.equal(observations.length, 1);
  assert.deepEqual(await cli.request("source.unobserve", identity), { removed: true });
  assert.deepEqual(await cli.request("source.unobserve", identity), { removed: false });
});

it("shares the provider call budget and respects existing rate-limit and authentication backoff", async (t) => {
  const h = await startHarness();
  t.after(() => h.cleanup());
  const cli = await user(h.paths);
  const adapter = await FakeAdapter.connect(h.paths);
  h.source.evidenceKind = { kind: "issue", kindVersion: 1 };
  Object.assign(h.source, { budget: { callsPerRead: 1, callsPerHour: 2 } });
  await adapter.request("watch.add", input);

  h.source.fail = { kind: "rate-limit", message: "Busy", retryAfterS: 120 };
  await h.daemon.collector.tick();
  const rateLimited = await cli.request<SourceEvidence>("source.read", { source: "test://another" });
  assert.equal(rateLimited.snapshot, null);
  assert.equal(rateLimited.error?.kind, "rate-limit");
  assert.equal(rateLimited.error.retryAfterS, 120);
  assert.equal(h.source.reads, 1);

  h.clock.advance(121_000);
  h.source.fail = { kind: "auth", message: "Sign in" };
  await h.daemon.collector.tick();
  const auth = await cli.request<SourceEvidence>("source.read", input);
  assert.equal(auth.snapshot, null);
  assert.equal(auth.error?.kind, "auth");
  assert.equal(auth.error.retryAfterS, 24 * 3600);
  const exhausted = await cli.request<SourceEvidence>("source.read", { source: "test://another" });
  assert.equal(exhausted.error?.kind, "rate-limit");
  assert.equal(h.source.reads, 2);
});

it("does not canonicalize a known plugin source during provider backoff", async (t) => {
  const h = await startHarness();
  t.after(() => h.cleanup());
  const cli = await user(h.paths);
  const adapter = await FakeAdapter.connect(h.paths);
  Object.assign(h.source, { plugin: "sample", evidenceKind: { kind: "issue", kindVersion: 1 }, matches: () => true });
  let canonicalizations = 0;
  h.source.canonicalize = () => {
    canonicalizations++;
    return { key: "test/example", url: "https://test.example/example", locator: { name: "example" } };
  };
  await adapter.request("watch.add", input);
  h.source.fail = { kind: "rate-limit", message: "Busy", retryAfterS: 120 };
  await h.daemon.collector.tick();
  const canonicalInput = { source: "https://test.example/example" };
  assert.equal((await cli.request<SourceEvidence>("source.read", canonicalInput)).error?.retryAfterS, 120);
  assert.equal(canonicalizations, 1, "the known watch URL does not resolve again");

  h.clock.advance(121_000);
  assert.equal((await cli.request<SourceEvidence>("source.read", input)).error?.kind, "rate-limit");
  assert.equal(canonicalizations, 2);
  assert.equal((await cli.request<SourceEvidence>("source.read", input)).error?.retryAfterS, 120);
  assert.equal(canonicalizations, 2, "the previous read mapped this alias to the deferred budget");
});

it("does not carry plugin backoff across an account switch via a watch or cached route", async (t) => {
  const h = await startHarness();
  t.after(() => h.cleanup());
  const cli = await user(h.paths);
  const adapter = await FakeAdapter.connect(h.paths);
  Object.assign(h.source, { plugin: "sample", evidenceKind: { kind: "issue", kindVersion: 1 }, matches: () => true });
  const canonicalInput = { source: "https://test.example/example" };
  h.source.canonicalize = () => ({ key: "test/example", url: canonicalInput.source, locator: { name: "example" } });
  let account = "account-a";
  h.source.resolveAccount = async () => ({ account, budgetKey: account });
  const limited = { kind: "rate-limit", message: "Busy", retryAfterS: 120 } as const;
  await adapter.request("watch.add", input);
  h.source.fail = limited;
  await h.daemon.collector.tick();

  account = "account-b";
  h.source.fail = undefined;
  assert.equal((await cli.request<SourceEvidence>("source.read", canonicalInput)).error, undefined, "a cold read ignores account A's stored watch backoff");
  assert.equal(h.source.lastInput?.account, "account-b");

  account = "account-a";
  h.clock.advance(121_000);
  h.source.fail = limited;
  assert.equal((await cli.request<SourceEvidence>("source.read", input)).error?.kind, "rate-limit", "account A's alias now carries a deferred budget hint");
  account = "account-b";
  h.source.fail = undefined;
  assert.equal((await cli.request<SourceEvidence>("source.read", input)).error, undefined, "account A's alias hint cannot defer account B");
  assert.equal(h.source.lastInput?.account, "account-b");

  account = "account-a";
  assert.equal((await cli.request<SourceEvidence>("source.read", canonicalInput)).error?.retryAfterS, 120, "account A's budget stays deferred");
});

it("retries a direct authentication failure after the same account rotates its credential", async (t) => {
  const h = await startHarness();
  t.after(() => h.cleanup());
  const cli = await user(h.paths);
  h.source.evidenceKind = { kind: "issue", kindVersion: 1 };
  let credentialVersion = "first";
  h.source.resolveAccount = async () => ({ account: "tester", budgetKey: "test:tester", credentialVersion });
  h.source.fail = { kind: "auth", message: "Expired credential" };
  assert.equal((await cli.request<SourceEvidence>("source.read", input)).error?.kind, "auth");
  assert.equal((await cli.request<SourceEvidence>("source.read", input)).error?.retryAfterS, 24 * 3600);
  assert.equal(h.source.reads, 1);
  credentialVersion = "renewed";
  h.source.fail = undefined;
  assert.equal((await cli.request<SourceEvidence>("source.read", input)).error, undefined);
  assert.equal(h.source.reads, 2);
});

it("times out a one-time read and discards a late result", async (t) => {
  const h = await startHarness();
  t.after(() => h.cleanup());
  const cli = await user(h.paths);
  Object.assign(h.source, { readDeadlineS: 0.02, evidenceKind: { kind: "issue", kindVersion: 1 } });
  let finishRead!: () => void;
  const late = new Promise<void>((resolve) => { finishRead = resolve; });
  h.source.duringRead = () => late;
  const result = await cli.request<SourceEvidence>("source.read", input);
  assert.equal(result.error?.kind, "network");
  assert.equal(result.snapshot, null);
  assert.equal(h.source.lastInput?.signal.aborted, true);
  finishRead();
  await flush();
  assert.deepEqual(h.daemon.store.all("SELECT * FROM collection_groups"), []);
  await assert.rejects(cli.request("source.read", { source: "unsupported" }), (error: RemoteError) => error.code === ERR.params);
});

it("retries a direct authentication failure with an unchanged credential after accounts-reload", async (t) => {
  const h = await startHarness();
  t.after(() => h.cleanup());
  const cli = await user(h.paths);
  h.source.evidenceKind = { kind: "issue", kindVersion: 1 };
  h.source.resolveAccount = async () => ({ account: "tester", budgetKey: "test:tester", credentialVersion: "same" });
  h.source.fail = { kind: "auth", message: "Token not authorized for SSO" };
  assert.equal((await cli.request<SourceEvidence>("source.read", input)).error?.kind, "auth");
  assert.equal((await cli.request<SourceEvidence>("source.read", input)).error?.retryAfterS, 24 * 3600);
  h.source.fail = undefined;
  await cli.request("sources.accountsReload", { id: "github" });
  assert.equal((await cli.request<SourceEvidence>("source.read", input)).error, undefined);
  assert.equal(h.source.reads, 2);
});
