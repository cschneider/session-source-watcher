// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sessionContext } from "../src/adapters/copilot/guide.js";
import { TOOLS } from "../src/adapters/copilot/tools.js";
import { PacketTracker } from "../src/adapters/copilot/tracker.js";
import { TurnSync } from "../src/adapters/copilot/turns.js";
import { ulid } from "../src/core/ids.js";


describe("PacketTracker", () => {
  it("reports receipt at the host message without waiting for idle or completion", () => {
    const tracker = new PacketTracker();
    const reports: string[] = [];
    tracker.report = (packet, status) => reports.push(`${packet}:${status}`);
    const packet = ulid();
    tracker.recordSend(packet, "m1", false);
    tracker.observe({ type: "user.message", data: { clientTurnId: packet } });
    tracker.observe({ type: "abort", agentId: "sub-1", data: {} });
    assert.deepEqual(reports, [`${packet}:consumed`]);
    tracker.observe({ type: "session.idle", data: {} });
    assert.deepEqual(reports, [`${packet}:consumed`]);
  });

  it("does not report receipt again for Autopilot continuations", () => {
    const tracker = new PacketTracker();
    const reports: string[] = [];
    tracker.report = (packet, status) => reports.push(`${packet}:${status}`);
    const packet = ulid();
    tracker.recordSend(packet, "m1", false);
    tracker.observe({ type: "user.message", data: { clientTurnId: packet, source: "automation-session-source-watcher" } });
    tracker.observe({ type: "assistant.idle", data: {} });
    tracker.observe({ type: "user.message", data: { clientTurnId: packet, source: "autopilot" } });
    assert.deepEqual(reports, [`${packet}:consumed`]);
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
    assert.equal(tracker.reconcile(earlier, [{ type: "user.message", data: { clientTurnId: earlier } }]).status, "consumed");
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
    assert.equal(tracker.reconcile(lost, [...resumed, { type: "user.message", data: { clientTurnId: lost } }], sentAt).status, "consumed", "receipt wins");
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

describe("watch_add result", () => {
  it("says whether the first read is done so the agent knows the status is current", () => {
    const tool = TOOLS.find((spec) => spec.name === "watch_add")!;
    const watch = { created: true, label: "w-abc123", source: { type: "github.pull_request", key: "github.com/octo/app#7", url: "https://github.com/octo/app/pull/7" },
      changes: ["checks"], state: "active", until: [], delivery: "chat", status: { label: "Ready to merge" } };
    assert.match(tool.format({ ...watch, checkedAt: "2026-01-02T03:04:05.000Z" }), /\[Ready to merge\].* · first read 2026-01-02T03:04:05.000Z\.$/);
    assert.match(tool.format({ ...watch, checkedAt: null, status: undefined }), / · not read yet\.$/);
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

describe("Copilot turn transitions", () => {
  it("keeps transitions observed while disconnected or failed, and sends them in order after a bind", async () => {
    const sent: string[] = [];
    const times: number[] = [];
    let clock = 1000;
    let connected = false;
    let failing = false;
    const turns = new TurnSync(() => connected ? async (state, at) => {
      if (failing) throw new Error("closed");
      sent.push(state);
      times.push(at);
    } : undefined, () => clock++);
    await turns.started();
    await turns.ended();
    assert.deepEqual(sent, []);
    connected = true;
    await turns.flush();
    assert.deepEqual(sent, ["busy", "idle"], "a turn during the outage still continues a done session and ends idle");
    assert.deepEqual(times, [1000, 1001], "each transition carries the time it was observed, not the time it was sent");
    await turns.flush();
    assert.deepEqual(sent, ["busy", "idle"], "nothing is replayed once delivered");
    failing = true;
    await turns.started();
    failing = false;
    await turns.flush();
    assert.deepEqual(sent, ["busy", "idle", "busy"]);
    await turns.started();
    assert.deepEqual(sent, ["busy", "idle", "busy", "busy"]);
  });
});

describe("Copilot turn order", () => {
  it("sends a turn that starts and ends during an awaited busy in order", async () => {
    const sent: string[] = [];
    let release: () => void = () => {};
    let first = true;
    let clock = 0;
    const turns = new TurnSync(() => async (state, at) => {
      sent.push(`${state}@${at}`);
      if (first) {
        first = false;
        await new Promise<void>((resolve) => { release = resolve; });
      }
    }, () => ++clock);
    const pending = turns.started();
    await new Promise((resolve) => setImmediate(resolve));
    void turns.started();
    void turns.ended();
    release();
    await pending;
    await turns.flush();
    assert.deepEqual(sent, ["busy@1", "busy@2", "idle@3"]);
  });
});
