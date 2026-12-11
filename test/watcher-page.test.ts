// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { WatcherRoutes } from "../src/adapters/openchamber/watcher-routes.js";
import {
  attention, authBadge, belongsTo, syncLines, watchTotals, connectionTitle, readableLabel, budgetBar, canAuthorize, canStop, daemonTone, formatUptime, prunePreview, quoteArg, settingsRows, sourceRows,
  stepView, supervisorLine, typeRows, typeSummary, webUrl, type WatcherOverview,
} from "../src/adapters/watcher-view.js";
import { PluginError, type InProcessContext, type InProcessPlugin } from "../src/plugin/inProcess.js";
import { loadManifest } from "../src/plugin/manifest.js";
import { PLUGIN_ERR, type Manifest } from "../src/plugin/protocol.js";
import type { ConnectionView, DaemonInfo, SourceView } from "../src/protocol/methods.js";
import { connectDaemon } from "../src/protocol/client.js";
import { FakeSource, startHarness, type Harness } from "./helpers.js";
import { FakeClock } from "../src/core/clock.js";
import { ERR, RemoteError } from "../src/protocol/connection.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

function connection(partial: Partial<ConnectionView> = {}): ConnectionView {
  return {
    id: "github:github.com/alice", source: "github", label: "alice", server: "github.com", account: "alice", covers: [], types: ["github.pr"],
    auth: { state: "ready", message: null, lastOkAt: null }, budget: null, counts: { byType: {} }, watches: 0, ...partial,
  };
}

function source(partial: Partial<SourceView> = {}): SourceView {
  return { id: "github", kind: "builtin", label: "GitHub", version: null, state: "running", enabled: true, types: ["github.pr"], connections: 1, ...partial };
}

const info = (supervisor: Partial<DaemonInfo["supervisor"]> = {}): DaemonInfo => ({
  release: "0.6.28", protocol: 1, pid: 1, node: "v22", startedAt: "", uptimeS: 0, clients: 1, settings: {},
  supervisor: { kind: "detached", restart: "respawn", restartsAfterStop: false, ...supervisor },
});

describe("watcher page view", () => {
  it("formats uptime, auth badges and the status dot", () => {
    assert.equal(formatUptime(42), "42s");
    assert.equal(formatUptime(3 * 3600 + 120), "3h 2m");
    assert.equal(formatUptime(2 * 86_400 + 3600), "2d 1h");
    assert.deepEqual(authBadge("signin_required"), { label: "needs sign-in", tone: "warning" });
    assert.deepEqual(authBadge("denied"), { label: "denied", tone: "error" });
    assert.equal(authBadge("unknown").label, "unknown");
    const totals = { sessions: 1, watches: 58, active: 43, collectors: 2, overdue: 0, pending: 0, problems: 0 };
    const base: WatcherOverview = { info: info(), totals, sources: [], connections: [] };
    assert.equal(daemonTone(base), "success");
    assert.equal(daemonTone({ ...base, totals: { ...totals, overdue: 1, problems: 1 } }), "success", "a running daemon stays green");
    assert.equal(daemonTone(undefined), "error");
    assert.deepEqual(attention({ ...base, totals: { ...totals, problems: 2 } }), [{ label: "2 need sign-in", tone: "warning" }]);
    assert.equal(watchTotals(totals), "58 watches · 43 active");
    assert.deepEqual(syncLines([{ repo: "o/a", result: "upgraded", name: "a", previous: "1.0.0", version: "1.1.0" }, { repo: "o/b", result: "failed", error: "HTTP 404" }]),
      [{ text: "a: 1.0.0 → 1.1.0", tone: "success" }, { text: "o/b: HTTP 404", tone: "error" }]);
  });

  it("describes the supervisor and when stop is refused", () => {
    const launchd = info({ kind: "launchd", restart: "supervisor", restartsAfterStop: true });
    assert.match(supervisorLine(launchd), /launchd/);
    assert.equal(canStop(launchd), false);
    assert.match(supervisorLine(info({ startedBy: "client", service: { manager: "launchd", installed: false, path: "/x", restartsAfterExit: true } })), /on demand by client · no login service/);
  });

  it("groups connections under their source with watches, overdue and problems", () => {
    const alice = connection({ watches: 3, counts: { byType: { "github.pr": { active: 2, sleeping: 0, idle: 1, done: 0, disabled: 0, blocked: 0, degraded: 0, overdue: 1 } } } });
    const bob = connection({ id: "github:github.com/bob", label: "bob", account: "bob", watches: 1, auth: { state: "signin_required", message: "x", lastOkAt: null },
      problem: { state: "signin_required", message: "Sign in", since: "", fix: "gh auth login" } });
    const jira = connection({ id: "jira:corp/me", source: "jira", label: "me" });
    const rows = sourceRows({ sources: [source(), source({ id: "plugin:jira", kind: "plugin", label: "Jira", version: "1.0.0", enabled: false })], connections: [alice, bob, jira] });
    assert.equal(rows[0]!.connections.length, 2);
    assert.equal(rows[0]!.summary, "4 watches · 1 overdue · 1 needs sign-in");
    assert.equal(rows[1]!.kind, "plugin");
    assert.deepEqual(rows[1]!.state, { label: "disabled", tone: "muted" });
    assert.ok(belongsTo(rows[1]!.source, jira));
    assert.deepEqual(typeRows(alice).map(typeSummary), ["2 active · 1 idle · 1 overdue"]);
    assert.equal(canAuthorize(alice), false);
    assert.equal(canAuthorize(bob), true);
    assert.equal(canAuthorize(connection({ auth: { state: "denied", message: null, lastOkAt: null }, signIn: { authorize: false } })), false);
  });

  it("turns budgets, steps, settings and prune previews into display values", () => {
    assert.equal(budgetBar(null), null);
    assert.deepEqual(budgetBar({ used: 0, remaining: 500, limit: 5000, resetAt: null }), { percent: 90, label: "4500 / 5000 calls", tone: "error" });
    assert.equal(budgetBar({ used: 7, remaining: null, limit: null, resetAt: null })?.label, "7 calls this hour");
    assert.deepEqual(stepView({ kind: "command", argv: ["gh", "auth", "login", "--hostname", "git corp"] }),
      { kind: "command", command: "gh auth login --hostname 'git corp'", label: "Run this in a terminal" });
    assert.equal(quoteArg("it's"), `'it'\\''s'`);
    assert.deepEqual(stepView({ kind: "device_code", verificationUri: "https://x/device", userCode: "AB-12", expiresAt: 1 }), { kind: "code", url: "https://x/device", code: "AB-12", expiresAt: 1 });
    assert.equal(webUrl("javascript:alert(1)"), null);
    assert.equal(connectionTitle(connection({ label: `corp:${"a".repeat(40)}:jira:me`, account: `corp:${"a".repeat(40)}:jira:me`, server: null })).title, "corp:jira:me");
    assert.equal(readableLabel("b".repeat(64)), `${"b".repeat(12)}…`);
    assert.deepEqual(settingsRows({ pollSeconds: { "b.t": 60, "a.t": 30 }, a: "x" }), [{ key: "a", value: "x" }, { key: "pollSeconds.a.t", value: "30" }, { key: "pollSeconds.b.t", value: "60" }]);
    assert.deepEqual(prunePreview({ finished: [{ watch: "w1" }, { watch: "w2" }], "session-gone": [] }), { total: 2, groups: [{ reason: "finished", count: 2 }], watches: ["w1", "w2"] });
  });
});

