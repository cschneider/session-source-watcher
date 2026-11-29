// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sessionContext } from "../src/adapters/copilot/guide.js";
import { TOOLS } from "../src/adapters/copilot/tools.js";
import { PacketTracker } from "../src/adapters/copilot/tracker.js";
import { ulid } from "../src/core/ids.js";


describe("PacketTracker", () => {
  it("reports consumption and completion of a sent packet", () => {
    const tracker = new PacketTracker();
    const reports: string[] = [];
    tracker.report = (packet, status) => reports.push(`${packet}:${status}`);
    const packet = ulid();
    tracker.recordSend(packet, "m1", false);
    tracker.observe({ type: "user.message", data: { clientTurnId: packet } });
    tracker.observe({ type: "abort", agentId: "sub-1", data: {} });
    assert.deepEqual(reports, [`${packet}:consumed`], "a sub-agent abort is not a stop");
    tracker.observe({ type: "session.idle", data: {} });
    assert.deepEqual(reports, [`${packet}:consumed`, `${packet}:completed`]);
  });

  it("waits for Autopilot continuations before completing", () => {
    const tracker = new PacketTracker();
    const reports: string[] = [];
    tracker.report = (packet, status) => reports.push(`${packet}:${status}`);
    const packet = ulid();
    tracker.recordSend(packet, "m1", false);
    tracker.observe({ type: "user.message", data: { clientTurnId: packet, source: "automation-session-source-watcher" } });
    tracker.observe({ type: "assistant.idle", data: {} });
    tracker.observe({ type: "user.message", data: { clientTurnId: packet, source: "autopilot" } });
    assert.deepEqual(reports, [`${packet}:consumed`], "a continuation is neither a new consumption nor the end");
    tracker.observe({ type: "session.idle", data: {} });
    assert.deepEqual(reports, [`${packet}:consumed`, `${packet}:completed`]);
  });

  it("reconciles from history", () => {
    const tracker = new PacketTracker();
    const sent = ulid();
    const failed = ulid();
    const earlier = ulid();
    tracker.recordSend(sent, "m1", false);
    tracker.recordSend(failed, undefined, true);
    assert.deepEqual(tracker.reconcile(sent, []), { status: "admitted", receipt: "m1" });
    assert.equal(tracker.reconcile(failed, []).status, "unknown");
    assert.equal(tracker.reconcile(earlier, [{ type: "user.message", data: { clientTurnId: earlier } }]).status, "completed");
    assert.equal(tracker.reconcile(sent, [{ type: "user.message", data: { clientTurnId: sent } }]).status, "consumed");
  });

  it("reports non-admission only when the session was resumed after the send", () => {
    const tracker = new PacketTracker();
    const lost = ulid();
    const sentAt = Date.parse("2027-01-04T10:00:00Z");
    const resumed = [{ type: "session.resume", timestamp: "2027-01-04T10:05:00Z" }];
    assert.equal(tracker.reconcile(lost, resumed, sentAt).status, "not-admitted");
    assert.equal(tracker.reconcile(lost, [{ type: "session.resume", timestamp: "2027-01-04T09:00:00Z" }], sentAt).status, "unknown", "resumed before the send");
    assert.equal(tracker.reconcile(lost, resumed).status, "unknown", "no send time");
    assert.equal(tracker.reconcile(lost, [...resumed, { type: "user.message", data: { clientTurnId: lost } }], sentAt).status, "completed", "consumed wins");
  });
});

describe("sessionContext", () => {
  it("lists the session's active watches after the guide", () => {
    const text = sessionContext([
      {
        id: "x",
        label: "w-abc123",
        source: { type: "github.pull_request", key: "github.com/octo/app#7", url: "https://github.com/octo/app/pull/7" },
        changes: ["reviews"],
        icon: [],
        origin: "agent",
        reason: "waiting for review",
        state: "active",
        health: "fresh",
        revision: 1,
        expiresAt: null,
        until: ["merged"],
        checkedAt: null,
        coverage: "complete",
        pending: 0,
      },
    ]);
    assert.match(text, /watch_add/);
    assert.match(text, /w-abc123 github.com\/octo\/app#7 \(reviews\) active: waiting for review/);
  });
});

describe("watch_pending result", () => {
  it("lists changes that need an answer and only counts passive ones", () => {
    const tool = TOOLS.find((spec) => spec.name === "watch_pending")!;
    const event = (id: string, urgency: string, what: string) =>
      ({ id, watch: "w-abc123", state: "pending", urgency, kind: "created", category: "checks", summary: { what }, packet: null, deferUntil: null });
    const text = tool.format({ events: [event("e1", "batched", "comment"), event("e2", "passive", "check Linux"), event("e3", "passive", "check macOS")], packets: [] });
    assert.match(text, /\[e1\] w-abc123 pending: comment/);
    assert.doesNotMatch(text, /check Linux/);
    assert.match(text, /2 informational changes/);
  });
});
