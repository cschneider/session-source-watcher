// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { browse, manifest, name, numericId, profiles, type, units, version } from "./config.mjs";
import { browseUrl, collect, context, Jira, JiraError, publicError, sourceKey } from "./jira.mjs";

const instances = profiles(JSON.parse(readFileSync(new URL("./instances.json", import.meta.url), "utf8")));
const definition = manifest(instances);
const jira = new Jira();
const codes = { params: -32602, method: -32601, auth: -32010, "not-found": -32011, "rate-limit": -32012 };

function fromLocator(locator) {
  if (typeof locator?.id !== "string" || !numericId.test(locator.id)) throw new JiraError("params", "Invalid Jira locator.");
  const instance = instances.get(locator.baseUrl);
  if (!instance) throw new JiraError("server", "This Jira instance is no longer configured in the plugin.");
  return instance;
}

async function interactive([command, baseUrl, ...extra]) {
  if (command !== "verify" || extra.length) throw new Error("Usage: ssw plugin run jira-rest verify [base URL]");
  const selected = baseUrl ? [instances.get(baseUrl.replace(/\/$/, ""))] : [...instances.values()];
  if (selected.includes(undefined)) throw new Error("This Jira base URL is not configured.");
  let failed = false;
  for (const instance of selected) {
    try {
      await jira.authenticate(instance, context(AbortSignal.timeout(20_000)));
      console.log(`${instance.baseUrl}: ${instance.auth.mode === "anonymous" ? "anonymous mode; no credential needed" : "Jira accepted the Keychain PAT"}`);
    } catch (error) {
      failed = true;
      console.error(`${instance.baseUrl}: ${error instanceof JiraError ? error.message : "Could not verify Jira authentication."}`);
    }
  }
  if (failed) process.exitCode = 1;
}

function protocol() {
  const pending = new Map();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let initialized = false;
  let stopping = false;
  const limits = { maxMessageBytes: 1024 * 1024, maxItems: 5000, maxProjectionBytes: 65536 };
  const send = (packet) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...packet })}\n`);

  async function handle(method, p, ctx) {
    if (method === "initialize") {
      if (initialized || p.protocol !== definition.protocol) throw new JiraError("params", "Unsupported Jira plugin protocol.");
      for (const key of Object.keys(limits)) {
        if (Number.isSafeInteger(p.limits?.[key]) && p.limits[key] > 0) limits[key] = Math.min(limits[key], p.limits[key]);
      }
      initialized = true;
      return { name, version, sources: [type], concurrency: definition.concurrency };
    }
    if (!["canonicalize", "resolveAccount", "read"].includes(method)) throw new JiraError("method", "Unknown Jira plugin method.");
    if (!initialized || p.type !== type) throw new JiraError("params", "Unsupported Jira source type.");
    switch (method) {
      case "canonicalize": {
        const target = browse(instances, p.url);
        if (!target) throw new JiraError("params", "Not a configured Jira issue URL.");
        const { instance, key } = target;
        const { token } = await jira.authenticate(instance, ctx);
        const issue = await jira.issue(instance, key, token, ctx);
        return { key: sourceKey(instance.baseUrl, issue.id), locator: { baseUrl: instance.baseUrl, id: issue.id }, url: browseUrl(instance, issue.key) };
      }
      case "resolveAccount": {
        const { account, budgetKey } = await jira.authenticate(fromLocator(p.locator), ctx);
        return { account, budgetKey };
      }
      case "read": {
        if (!Array.isArray(p.dueUnits) || p.dueUnits.some((unit) => !units.includes(unit))) throw new JiraError("params", "Invalid Jira read units.");
        try {
          const instance = fromLocator(p.locator);
          if (p.key !== sourceKey(instance.baseUrl, p.locator.id)) throw new JiraError("params", "Mismatched Jira source key.");
          return { ...await collect(jira, instance, p, ctx, limits), calls: ctx.calls };
        } catch (error) {
          if (!(error instanceof JiraError) || error.kind === "params") throw error;
          const partial = error.kind === "partial";
          return {
            units: Object.fromEntries(p.dueUnits.map((unit) => [unit, partial
              ? { outcome: "partial", items: [] } : { outcome: "failed", error: error.message }])),
            cache: p.cache, calls: ctx.calls, ...(!partial ? { error: publicError(error) } : {}),
          };
        }
      }
    }
  }

  function stop() {
    stopping = true;
    for (const controller of pending.values()) controller.abort();
    lines.close();
    process.stdin.pause();
    process.stdout.write("", () => process.exit(0));
  }

  lines.on("close", () => { if (!stopping) stop(); });
  lines.on("line", (line) => {
    if (stopping || Buffer.byteLength(line) > limits.maxMessageBytes) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message?.jsonrpc !== "2.0" || typeof message.method !== "string") return;
    const { method, id, params: p = {} } = message;
    if (id === undefined) {
      if (method === "cancel") pending.get(p.requestId)?.abort();
      if (method === "accounts.reload") jira.clearIdentityCache();
      return;
    }
    if (typeof id !== "string") return;
    if (method === "shutdown") {
      send({ id, result: {} });
      stop();
      return;
    }
    if (pending.has(id) || pending.size >= definition.concurrency) {
      send({ id, error: { code: -32000, message: "Jira plugin concurrency limit reached." } });
      return;
    }
    const controller = new AbortController();
    pending.set(id, controller);
    const timeout = Number.isSafeInteger(p.deadline) ? Math.min(60_000, Math.max(1, p.deadline - Date.now())) : 25_000;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
    const allowance = Number.isSafeInteger(p.callAllowance) ? p.callAllowance : definition.budget.callsPerRead;
    void handle(method, p, context(signal, allowance)).then((result) => {
      if (stopping) return;
      if (signal.aborted) send({ id, error: { code: -32800, message: "Jira request cancelled." } });
      else if (Buffer.byteLength(JSON.stringify(result)) + 128 > limits.maxMessageBytes) {
        send({ id, error: { code: -32000, message: "Jira plugin response exceeded its protocol budget." } });
      } else send({ id, result });
    }).catch((error) => {
      if (stopping) return;
      const failure = error instanceof JiraError ? error : new JiraError("server", "Unexpected Jira plugin failure.");
      send({ id, error: signal.aborted ? { code: -32800, message: "Jira request cancelled." } : {
        code: codes[failure.kind] ?? -32000, message: failure.message,
        ...(failure.retryAfterS ? { data: { retryAfterS: failure.retryAfterS } } : {}),
      } });
    }).finally(() => pending.delete(id));
  });
}

if (process.env.SSW_PLUGIN_MODE === "interactive") {
  try { await interactive(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
} else protocol();
