// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { diffRead, type KnownItemState } from "../src/core/diff.js";
import type { AccountRef, ReadInput, ReadResult, ReadUnit, SourceAdapter } from "../src/core/source.js";
import { CallBudgets } from "../src/daemon/budget.js";
import { SourceRegistry } from "../src/daemon/registry.js";
import type { WatchView } from "../src/protocol/methods.js";
import { FakeAdapter, FakeSource, flush, startHarness, type Harness } from "./helpers.js";

/** An out-of-process-like source: asynchronous canonicalization, its own deadline and a call budget. */
class RemoteSource extends FakeSource {
  override readonly type: string = "remote-record";
  readonly plugin = "remote";
  readonly readDeadlineS = 90;
  readonly budget = { callsPerHour: 10, callsPerRead: 4 };
  inputs: Array<ReadInput<{ name: string }>> = [];
  calls = 1;
  rateLimit: ReadResult["error"] | undefined;

  matches(url: string): boolean {
    return url.startsWith("remote://");
  }

  override async canonicalize(input: unknown) {
    await flush();
    const match = /^remote:\/\/([\w-]+)$/.exec(String(input));
    if (!match) throw new Error("Unsupported remote URL");
    return { key: `remote-record:${match[1]}`, locator: { name: match[1]! }, url: String(input) };
  }

  override async resolveAccount(): Promise<AccountRef> {
    return { account: "remote-user", budgetKey: "shared" };
  }

  override async read(input: ReadInput<{ name: string }>): Promise<ReadResult> {
    this.inputs.push(input);
    const result = await super.read(input);
    return { ...result, calls: this.calls, ...(this.rateLimit ? { error: this.rateLimit } : {}) };
  }
}

describe("source registry", () => {
  it("tries built-in sources first and asks a plugin source only when its URL patterns match", async () => {
    const registry = new SourceRegistry();
    const builtIn = new FakeSource();
    const remote = new RemoteSource();
    registry.register(remote);
    registry.register(builtIn);
    assert.equal((await registry.resolve("test://one")).adapter, builtIn);
    assert.equal((await registry.resolve("remote://one")).key, "remote-record:one");
    await assert.rejects(registry.resolve("other://one"), /Not a test resource/);
    await assert.rejects(registry.resolve("remote://bad.url"), /Unsupported remote URL/);
  });

  it("lets a plugin choose among its matching types and warns when several claim a URL", async () => {
    const url = "remote://shared";
    const warnings = [] as string[];
    const registry = new SourceRegistry();
    registry.warn = (message) => warnings.push(message);
    const typed = (type: string, plugin = "remote", recognize?: SourceAdapter["recognize"]) => {
      const adapter: RemoteSource & Pick<SourceAdapter, "recognize"> = Object.assign(new RemoteSource(), { type, plugin });
      adapter.matches = (candidate) => candidate === url;
      if (recognize) adapter.recognize = recognize;
      adapter.canonicalize = async () => ({ key: `${type}:shared`, locator: { name: "shared" }, url });
      registry.register(adapter);
      return adapter;
    };
    let answer: string | null = "remote-second";
    const recognize = async (candidate: string) => {
      assert.equal(candidate, url);
      return answer;
    };
    typed("remote-first", "remote", recognize);
    const second = typed("remote-second", "remote", recognize);
    assert.equal((await registry.resolve(url)).adapter, second);
    assert.deepEqual(warnings, []);

    answer = "remote-unknown";
    await assert.rejects(registry.resolve(url), /recognized the URL as remote-unknown, which is not one of its types/);
    answer = null;
    await assert.rejects(registry.resolve(url), /Unsupported source: remote:\/\/shared/);

    answer = "remote-second";
    typed("other-record", "other");
    assert.equal((await registry.resolve(url)).adapter, second);
    assert.deepEqual(warnings, ["Plugins remote, other all claim a URL; using remote"]);
    assert.ok(warnings.every((message: string) => !message.includes(url)));

    warnings.length = 0;
    registry.unregister("remote-first");
    registry.unregister("remote-second");
    const firstOther = registry.get("other-record");
    typed("other-second", "other");
    assert.equal((await registry.resolve(url)).adapter, firstOther);
    assert.deepEqual(warnings, ["Plugin other types other-record, other-second all match a URL; using other-record"]);
  });

  it("asks recognize only when several types match and falls back when it is not answered", async () => {
    const url = "remote://shared";
    const warnings = [] as string[];
    const registry = new SourceRegistry();
    registry.warn = (message) => warnings.push(message);
    let calls = 0;
    let slow = true;
    const add = (type: string) => {
      const adapter: RemoteSource & Pick<SourceAdapter, "recognize"> = Object.assign(new RemoteSource(), { type });
      adapter.matches = (candidate) => candidate === url;
      adapter.recognize = async () => {
        calls++;
        if (slow) throw new Error("recognize timed out waiting for a free plugin slot");
        return "remote-second";
      };
      registry.register(adapter);
      return adapter;
    };
    const first = add("remote-first");
    assert.equal((await registry.resolve(url)).adapter, first);
    assert.equal(calls, 0);
    const second = add("remote-second");
    assert.equal((await registry.resolve(url)).adapter, first);
    assert.deepEqual(warnings, ["Plugin remote did not answer recognize; using remote-first"]);
    slow = false;
    assert.equal((await registry.resolve(url)).adapter, second);
    assert.equal(calls, 2);
  });

  it("routes Slack URLs only to matching connectors and retains their failures", async () => {
    const registry = new SourceRegistry();
    const builtIn = new FakeSource();
    const remote = new RemoteSource();
    const message = "https://example.slack.com/archives/CEXAMPLE/p1700000000000001";
    remote.matches = (url) => url === message;
    registry.register(remote);
    registry.register(builtIn);

    for (const url of ["https://other.slack.com/archives/CEXAMPLE/p1700000000000001",
      "https://example.enterprise.slack.com/archives/CEXAMPLE", "example.slack.com/one/two/pull/1"]) {
      await assert.rejects(registry.resolve(url), /Unsupported Slack link: no installed, enabled connector matches/);
    }
    for (const error of ["Slack sign-in required", "Slack request timed out"]) {
      remote.canonicalize = async () => { throw new Error(error); };
      await assert.rejects(registry.resolve(message), { message: error });
    }
    remote.canonicalize = async () => ({ key: "sample-thread", locator: { name: "sample-thread" }, url: message });
    assert.equal((await registry.resolve(message)).adapter, remote);
    assert.equal((await registry.resolve("test://one")).adapter, builtIn);
    await assert.rejects(registry.resolve("https://example.slack.com.example.org/archives/CEXAMPLE"), /Not a test resource/);
    await assert.rejects(registry.resolve(message, builtIn.type), /Not a test resource/);
  });
});

