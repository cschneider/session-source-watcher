// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { unavailablePullRequestEvidence, type PullRequestEvidence } from "../src/core/evidence.js";
import { changeFromPullRequest, validateSnapshot, type KindSnapshot } from "../src/core/evidenceKinds.js";
import type { ReadInput, ReadResult } from "../src/core/source.js";
import { connectDaemon } from "../src/protocol/client.js";
import type { WatchView } from "../src/protocol/methods.js";
import { FakeAdapter, FakeSource, flush, startHarness, type Harness } from "./helpers.js";

/** A thread-like source producing `thread` v1 evidence from its comments. */
class ThreadSource extends FakeSource {
  override readonly type: string = "test.thread";
  readonly evidenceKind = { kind: "thread", kindVersion: 1 };
  omitEvidence = false;
  editsUnknown = false;
  /** Answer "unchanged" from a cache shortcut unless a snapshot is required. */
  shortcut = false;

  override canonicalize(input: unknown) {
    const match = /^thread:\/\/([\w-]+)$/.exec(String(input));
    if (!match) throw new Error("Not a thread");
    return { key: `thread/${match[1]}`, locator: { name: match[1]! }, url: `https://test.example/thread/${match[1]}` };
  }

  override async read(input: ReadInput<{ name: string }>): Promise<ReadResult> {
    if (this.shortcut && this.reads > 0 && !input.snapshotRequired) {
      this.lastInput = input;
      return { units: { state: { outcome: "unchanged" }, comments: { outcome: "unchanged" } }, cache: input.cache };
    }
    const result = await super.read(input);
    if (this.omitEvidence) return result;
    const replies = this.items.filter((item) => item.category === "comments");
    const last = replies.at(-1);
    const evidence: KindSnapshot = {
      kind: "thread",
      kindVersion: 1,
      observedAt: input.now,
      replyCount: { coverage: "complete", value: replies.length },
      latestReply: { coverage: "complete", value: last ? { id: last.key, author: "reviewer", at: 1 } : null },
      rootAuthor: { coverage: "complete", value: "starter" },
      latestEdit: this.editsUnknown ? { coverage: "unknown", reason: "not-scanned" } : { coverage: "complete", value: null },
    };
    return { ...result, evidence };
  }
}

/** A stand-in for the pull request source: built-in v1 evidence, converted for v2 receivers. */
class PullRequestLike extends FakeSource {
  override readonly type: string = "github.pull_request";
  readonly evidenceKind = { kind: "change", kindVersion: 1 };
  merged = false;

  override canonicalize(input: unknown) {
    if (!String(input).startsWith("pr://")) throw new Error("Not a PR");
    return { key: "pr/1", locator: { name: "1" }, url: "https://test.example/pr/1" };
  }

  override async read(input: ReadInput<{ name: string }>): Promise<ReadResult> {
    const result = await super.read(input);
    const evidence: PullRequestEvidence = {
      ...unavailablePullRequestEvidence(input.now),
      state: { coverage: "complete", value: this.merged ? "merged" : "open" },
      draft: { coverage: "complete", value: false },
      headSha: { coverage: "complete", value: "a".repeat(40) },
      reviewDecision: { coverage: "complete", value: "APPROVED" },
      mergeability: { coverage: "complete", value: this.merged ? null : "clean" },
      mergedAt: { coverage: "complete", value: this.merged ? "2027-01-04T10:00:00.000Z" : null },
    };
    return { ...result, evidence };
  }
}

describe("evidence kinds", () => {
  it("converts pull request evidence to change v1 with normalized values", () => {
    const pr: PullRequestEvidence = {
      ...unavailablePullRequestEvidence(5),
      state: { coverage: "complete", value: "merged" },
      reviewDecision: { coverage: "complete", value: "CHANGES_REQUESTED" },
      mergedAt: { coverage: "complete", value: "2027-01-04T10:00:00.000Z" },
    };
    const change = changeFromPullRequest(pr);
    assert.deepEqual(change["reviewDecision"], { coverage: "complete", value: "changes_requested" });
    assert.deepEqual(change["mergedAt"], { coverage: "complete", value: Date.parse("2027-01-04T10:00:00.000Z") });
    assert.equal(validateSnapshot(change).ok, true);
    const invalid = validateSnapshot({ ...change, state: { coverage: "complete", value: "done" } });
    assert.equal(invalid.ok, false);
    assert.match((invalid as { error: string }).error, /^evidence\.state/);
  });
});

