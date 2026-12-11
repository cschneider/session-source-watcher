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

test("separate plugin module instances share one connection per session; archived sessions hold none", async (t) => {
  const { paths, cleanup } = await startHarness();
  t.after(cleanup);
  const oldState = process.env.SSW_STATE_DIR;
  process.env.SSW_STATE_DIR = paths.stateDir;
  t.after(() => {
    if (oldState === undefined) delete process.env.SSW_STATE_DIR;
    else process.env.SSW_STATE_DIR = oldState;
  });
  const { connection: user } = await connectDaemon({ role: "cli", client: "count-test", paths });
  t.after(() => user.close());
  const clients = async () => (await user.request<{ clients: number }>("status", {})).clients;

  const sessions = new Map<string, { archived?: number }>([["ses_live", {}], ["ses_old", {}]]);
  const storage = new Map<string, unknown>([["hostId", "e2f9574b-d8c6-4d3e-860f-245b752bc7ad"]]);
  const tools = new Map<string, (input: unknown, context: { sessionID: string }) => Promise<{ content: string }>>();
  const host = (): OpenCodeHost => ({
    session: {
      async hook() {},
      async get({ sessionID }: { sessionID: string }) { return { id: sessionID, time: sessions.get(sessionID) ?? {} }; },
      async context() { return []; },
      async synthetic(input) { return { id: input.id, sessionID: "ses_live", type: "synthetic" }; },
    },
    storage: {
      async get(key) { return storage.get(key); },
      async set(key, value) { storage.set(key, value); },
      async remove(key) { storage.delete(key); },
      async scan({ prefix }: { prefix: string }) {
        return { entries: [...storage.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key, value: storage.get(key) })) };
      },
    },
    event: { async *subscribe() {} },
    tool: { async transform(register) { register({ add(tool) { tools.set(tool.name, tool.execute); } }); } },
  } as OpenCodeHost);
  // OpenCode imports the plugin once per location, as separate module instances.
  const other = (await import(`../src/adapters/opencode/plugin.js?location=${Date.now()}`)).default as typeof plugin;
  t.after(await plugin.setup(host()));
  const run = async (name: string, input: unknown, sessionID: string) => JSON.parse((await tools.get(name)!(input, { sessionID })).content);
  await run("watch_add", { source: "test://live" }, "ses_live");
  await run("watch_add", { source: "test://old" }, "ses_old");
  // The second location restores the enrolled sessions and refreshes them.
  t.after(await other.setup(host()));
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(await clients(), 3);

  sessions.set("ses_old", { archived: Date.now() });
  await run("watch_list", {}, "ses_live");
  // The periodic refresh releases the archived session's connection.
  const deadline = Date.now() + 15_000;
  while (await clients() !== 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await clients(), 2);
  // A watch tool call in the archived session still works.
  assert.equal((await run("watch_list", {}, "ses_old")).watches.length, 1);
});

test("a user prompt continues a done session, and a finished turn reports idle", async (t) => {
  const { paths, daemon, cleanup } = await startHarness();
  t.after(cleanup);
  const oldState = process.env.SSW_STATE_DIR;
  process.env.SSW_STATE_DIR = paths.stateDir;
  t.after(() => {
    if (oldState === undefined) delete process.env.SSW_STATE_DIR;
    else process.env.SSW_STATE_DIR = oldState;
  });
  const sessionID = "ses_turn";
  const storage = new Map<string, unknown>([["hostId", "4b1e3c1a-0f0e-4d55-9a47-3f0c1f6f2d11"]]);
  const tools = new Map<string, (input: unknown, context: { sessionID: string }) => Promise<{ content: string }>>();
  const hooks = new Map<string, (event: { sessionID: string }) => void>();
  const events: Array<{ type: string; data: { sessionID?: string } }> = [];
  let push: () => void = () => {};
  const host: OpenCodeHost = {
    session: {
      async hook(name: string, callback: (event: { sessionID: string }) => void) { hooks.set(name, callback); },
      async get() { return { id: sessionID, time: {} }; },
      async context() { return []; },
      async synthetic(input: { id: string }) { return { id: input.id, sessionID, type: "synthetic" }; },
    } as unknown as OpenCodeHost["session"],
    storage: {
      async get(key) { return storage.get(key); },
      async set(key, value) { storage.set(key, value); },
      async remove(key) { storage.delete(key); },
      async scan() { return { entries: [] }; },
    },
    event: {
      async *subscribe({ signal }) {
        while (!signal.aborted) {
          const event = events.shift();
          if (event) yield event;
          else await new Promise<void>((resolve) => { push = resolve; signal.addEventListener("abort", () => resolve(), { once: true }); });
        }
      },
    },
    tool: { async transform(register) { register({ add(tool) { tools.set(tool.name, tool.execute); } }); } },
  };
  t.after(await plugin.setup(host));
  await tools.get("watch_add")!({ source: "test://turn" }, { sessionID });
  const binding = () => daemon.store.get<{ id: string; status: string; busy: number }>(
    "SELECT id, status, busy FROM bindings WHERE native_session_id = ? AND status <> 'ended'", sessionID)!;
  const settle = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  daemon.app.lifecycle(binding().id, "done", "completion");
  assert.equal(binding().status, "done");

  hooks.get("prompt")!({ sessionID: "ses_other" });
  hooks.get("prompt")!({ sessionID });
  await settle(() => binding().status !== "done");
  assert.equal(binding().status, "connected");
  assert.equal(binding().busy, 1);

  events.push({ type: "session.execution.succeeded", data: { sessionID } });
  push();
  await settle(() => binding().busy === 0);
  assert.equal(binding().busy, 0);
});