describe("call accounting", () => {
  it("reserves allowances per budget key, releases unused calls and defers after a rate limit", () => {
    const budgets = new CallBudgets();
    const limit = { callsPerHour: 6, callsPerRead: 4 };
    assert.equal(budgets.reserve("k", limit, 0).allowance, 4);
    assert.equal(budgets.reserve("k", limit, 0).allowance, 2, "concurrent reads cannot spend the same quota");
    assert.equal(budgets.reserve("k", limit, 0).allowance, 0);
    budgets.settle("k", 4, 1, 1);
    assert.equal(budgets.reserve("k", limit, 1).allowance, 3, "unused calls are released");
    budgets.settle("k", 2, undefined, 2);
    assert.equal(budgets.reserve("k", limit, 2).allowance, 0, "a read without a count keeps its reservation");
    assert.equal(budgets.reserve("k", limit, 3_600_000).allowance, 4, "a new hour starts a new window");
    budgets.defer("k", 5_000_000, 3_600_000);
    assert.equal(budgets.deferredUntil("k", 3_600_001), 5_000_000);
    assert.equal(budgets.deferredUntil("other", 3_600_001), 0);
  });
});

describe("projection re-baseline", () => {
  it("records a changed projection of an unchanged provider version without an observation", () => {
    const known = new Map<string, KnownItemState>([
      ["a", { key: "a", unit: "notes", revision: 1, fingerprint: "x", version: "v1", projection: { text: "old" }, summary: {}, missingCount: 0, removed: false }],
      ["b", { key: "b", unit: "notes", revision: 1, fingerprint: "y", projection: { text: "old" }, summary: {}, missingCount: 0, removed: false }],
      ["c", { key: "c", unit: "notes", revision: 1, fingerprint: "z", version: "v1", projection: { text: "old" }, summary: {}, missingCount: 0, removed: false }],
    ]);
    const diff = diffRead({
      notes: { outcome: "full", items: [
        { key: "a", category: "comments", version: "v1", projection: { body: "old" }, summary: {} },
        { key: "b", category: "comments", projection: { body: "old" }, summary: {} },
        { key: "c", category: "comments", version: "v2", projection: { body: "new" }, summary: {} },
      ] },
    }, known, new Set(), new Set(["notes"]));
    assert.deepEqual(diff.observations.map((o) => [o.itemKey, o.summary["reason"]]), [["b", "plugin-upgrade"], ["c", undefined]]);
    assert.equal(diff.items.find((item) => item.key === "a")?.revision, 1);
  });
});

/** A source without an always-due state unit, as plugin sources are. */
class UnitSource extends FakeSource {
  override readonly type: string = "unit-record";
  override readonly units: readonly ReadUnit[] = [
    { name: "fields", category: "state", model: "snapshot" },
    { name: "notes", category: "comments", model: "delta" },
  ];
  inputs: Array<ReadInput<{ name: string }>> = [];
  failing = false;

  override canonicalize(input: unknown) {
    return { key: `unit-record:${String(input).slice(7)}`, locator: { name: String(input).slice(7) }, url: String(input) };
  }

