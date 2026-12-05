// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import plugin from "../src/adapters/opencode/plugin.js";
import type { OpenCodeHost } from "../src/adapters/opencode/host.js";
import { SessionDelivery } from "../src/adapters/opencode/delivery.js";
import { connectDaemon } from "../src/protocol/client.js";
import { startHarness } from "./helpers.js";

test("enrolls another watch when OpenCode's previous binding has been replaced", async (t) => {
  const { paths, cleanup } = await startHarness();
  t.after(cleanup);
  const oldState = process.env.SSW_STATE_DIR;
  process.env.SSW_STATE_DIR = paths.stateDir;
  t.after(() => {
    if (oldState === undefined) delete process.env.SSW_STATE_DIR;
    else process.env.SSW_STATE_DIR = oldState;
  });
  const { connection: replacement } = await connectDaemon({ role: "adapter", client: "replacement-test", paths });
  t.after(() => replacement.close());

  const sessionID = "ses_test";
  const hostId = "e2f9574b-d8c6-4d3e-860f-245b752bc7ad";
  const storage = new Map<string, unknown>([["hostId", hostId]]);
  const tools = new Map<string, (input: unknown, context: { sessionID: string }) => Promise<{ content: string }>>();
  const host: OpenCodeHost = {
    session: {
      async hook() {},
      async get() { return { id: sessionID, time: {} }; },
      async context() { return []; },
      async synthetic(input) { return { id: input.id, sessionID, type: "synthetic" }; },
    },
    storage: {
      async get(key) { return storage.get(key); },
      async set(key, value) { storage.set(key, value); },
      async remove(key) { storage.delete(key); },
      async scan() { return { entries: [] }; },
    },
    event: { async *subscribe() {} },
    tool: { async transform(register) { register({ add(tool) { tools.set(tool.name, tool.execute); } }); } },
  };
  t.after(await plugin.setup(host));
  const add = async (source: string) => JSON.parse((await tools.get("watch_add")!({ source }, { sessionID })).content);
  assert.equal((await add("test://first")).source.url, "https://test.example/first");

  await replacement.request("session.bind", { harness: "opencode", hostId, nativeSessionId: sessionID, tier: "message" });
  assert.equal((await add("test://second")).source.url, "https://test.example/second");
  const result = await tools.get("watch_list")!({}, { sessionID });
  assert.equal(JSON.parse(result.content).watches.length, 2);

  const run = async (name: string, input: unknown) => JSON.parse((await tools.get(name)!(input, { sessionID })).content);
  const watch = await run("watch_add", { source: "test://persistent", policy: { until: [] } });
  assert.deepEqual(watch.until, []);
  const paused = await run("watch_pause", { watch: watch.id, expectedRevision: watch.revision });
  const stale = await run("watch_update", { watch: watch.id, expectedRevision: watch.revision, policy: { until: ["closed"] } });
  assert.equal(stale.current.revision, paused.revision);
  const updated = await run("watch_update", { watch: watch.id, expectedRevision: paused.revision, policy: { until: ["closed"] } });
  assert.equal(updated.state, "paused");
  assert.deepEqual(updated.until, ["closed"]);
});

test("an update starts a turn; an immediate one steers the running turn", async () => {
  const sessionID = "ses_turn";
  const storage = new Map<string, unknown>();
  const sent: Array<{ delivery: string; resume: boolean }> = [];
  const host = {
    session: {
      async hook() {},
      async get() { return { id: sessionID, time: {} }; },
      async context() { return []; },
      async synthetic(input: { id: string; delivery: string; resume: boolean }) {
        sent.push({ delivery: input.delivery, resume: input.resume });
        return { id: input.id, sessionID, type: "synthetic" };
      },
    },
    storage: {
      async get(key: string) { return storage.get(key); },
      async set(key: string, value: unknown) { storage.set(key, value); },
      async remove(key: string) { storage.delete(key); },
      async scan() { return { entries: [] }; },
    },
  } as unknown as OpenCodeHost;
  const delivery = new SessionDelivery(() => host, sessionID, "host");
  assert.equal((await delivery.deliver({ packet: "p1", epoch: 1, title: "t", text: "x", urgency: "batched" })).status, "admitted");
  assert.equal((await delivery.deliver({ packet: "p2", epoch: 1, title: "t", text: "x", urgency: "immediate" })).status, "admitted");
  assert.equal((await delivery.deliver({ packet: "p3", epoch: 1, title: "t", text: "x" })).status, "admitted");
  assert.deepEqual(sent, [
    { delivery: "queue", resume: true },
    { delivery: "steer", resume: true },
    { delivery: "queue", resume: true },
  ]);
});