/** A plugin whose accounts need sign-in; signing in shows a device code and waits for approval. */
class AuthPlugin implements InProcessPlugin {
  readonly manifest: Manifest;
  ready = new Set<string>();
  approve: (() => void) | undefined;

  constructor() {
    this.manifest = { ...loadManifest(join(process.cwd(), "examples/plugin-sample")).manifest, name: "fake" };
  }

  initialize(): unknown {
    return { name: "fake", version: this.manifest.version, sources: this.manifest.sources.map((s) => s.type), capabilities: { accountsDescribe: true, authorize: true } };
  }

  async handle(method: string, params: Record<string, unknown>, context: InProcessContext): Promise<unknown> {
    if (method === "accounts.describe") {
      return { accounts: [{ account: "alice", label: "alice", state: this.ready.has("alice") ? "ready" : "signin_required", signIn: { authorize: true } }] };
    }
    if (method === "shutdown") return {};
    if (method !== "authorize") throw new PluginError(PLUGIN_ERR.method, `Unknown method ${method}`);
    const requestId = String(params["requestId"]);
    context.notify("authorize.progress", { requestId, step: { kind: "device_code", verificationUri: "https://fake.example/device", userCode: "WXYZ-1234", expiresAt: Date.now() + 600_000 } });
    await new Promise<void>((resolve, reject) => {
      this.approve = resolve;
      context.signal.addEventListener("abort", () => reject(new PluginError(PLUGIN_ERR.cancelled, "Cancelled")), { once: true });
    });
    this.ready.add("alice");
    return { account: "alice", state: "ready" };
  }
}