  override async read(input: ReadInput<{ name: string }>): Promise<ReadResult> {
    this.inputs.push(input);
    if (this.failing) return { units: Object.fromEntries(input.dueUnits.map((unit) => [unit, { outcome: "failed", error: "down" }])), cache: {}, error: { kind: "network", message: "down" } };
    return {
      units: Object.fromEntries(input.dueUnits.map((unit) => [unit, { outcome: "full", items: [] }])),
      cache: {},
      nextDueS: { notes: 600 },
      ...(this.terminal ? { terminal: this.terminal } : {}),
    };
  }
}

describe("collection of sources without a state unit", () => {
  let h: Harness;
  let adapter: FakeAdapter;
  let source: UnitSource;

  beforeEach(async () => {
    source = new UnitSource();
    h = await startHarness(undefined, [source]);
    adapter = await FakeAdapter.connect(h.paths);
  });

  afterEach(async () => {
    adapter.close();
    await h.cleanup();
  });

  it("reads every unit on the final sweep, backs off when it fails, and skips groups with nothing due", async () => {
    await adapter.request("watch.add", { source: "unit://one" });
    await h.daemon.collect();
    assert.deepEqual(source.inputs.at(-1)?.dueUnits, ["fields", "notes"]);
    h.clock.advance(61_000);
    await h.daemon.collect();
    assert.deepEqual(source.inputs.at(-1)?.dueUnits, ["fields"], "notes are due later");

    // Woken early, with no unit due: no read.
    h.daemon.store.run("UPDATE collection_groups SET next_run_at = ?", h.clock.now());
    const reads = source.inputs.length;
    await h.daemon.collect();
    assert.equal(source.inputs.length, reads);

    source.terminal = "closed";
    h.clock.advance(61_000);
    await h.daemon.collect();
    source.failing = true;
    await h.daemon.collect();
    assert.equal(source.inputs.at(-1)?.final, true);
    assert.deepEqual(source.inputs.at(-1)?.dueUnits, ["fields", "notes"], "the final sweep reads every unit");
    const failed = source.inputs.length;
    for (let i = 0; i < 5; i++) await h.daemon.collect();
    assert.equal(source.inputs.length, failed, "a failing final sweep backs off instead of retrying at once");
    source.failing = false;
    h.clock.advance(3_600_000);
    await h.daemon.collect(); // the failed read left the terminal state unconfirmed
    await h.daemon.collect();
    const view = (await adapter.request<{ watches: WatchView[] }>("watch.list")).watches[0]!;
    assert.equal(view.state, "completed");
  });
});

describe("plugin-style sources in the daemon", () => {
  let h: Harness;
  let adapter: FakeAdapter;
  let remote: RemoteSource;

  beforeEach(async () => {
    remote = new RemoteSource();
    h = await startHarness(undefined, [remote]);
    adapter = await FakeAdapter.connect(h.paths);
  });

  afterEach(async () => {
    adapter.close();
    await h.cleanup();
  });

  it("enrolls asynchronously, uses the type's deadline and reserves calls against the shared budget key", async () => {
    const watch = await adapter.request<WatchView>("watch.add", { source: "remote://one" });
    assert.equal(watch.source.key, "remote-record:one");
    await adapter.request<WatchView>("watch.add", { source: "remote://two" });
    const groups = h.daemon.store.all<{ budget_key: string }>("SELECT budget_key FROM collection_groups ORDER BY source_key");
    assert.deepEqual(groups.map((g) => g.budget_key), ["shared", "shared"]);
    await h.daemon.collect();
    assert.equal(remote.inputs.length, 2);
    const [first, second] = remote.inputs;
    assert.equal(first!.deadline! - first!.now, 90_000);
    assert.deepEqual([first!.callAllowance, second!.callAllowance], [4, 4]);

    // Six calls are left after two reads of one call each; a rate limit defers both sources.
    remote.rateLimit = { kind: "rate-limit", message: "slow down", retryAfterS: 600 };
    h.clock.advance(61_000);
    await h.daemon.collect();
    const reads = remote.inputs.length;
    remote.rateLimit = undefined;
    h.clock.advance(61_000);
    await h.daemon.collect();
    assert.equal(remote.inputs.length, reads, "every source with the budget key waits for the retry time");
  });

  it("postpones reads that cannot reserve calls, without recording a gap", async () => {
    await adapter.request("watch.add", { source: "remote://one" });
    remote.calls = 4;
    for (let i = 0; i < 4; i++) {
      await h.daemon.collect();
      h.clock.advance(61_000);
    }
    assert.equal(remote.inputs.length, 3, "a fourth read would exceed ten calls per hour");
    const view = (await adapter.request<{ watches: WatchView[] }>("watch.list")).watches[0]!;
    assert.match(view.coverage, /^complete/);
  });

  it("keeps watches of an uninstalled source type and shows the gap", async () => {
    await adapter.request("watch.add", { source: "remote://one" });
    h.daemon.app.sources.unregister("remote-record");
    await h.daemon.collect();
    const group = h.daemon.store.get<{ health: string; last_error: string }>("SELECT health, last_error FROM collection_groups");
    assert.equal(group?.health, "blocked");
    assert.match(group!.last_error, /not installed/);
  });
});
