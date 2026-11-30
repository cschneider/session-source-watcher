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
const received = new Set();
connection.onClose(() => input.close());
input.on("SIGINT", () => connection.close());

connection.onRequest = (method, { packet, text }) => {
  if (method === "packet.reconcile") {
    return { status: received.has(packet) ? "consumed" : "unknown" };
  }
  if (method !== "packet.deliver") throw new Error(`Unexpected daemon request: ${method}`);
  if (!received.has(packet)) {
    console.log(text);
    received.add(packet);
  }
  return { status: "consumed" };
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
