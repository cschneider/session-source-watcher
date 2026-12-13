// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { promisify } from "node:util";
import type { KindSnapshot } from "../src/core/evidenceKinds.js";
import type { ReadInput } from "../src/core/source.js";
import { silentLogger } from "../src/daemon/log.js";
import { RemoteError } from "../src/protocol/connection.js";
import type { PendingView, SourceEvidence, WatchView } from "../src/protocol/methods.js";
import { resolvePaths } from "../src/protocol/paths.js";
import { PluginSource, type AccountGap, type AccountStates } from "../src/plugin/adapter.js";
import { runConformance } from "../src/plugin/conformance.js";
import { HostError, PluginHost, type HostTimings } from "../src/plugin/host.js";
import { installPlugin, pluginStateDir, readInstalled, removePlugin, setEnabled, verifyFiles } from "../src/plugin/install.js";
import { loadManifest } from "../src/plugin/manifest.js";
import type { PluginStatus } from "../src/plugin/manager.js";
import { finishedSessionUrgency, ownChange } from "../src/daemon/collector.js";
import type { AuthorizeStep } from "../src/plugin/protocol.js";
import { FakeAdapter, flush, startHarness, user, type Harness } from "./helpers.js";

const root = process.cwd();
const scripted = join(root, "test/fixtures/plugins/scripted");
const sample = join(root, "examples/plugin-sample");
const builtIns = [{ type: "github.pull_request", hosts: ["https://github.com"] }];
const temporary: string[] = [];

function tempDir(prefix = "ssw-plugin-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(dir);
  return dir;
}

after(() => {
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

/** A copy of a plugin directory, with an optional manifest edit. */
function copyPlugin(source: string, edit?: (manifest: Record<string, any>) => void): string {
  const dir = join(tempDir(), "plugin");
  cpSync(source, dir, { recursive: true });
  if (edit) {
    const manifest = JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8"));
    edit(manifest);
    writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest));
  }
  return dir;
}

const alive = (pid: number | undefined) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(fn: () => T | Promise<T>, what: string, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await wait(20);
  }
}

function scriptedHost(timings: Partial<HostTimings>, behavior: Record<string, unknown> = {}) {
  const stateDir = tempDir();
  writeFileSync(join(stateDir, "behavior.json"), JSON.stringify(behavior));
  writeFileSync(join(stateDir, "entries.json"), JSON.stringify([{ id: "e1", text: "one" }]));
  const { manifest } = loadManifest(scripted);
  const disabled: string[] = [];
  const host = new PluginHost({
    name: manifest.name, dir: scripted, manifest, stateDir, logFile: join(stateDir, "plugin.log"), log: silentLogger,
    verify: () => [], disable: (reason) => disabled.push(reason), onNotification: () => {}, timings,
  });
  const behave = (next: Record<string, unknown>) => writeFileSync(join(stateDir, "behavior.json"), JSON.stringify(next));
  const starts = () => (existsSync(join(stateDir, "starts.log")) ? readFileSync(join(stateDir, "starts.log"), "utf8").trim().split("\n") : []);
  const cancels = () => (existsSync(join(stateDir, "cancels.log")) ? readFileSync(join(stateDir, "cancels.log"), "utf8").trim().split("\n") : []);
  return { host, disabled, behave, starts, cancels, stateDir };
}

function readParams(deadlineMs: number): Record<string, unknown> {
  const now = Date.now();
  return {
    type: "scripted-item", key: "scripted-item:a", locator: { id: "a" }, account: "fixture", dueUnits: ["entries"], categories: ["entries"],
    items: [], checkpoints: {}, cache: {}, final: false, structured: false, snapshotRequired: false, startedAt: now, cadenceS: 60, now, deadline: now + deadlineMs,
  };
}