describe("structured packets version 2", () => {
  let h: Harness;
  let thread: ThreadSource;
  let pr: PullRequestLike;

  beforeEach(async () => {
    thread = new ThreadSource();
    pr = new PullRequestLike();
    h = await startHarness(undefined, [thread, pr]);
  });

  afterEach(() => h.cleanup());

  const acked = new Set<string>();

  /** Read, deliver and confirm every admitted packet, as a receiver does after durable handoff. */
  async function cycle(adapter?: FakeAdapter): Promise<void> {
    await h.daemon.collect();
    for (let i = 0; i < 10; i++) {
      await h.daemon.deliver();
      await flush();
      const open = adapter?.v2.find((packet) => !acked.has(packet.packet));
      if (!open) break;
      acked.add(open.packet);
      await adapter!.request("watch.ack", { packet: open.packet, events: open.events.map((e) => e.id), outcome: "handled" });
    }
  }

  it("negotiates accepted kinds and refuses watches whose kind the receiver does not accept", async () => {
    const adapter = await FakeAdapter.connect(h.paths, "s-1", { thread: [1, 7], unknown: [1] });
    try {
      assert.deepEqual(adapter.accepts, { thread: [1] });
      await assert.rejects(adapter.request("watch.add", { source: "pr://1", delivery: "structured" }), /does not accept change evidence version 1/);
      const watch = await adapter.request<WatchView>("watch.add", { source: "thread://t", delivery: "structured" });
      assert.equal(watch.delivery, "structured");
      await assert.rejects(adapter.request("watch.add", { source: "test://plain", delivery: "structured" }), /produces no structured evidence/);
    } finally {
      adapter.close();
    }
    const legacy = await FakeAdapter.connect(h.paths, "s-2", true);
    try {
      await assert.rejects(legacy.request("watch.add", { source: "thread://t", delivery: "structured" }), /pull request snapshots only/);
    } finally {
      legacy.close();
    }
    const { connection } = await connectDaemon({ role: "adapter", client: "fake", paths: h.paths });
    try {
      await assert.rejects(connection.request("session.bind", {
        harness: "fake", hostId: "host-1", nativeSessionId: "s-3", tier: "message", capabilities: { structuredPackets: 2 },
      }), /requires accepts/);
    } finally {
      connection.close();
    }
  });

  it("delivers a thread snapshot and immutable item events that follow the category filter", async () => {
    const adapter = await FakeAdapter.connect(h.paths, "s-1", { thread: [1] });
    try {
      thread.items = [thread.comment("1", "first")];
      const watch = await adapter.request<WatchView>("watch.add", { source: "thread://t", delivery: "structured", changes: ["comments"] });
      await cycle(adapter);
      assert.equal(adapter.v2.length, 1, "the baseline produces a snapshot, not item events");
      assert.equal(adapter.v2[0]!.events[0]?.kind, "initial");

      // A new reply arrives while the receiver is away, and is edited before it returns.
      thread.items.push(thread.comment("2", "original text"));
      h.clock.advance(61_000);
      await h.daemon.collect();
      thread.items[1] = thread.comment("2", "edited text");
      h.clock.advance(61_000);
      await h.daemon.collect();
      await cycle(adapter);
      const items = adapter.v2.flatMap((packet) => packet.events).filter((event) => event.kind === "item");
      const added = items.find((event) => event.kind === "item" && event.item.op === "added");
      assert.ok(added && added.kind === "item");
      assert.deepEqual(added.item.projection, { body: "original text" }, "an undelivered event keeps the content it was committed with");
      const changed = items.find((event) => event.kind === "item" && event.item.op === "changed");
      assert.ok(changed && changed.kind === "item");
      assert.deepEqual(changed.item.projection, { body: "edited text" });
      assert.equal(added.watch, watch.id);
      const snapshots = adapter.v2.filter((packet) => packet.evidence.length);
      assert.deepEqual(snapshots.at(-1)?.evidence[0]?.snapshot["replyCount"], { coverage: "complete", value: 2 });
    } finally {
      adapter.close();
    }
  });

  it("requires a snapshot for a structured watch that joins a source already being read", async () => {
    const chat = await FakeAdapter.connect(h.paths, "s-chat");
    const adapter = await FakeAdapter.connect(h.paths, "s-1", { thread: [1] });
    try {
      thread.shortcut = true;
      await chat.request("watch.add", { source: "thread://t" });
      await cycle(adapter);
      assert.equal(thread.lastInput?.snapshotRequired, false);
      await adapter.request("watch.add", { source: "thread://t", delivery: "structured", changes: [] });
      h.clock.advance(61_000);
      await cycle(adapter);
      assert.equal(adapter.v2[0]?.events[0]?.kind, "initial", "the cache shortcut does not starve the new watch");
      h.clock.advance(61_000);
      await cycle(adapter);
      assert.equal(thread.lastInput?.snapshotRequired, false, "once the watch has a snapshot, shortcuts apply again");
    } finally {
      chat.close();
      adapter.close();
    }
  });

  it("keeps the previous revision when a read returns no evidence", async () => {
    const adapter = await FakeAdapter.connect(h.paths, "s-1", { thread: [1] });
    try {
      await adapter.request("watch.add", { source: "thread://t", delivery: "structured", changes: [] });
      await cycle(adapter);
      assert.equal(adapter.v2.length, 1);
      thread.omitEvidence = true;
      h.clock.advance(61_000);
      await cycle(adapter);
      assert.equal(adapter.v2.length, 1, "a missing snapshot is not turned into unavailable evidence");
      thread.omitEvidence = false;
      thread.editsUnknown = true;
      h.clock.advance(61_000);
      await cycle(adapter);
      assert.equal(adapter.v2.at(-1)?.events[0]?.kind, "coverage-gap", "an unverified field is a coverage change");
    } finally {
      adapter.close();
    }
  });

  it("sends pull request evidence as change v1 to version 2 receivers and unchanged to version 1 receivers", async () => {
    const modern = await FakeAdapter.connect(h.paths, "s-1", { change: [1] });
    const legacy = await FakeAdapter.connect(h.paths, "s-2", true);
    try {
      await modern.request("watch.add", { source: "pr://1", delivery: "structured", changes: ["state"] });
      await legacy.request("watch.add", { source: "pr://1", delivery: "structured", changes: ["state"] });
      await cycle();
      const change = modern.v2[0]!;
      assert.equal(change.evidence[0]?.snapshot.kind, "change");
      assert.deepEqual(change.evidence[0]?.snapshot["reviewDecision"], { coverage: "complete", value: "approved" });
      const v1 = legacy.structured[0]!;
      assert.equal(v1.schemaVersion, 1);
      assert.equal(v1.evidence[0]?.snapshot.type, "github.pull_request");
      assert.deepEqual(v1.evidence[0]?.snapshot.reviewDecision, { coverage: "complete", value: "APPROVED" });
    } finally {
      modern.close();
      legacy.close();
    }
  });
});
