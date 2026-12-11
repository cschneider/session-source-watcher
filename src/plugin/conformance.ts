// SPDX-License-Identifier: Apache-2.0
import { spawn, type ChildProcess } from "node:child_process";
import { stdioTransport, type InProcessPlugin } from "./inProcess.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint } from "../core/diff.js";
import { validateSnapshot } from "../core/evidenceKinds.js";
import { validateJson } from "../core/jsonSchema.js";
import { RELEASE } from "../core/version.js";
import { DAEMON_CAPABILITIES, LIMITS, MAX_LINE_BYTES, pluginEnv, resolveCommand } from "./host.js";
import { loadManifest, type LoadedManifest } from "./manifest.js";
import { boundItemContext, check, method, PLUGIN_ERR, PLUGIN_PROTOCOL, type ManifestSource, type PluginCapabilities, type PluginReadResult } from "./protocol.js";

export interface CheckResult {
  name: string;
  status: "pass" | "fail" | "skip";
  detail?: string;
}

export interface ConformanceOptions {
  /** Source URLs to canonicalize and read; reads are skipped without one. */
  urls?: string[];
  /** SSW_PLUGIN_STATE_DIR for the plugin; a temporary directory by default. */
  stateDir?: string;
  timeoutMs?: number;
  /** Check a plugin built into the daemon instead of the plugin in `dir`. */
  inProcess?: InProcessPlugin;
}

type Reply = { result?: unknown; error?: { code: number; message: string; data?: unknown } };