describe("plugin process host", () => {
  it("waits for one initialization before dispatching concurrent startup requests", async () => {
    const { host, starts } = scriptedHost({}, { initialize: "slow" });
    try {
      await Promise.all([readParams(5000), readParams(5000)].map((params) =>
        host.request("read", params, Number(params.deadline))));
      assert.equal(starts().length, 1);
    } finally {
      await host.close();
    }
  });

  it("contains a non-object message to the plugin process", async () => {
    const { host } = scriptedHost({}, { read: "invalid-envelope" });
    try {
      const params = readParams(5000);
      await assert.rejects(host.request("read", params, Number(params.deadline)), /message must be an object/);
    } finally {
      await host.close();
    }
  });

  it("answers a timed-out read at its deadline, cancels it and restarts a plugin that never answers", async () => {
    const { host, behave, starts, cancels } = scriptedHost({ cancelGraceMs: 300 }, { read: "hang" });
    try {
      const params = readParams(200);
      await assert.rejects(host.request("read", params, params["deadline"] as number), (error: unknown) => error instanceof HostError && error.reason === "timeout");
      await until(() => cancels().length === 1, "cancel sent");
      const first = host.pid;
      await until(() => !alive(first), "unanswered cancellation kills the process");
      behave({ read: "ok" });
      const next = readParams(5000);
      const result = await host.request("read", next, next["deadline"] as number) as { units: Record<string, unknown> };
      assert.ok(result.units["entries"]);
      assert.equal(host.currentGeneration, 2, "each process start has a new generation");
      assert.equal(starts().length, 2);
    } finally {
      await host.close();
    }
  });

  it("keeps the slot of a fenced request until its late reply, and ignores the reply", async () => {
    const { host, behave } = scriptedHost({ cancelGraceMs: 5000 }, { read: "late", lateMs: 600 });
    try {
      const reads = [readParams(150), readParams(150)];
      const results = await Promise.allSettled(reads.map((params) => host.request("read", params, params["deadline"] as number)));
      assert.deepEqual(results.map((r) => r.status), ["rejected", "rejected"]);
      behave({ read: "ok" });
      const started = Date.now();
      const third = readParams(5000);
      await host.request("read", third, third["deadline"] as number);
      assert.ok(Date.now() - started >= 300, "the third read waited for a slot freed by a late reply");
      assert.equal(host.currentGeneration, 1, "late replies within the grace period need no restart");
    } finally {
      await host.close();
    }
  });

  it("keeps a slot free for canonicalize while slow reads are running and queued", async () => {
    const { host } = scriptedHost({ cancelGraceMs: 5000 }, { read: "late", lateMs: 1500 });
    try {
      const reads = [readParams(3000), readParams(3000), readParams(3000)].map((params) => host.request("read", params, params["deadline"] as number));
      await new Promise((resolve) => setTimeout(resolve, 100));
      const started = Date.now();
      const canonical = await host.request("canonicalize", { type: "scripted-item", url: "scripted://items/a", deadline: Date.now() + 1000 }, Date.now() + 1000);
      assert.deepEqual(canonical, { key: "scripted-item:a", locator: { id: "a" }, url: "scripted://items/a" });
      assert.ok(Date.now() - started < 500, "canonicalize did not wait for a read");
      const results = await Promise.allSettled(reads);
      assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected", "rejected"], "reads use one slot at a time, so the queued ones reach their deadline");
    } finally {
      await host.close();
    }
  });

  it("sends declared local methods outside the concurrency slots", async () => {
    const dir = copyPlugin(scripted, (manifest) => { manifest.concurrency = 1; });
    const run = async (capabilities: Record<string, unknown>) => {
      const stateDir = tempDir();
      writeFileSync(join(stateDir, "behavior.json"), JSON.stringify({ read: "hang", capabilities }));
      const { manifest } = loadManifest(dir);
      const host = new PluginHost({
        name: manifest.name, dir, manifest, stateDir, logFile: join(stateDir, "plugin.log"), log: silentLogger,
        verify: () => [], disable: () => {}, onNotification: () => {}, timings: { cancelGraceMs: 5000 },
      });
      try {
        const read = readParams(2000);
        const pending = host.request("read", read, read["deadline"] as number).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 100));
        const deadline = Date.now() + 300;
        const outcome = await host.request("canonicalize", { type: "scripted-item", url: "scripted://items/a", deadline }, deadline)
          .then(() => "answered", (error: Error) => error.message);
        await pending;
        return outcome;
      } finally {
        await host.close();
      }
    };
    assert.match(await run({}), /timed out waiting for a free plugin slot/);
    assert.equal(await run({ localMethods: ["canonicalize"] }), "answered");
  });

  it("restarts after a crash with backoff and disables the plugin after repeated crashes", async () => {
    const { host, disabled } = scriptedHost({ backoffMs: 50, maxCrashes: 3, crashWindowMs: 60_000 }, { read: "crash" });
    try {
      const attempt = () => {
        const params = readParams(5000);
        return host.request("read", params, params["deadline"] as number);
      };
      await assert.rejects(attempt(), (error: unknown) => error instanceof HostError && error.reason === "crashed");
      await assert.rejects(attempt(), (error: unknown) => error instanceof HostError && error.reason === "backoff");
      await wait(80);
      await assert.rejects(attempt(), (error: unknown) => error instanceof HostError && error.reason === "crashed");
      await wait(150);
      await assert.rejects(attempt(), (error: unknown) => error instanceof HostError && error.reason === "crashed");
      assert.equal(host.state, "disabled");
      assert.match(disabled[0] ?? "", /crashed 3 times/);
      await assert.rejects(attempt(), (error: unknown) => error instanceof HostError && error.reason === "disabled");
    } finally {
      await host.close();
    }
  });

  it("counts a plugin that exits during initialize as one crash per start", async () => {
    const { host, disabled } = scriptedHost({ backoffMs: 10, maxCrashes: 3, crashWindowMs: 60_000 }, { initialize: "exit" });
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const params = readParams(5000);
        await assert.rejects(host.request("read", params, params["deadline"] as number), HostError);
        assert.equal(host.state === "disabled", attempt === 3, `disabled only after crash ${attempt} of 3`);
        await wait(60);
      }
      assert.match(disabled[0] ?? "", /crashed 3 times/);
    } finally {
      await host.close();
    }
  });

  it("disables a plugin whose initialize reply does not match its manifest", async () => {
    const { host, disabled } = scriptedHost({}, { initialize: "mismatch" });
    try {
      const params = readParams(5000);
      await assert.rejects(host.request("read", params, params["deadline"] as number), /disabled/);
      assert.match(disabled[0] ?? "", /does not match plugin.json/);
    } finally {
      await host.close();
    }
  });

  it("stops when idle and, on close, kills a plugin that ignores shutdown", async () => {
    const { host, behave } = scriptedHost({ idleMs: 150, stopGraceMs: 200 });
    try {
      const params = readParams(5000);
      await host.request("read", params, params["deadline"] as number);
      const pid = host.pid;
      await until(() => !alive(pid) && host.state === "stopped", "idle stop");
      behave({ read: "hang" });
      const hung = readParams(60_000);
      const pending = host.request("read", hung, hung["deadline"] as number).catch((error: unknown) => error);
      await until(() => host.pid !== undefined, "restarted on demand");
      const second = host.pid;
      await host.close();
      assert.equal(alive(second), false, "the plugin never outlives the daemon");
      assert.ok((await pending) instanceof HostError);
    } finally {
      await host.close();
    }
  });
});

