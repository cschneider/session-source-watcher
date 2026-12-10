// SPDX-License-Identifier: Apache-2.0
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";

const dir = process.env.SSW_PLUGIN_STATE_DIR;
const url = "fixture://records/one";
const key = "terminal-record:one";

async function read({ final, dueUnits, now }) {
  const script = join(dir, "read.json");
  const { terminal, coverage, gate, notify, status = "checking" } = existsSync(script) ? JSON.parse(readFileSync(script, "utf8")) : {};
  appendFileSync(join(dir, "reads.log"), `${JSON.stringify({ final, dueUnits, now, gate })}\n`);
  // Capture the input before blocking, so the test can enroll or remove watches while it is in flight.
  while (gate && !existsSync(join(dir, gate))) await setTimeout(5);
  const units = Object.fromEntries(dueUnits.map((unit) => [unit, { outcome: "full", items: [] }]));
  if (coverage === "omitted") delete units.details;
  if (coverage === "partial") units.details = { outcome: "partial", items: [] };
  if (coverage === "scan-start" || coverage === "scan-end") {
    units.details = { outcome: "partial", items: [], scan: { generation: "one", complete: coverage === "scan-end" } };
  }
  if (coverage === "failed") units.details = { outcome: "failed", error: "Details unavailable" };
  if (coverage === "error") throw new Error("Read unavailable");
  return {
    units, cache: {}, terminal,
    status: { state: status, label: status === "checking" ? "Checking record" : "Pending verification", turn: "none", tone: "active",
      icon: [{ shape: "circle", attrs: { cx: 8, cy: 8, r: status === "checking" ? 5 : 3 } }] },
    // Include a proposed transition even on a rejected sweep to test the daemon's gate.
    ...(notify ? { terminalEvent: { category: "state", summary: { what: "Verification", detail: "Record verified" } } } : {}),
  };
}

async function dispatch(method, params) {
  switch (method) {
    case "initialize": return { name: "terminal-contract", version: "1.0.0", sources: ["terminal-record"] };
    case "canonicalize": {
      if (params.url !== url) throw Object.assign(new Error("Unknown record"), { code: -32602 });
      return { key, url, locator: { id: "one" } };
    }
    case "resolveAccount": return { account: "fixture", budgetKey: "fixture" };
    case "read": return read(params);
    case "shutdown": return {};
    default: throw Object.assign(new Error("Unsupported method"), { code: -32601 });
  }
}

createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  let response;
  try {
    response = { result: await dispatch(method, params) };
  } catch (error) {
    response = { error: { code: error.code ?? -32000, message: error.message } };
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...response })}\n`, () => {
    if (method === "shutdown") process.exit(0);
  });
}).on("close", () => process.exit(0));