/** A bare protocol client: it reports what the plugin does, without the daemon's recovery. */
class RawPlugin {
  private buffer = "";
  private next = 1;
  private readonly pending = new Map<string, (reply: Reply) => void>();
  readonly violations: string[] = [];
  readonly notifications: Array<{ method: string; params: unknown }> = [];
  readonly exited: Promise<number | null>;
  private constructor(readonly child: ChildProcess) {
    this.exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      this.buffer += chunk;
      let index: number;
      while ((index = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (line.trim()) this.receive(line);
      }
      if (Buffer.byteLength(this.buffer) > MAX_LINE_BYTES) this.violations.push("a stdout line exceeds 1 MiB");
    });
    child.stderr!.resume();
    child.stdin!.on("error", () => {});
  }

  /** A plugin built into the daemon, over an in-memory stdio transport. */
  static inProcess(plugin: InProcessPlugin): RawPlugin {
    return new RawPlugin(stdioTransport(plugin) as unknown as ChildProcess);
  }

  static start(dir: string, loaded: LoadedManifest, stateDir: string): RawPlugin {
    const { program, args } = resolveCommand(dir, loaded.manifest.command);
    return new RawPlugin(spawn(program, args, { cwd: dir, env: pluginEnv(stateDir, "daemon"), stdio: ["pipe", "pipe", "pipe"] }));
  }

  private receive(line: string): void {
    let message: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: Reply["error"] };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      this.violations.push(`stdout carries a line that is not JSON: ${line.slice(0, 80)}`);
      return;
    }
    if (typeof message.method === "string") {
      if (message.id !== undefined) this.violations.push(`the plugin sent a request (${message.method}); plugins may only send notifications`);
      const definition = method(message.method);
      if (!definition || definition.direction !== "plugin-to-daemon") this.violations.push(`unknown notification ${message.method}`);
      else {
        const valid = check(definition.params, message.params ?? {}, `${message.method}.params`);
        if (!valid.ok) this.violations.push(valid.error);
      }
      this.notifications.push({ method: message.method, params: message.params });
      return;
    }
    const resolve = typeof message.id === "string" ? this.pending.get(message.id) : undefined;
    if (!resolve) {
      this.violations.push(`a reply for an unknown request id ${String(message.id)}`);
      return;
    }
    this.pending.delete(message.id as string);
    resolve({ ...(message.error ? { error: message.error } : { result: message.result }) });
  }

  /** Send a request; a read's `requestId` is its JSON-RPC id, which `cancel` names. */
  send(method: string, params: Record<string, unknown>): string {
    const id = `c-${this.next++}`;
    if (method === "read" || method === "authorize") params = { ...params, requestId: id };
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return id;
  }

  notify(method: string, params: unknown): void {
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  wait(id: string, ms: number): Promise<Reply | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(undefined);
      }, ms);
      this.pending.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
    });
  }

  request(method: string, params: Record<string, unknown>, ms: number): Promise<Reply | undefined> {
    const id = this.send(method, params);
    return this.wait(id, ms);
  }

  async exitsWithin(ms: number): Promise<boolean> {
    return Promise.race([this.exited.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);
  }

  kill(): void {
    try {
      this.child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

function sourceFor(loaded: LoadedManifest, url: string): ManifestSource | undefined {
  return loaded.manifest.sources.find((source) => source.urlPatterns.some((pattern) => new RegExp(pattern, "u").test(url)));
}

/** Schema and behavioral rules of one read result; returns the first violation. */
export function readViolation(loaded: LoadedManifest, source: ManifestSource, dueUnits: readonly string[], reply: unknown,
  checkpoints: Record<string, { cursor?: string }>): string | undefined {
  const definition = method("read")!;
  const parsed = check(definition.result!, reply, "read.result");
  if (!parsed.ok) return parsed.error;
  const result = parsed.value as PluginReadResult;
  for (const [unit, outcome] of Object.entries(result.units)) {
    if (!dueUnits.includes(unit)) return `units.${unit}: not a due unit`;
    if ("items" in outcome) {
      const keys = new Set<string>();
      for (const item of outcome.items) {
        if (!source.categories.includes(item.category)) return `units.${unit}.items.${item.key}: category ${item.category} is not declared`;
        if (keys.has(item.key)) return `units.${unit}.items: duplicate key ${item.key}`;
        keys.add(item.key);
        if (Buffer.byteLength(JSON.stringify(item.projection)) > LIMITS.maxProjectionBytes) return `units.${unit}.items.${item.key}: projection too large`;
      }
    }
    const previous = checkpoints[unit]?.cursor;
    if (outcome.outcome === "partial" && previous !== undefined && outcome.cursor !== undefined && outcome.cursor !== previous) {
      return `units.${unit}: a partial result must not advance an existing cursor`;
    }
  }
  if (result.terminal !== undefined && !source.defaults.until.includes(result.terminal)) return `terminal: ${result.terminal} is not in defaults.until`;
  if (result.evidence !== undefined) {
    const valid = validateSnapshot(result.evidence);
    if (!valid.ok) return valid.error;
    if (!source.evidence || valid.snapshot.kind !== source.evidence.kind || valid.snapshot.kindVersion !== source.evidence.kindVersion) {
      return `evidence: ${valid.snapshot.kind} v${valid.snapshot.kindVersion} is not declared for ${source.type}`;
    }
    const extension = valid.snapshot.extension;
    if (extension) {
      const declared = source.evidence.extension;
      if (!declared || declared.type !== extension.type || declared.version !== extension.version) return `evidence.extension: ${extension.type} is not declared`;
      const schema = loaded.extensionSchemas.get(source.type);
      const failure = schema ? validateJson(schema, extension) : undefined;
      if (failure) return `evidence.extension${failure}`;
    }
  }
  return undefined;
}

/** Validate a plugin directory's manifest and run the protocol conformance suite against it. */
export async function runConformance(dir: string, options: ConformanceOptions = {}): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const record = (name: string, status: CheckResult["status"], detail?: string) => results.push({ name, status, ...(detail ? { detail } : {}) });
  const timeout = options.timeoutMs ?? 30_000;
  let loaded: LoadedManifest;
  try {
    loaded = options.inProcess ? { manifest: options.inProcess.manifest, extensionSchemas: new Map() } as LoadedManifest : loadManifest(dir);
    record("manifest", "pass");
  } catch (error) {
    record("manifest", "fail", error instanceof Error ? error.message : String(error));
    return results;
  }
  const temporary = options.stateDir ? undefined : mkdtempSync(join(tmpdir(), "ssw-plugin-check-"));
  const stateDir = options.stateDir ?? temporary!;
  const started: RawPlugin[] = [];
  const start = () => {
    const plugin = options.inProcess ? RawPlugin.inProcess(options.inProcess) : RawPlugin.start(dir, loaded, stateDir);
    started.push(plugin);
    return plugin;
  };
  const initialize = async (plugin: RawPlugin) => plugin.request("initialize",
    { protocol: PLUGIN_PROTOCOL, daemonVersion: RELEASE, limits: LIMITS, capabilities: DAEMON_CAPABILITIES }, 10_000);
  try {
    const plugin = start();
    const init = await initialize(plugin);
    const initResult = init?.result as { name?: string; version?: string; sources?: string[] } | undefined;
    const initCheck = init?.result !== undefined ? check(method("initialize")!.result!, init.result, "initialize.result") : undefined;
    if (!init) record("initialize", "fail", "no reply within 10 s");
    else if (init.error) record("initialize", "fail", `error ${init.error.code}: ${init.error.message}`);
    else if (!initCheck?.ok) record("initialize", "fail", initCheck?.error);
    else if (initResult?.name !== loaded.manifest.name || initResult.version !== loaded.manifest.version ||
      JSON.stringify([...initResult.sources!].sort()) !== JSON.stringify(loaded.manifest.sources.map((source) => source.type).sort())) {
      record("initialize", "fail", "name, version and sources must match plugin.json");
    } else record("initialize", "pass");
    if (results.at(-1)?.status === "fail") return results;

    const capabilities: PluginCapabilities = (init!.result as { capabilities?: PluginCapabilities }).capabilities ?? {};
    const declared = Object.entries(capabilities).filter(([, on]) => on).map(([name]) => name);
    record("capabilities", "pass", declared.length ? declared.join(", ") : "none (optional features)");
    const types = new Set(loaded.manifest.sources.map((source) => source.type));

    const unknown = await plugin.request("ssw.conformance.unknown", {}, 5_000);
    record("unknown methods", unknown?.error?.code === PLUGIN_ERR.method ? "pass" : "fail",
      unknown?.error?.code === PLUGIN_ERR.method ? undefined : `expected error ${PLUGIN_ERR.method}, got ${JSON.stringify(unknown ?? "no reply")}`);

    for (const source of loaded.manifest.sources) {
      const rejected = await plugin.request("canonicalize", { type: source.type, url: "unsupported-scheme://conformance.invalid/x", deadline: Date.now() + timeout }, timeout);
      record(`${source.type}: rejects unsupported URLs`, rejected?.error?.code === PLUGIN_ERR.params ? "pass" : "fail",
        rejected?.error?.code === PLUGIN_ERR.params ? undefined : `expected error ${PLUGIN_ERR.params}, got ${JSON.stringify(rejected ?? "no reply")}`);
    }

    let described: Array<{ account: string; signIn?: { authorize: boolean } }> = [];
    if (capabilities.accountsDescribe) {
      const reply = await plugin.request("accounts.describe", { deadline: Date.now() + timeout }, timeout);
      const parsed = reply?.result !== undefined ? check(method("accounts.describe")!.result!, reply.result, "accounts.describe.result") : undefined;
      if (parsed?.ok) described = (parsed.value as { accounts: typeof described }).accounts;
      record("accounts.describe", parsed?.ok ? "pass" : "fail",
        parsed ? (parsed.ok ? `${described.length} account(s)` : parsed.error) : reply?.error ? `error ${reply.error.code}: ${reply.error.message}` : "no reply");
    }
    if (capabilities.authorize) {
      // Never starts a real sign-in: an account the plugin does not know must be refused.
      const reply = await plugin.request("authorize", { requestId: "set-by-send", account: "ssw-conformance-unknown", deadline: Date.now() + 10_000 }, 10_000);
      record("authorize: refuses an unknown account", reply?.error?.code === PLUGIN_ERR.params ? "pass" : "fail",
        reply?.error?.code === PLUGIN_ERR.params ? undefined : `expected error ${PLUGIN_ERR.params}, got ${JSON.stringify(reply ?? "no reply")}`);
    }
    if (capabilities.hints) {
      for (const source of loaded.manifest.sources) {
        const now = Date.now();
        const reply = await plugin.request("hints", { type: source.type, groups: [], now, deadline: now + 15_000 }, 15_000);
        const parsed = reply?.result !== undefined ? check(method("hints")!.result!, reply.result, "hints.result") : undefined;
        const empty = parsed?.ok && (parsed.value as { due: string[] }).due.length === 0;
        record(`${source.type}: hints without groups`, empty ? "pass" : "fail",
          empty ? undefined : parsed && !parsed.ok ? parsed.error : reply?.error ? `error ${reply.error.code}: ${reply.error.message}` : parsed ? "due must only name requested groups" : "no reply");
      }
    }

    if (!options.urls?.length) record("reads", "skip", "pass --url <source URL> to canonicalize and read a test resource");
    for (const url of options.urls ?? []) {
      const source = sourceFor(loaded, url);
      if (!source) {
        record(`${url}: URL patterns`, "fail", "no source type's urlPatterns match this URL");
        continue;
      }
      const label = `${source.type} ${url}`;
      const canonical = await plugin.request("canonicalize", { type: source.type, url, deadline: Date.now() + timeout }, timeout);
      const parsed = canonical?.result !== undefined ? check(method("canonicalize")!.result!, canonical.result, "canonicalize.result") : undefined;
      if (!parsed?.ok) {
        record(`${label}: canonicalize`, "fail", parsed ? parsed.error : canonical?.error ? `error ${canonical.error.code}: ${canonical.error.message}` : "no reply");
        continue;
      }
      const { key, locator, url: canonicalUrl } = parsed.value as { key: string; locator: unknown; url: string };
      const again = await plugin.request("canonicalize", { type: source.type, url: canonicalUrl, deadline: Date.now() + timeout }, timeout);
      const stable = (again?.result as { key?: string } | undefined)?.key === key;
      record(`${label}: canonicalize`, stable ? "pass" : "fail", stable ? `key ${key}` : "canonicalizing the canonical URL must return the same key");
      const account = await plugin.request("resolveAccount", { type: source.type, locator }, timeout);
      if (account?.error?.code === PLUGIN_ERR.signIn) {
        record(`${label}: resolveAccount`, "skip", "sign-in required; sign in with ssw plugin run, or pass --state-dir with credentials");
        continue;
      }
      const resolved = account?.result !== undefined ? check(method("resolveAccount")!.result!, account.result, "resolveAccount.result") : undefined;
      if (!resolved?.ok) {
        record(`${label}: resolveAccount`, "fail", resolved ? resolved.error : account?.error ? `error ${account.error.code}: ${account.error.message}` : "no reply");
        continue;
      }
      record(`${label}: resolveAccount`, "pass");
      const { account: name } = resolved.value as { account: string };
      if (capabilities.accountsDescribe) {
        const listed = described.some((entry) => entry.account === name);
        record(`${label}: account is described`, listed ? "pass" : "fail", listed ? undefined : `accounts.describe does not list ${name}`);
      }
      if (capabilities.hints) {
        const now = Date.now();
        const reply = await plugin.request("hints", { type: source.type, groups: [{ key, locator, account: name, lastReadAt: 0 }], now, deadline: now + 15_000 }, 15_000);
        const parsed = reply?.result !== undefined ? check(method("hints")!.result!, reply.result, "hints.result") : undefined;
        const due = parsed?.ok ? (parsed.value as { due: string[] }).due : undefined;
        const ok = !!due && due.every((entry) => entry === key);
        record(`${label}: hints`, ok ? "pass" : "fail",
          ok ? undefined : parsed && !parsed.ok ? parsed.error : reply?.error ? `error ${reply.error.code}: ${reply.error.message}` : due ? "due names a key that was not asked about" : "no reply");
      }
      const dueUnits = source.units.map((unit) => unit.name);
      const read = async (extra: Record<string, unknown>) => {
        const now = Date.now();
        return plugin.request("read", {
          requestId: "set-by-send", type: source.type, key, locator, account: name, dueUnits,
          categories: source.categories, items: [], checkpoints: {}, cache: {}, final: false, structured: !!source.evidence, snapshotRequired: !!source.evidence,
          startedAt: now, cadenceS: source.defaults.cadenceS, now, deadline: now + (source.readDeadlineS ?? 30) * 1000, ...extra,
        }, (source.readDeadlineS ?? 30) * 1000 + 5_000);
      };
      const first = await read({});
      if (!first || first.error) {
        record(`${label}: first read`, "fail", first?.error ? `error ${first.error.code}: ${first.error.message}` : "no reply before the deadline");
        continue;
      }
      const firstProblem = readViolation(loaded, source, dueUnits, first.result, {});
      record(`${label}: first read`, firstProblem ? "fail" : "pass", firstProblem);
      if (firstProblem) continue;
      const result = first.result as PluginReadResult;
      if (source.evidence) {
        const outcomes = Object.values(result.units).map((unit) => unit.outcome);
        record(`${label}: structured evidence`, result.evidence || outcomes.every((outcome) => outcome === "unchanged") ? "pass" : "fail",
          result.evidence ? undefined : "a structured read that covers the source must return evidence");
      }
      const urgent = Object.values(result.units).flatMap((outcome) => "items" in outcome ? outcome.items : []).filter((item) => item.urgency);
      if (urgent.length) record(`${label}: per-item urgency`, "pass", `${urgent.length} item(s) set urgency (capability itemUrgency)`);
      const items = Object.entries(result.units).flatMap(([unit, outcome]) => "items" in outcome
        ? outcome.items.map((item) => ({ key: item.key, unit, fingerprint: fingerprint(item.projection), ...(item.version ? { version: item.version } : {}) })) : []);
      const checkpoints = Object.fromEntries(Object.entries(result.units).map(([unit, outcome]) => [unit, {
        coverage: outcome.outcome === "partial" ? "partial" : outcome.outcome === "failed" ? "failed" : "complete",
        ...("cursor" in outcome && outcome.cursor ? { cursor: outcome.cursor } : {}),
        ...(outcome.outcome === "full" ? { lastFullAt: Date.now() } : {}),
      }]));
      // A plugin with itemContext also gets every item of the first read with its projection and summary.
      const context = capabilities.itemContext ? boundItemContext(Object.entries(result.units).flatMap(([unit, outcome]) => "items" in outcome
        ? outcome.items.map((item) => ({ key: item.key, unit, projection: item.projection, summary: item.summary ?? {} })) : [])) : {};
      const second = await read({ items, ...context, checkpoints, cache: result.cache, snapshotRequired: false });
      const secondProblem = !second || second.error
        ? (second?.error ? `error ${second.error.code}: ${second.error.message}` : "no reply before the deadline")
        : readViolation(loaded, source, dueUnits, second.result, checkpoints as Record<string, { cursor?: string }>);
      record(`${label}: follow-up read with cache, checkpoints and known items`, secondProblem ? "fail" : "pass", secondProblem);
      if (source.evidence && !secondProblem) {
        // A structured watch joining an already-read source needs a snapshot despite the cache.
        const joined = await read({ items, checkpoints, cache: (second!.result as PluginReadResult).cache, structured: true, snapshotRequired: true });
        const evidence = joined && !joined.error ? (joined.result as PluginReadResult).evidence : undefined;
        record(`${label}: snapshot when required`, evidence ? "pass" : "fail", evidence ? undefined : "a read with snapshotRequired must return evidence, even when a cache shortcut applies");
      }

      const cancelId = plugin.send("read", {
        requestId: "set-by-send", type: source.type, key, locator, account: name, dueUnits, categories: source.categories,
        items: [], checkpoints: {}, cache: {}, final: false, structured: false, snapshotRequired: false, startedAt: Date.now(), cadenceS: source.defaults.cadenceS,
        now: Date.now(), deadline: Date.now() + 60_000,
      });
      plugin.notify("cancel", { requestId: cancelId });
      const cancelled = await plugin.wait(cancelId, 5_000);
      const cancelOk = !!cancelled && (cancelled.error ? cancelled.error.code === PLUGIN_ERR.cancelled : !readViolation(loaded, source, dueUnits, cancelled.result, {}));
      record(`${label}: answers a cancelled read promptly`, cancelOk ? "pass" : "fail",
        cancelOk ? undefined : cancelled ? `expected a result or error ${PLUGIN_ERR.cancelled}` : "no answer within 5 s");

      const concurrent = await Promise.all(Array.from({ length: loaded.manifest.concurrency }, () => read({})));
      const concurrencyOk = concurrent.every((reply) => reply && !reply.error);
      record(`${label}: concurrent reads up to concurrency ${loaded.manifest.concurrency}`, concurrencyOk ? "pass" : "fail", concurrencyOk ? undefined : "a concurrent read failed or timed out");
    }

    const shutdown = await plugin.request("shutdown", {}, 5_000);
    const exited = await plugin.exitsWithin(3_000);
    record("shutdown", shutdown && !shutdown.error && exited ? "pass" : "fail",
      shutdown && !shutdown.error ? (exited ? undefined : "did not exit within 3 s after shutdown") : "shutdown was not answered");
    for (const notification of plugin.notifications) {
      if (notification.method === "sources.changed") {
        const changed = notification.params as { type?: string };
        if (!capabilities.changeNotifications) plugin.violations.push("sources.changed sent without declaring the changeNotifications capability");
        else if (!types.has(String(changed.type))) plugin.violations.push(`sources.changed names ${String(changed.type)}, which plugin.json does not declare`);
      }
      if (notification.method === "authorize.progress" && !capabilities.authorize) plugin.violations.push("authorize.progress sent without declaring the authorize capability");
    }
    record("stdout and notifications", plugin.violations.length ? "fail" : "pass", plugin.violations[0]);

    const fresh = start();
    await initialize(fresh);
    fresh.child.stdin!.end();
    record("exits when stdin closes", await fresh.exitsWithin(3_000) ? "pass" : "fail", undefined);
  } finally {
    for (const plugin of started) plugin.kill();
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
  return results;
}