describe("plugin installation and trust", () => {
  it("records file hashes, detects changed files and keeps the enabled state on upgrade", () => {
    const paths = resolvePaths({ SSW_STATE_DIR: tempDir() });
    const { plugin } = installPlugin(paths, sample, builtIns);
    assert.equal(plugin.enabled, true);
    assert.ok(plugin.hashes["main.mjs"]);
    assert.deepEqual(verifyFiles(plugin), []);
    writeFileSync(join(plugin.dir, "main.mjs"), "// changed");
    assert.deepEqual(verifyFiles(plugin), ["main.mjs"]);
    setEnabled(paths, "sample", false);
    const upgraded = installPlugin(paths, copyPlugin(sample, (m) => (m["version"] = "1.0.1")), builtIns);
    assert.equal(upgraded.previous?.version, "1.0.0");
    assert.equal(upgraded.plugin.enabled, false, "a plugin the user disabled stays disabled");
    assert.equal(existsSync(plugin.dir), false, "the previous copy is removed");
    assert.ok(existsSync(pluginStateDir(paths, "sample")));
  });

  it("refuses types and hosts claimed by built-in sources or other plugins", () => {
    const paths = resolvePaths({ SSW_STATE_DIR: tempDir() });
    installPlugin(paths, sample, builtIns);
    const github = copyPlugin(sample, (m) => {
      m["name"] = "other";
      m["sources"][0].type = "other-record";
      m["sources"][0].hosts = ["https://github.com"];
      m["sources"][0].urlPatterns = ["^https://github\\.com/[a-z]+$"];
    });
    assert.throws(() => installPlugin(paths, github, builtIns), /host https:\/\/github.com is claimed by a built-in source/);
    const sameHost = copyPlugin(sample, (m) => {
      m["name"] = "other";
      m["sources"][0].type = "other-record";
    });
    assert.throws(() => installPlugin(paths, sameHost, builtIns), /claimed by plugin sample/);
    const sameType = copyPlugin(sample, (m) => {
      m["name"] = "other";
      m["sources"][0].hosts = ["sample://others"];
      m["sources"][0].urlPatterns = ["^sample://others/[a-z]+$"];
    });
    assert.throws(() => installPlugin(paths, sameType, builtIns), /source type sample-record is provided by plugin sample/);
    assert.deepEqual(Object.keys(readInstalled(paths)), ["sample"]);
  });

  it("lets types of one plugin share a host; URL patterns tell them apart", () => {
    const shared = copyPlugin(sample, (m) => {
      const second = JSON.parse(JSON.stringify(m["sources"][0]));
      second.type = "sample-other";
      m["sources"].push(second);
    });
    assert.deepEqual(loadManifest(shared).manifest.sources.map((source) => source.type), ["sample-record", "sample-other"]);
  });

  it("namespaces dotted source types by the plugin name and accepts maxExpiryS", () => {
    const own = copyPlugin(sample, (m) => {
      m["sources"][0].type = "sample.record";
      m["sources"][0].maxExpiryS = 86_400;
    });
    const loaded = loadManifest(own).manifest.sources[0]!;
    assert.equal(loaded.type, "sample.record");
    assert.equal(loaded.maxExpiryS, 86_400);
    const foreign = copyPlugin(sample, (m) => (m["sources"][0].type = "github.record"));
    assert.throws(() => loadManifest(foreign), /dotted type must start with the plugin name, as sample\.<name>/);
    const nested = copyPlugin(sample, (m) => (m["sources"][0].type = "sample.a.b"));
    assert.throws(() => loadManifest(nested));
  });

  it("requires URL patterns anchored to a declared host and extension schemas the daemon can enforce", () => {
    const unanchored = copyPlugin(sample, (m) => (m["sources"][0].urlPatterns = ["sample://records/.*"]));
    assert.throws(() => loadManifest(unanchored), /must start with \^ and a host listed in hosts/);
    const otherHost = copyPlugin(sample, (m) => (m["sources"][0].urlPatterns = ["^https://example\\.com/x$"]));
    assert.throws(() => loadManifest(otherHost), /must start with \^ and a host/);
    const prefixTrick = copyPlugin(sample, (m) => (m["sources"][0].urlPatterns = ["^sample://records.evil/x$"]));
    assert.throws(() => loadManifest(prefixTrick), /must start with \^ and a host/);
    const schema = copyPlugin(sample);
    writeFileSync(join(schema, "schemas/sample-record.extension.json"), JSON.stringify({ type: "object", properties: { a: { type: "string", format: "email" } } }));
    assert.throws(() => loadManifest(schema), /unsupported keywords #\/properties\/a\/format/);
    const alternation = copyPlugin(sample, (m) => (m["sources"][0].urlPatterns = ["^sample://records/x|https://elsewhere\\.example/"]));
    assert.throws(() => loadManifest(alternation), /must start with \^ and a host/);
    const grouped = copyPlugin(sample, (m) => (m["sources"][0].urlPatterns = ["^sample://records/(a|b)$"]));
    assert.doesNotThrow(() => loadManifest(grouped), "alternation inside a group keeps the anchor");
    const escapes = copyPlugin(sample, (m) => (m["command"] = ["node", "../../shared/main.mjs"]));
    assert.throws(() => loadManifest(escapes), /outside the plugin directory/);
    const option = copyPlugin(sample, (m) => (m["command"] = ["node", "--import", "main.mjs", "main.mjs"]));
    assert.throws(() => loadManifest(option), /Node.js option --import is not allowed/);
    const future = copyPlugin(sample, (m) => (m["protocol"] = 2));
    assert.throws(() => loadManifest(future), /version 2 is not supported/);
    const outside = copyPlugin(sample, (m) => (m["command"] = ["../evil.sh"]));
    assert.throws(() => loadManifest(outside), /must be node or a file in the plugin directory/);
  });
});

class MemoryAccounts implements AccountStates {
  readonly states = new Map<string, AccountGap>();
  get(plugin: string, account: string) {
    return this.states.get(`${plugin}|${account}`);
  }
  set(plugin: string, account: string, state: "ready" | "sign-in-required", message?: string) {
    if (state === "ready") this.states.delete(`${plugin}|${account}`);
    else this.states.set(`${plugin}|${account}`, { state, ...(message ? { message } : {}) });
  }
}

describe("plugin source adapter", () => {
  const { manifest, extensionSchemas } = loadManifest(sample);
  const source = manifest.sources[0]!;
  let replies: unknown[];
  let accounts: MemoryAccounts;
  let adapter: PluginSource;
  const fakeHost = {
    disabled: undefined,
    log: () => {},
    request: async () => {
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  } as unknown as PluginHost;

  beforeEach(() => {
    replies = [];
    accounts = new MemoryAccounts();
    adapter = new PluginSource(fakeHost, manifest, source, extensionSchemas.get(source.type), accounts);
  });

  function input(extra: Partial<ReadInput<unknown>> = {}): ReadInput<unknown> {
    return {
      key: "sample-record:one", locator: { id: "one" }, account: "me", dueUnits: ["fields", "notes"], categories: ["state", "fields", "comments"],
      items: new Map(), checkpoints: new Map(), cache: {}, final: false, cadenceS: 300, now: 1000, signal: AbortSignal.timeout(1000), ...extra,
    };
  }
  const item = (key: string, category = "comments") => ({ key, category, projection: { key }, summary: {} });

  it("asks recognize only of plugins that declare it, and reads a refusal as not recognized", async () => {
    const calls = [] as Array<{ name: string; params: Record<string, unknown> }>;
    let capabilities = undefined as Record<string, boolean> | undefined;
    const host = {
      disabled: undefined,
      log: () => {},
      get capabilities() { return capabilities; },
      start: async () => { capabilities ??= {}; },
      request: async (name: string, params: Record<string, unknown>) => {
        calls.push({ name, params });
        const next = replies.shift();
        if (next instanceof Error) throw next;
        return next;
      },
    } as unknown as PluginHost;
    const recognizing = new PluginSource(host, manifest, source, extensionSchemas.get(source.type), accounts);
    assert.equal(await recognizing.recognize("sample://records/one"), undefined);
    assert.equal(calls.length, 0);
    capabilities = { recognize: true };
    replies = [{ type: "sample-record" }, new RemoteError(-32602, "Not mine")];
    assert.equal(await recognizing.recognize("sample://records/one"), "sample-record");
    assert.deepEqual(calls[0]?.params["url"], "sample://records/one");
    assert.equal(calls[0]?.name, "recognize");
    assert.equal(await recognizing.recognize("sample://records/two"), null);
  });

  it("keeps observations when a real plugin reply carries invalid optional evidence", async () => {
    const { host } = scriptedHost({}, { read: "invalid-evidence" });
    const fixture = loadManifest(scripted).manifest;
    const realAdapter = new PluginSource(host, fixture, fixture.sources[0]!, undefined, accounts);
    try {
      const result = await realAdapter.read(input({
        key: "scripted-item:a", locator: { id: "a" }, account: "fixture", dueUnits: ["entries"],
        categories: ["entries"], deadline: Date.now() + 5000, structured: true,
      }));
      assert.equal(result.units.entries?.outcome, "full");
      assert.equal(result.evidence, undefined);
      assert.equal(result.error, undefined);
    } finally {
      await host.close();
    }
  });

  it("rejects duplicate item keys even when they are in different units", async () => {
    replies = [{ units: {
      fields: { outcome: "full", items: [item("a", "fields")] },
      notes: { outcome: "full", items: [item("a")] },
    }, cache: {} }];
    const result = await adapter.read(input());
    assert.equal(result.units.notes?.outcome, "failed");
    assert.match(result.error?.message ?? "", /duplicate key/);
  });

  it("treats the union of a completed scan as one full read, but not after losing earlier chunks", async () => {
    replies = [
      { units: { notes: { outcome: "partial", items: [item("a"), item("b")], scan: { generation: "g1" } } }, cache: {} },
      { units: { notes: { outcome: "full", items: [item("direct")] } }, cache: {} },
      { units: { notes: { outcome: "partial", items: [item("c")], scan: { generation: "g1", complete: true } } }, cache: {} },
    ];
    const first = await adapter.read(input({ dueUnits: ["notes"] }));
    assert.equal(first.units["notes"]?.outcome, "partial");
    const direct = await adapter.read(input({ dueUnits: ["notes"], direct: true }));
    assert.equal(direct.units["notes"]?.outcome, "full");
    const done = await adapter.read(input({ dueUnits: ["notes"] }));
    assert.equal(done.units["notes"]?.outcome, "full");
    assert.deepEqual((done.units["notes"] as { items: Array<{ key: string }> }).items.map((i) => i.key), ["a", "b", "c"]);

    // A daemon that restarted mid-scan has no record of the earlier chunks.
    const restarted = new PluginSource(fakeHost, manifest, source, extensionSchemas.get(source.type), accounts);
    replies = [{ units: { notes: { outcome: "partial", items: [item("c")], scan: { generation: "g2", complete: true } } }, cache: {} }];
    const checkpoints = new Map([["notes", { unit: "notes", coverage: "partial" as const, nextDueAt: 0 }]]);
    const tainted = await restarted.read(input({ dueUnits: ["notes"], checkpoints }));
    assert.equal(tainted.units["notes"]?.outcome, "partial");
  });

  it("fails a read with undeclared categories and rejects only evidence that does not match the declared kind", async () => {
    replies = [{ units: { notes: { outcome: "full", items: [item("a", "secrets")] } }, cache: {} }];
    const invalid = await adapter.read(input({ dueUnits: ["notes"] }));
    assert.equal(invalid.units["notes"]?.outcome, "failed");
    assert.match(invalid.error?.message ?? "", /category secrets is not declared/);

    const thread: KindSnapshot = { kind: "thread", kindVersion: 1, observedAt: 1, replyCount: { coverage: "complete", value: 0 },
      latestReply: { coverage: "complete", value: null }, rootAuthor: { coverage: "complete", value: null }, latestEdit: { coverage: "complete", value: null } };
    replies = [{ units: { notes: { outcome: "full", items: [item("a")] } }, cache: {}, evidence: thread, terminal: "archived" }];
    const mismatch = await adapter.read(input({ dueUnits: ["notes"], structured: true }));
    assert.equal(mismatch.units["notes"]?.outcome, "full");
    assert.equal(mismatch.evidence, undefined);
    assert.equal(mismatch.terminal, undefined, "terminal states outside defaults.until are ignored");
  });

  it("maps sign-in errors to the account state and reads nothing until the account is ready", async () => {
    replies = [new RemoteError(-32010, "Sign-in required")];
    const result = await adapter.read(input({ structured: true }));
    assert.equal(result.error?.kind, "auth");
    assert.deepEqual(Object.values(result.units).map((unit) => unit.outcome), ["failed", "failed"]);
    assert.equal((result.evidence as KindSnapshot | undefined)?.["state"] && ((result.evidence as KindSnapshot)["state"] as { reason: string }).reason, "sign-in-required");
    assert.ok(accounts.get("sample", "me"));
    replies = [{ units: {}, cache: {} }];
    const blocked = await adapter.read(input());
    assert.equal(replies.length, 1, "no request while sign-in is required");
    assert.equal(blocked.calls, 0, "a read the plugin never received releases its call reservation");
    replies = [new RemoteError(-32012, "Too many", { retryAfterS: 30 })];
    accounts.set("sample", "me", "ready");
    const limited = await adapter.read(input());
    assert.deepEqual(limited.error, { kind: "rate-limit", message: "Too many", retryAfterS: 30 });
  });
});

describe("optional plugin protocol features", () => {
  const { manifest, extensionSchemas } = loadManifest(sample);
  const source = manifest.sources[0]!;

  function hostWith(capabilities: Record<string, boolean> | undefined, reply: unknown) {
    const calls = [] as Array<{ name: string; params: Record<string, unknown> }>;
    const host = {
      disabled: undefined,
      capabilities,
      log: () => {},
      request: async (name: string, params: Record<string, unknown>) => {
        calls.push({ name, params });
        return reply;
      },
    } as unknown as PluginHost;
    return { host, calls };
  }
  const group = (key: string, account = "me") => ({ key, locator: { id: key }, account, lastReadAt: 5 });

  it("asks a plugin for hints only when it declared the capability, and keeps only asked, signed-in keys", async () => {
    const accounts = new MemoryAccounts();
    const unknown = hostWith(undefined, undefined);
    const never = await new PluginSource(unknown.host, manifest, source, extensionSchemas.get(source.type), accounts).hints([group("a")], AbortSignal.timeout(1000), 1000);
    assert.deepEqual(never, { due: [], nextAt: 61_000 }, "a plugin that has not started is not started for hints");
    assert.equal(unknown.calls.length, 0);
    const without = hostWith({}, undefined);
    const off = await new PluginSource(without.host, manifest, source, extensionSchemas.get(source.type), accounts).hints([group("a")], AbortSignal.timeout(1000), 1000);
    assert.equal(off.nextAt, 3_601_000);
    assert.equal(without.calls.length, 0);

    accounts.set("sample", "blocked", "sign-in-required");
    const capable = hostWith({ hints: true }, { due: ["a", "a", "z", "b"], nextAt: 40_000 });
    const adapter = new PluginSource(capable.host, manifest, source, extensionSchemas.get(source.type), accounts);
    const result = await adapter.hints([group("a"), group("b", "blocked")], AbortSignal.timeout(1000), 1000);
    assert.deepEqual(result, { due: ["a"], nextAt: 40_000 });
    assert.equal(capable.calls[0]?.name, "hints");
    assert.deepEqual(capable.calls[0]?.params["groups"], [group("a")]);
  });

  it("batches changes the plugin marks as the account's own, unless they keep their urgency", () => {
    const adapter = {};
    const base = { category: "comments", summary: {} };
    assert.equal(ownChange({ ...base, actor: "Ada Lovelace" }, "ada@example.com", "immediate", adapter), "immediate");
    assert.equal(ownChange({ ...base, actor: "Ada Lovelace", actorIsSelf: true }, "ada@example.com", "immediate", adapter), "low");
    assert.equal(ownChange({ ...base, actorIsSelf: true }, "ada@example.com", "immediate", adapter), "low", "no actor name needed");
    assert.equal(ownChange({ ...base, actorIsSelf: true, keepOwnUrgency: true }, "ada@example.com", "immediate", adapter), "immediate");
    assert.equal(ownChange({ ...base, actor: "ADA@example.com" }, "ada@example.com", "batched", adapter), "low", "GitHub-style actor match still applies");
    assert.equal(ownChange({ ...base, actorIsSelf: true }, "ada@example.com", "passive", adapter), "passive");
  });

  it("wakes a finished session only for comments, reviews and state changes by people", () => {
    assert.equal(finishedSessionUrgency({ category: "comments", actor: "support" }, "batched"), "batched");
    assert.equal(finishedSessionUrgency({ category: "state" }, "immediate"), "immediate", "an unnamed actor is another person");
    assert.equal(finishedSessionUrgency({ category: "reviews", actor: "renovate[bot]" }, "immediate"), "low");
    assert.equal(finishedSessionUrgency({ category: "checks", actor: "support" }, "immediate"), "low");
    assert.equal(finishedSessionUrgency({ category: "activity", actor: "support" }, "batched"), "low");
    assert.equal(finishedSessionUrgency({ category: "comments" }, "passive"), "passive");
  });
});

describe("plugin conformance", () => {
  function seeded(): string {
    const stateDir = tempDir();
    writeFileSync(join(stateDir, "account.json"), JSON.stringify({ account: "tester", generation: 1 }));
    writeFileSync(join(stateDir, "records.json"), JSON.stringify({
      one: { state: "open", title: "Record", assignees: [], labels: [], priority: null, priorityScore: 1, dueDate: null, updated: 1000,
        notes: [1, 2, 3, 4, 5].map((n) => ({ id: `n${n}`, author: "ada", text: `note ${n}`, updated: 1000 + n })) },
    }));
    return stateDir;
  }

  it("passes for the sample plugin", async () => {
    const results = await runConformance(sample, { urls: ["sample://records/one"], stateDir: seeded() });
    assert.deepEqual(results.filter((result) => result.status === "fail"), []);
    assert.ok(results.filter((result) => result.status === "pass").length >= 10);
    const passed = new Set(results.filter((result) => result.status === "pass").map((result) => result.name));
    for (const name of ["capabilities", "accounts.describe", "authorize: refuses an unknown account", "sample-record: hints without groups",
      "sample-record sample://records/one: account is described", "sample-record sample://records/one: hints"]) {
      assert.ok(passed.has(name), name);
    }
    assert.equal(results.find((result) => result.name === "capabilities")?.detail, "accountsDescribe, authorize, hints, changeNotifications, itemContext");
  });

  it("reports a plugin whose initialize reply does not match its manifest", async () => {
    const stateDir = tempDir();
    writeFileSync(join(stateDir, "behavior.json"), JSON.stringify({ initialize: "mismatch" }));
    const results = await runConformance(scripted, { stateDir });
    assert.deepEqual(results.at(-1), { name: "initialize", status: "fail", detail: "name, version and sources must match plugin.json" });
  });
});

describe("plugin sources in the daemon", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await startHarness(undefined, [], { plugins: { timings: { idleMs: 60_000 } } });
  });

  afterEach(() => h.cleanup());

  async function cycle(...adapters: FakeAdapter[]): Promise<void> {
    await h.daemon.collect();
    for (let i = 0; i < 6; i++) {
      await h.daemon.deliver();
      await flush();
      for (const adapter of adapters) {
        // Confirm chat packets as a host does when the message reached the session.
        for (const packet of adapter.delivered.filter((p) => !acked.has(p.packet))) {
          acked.add(packet.packet);
          await adapter.request("packet.progress", { packet: packet.packet, epoch: adapter.epoch, status: "consumed" });
        }
        const open = adapter.v2.find((packet) => !acked.has(packet.packet));
        if (open) {
          acked.add(open.packet);
          await adapter.request("watch.ack", { packet: open.packet, events: open.events.map((e) => e.id), outcome: "handled" });
        }
      }
    }
  }
  const acked = new Set<string>();

  function installSample(dir = sample): string {
    installPlugin(h.paths, dir, builtIns);
    const stateDir = pluginStateDir(h.paths, "sample");
    writeFileSync(join(stateDir, "account.json"), JSON.stringify({ account: "tester", generation: 1 }));
    writeFileSync(join(stateDir, "records.json"), JSON.stringify({
      one: { state: "open", status: "Open", title: "Record", assignees: ["ada"], labels: [], priority: "high", priorityScore: 7, dueDate: null,
        updated: 1000, notes: [{ id: "n1", author: "ada", text: "first", updated: 1000 }] },
    }));
    return stateDir;
  }

  function editRecord(stateDir: string, edit: (record: Record<string, any>) => void): void {
    const records = JSON.parse(readFileSync(join(stateDir, "records.json"), "utf8"));
    edit(records.one);
    writeFileSync(join(stateDir, "records.json"), JSON.stringify(records));
  }

  it("reads a plugin's typed extension through the CLI without a bound session", async () => {
    installSample();
    await h.daemon.plugins.reload();
    const { stdout } = await promisify(execFile)(process.execPath,
      [join(root, ".test-build/src/cli/main.js"), "read", "sample://records/one", "--json"],
      { env: { ...process.env, SSW_STATE_DIR: h.paths.stateDir } });
    const evidence = JSON.parse(stdout) as SourceEvidence;
    assert.equal(evidence.source.type, "sample-record");
    assert.ok(evidence.snapshot && "kind" in evidence.snapshot);
    assert.equal(evidence.snapshot.kind, "issue");
    assert.deepEqual(evidence.snapshot.extension, {
      type: "sample.record", version: 1, priorityScore: { coverage: "complete", value: 7 },
    });
    assert.deepEqual(h.daemon.app.sessions(), []);
    assert.deepEqual(h.daemon.store.all("SELECT * FROM collection_groups"), []);
  });

  it("supports active polling and immediate own changes for opted-in plugin sources", async () => {
    const stateDir = installSample(copyPlugin(sample, (manifest) => {
      Object.assign(manifest["sources"][0], {
        activePolling: true,
        batchOwnChanges: false,
        defaults: { cadenceS: 1800, minCadenceS: 30, until: ["closed"] },
        urgency: { comments: "immediate" },
      });
    }));
    await h.daemon.plugins.reload();
    const chat = await FakeAdapter.connect(h.paths, "chat");
    const cli = await user(h.paths);
    const next = () => h.daemon.store.get<{ next_run_at: number }>("SELECT next_run_at FROM collection_groups")!.next_run_at;
    try {
      const watch = await chat.request<WatchView>("watch.add", { source: "sample://records/one", changes: ["comments"] });
      assert.equal(watch.polling?.activeUntil, new Date(h.clock.now() + 600_000).toISOString());
      await h.daemon.collect();
      assert.equal(next(), h.clock.now() + 30_000);
      h.clock.advance(600_000);
      await h.daemon.collect();
      assert.equal(next(), h.clock.now() + 1_800_000);

      editRecord(stateDir, (record) => {
        record.updated = 2000;
        record.notes.push({ id: "n2", author: "tester", text: "My own update", updated: 2000 });
      });
      h.clock.advance(1_800_000);
      await cycle(chat);
      assert.equal(chat.last().urgency, "immediate");
      assert.match(chat.last().text, /My own update/);
      assert.equal(next(), h.clock.now() + 30_000);
      h.clock.advance(600_000);
      await h.daemon.collect();
      const woken = await cli.request<WatchView>("watch.wake", { watch: watch.id, session: chat.bindingId });
      assert.equal(woken.polling?.state, "active");
      assert.equal(next(), h.clock.now());
    } finally {
      cli.close();
      chat.close();
    }
  });

  it("collects a plugin source for chat and kind-based structured watches, and shows sign-in gaps", async () => {
    const stateDir = installSample();
    await h.daemon.plugins.reload();
    const chat = await FakeAdapter.connect(h.paths, "chat");
    const typed = await FakeAdapter.connect(h.paths, "typed", { issue: [1] });
    const cli = await user(h.paths);
    try {
      const watch = await chat.request<WatchView>("watch.add", { source: "sample://records/one" });
      assert.equal(watch.source.type, "sample-record");
      await typed.request("watch.add", { source: "sample://records/one", delivery: "structured" });
      await cycle(chat, typed);
      const initial = typed.v2[0]!;
      assert.equal(initial.events[0]?.kind, "initial");
      assert.deepEqual(initial.evidence[0]?.snapshot.extension, { type: "sample.record", version: 1, priorityScore: { coverage: "complete", value: 7 } });
      assert.equal(chat.delivered.length, 0);

      editRecord(stateDir, (record) => {
        record.notes.push({ id: "n2", author: "bob", text: "Please review", updated: 2000 });
        record.updated = 2000;
      });
      h.clock.advance(301_000);
      await cycle(chat, typed);
      h.clock.advance(31_000); // notes are batched
      await cycle(chat, typed);
      assert.match(chat.last().text, /Please review/);
      const itemEvent = typed.v2.flatMap((p) => p.events).find((e) => e.kind === "item");
      assert.ok(itemEvent && itemEvent.kind === "item" && itemEvent.item.op === "added" && itemEvent.item.key === "note:n2");

      // Signed out: the gap is visible, nothing is observed, and reads resume after sign-in.
      const observations = () => h.daemon.store.get<{ n: number }>("SELECT count(*) AS n FROM observations")!.n;
      rmSync(join(stateDir, "account.json"));
      editRecord(stateDir, (record) => {
        record.title = "Changed while signed out";
        record.updated = 3000;
      });
      h.clock.advance(301_000);
      const before = observations();
      await cycle(chat, typed);
      const signedOut = (await chat.request<{ watches: WatchView[] }>("watch.list")).watches[0]!;
      assert.equal(signedOut.signIn?.plugin, "sample");
      assert.match(signedOut.coverage, /sign-in required for tester: run "ssw plugin run sample connect"/);
      assert.equal(observations(), before + 1, "only the coverage-gap snapshot is recorded");
      const gap = typed.v2.at(-1)!;
      assert.equal(gap.events[0]?.kind, "coverage-gap");
      const status = await cli.request<{ plugins: PluginStatus[] }>("status");
      assert.equal(status.plugins[0]?.accounts[0]?.state, "sign-in-required");

      writeFileSync(join(stateDir, "account.json"), JSON.stringify({ account: "tester", generation: 2 }));
      await cli.request("plugins.accountsReload", { name: "sample" });
      await cycle(chat, typed);
      h.clock.advance(31_000);
      await cycle(chat, typed);
      const resumed = (await chat.request<{ watches: WatchView[] }>("watch.list")).watches[0]!;
      assert.equal(resumed.signIn, undefined);
      assert.match(chat.last().text, /Changed while signed out/, "the change made while signed out is reported after sign-in");
    } finally {
      chat.close();
      typed.close();
      cli.close();
    }
  });

  it("gives a structured watch that joins an already-read plugin source its snapshot", async () => {
    installSample();
    await h.daemon.plugins.reload();
    const chat = await FakeAdapter.connect(h.paths, "chat");
    const typed = await FakeAdapter.connect(h.paths, "typed", { issue: [1] });
    try {
      await chat.request("watch.add", { source: "sample://records/one" });
      await cycle(chat);
      h.clock.advance(301_000);
      await cycle(chat);
      await typed.request("watch.add", { source: "sample://records/one", delivery: "structured" });
      await cycle(chat, typed);
      assert.equal(typed.v2[0]?.events[0]?.kind, "initial");
    } finally {
      chat.close();
      typed.close();
    }
  });

  it("honors per-item urgency and the manifest's maxExpiryS", async () => {
    installPlugin(h.paths, copyPlugin(scripted, (m) => (m["sources"][0].maxExpiryS = 3_600)), builtIns);
    const stateDir = pluginStateDir(h.paths, "scripted");
    writeFileSync(join(stateDir, "entries.json"), JSON.stringify([{ id: "e1", text: "one" }]));
    await h.daemon.plugins.reload();
    const chat = await FakeAdapter.connect(h.paths, "chat");
    try {
      const watch = await chat.request<WatchView>("watch.add", { source: "scripted://items/a" });
      assert.equal(Date.parse(watch.expiresAt!), h.clock.now() + 3_600_000, "agent watches are capped by maxExpiryS");
      await cycle(chat);
      writeFileSync(join(stateDir, "entries.json"), JSON.stringify([{ id: "e1", text: "one" }, { id: "e2", text: "two", urgency: "low" }, { id: "e3", text: "three" }]));
      h.clock.advance(61_000);
      await h.daemon.collect();
      const urgencies = h.daemon.store.all<{ item_key: string; urgency: string }>(
        "SELECT o.item_key, e.urgency FROM events e JOIN observations o ON o.id = e.observation_id ORDER BY o.item_key");
      assert.deepEqual(urgencies.map((row) => [row.item_key, row.urgency]), [["e2", "low"], ["e3", "immediate"]]);
    } finally {
      chat.close();
    }
  });

  it("sends stored item context to plugins that declare it and applies removedUrgency", async () => {
    installPlugin(h.paths, copyPlugin(scripted, (m) => (m["sources"][0].removedUrgency = { entries: "passive" })), builtIns);
    const stateDir = pluginStateDir(h.paths, "scripted");
    const context = () => JSON.parse(readFileSync(join(stateDir, "context.json"), "utf8")) as { itemContext: Array<{ key: string; summary: Record<string, unknown>; projection: Record<string, unknown> }> | null; complete: boolean | null };
    writeFileSync(join(stateDir, "behavior.json"), JSON.stringify({ capabilities: { itemContext: true } }));
    writeFileSync(join(stateDir, "entries.json"), JSON.stringify([{ id: "e1", text: "one" }, { id: "e2", text: "two", projection: { big: "x".repeat(20_000) } }]));
    await h.daemon.plugins.reload();
    const chat = await FakeAdapter.connect(h.paths, "chat");
    try {
      await chat.request("watch.add", { source: "scripted://items/a" });
      await cycle(chat);
      assert.deepEqual(context(), { itemContext: [], complete: true }, "nothing known before the first read");
      writeFileSync(join(stateDir, "entries.json"), JSON.stringify([{ id: "e2", text: "two", projection: { big: "x".repeat(20_000) } }]));
      h.clock.advance(61_000);
      await h.daemon.collect();
      const sent = context();
      assert.deepEqual(sent.itemContext, [{ key: "e1", unit: "entries", projection: { text: "one" }, summary: { what: "entry", quote: "one", category: "entries" } }]);
      assert.equal(sent.complete, false, "an item over the per-item bound is omitted and flagged");
      for (let i = 0; i < 3; i++) {
        h.clock.advance(61_000);
        await h.daemon.collect();
      }
      const removed = h.daemon.store.get<{ urgency: string }>(
        "SELECT e.urgency FROM events e JOIN observations o ON o.id = e.observation_id WHERE o.item_key = 'e1' AND o.kind = 'removed'");
      assert.equal(removed?.urgency, "passive");
    } finally {
      chat.close();
    }
  });

  it("upgrades a plugin without losing changes and re-baselines items whose provider version is unchanged", async () => {
    installPlugin(h.paths, scripted, builtIns);
    const stateDir = pluginStateDir(h.paths, "scripted");
    writeFileSync(join(stateDir, "entries.json"), JSON.stringify([{ id: "e1", version: "1", text: "one" }, { id: "e2", text: "two" }]));
    await h.daemon.plugins.reload();
    const chat = await FakeAdapter.connect(h.paths, "chat");
    try {
      await chat.request("watch.add", { source: "scripted://items/a" });
      await cycle(chat);
      const pid = h.daemon.plugins.status()[0]!.pid;

      // A slow read is in flight when version 1.1.0, with a new projection format, is installed,
      // and a new entry arrives while the old process drains.
      writeFileSync(join(stateDir, "behavior.json"), JSON.stringify({ read: "late", lateMs: 400 }));
      h.clock.advance(61_000);
      const inFlight = h.daemon.collect();
      await until(() => h.daemon.plugins.status()[0]?.state === "running" && existsSync(join(stateDir, "starts.log")), "read in flight");
      await wait(50);
      installPlugin(h.paths, copyPlugin(scripted, (m) => {
        m["version"] = "1.1.0";
        m["sources"][0].projectionVersion = 2;
      }), builtIns);
      const upgrading = h.daemon.plugins.reload();
      writeFileSync(join(stateDir, "entries.json"), JSON.stringify([
        { id: "e1", version: "1", projection: { body: "one" }, text: "one" },
        { id: "e2", projection: { body: "two" }, text: "two" },
        { id: "e3", text: "three" },
      ]));
      writeFileSync(join(stateDir, "behavior.json"), JSON.stringify({ version: "1.1.0" }));
      await Promise.all([inFlight, upgrading]);
      h.clock.advance(61_000);
      await cycle(chat);
      const status = h.daemon.plugins.status()[0]!;
      assert.equal(status.version, "1.1.0");
      assert.notEqual(status.pid, pid);
      assert.equal(alive(pid), false, "the old version stopped");
      const pending = await chat.request<PendingView>("watch.pending");
      const text = chat.delivered.map((packet) => packet.text).join("\n") + JSON.stringify(pending);
      assert.match(text, /three/, "a change made during the upgrade is reported");
      const observed = h.daemon.store.all<{ item_key: string; summary_json: string }>("SELECT item_key, summary_json FROM observations WHERE item_key LIKE 'e%' ORDER BY item_key");
      assert.deepEqual(observed.map((row) => row.item_key), ["e2", "e3"], "an unchanged provider version produces no event");
      assert.equal(JSON.parse(observed[0]!.summary_json).reason, "plugin-upgrade");
    } finally {
      chat.close();
    }
  });

  it("describes plugin accounts in connections.list and signs an account in with authorize", async () => {
    const stateDir = installSample();
    await h.daemon.plugins.reload();
    const connections = await h.daemon.sources.connections();
    const row = connections.find((connection) => connection.source === "sample");
    assert.equal(row?.id, "sample:tester");
    assert.equal(row?.label, "tester (sample records)");
    assert.equal(row?.server, "sample://records");
    assert.deepEqual(row?.covers, ["records"]);
    assert.equal(row?.auth.state, "ready");
    assert.equal(row?.signIn?.authorize, true);
    assert.equal(h.daemon.plugins.canAuthorize("sample"), true);

    rmSync(join(stateDir, "account.json"));
    const steps: AuthorizeStep[] = [];
    const result = await h.daemon.plugins.authorize("sample", "carol", (step) => steps.push(step));
    assert.deepEqual(result, { account: "carol", state: "ready" });
    assert.deepEqual(steps.map((step) => step.kind), ["device_code", "done"]);
    const code = steps[0]!.kind === "device_code" ? steps[0]!.userCode : "";
    assert.match(code, /^[0-9A-F]{4}-[0-9A-F]{4}$/);
    assert.equal(JSON.parse(readFileSync(join(stateDir, "account.json"), "utf8")).account, "carol");
    const logs = [join(h.paths.stateDir, "plugins", "sample.log"), h.paths.log].filter((file) => existsSync(file)).map((file) => readFileSync(file, "utf8")).join("\n");
    assert.ok(!logs.includes(code), "the user code is never logged");

    const cancelled = new AbortController();
    rmSync(join(stateDir, "account.json"));
    const pending = h.daemon.plugins.authorize("sample", "dave", (step) => {
      if (step.kind === "device_code") cancelled.abort();
    }, { signal: cancelled.signal });
    await assert.rejects(pending, (error: Error) => error instanceof RemoteError && error.code === -32800);
    assert.equal(existsSync(join(stateDir, "account.json")), false);
  });

  it("holds reads of an account accounts.describe reports denied until it is signed in, and caches capabilities per version", async () => {
    const stateDir = installSample();
    await h.daemon.plugins.reload();
    const chat = await FakeAdapter.connect(h.paths, "chat");
    const group = () => h.daemon.store.get<{ health: string; last_error: string | null; next_run_at: number }>("SELECT health, last_error, next_run_at FROM collection_groups")!;
    try {
      await chat.request<WatchView>("watch.add", { source: "sample://records/one" });
      await cycle(chat);
      assert.equal(group().health, "fresh");

      writeFileSync(join(stateDir, "account.json"), JSON.stringify({ account: "tester", generation: 2, state: "denied" }));
      h.clock.advance(61_000);
      let row = (await h.daemon.sources.connections()).find((connection) => connection.id === "sample:tester")!;
      assert.equal(row.auth.state, "denied");
      assert.equal(row.problem?.state, "denied");
      assert.equal(row.problem?.fix, "ssw plugin run sample connect");
      h.clock.advance(3_600_000);
      await h.daemon.collect();
      assert.equal(group().health, "blocked");
      assert.match(group().last_error ?? "", /access denied/);
      assert.ok(group().next_run_at > h.clock.now(), "held with backoff");

      // A successful sign-in retries the held read at once.
      const result = await h.daemon.plugins.authorize("sample", "tester", () => {});
      assert.equal(result.state, "ready");
      assert.equal(group().next_run_at, h.clock.now());
      await cycle(chat);
      assert.equal(group().health, "fresh");
      row = (await h.daemon.sources.connections(false)).find((connection) => connection.id === "sample:tester")!;
      assert.equal(row.problem, undefined);

      // Capabilities are cached per installed version: a new host knows them without starting.
      const cached = JSON.parse(h.daemon.store.get<{ value: string }>("SELECT value FROM meta WHERE key = 'plugin.capabilities:sample'")!.value);
      assert.equal(cached.version, h.daemon.plugins.status()[0]!.version);
      assert.equal(cached.capabilities.authorize, true);
      await h.daemon.sources.setEnabled("sample", false);
      assert.equal(await h.daemon.plugins.describeAccounts("sample"), undefined, "a disabled plugin is not started");
      await h.daemon.sources.setEnabled("sample", true);
      assert.equal(h.daemon.plugins.canAuthorize("sample"), true);
      assert.equal(h.daemon.plugins.status()[0]!.pid, undefined, "known without starting the plugin");
    } finally {
      chat.close();
    }
  });

  it("reads a plugin source early on hints and pushed changes, rate-limited", async () => {
    const stateDir = installSample();
    await h.daemon.plugins.reload();
    const chat = await FakeAdapter.connect(h.paths, "chat");
    const next = () => h.daemon.store.get<{ next_run_at: number }>("SELECT next_run_at FROM collection_groups")!.next_run_at;
    try {
      await chat.request<WatchView>("watch.add", { source: "sample://records/one" });
      await cycle(chat);
      assert.ok(next() > h.clock.now());
      assert.equal(await h.daemon.hints.tick(), 0, "nothing changed since the last read");

      editRecord(stateDir, (record) => (record.updated = h.clock.now() + 1));
      h.clock.advance(60_000);
      assert.equal(await h.daemon.hints.tick(), 1);
      assert.equal(next(), h.clock.now());
      await cycle(chat);

      // The plugin watches its records and pushes sources.changed.
      assert.ok(next() > h.clock.now());
      editRecord(stateDir, (record) => (record.updated = h.clock.now() + 2));
      await until(() => next() === h.clock.now(), "sources.changed brings the read forward", 8000);
      await cycle(chat);
      assert.ok(next() > h.clock.now());
      assert.equal(h.daemon.hints.changed("sample-record", ["sample-record:one"]), 0, "one early read per key and 30 seconds");
      h.clock.advance(30_000);
      assert.equal(h.daemon.hints.changed("sample-record", ["sample-record:one"], "someone-else"), 0, "only groups of the named account");
      h.clock.advance(30_000);
      assert.equal(h.daemon.hints.changed("sample-record", ["sample-record:one"]), 1);
    } finally {
      chat.close();
    }
  });

  it("batches the signed-in account's own notes but keeps the urgency of its own close", async () => {
    const stateDir = installSample();
    await h.daemon.plugins.reload();
    const chat = await FakeAdapter.connect(h.paths, "chat");
    try {
      await chat.request<WatchView>("watch.add", { source: "sample://records/one", changes: ["state", "comments"] });
      await cycle(chat);
      editRecord(stateDir, (record) => {
        record.notes.push({ id: "n2", author: "tester", text: "My note", updated: 2000 });
        Object.assign(record, { state: "closed", status: "Done", resolution: "completed", closedBy: "tester", updated: 2000 });
      });
      h.clock.advance(301_000);
      await h.daemon.collect();
      const urgencies = h.daemon.store.all<{ item_key: string; urgency: string }>(
        "SELECT o.item_key, e.urgency FROM events e JOIN observations o ON o.id = e.observation_id ORDER BY o.item_key");
      assert.deepEqual(urgencies.map((row) => [row.item_key, row.urgency]), [["note:n2", "low"], ["state", "immediate"]]);
    } finally {
      chat.close();
    }
  });

  it("stops plugin processes when the daemon exits", async () => {
    installSample();
    await h.daemon.plugins.reload();
    const chat = await FakeAdapter.connect(h.paths, "chat");
    await chat.request("watch.add", { source: "sample://records/one" });
    await h.daemon.collect();
    const pid = h.daemon.plugins.status()[0]!.pid;
    assert.ok(alive(pid));
    chat.close();
    await h.cleanup();
    assert.equal(alive(pid), false);
    h = await startHarness(undefined, [], { plugins: false });
  });

  it("keeps watches of a removed plugin manageable and reads them right away after reinstalling", async () => {
    installSample();
    await h.daemon.plugins.reload();
    const chat = await FakeAdapter.connect(h.paths, "chat");
    try {
      const watch = await chat.request<WatchView>("watch.add", { source: "sample://records/one" });
      await h.daemon.collect();
      removePlugin(h.paths, "sample");
      await h.daemon.plugins.reload();
      h.clock.advance(301_000);
      await h.daemon.collect();
      assert.match((await chat.request<{ watches: WatchView[] }>("watch.list")).watches[0]!.coverage, /not installed/);
      // Expiry and user actions on the orphaned watch must not stop collection.
      h.daemon.store.run("UPDATE subscriptions SET expires_at = ? WHERE id = ?", h.clock.now() - 1, watch.id);
      await h.daemon.collect();
      const second = await chat.request<WatchView>("watch.add", { source: "test://other" });
      await h.daemon.collect();
      assert.equal(h.source.reads > 0, true, "other sources are still read");
      await chat.request("watch.remove", { watch: second.id });

      installPlugin(h.paths, sample, builtIns);
      await h.daemon.plugins.reload();
      const group = h.daemon.store.get<{ next_run_at: number; health: string }>("SELECT next_run_at, health FROM collection_groups WHERE source_type = 'sample-record'")!;
      assert.ok(group.next_run_at <= h.clock.now(), "the reinstalled plugin's watches are due now");
      assert.notEqual(group.health, "blocked");
    } finally {
      chat.close();
    }
  });

  it("disables a plugin whose installed files changed", async () => {
    installSample();
    await h.daemon.plugins.reload();
    writeFileSync(join(readInstalled(h.paths)["sample"]!.dir, "main.mjs"), "process.exit(0)");
    const chat = await FakeAdapter.connect(h.paths, "chat");
    try {
      await assert.rejects(chat.request("watch.add", { source: "sample://records/one" }), /disabled/);
      assert.match(readInstalled(h.paths)["sample"]?.disabledReason ?? "", /files changed since installation: main.mjs/);
      assert.equal(h.daemon.plugins.status()[0]?.state, "disabled");
    } finally {
      chat.close();
    }
  });
});

