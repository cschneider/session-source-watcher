// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { connectDaemon } from "../../dist/protocol/client.js";

const source = process.argv[2];
if (!source || !process.env.SSW_STATE_DIR || !process.stdin.isTTY) {
  throw new Error("Run interactively with a pull request URL and a dedicated SSW_STATE_DIR.");
}

const { connection } = await connectDaemon({
  role: "adapter",
  client: "ipc-example",
  daemonCommand: [process.execPath, fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url)), "daemon"],
});
const input = createInterface({ input: process.stdin, output: process.stdout });
const admitted = new Set();
connection.onClose(() => input.close());
input.on("SIGINT", () => connection.close());

connection.onRequest = async (method, { packet, text }) => {
  if (method === "packet.reconcile") {
    return { status: admitted.has(packet) ? "admitted" : "unknown" };
  }
  if (method !== "packet.deliver") throw new Error(`Unexpected daemon request: ${method}`);
  if (admitted.has(packet)) return { status: "admitted" };
  const events = Array.from(text.matchAll(/^\d+\. \[([0-9A-HJKMNP-TV-Z]{26})\] /gm), (match) => match[1]);
  if (!events.length) return { status: "not-admitted", reason: "No event IDs in the packet" };
  admitted.add(packet);
  console.log(text);
  void (async () => {
    while ((await input.question("Type ack to assess these events: ")).trim() !== "ack") continue;
    console.log(await connection.request("watch.ack", { packet, events, outcome: "handled" }));
    admitted.delete(packet);
  })().catch((error) => {
    if (!connection.isClosed) {
      console.error(error.message);
      process.exitCode = 1;
      connection.close();
    }
  });
  return { status: "admitted" };
};

try {
  await connection.request("session.bind", {
    harness: "example",
    hostId: "example-local",
    nativeSessionId: randomUUID(),
    tier: "message",
  });
  const watch = await connection.request("watch.add", {
    source,
    baseline: "current",
    reason: "IPC example",
    policy: { expiresAt: Date.now() + 3_600_000 },
  });
  console.log(`Watching ${watch.id}. Wait for the baseline before making a change.`);
} catch (error) {
  connection.close();
  throw error;
}
