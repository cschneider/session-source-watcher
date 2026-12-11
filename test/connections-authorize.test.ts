// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Logger } from "../src/daemon/log.js";
import { PluginError, type InProcessContext, type InProcessPlugin } from "../src/plugin/inProcess.js";
import { installPlugin } from "../src/plugin/install.js";
import { loadManifest } from "../src/plugin/manifest.js";
import { GitHubPlugin } from "../src/sources/github/plugin.js";
import { PLUGIN_ERR, type Manifest } from "../src/plugin/protocol.js";
import type { Connection } from "../src/protocol/connection.js";
import { RemoteError } from "../src/protocol/connection.js";
import type { ConnectionAuthorizeProgress, ConnectionAuthorizeStarted, ConnectionChange, ConnectionView } from "../src/protocol/methods.js";
import { FakeAdapter, ssw, startHarness, user, type Harness } from "./helpers.js";

const USER_CODE = "WXYZ-1234";

/** A source plugin whose sign-in shows a device code, a browser URL or a command, then waits for approval. */
class AuthPlugin implements InProcessPlugin {
  readonly manifest: Manifest;
  /** Account name to flow. */
  flows: Record<string, "device_code" | "browser" | "command"> = { alice: "device_code", bob: "browser", carol: "command" };
  ready = new Set<string>();
  approve: (() => void) | undefined;
  aborted = 0;
  authorizes = 0;

  constructor() {
    const manifest = loadManifest(join(process.cwd(), "examples/plugin-sample")).manifest;
    this.manifest = { ...manifest, name: "fake" };
  }

  initialize(): unknown {
    return { name: "fake", version: this.manifest.version, sources: this.manifest.sources.map((source) => source.type), capabilities: { accountsDescribe: true, authorize: true } };
  }

  async handle(method: string, params: Record<string, unknown>, context: InProcessContext): Promise<unknown> {
    if (method === "accounts.describe") {
      return { accounts: Object.keys(this.flows).map((account) => ({
        account, label: account, state: this.ready.has(account) ? "ready" : "signin_required",
        signIn: { authorize: true, command: ["fake", "login", account] },
      })) };
    }
    if (method === "shutdown") return {};
    if (method !== "authorize") throw new PluginError(PLUGIN_ERR.method, `Unknown method ${method}`);
    this.authorizes++;
    const account = String(params["account"]);
    const requestId = String(params["requestId"]);
    const flow = this.flows[account];
    if (!flow) throw new PluginError(PLUGIN_ERR.params, `Unknown account ${account}`);
    const step = flow === "device_code" ? { kind: "device_code", verificationUri: "https://fake.example/device", userCode: USER_CODE, expiresAt: Date.now() + 600_000 }
      : flow === "browser" ? { kind: "browser", url: "https://fake.example/oauth?state=s" }
      : { kind: "command", argv: ["fake", "login", account], message: `Sign in as ${account}` };
    context.notify("authorize.progress", { requestId, step });
    context.notify("authorize.progress", { requestId, step: { kind: "waiting", message: "Waiting for approval" } });
    await new Promise<void>((resolve, reject) => {
      this.approve = resolve;
      context.signal.addEventListener("abort", () => {
        this.aborted++;
        reject(new PluginError(PLUGIN_ERR.cancelled, "Cancelled"));
      }, { once: true });
    });
    this.ready.add(account);
    context.notify("authorize.progress", { requestId, step: { kind: "done" } });
    return { account, state: "ready" };
  }
}

class Steps {
  readonly received: ConnectionAuthorizeProgress[] = [];
  private waiters: Array<() => void> = [];

  constructor(connection: Connection) {
    connection.onNotification = (method, params) => {
      if (method !== "connection.authorize.progress") return;
      this.received.push(params as ConnectionAuthorizeProgress);
      for (const waiter of this.waiters.splice(0)) waiter();
    };
  }