describe("watcher page routes", () => {
  let h: Harness;
  let plugin: AuthPlugin;
  let routes: WatcherRoutes;
  const get = (path: string) => routes.handle("GET", new URL(path, "http://service"), "");
  const post = (path: string, body?: unknown) => routes.handle("POST", new URL(path, "http://service"), body === undefined ? "" : JSON.stringify(body));

  beforeEach(async () => {
    plugin = new AuthPlugin();
    h = await startHarness(undefined, [], { builtIns: [{ plugin, label: "Fake" }] });
    routes = new WatcherRoutes(async () => (await connectDaemon({ role: "ui", client: "test-page", paths: h.paths })).connection, 2000);
  });

  afterEach(async () => {
    routes.close();
    await h.cleanup();
  });

  it("reads the overview: daemon, totals, sources and connections", async () => {
    const result = await get("/watcher");
    assert.equal(result.status, 200);
    const overview = result.data as WatcherOverview;
    assert.equal(overview.info.protocol, 1);
    assert.equal(typeof overview.totals.watches, "number");
    assert.ok(overview.sources.some((s) => s.label === "Fake"));
    assert.equal(overview.connections.find((c) => c.id === "fake:alice")?.auth.state, "signin_required");
    assert.equal((await get("/watcher/nope")).status, 404);
    assert.equal((await post("/watcher/prune", { dryRun: false })).status, 400, "an applied prune names the previewed watches");
  });

  it("signs a connection in: device code, then done, and the change wakes the page", async () => {
    await get("/watcher");
    const { revision } = (await get("/watcher/changed?after=-1")).data as { revision: number };
    const started = (await post("/watcher/authorize", { id: "fake:alice" })).data as { authorization: string };
    const first = (await get(`/watcher/authorize/${started.authorization}?after=0`)).data as { steps: Array<{ kind: string; userCode?: string }>; next: number };
    assert.equal(first.steps[0]?.kind, "device_code");
    assert.equal(first.steps[0]?.userCode, "WXYZ-1234");
    const changed = get(`/watcher/changed?after=${revision}`);
    plugin.approve!();
    let ended = false;
    let after = first.next;
    const kinds: string[] = [];
    while (!ended) {
      const next = (await get(`/watcher/authorize/${started.authorization}?after=${after}`)).data as { steps: Array<{ kind: string }>; next: number; ended: boolean };
      kinds.push(...next.steps.map((s) => s.kind));
      after = next.next;
      ended = next.ended;
    }
    assert.equal(kinds.at(-1), "done");
    assert.ok(((await changed).data as { revision: number }).revision > revision, "connection.changed bumps the revision");
    const overview = (await get("/watcher")).data as WatcherOverview;
    assert.equal(overview.connections.find((c) => c.id === "fake:alice")?.auth.state, "ready");
  });

  it("cancels a running sign-in", async () => {
    const started = (await post("/watcher/authorize", { id: "fake:alice" })).data as { authorization: string };
    await get(`/watcher/authorize/${started.authorization}?after=0`);
    assert.deepEqual((await post(`/watcher/authorize/${started.authorization}/cancel`)).data, { cancelled: true });
    let last: { steps: Array<{ kind: string; message?: string }>; ended: boolean } = { steps: [], ended: false };
    let after = 1;
    while (!last.ended) {
      last = (await get(`/watcher/authorize/${started.authorization}?after=${after}`)).data as typeof last & { next: number };
      after = (last as unknown as { next: number }).next;
    }
    assert.equal(last.steps.at(-1)?.kind, "failed");
  });

  it("disables and enables a source, and previews and applies a prune", async () => {
    const id = ((await get("/watcher")).data as WatcherOverview).sources.find((s) => s.label === "Fake")!.id;
    assert.equal(((await post("/watcher/sources/disable", { id })).data as SourceView).enabled, false);
    assert.equal(((await post("/watcher/sources/enable", { id })).data as SourceView).enabled, true);
    const preview = await post("/watcher/prune", { dryRun: true });
    assert.equal(preview.status, 200);
    assert.equal((preview.data as { dryRun: boolean }).dryRun, true);
    const refreshed = await post("/watcher/refresh");
    assert.equal(refreshed.status, 200);
  });

  it("refuses plugins.sync without a plugin list and to adapters", async () => {
    assert.deepEqual((await post("/watcher/plugins/sync")).data, { running: true });
    let state = (await get("/watcher/plugins/sync")).data as { running: boolean; error?: string };
    for (let i = 0; state.running && i < 50; i++) {
      await new Promise((r) => setTimeout(r, 20));
      state = (await get("/watcher/plugins/sync")).data as typeof state;
    }
    assert.match(state.error ?? "", /No plugin list/);
    const adapter = (await connectDaemon({ role: "adapter", client: "test-adapter", paths: h.paths })).connection;
    try {
      await assert.rejects(adapter.request("plugins.sync", {}), (error: Error) => error instanceof RemoteError && error.code === ERR.unauthorized);
    } finally {
      adapter.close();
    }
  });
});

describe("plugins.sync", () => {
  it("syncs the configured list and reports each plugin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ssw-sync-"));
    writeFileSync(join(dir, "plugins.json"), JSON.stringify({ plugins: [] }));
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ pluginList: join(dir, "plugins.json") }));
    const h = await startHarness({ dir, clock: new FakeClock(), source: new FakeSource() });
    const cli = (await connectDaemon({ role: "cli", client: "test", paths: h.paths })).connection;
    try {
      assert.deepEqual(await cli.request("plugins.sync", {}), { list: join(dir, "plugins.json"), outcomes: [], reloaded: false });
    } finally {
      cli.close();
      await h.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

