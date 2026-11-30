// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { it } from "node:test";
import { z } from "zod";
import { ReadBridge, type ReadProfile } from "../src/adapters/copilot/read-bridge.js";

const grant = { account: "account-a", scope: "scope-a", epoch: 1 };
const answer = { account: grant.account, scope: grant.scope, value: "evidence" };
const profile: ReadProfile = {
  name: "fixture.read",
  version: 3,
  serverName: "approved",
  toolName: "read",
  inputSchema: { type: "object" },
  args: z.object({ key: z.literal("demo") }).strict(),
  decode: (response) => z.object({
    account: z.string(), scope: z.string(), value: z.string(), next: z.string().optional(), truncated: z.boolean().optional(),
  }).transform(({ account, scope, value, next, truncated }) => ({
    account, scope, value, ...(next ? { next } : {}), ...(truncated ? { truncated } : {}),
  })).parse(response),
  cursorArg: "cursor",
  maxPages: 2,
  maxBytes: 512,
  timeoutMs: 2000,
};
const request = () => ({ ...grant, schemaVersion: 1, name: profile.name, version: 3, args: { key: "demo" }, deadline: Date.now() + 2000 });
const listTools = async () => ({ tools: [{ name: "read", inputSchema: { type: "object" } }] });

it("allows only exact logical reads and refuses changed scope, schema and incomplete paging", async () => {
  let response: unknown = { ...answer, next: "cursor-2" };
  let schema = { type: "object" };
  const reads: unknown[] = [];
  const bridge = new ReadBridge({
    listTools: async () => ({ tools: [{ name: "read", inputSchema: schema }] }),
    callTool: async (params) => {
      reads.push(params);
      return params.arguments["cursor"] ? answer : response;
    },
  }, [profile]);
  bridge.register(grant);
  assert.deepEqual(await bridge.read(request()), { status: "complete", pages: ["evidence", "evidence"] });
  assert.deepEqual(reads, [
    { serverName: "approved", toolName: "read", arguments: { key: "demo" } },
    { serverName: "approved", toolName: "read", arguments: { key: "demo", cursor: "cursor-2" } },
  ]);
  assert.deepEqual(await bridge.read({ ...request(), args: { key: "demo", endpoint: "anything" } }), { status: "gap", reason: "invalid-arguments" });
  assert.deepEqual(await bridge.read({ ...request(), version: 4 }), { status: "gap", reason: "mismatch" });
  response = { ...answer, scope: "other" };
  assert.deepEqual(await bridge.read(request()), { status: "gap", reason: "mismatch" });
  response = { ...answer, truncated: true };
  assert.deepEqual(await bridge.read(request()), { status: "gap", reason: "truncated" });
  response = { ...answer, value: "a".repeat(513) };
  assert.deepEqual(await bridge.read(request()), { status: "gap", reason: "truncated" });
  response = {};
  assert.deepEqual(await bridge.read(request()), { status: "gap", reason: "failed" });
  schema = { type: "string" };
  assert.deepEqual(await bridge.read(request()), { status: "gap", reason: "mismatch" });
});

it("holds an unsettled slot after timeout and fences stale responses across reconnect", async () => {
  let release!: (result: unknown) => void;
  const nativeCall = new Promise((resolve) => { release = resolve; });
  const bridge = new ReadBridge({ listTools, callTool: async () => nativeCall }, [profile]);
  bridge.register(grant);
  assert.deepEqual(await bridge.read({ ...request(), deadline: Date.now() + 20 }), { status: "gap", reason: "timeout" });
  bridge.disconnect();
  assert.deepEqual(await bridge.read(request()), { status: "gap", reason: "unavailable" });
  bridge.register({ ...grant, epoch: 2 });
  assert.deepEqual(await bridge.read(request()), { status: "gap", reason: "stale" });
  assert.deepEqual(await bridge.read({ ...request(), epoch: 2 }), { status: "gap", reason: "busy" });
  release(answer);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await bridge.read({ ...request(), epoch: 2 }), { status: "complete", pages: ["evidence"] });

  const pending = bridge.read({ ...request(), epoch: 2 });
  bridge.disconnect();
  assert.deepEqual(await pending, { status: "gap", reason: "stale" });
});
