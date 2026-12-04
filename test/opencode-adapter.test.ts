// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import plugin from "../src/adapters/opencode/plugin.js";
import type { OpenCodeHost } from "../src/adapters/opencode/host.js";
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
});
