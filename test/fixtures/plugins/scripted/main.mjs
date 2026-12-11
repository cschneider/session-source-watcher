// SPDX-License-Identifier: Apache-2.0
// Test fixture: a plugin whose behavior is scripted by behavior.json in its state directory.
// behavior: { initialize: "ok" | "mismatch", read: "ok" | "hang" | "crash" | "late" | "scan", lateMs, version }
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const dir = process.env.SSW_PLUGIN_STATE_DIR;
const json = (name, fallback) => {
  try { return JSON.parse(readFileSync(join(dir, name), "utf8")); } catch { return fallback; }
};
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
appendFileSync(join(dir, "starts.log"), `${process.pid}\n`);
const version = json("behavior.json", {}).version ?? "1.0.0";
let initialized = false;

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  const behavior = json("behavior.json", {});
  if (message.method === "cancel") {
    appendFileSync(join(dir, "cancels.log"), `${message.params.requestId}\n`);
    return;
  }
  if (message.id === undefined) return;
  const reply = (result) => send({ id: message.id, result });
  if (message.method !== "initialize" && !initialized) {
    return send({ id: message.id, error: { code: -32000, message: "Request arrived before initialize completed" } });
  }
  switch (message.method) {
    case "initialize": {
      if (behavior.initialize === "exit") process.exit(1);
      const finish = () => {
        initialized = true;
        reply({ name: behavior.initialize === "mismatch" ? "other" : "scripted", version, sources: ["scripted-item"],
          ...(behavior.capabilities ? { capabilities: behavior.capabilities } : {}) });
      };
      return behavior.initialize === "slow" ? setTimeout(finish, 100) : finish();
    }
    case "canonicalize": {
      const id = /^scripted:\/\/items\/([a-z0-9]+)$/.exec(message.params.url)?.[1];
      if (!id) return send({ id: message.id, error: { code: -32602, message: "Unsupported URL" } });
      return reply({ key: `scripted-item:${id}`, locator: { id }, url: message.params.url });
    }
    case "resolveAccount":
      return reply({ account: "fixture", budgetKey: "fixture" });
    case "shutdown":
      reply({});
      return setImmediate(() => process.exit(0));
    case "read": {
      if (behavior.read === "hang") return;
      if (behavior.read === "crash") process.exit(3);
      writeFileSync(join(dir, "context.json"), JSON.stringify({ itemContext: message.params.itemContext ?? null, complete: message.params.itemContextComplete ?? null }));
      const entries = json("entries.json", []);
      const items = entries.map((entry) => ({ key: entry.id, category: "entries", ...(entry.version ? { version: entry.version } : {}),
        ...(entry.urgency ? { urgency: entry.urgency } : {}),
        projection: entry.projection ?? { text: entry.text }, summary: { what: "entry", quote: entry.text } }));
      const evidence = { kind: "thread", kindVersion: 1, observedAt: message.params.now,
        replyCount: { coverage: "complete", value: entries.length }, latestReply: { coverage: "complete", value: null },
        rootAuthor: { coverage: "complete", value: null }, latestEdit: { coverage: "complete", value: null } };
      if (behavior.read === "invalid-evidence") evidence.replyCount.value = "unknown";
      if (behavior.read === "invalid-envelope") return process.stdout.write("null\n");
      let unit = { outcome: "full", items };
      if (behavior.read === "scan") {
        const chunk = Number(message.params.cache.chunk ?? 0);
        const generation = message.params.cache.generation ?? `g${Date.now()}`;
        const part = items.slice(chunk * 2, chunk * 2 + 2);
        const done = chunk * 2 + 2 >= items.length;
        unit = { outcome: "partial", items: part, scan: { generation, ...(done ? { complete: true } : {}) } };
        const result = { units: { entries: unit }, cache: done ? {} : { chunk: String(chunk + 1), generation } };
        return reply(result);
      }
      const result = { units: { entries: unit }, cache: {}, calls: 1, ...(message.params.structured ? { evidence } : {}) };
      if (behavior.read === "late") return setTimeout(() => reply(result), behavior.lateMs ?? 1500);
      return reply(result);
    }
    default:
      return send({ id: message.id, error: { code: -32601, message: "Method not found" } });
  }
}).on("close", () => process.exit(0));