  async until(kind: string): Promise<ConnectionAuthorizeProgress> {
    const deadline = Date.now() + 5000;
    for (;;) {
      const found = this.received.find((progress) => progress.step.kind === kind);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`no ${kind} step; got ${this.received.map((p) => p.step.kind).join(", ")}`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  }
}

describe("connections.authorize", () => {
  let h: Harness;
  let plugin: AuthPlugin;
  const lines: string[] = [];
  const logger: Logger = { info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m) };

  beforeEach(async () => {
    lines.length = 0;
    plugin = new AuthPlugin();
    h = await startHarness(undefined, [], { builtIns: [{ plugin, label: "Fake" }], logger });
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it("streams a device code to the requesting client only, then marks the connection ready and reports the recovery", async () => {
    const cli = await user(h.paths);
    const other = await user(h.paths);
    try {
      const before = await cli.request<ConnectionView[]>("connections.list");
      assert.equal(before.find((c) => c.id === "fake:alice")?.auth.state, "signin_required");
      const changes: ConnectionChange[] = [];
      const steps = new Steps(cli);
      const otherSteps = new Steps(other);
      other.onNotification = (method, params) => {
        if (method === "connection.changed") changes.push(params as ConnectionChange);
        else if (method === "connection.authorize.progress") otherSteps.received.push(params as ConnectionAuthorizeProgress);
      };
      await other.request("connections.observe");

      const started = await cli.request<ConnectionAuthorizeStarted>("connections.authorize", { id: "FAKE:alice" });
      assert.equal(started.id, "fake:alice");
      const code = await steps.until("device_code");
      assert.equal(code.authorization, started.authorization);
      assert.deepEqual(code.step, { ...code.step, kind: "device_code", userCode: USER_CODE, verificationUri: "https://fake.example/device" });
      await steps.until("waiting");
      await assert.rejects(cli.request("connections.authorize", { id: "fake:alice" }), (error: Error) => error instanceof RemoteError && /already running/.test(error.message));

      plugin.approve!();
      await steps.until("done");
      assert.deepEqual(steps.received.map((p) => p.step.kind), ["device_code", "waiting", "done"], "one terminal step, from the daemon");
      assert.equal(otherSteps.received.length, 0, "steps go to the requesting client only");
      const after = await cli.request<ConnectionView[]>("connections.list");
      assert.equal(after.find((c) => c.id === "fake:alice")?.auth.state, "ready");
      assert.ok(changes.some((change) => change.id === "fake:alice" && change.kind === "recovered"), JSON.stringify(changes));
      assert.ok(!lines.join("\n").includes(USER_CODE), "the user code is never logged");
      assert.ok(lines.some((line) => line === "connections.authorize fake:alice ready"));
    } finally {
      cli.close();
      other.close();
    }
  });

  it("shows a command step with its label and never runs it; shows a browser URL; cancels on request and on disconnect", async () => {
    const cli = await user(h.paths);
    try {
      const steps = new Steps(cli);
      await cli.request("connections.authorize", { id: "fake:carol" });
      const command = await steps.until("command");
      assert.deepEqual(command.step, { kind: "command", argv: ["fake", "login", "carol"], label: "Sign in as carol" });
      assert.equal(await cli.request<{ cancelled: boolean }>("connections.authorize.cancel", { id: "fake:carol" }).then((r) => r.cancelled), true);
      const failed = await steps.until("failed");
      assert.deepEqual(failed.step, { kind: "failed", message: "Cancelled" });
      assert.equal(plugin.aborted, 1);
      assert.equal(plugin.ready.has("carol"), false);

      await cli.request("connections.authorize", { id: "fake:bob" });
      const browser = await steps.until("browser");
      assert.deepEqual(browser.step, { kind: "browser", url: "https://fake.example/oauth?state=s" });
    } finally {
      cli.close();
    }
    const deadline = Date.now() + 5000;
    while (plugin.aborted < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(plugin.aborted, 2, "a disconnect cancels the sign-in nobody can see any more");
    const again = await user(h.paths);
    try {
      assert.deepEqual(await again.request("connections.authorize.cancel", { id: "fake:bob" }), { cancelled: false });
    } finally {
      again.close();
    }
  });

  it("refuses bound agent adapters and unknown connections", async () => {
    const adapter = await FakeAdapter.connect(h.paths);
    const cli = await user(h.paths);
    try {
      await assert.rejects(adapter.request("connections.authorize", { id: "fake:alice" }), { code: -32001 });
      await assert.rejects(adapter.request("connections.authorize.cancel", { id: "fake:alice" }), { code: -32001 });
      await assert.rejects(cli.request("connections.authorize", { id: "fake:nobody" }), (error: Error) => error instanceof RemoteError && /No connection/.test(error.message));
    } finally {
      adapter.close();
      cli.close();
    }
  });

  it("signs in through an installed plugin named like a built-in, not the built-in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ssw-auth-plugin-"));
    try {
      const copy = join(dir, "fake-plugin");
      cpSync(join(process.cwd(), "examples/plugin-sample"), copy, { recursive: true });
      const manifest = JSON.parse(readFileSync(join(copy, "plugin.json"), "utf8")) as { name: string };
      manifest.name = "fake";
      writeFileSync(join(copy, "plugin.json"), JSON.stringify(manifest));
      const main = join(copy, "main.mjs");
      writeFileSync(main, readFileSync(main, "utf8").replace('const NAME = "sample";', 'const NAME = "fake";'));
      installPlugin(h.paths, copy, []);
      await h.daemon.plugins.reload();
      const cli = await user(h.paths);
      try {
        const steps = new Steps(cli);
        const connections = await cli.request<ConnectionView[]>("connections.list");
        const own = connections.find((c) => c.source === "plugin:fake");
        assert.ok(own, connections.map((c) => c.id).join(", "));
        await cli.request("connections.authorize", { id: own.id });
        const code = await steps.until("device_code");
        assert.equal(code.step.kind === "device_code" && code.step.verificationUri, "sample://records/device", "the installed plugin's own sign-in");
        assert.equal(plugin.authorizes, 0, "the built-in fake plugin is not asked");
        await cli.request("connections.authorize.cancel", { id: own.id });
        await steps.until("failed");
      } finally {
        cli.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts no sign-in when the requester disconnects while connections are listed", async () => {
    const sources = h.daemon.sources;
    const list = sources.connections.bind(sources);
    let release: () => void = () => {};
    let listing = false;
    sources.connections = async (...args: Parameters<typeof list>) => {
      listing = true;
      await new Promise<void>((resolve) => (release = resolve));
      return list(...args);
    };
    const cli = await user(h.paths);
    const pending = cli.request("connections.authorize", { id: "fake:alice" }).catch(() => undefined);
    const deadline = Date.now() + 5000;
    while (!listing && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    cli.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    sources.connections = list;
    release();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(plugin.authorizes, 0, "no orphaned sign-in");
    const again = await user(h.paths);
    try {
      const steps = new Steps(again);
      await again.request("connections.authorize", { id: "fake:alice" });
      await steps.until("device_code");
      await again.request("connections.authorize.cancel", { id: "fake:alice" });
      await steps.until("failed");
    } finally {
      again.close();
    }
  });

  it("ssw connections authorize shows why it failed when the daemon goes away", async () => {
    let waiting: () => void = () => {};
    const shown = new Promise<void>((resolve) => (waiting = resolve));
    const run = ssw(["connections", "authorize", "fake:alice"], { SSW_STATE_DIR: h.dir }, (stdout) => {
      if (stdout.includes("Waiting for approval")) waiting();
    });
    await shown;
    await h.daemon.stop();
    const result = await run;
    assert.equal(result.code, 1);
    assert.match(result.stdout, /Sign-in failed: The daemon closed the connection/);
  });

  it("does not send a sign-in that was cancelled before it started", async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(h.daemon.plugins.authorize("fake", "alice", () => {}, { signal: cancelled.signal }),
      (error: Error) => error instanceof RemoteError && error.code === PLUGIN_ERR.cancelled);
    assert.equal(plugin.authorizes, 0);
  });
});

describe("GitHub authorize", () => {
  it("waits for a sign-in on the connection's own host, not another host of the same login", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ssw-gh-auth-"));
    try {
      const github = new GitHubPlugin({
        accountsFile: join(dir, "github-accounts.json"),
        cliAccounts: () => [{ host: "github.com", login: "me" }, { host: "ghe.example.com", login: "me" }],
        token: async (host) => host === "github.com" ? "token" : undefined,
      });
      const notes: Array<Record<string, unknown>> = [];
      const context = { signal: new AbortController().signal, notify: (_method: string, params: Record<string, unknown>) => notes.push(params) };
      github.initialize({});
      const result = await github.handle("authorize", { requestId: "1-1", account: "me", server: "ghe.example.com", deadline: Date.now() + 1 }, context) as { state: string };
      assert.equal(result.state, "failed", "a token on github.com does not sign ghe.example.com in");
      const commands = notes.map((note) => note["step"] as { kind: string; argv?: string[] }).filter((step) => step.kind === "command");
      assert.deepEqual(commands.map((step) => step.argv), [["gh", "auth", "login", "--hostname", "ghe.example.com"]]);
      const any = await github.handle("authorize", { requestId: "1-2", account: "me", deadline: Date.now() + 1 }, context) as { state: string };
      assert.equal(any.state, "ready", "without a server, any host of the login");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