describe("ssw plugin commands", () => {
  const cli = join(root, ".test-build/src/cli/main.js");
  function ssw(stateDir: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], {
        env: { ...process.env, SSW_STATE_DIR: stateDir }, stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("exit", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
  }

  it("installs, runs interactive commands without losing concurrent credential changes, checks and removes a plugin", async () => {
    const state = tempDir();
    const install = await ssw(state, "plugin", "install", sample);
    assert.equal(install.code, 0, install.stderr);
    assert.match(install.stdout, /Installed sample 1\.0\.0/);
    assert.equal((await ssw(state, "plugin", "run", "sample", "seed")).code, 0);
    const pluginState = pluginStateDir(resolvePaths({ SSW_STATE_DIR: state }), "sample");
    const connects = await Promise.all([1, 2, 3].map((n) => ssw(state, "plugin", "run", "sample", "connect", "--account", `user${n}`)));
    assert.deepEqual(connects.map((result) => result.code), [0, 0, 0], connects.map((result) => result.stderr).join(""));
    assert.equal(JSON.parse(readFileSync(join(pluginState, "account.json"), "utf8")).generation, 3, "every change saw the previous generation");
    const check = await ssw(state, "plugin", "check", sample, "--url", "sample://records/one", "--state-dir", pluginState);
    assert.equal(check.code, 0, check.stdout);
    assert.doesNotMatch(check.stdout, /FAIL/);
    const list = JSON.parse((await ssw(state, "plugin", "list", "--json")).stdout) as Array<{ name: string; files: string }>;
    assert.deepEqual(list.map((row) => [row.name, row.files]), [["sample", "intact"]]);
    assert.equal((await ssw(state, "plugin", "disable", "sample")).code, 0);
    assert.equal(readInstalled(resolvePaths({ SSW_STATE_DIR: state }))["sample"]?.enabled, false);
    assert.equal((await ssw(state, "plugin", "remove", "sample")).code, 0);
    assert.deepEqual(readInstalled(resolvePaths({ SSW_STATE_DIR: state })), {});
    assert.ok(existsSync(join(pluginState, "account.json")), "removal keeps the plugin's state unless --purge is given");
    const failed = await ssw(state, "plugin", "run", "sample", "connect");
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /No plugin named sample/);
  });
});

describe("item context bounds", () => {
  it("leaves out entries over the per-item or total limit and reports it", async () => {
    const { boundItemContext, ITEM_CONTEXT_LIMITS } = await import("../src/plugin/protocol.js");
    const small = { key: "a", projection: "x" };
    assert.deepEqual(boundItemContext([small]), { itemContext: [small], itemContextComplete: true });
    const big = { key: "b", projection: "y".repeat(ITEM_CONTEXT_LIMITS.itemBytes) };
    assert.deepEqual(boundItemContext([small, big]), { itemContext: [small], itemContextComplete: false });
    const chunk = (key: string) => ({ key, projection: "z".repeat(ITEM_CONTEXT_LIMITS.itemBytes - 100) });
    const many = Array.from({ length: Math.ceil(ITEM_CONTEXT_LIMITS.totalBytes / ITEM_CONTEXT_LIMITS.itemBytes) + 2 }, (_, i) => chunk(`k${i}`));
    const bounded = boundItemContext(many);
    assert.equal(bounded.itemContextComplete, false);
    assert.ok(Buffer.byteLength(JSON.stringify(bounded.itemContext)) <= ITEM_CONTEXT_LIMITS.totalBytes + bounded.itemContext.length + 2);
  });
});
