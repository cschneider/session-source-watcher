// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Logger } from "../src/daemon/log.js";
import { PluginError, type InProcessContext, type InProcessPlugin } from "../src/plugin/inProcess.js";
import { loadManifest } from "../src/plugin/manifest.js";
import { PLUGIN_ERR, type Manifest } from "../src/plugin/protocol.js";
import type { Connection } from "../src/protocol/connection.js";
import { RemoteError } from "../src/protocol/connection.js";
import type { ConnectionAuthorizeProgress, ConnectionAuthorizeStarted, ConnectionChange, ConnectionView } from "../src/protocol/methods.js";
import { FakeAdapter, startHarness, user, type Harness } from "./helpers.js";

const USER_CODE = "WXYZ-1234";

/** A source plugin whose sign-in shows a device code, a browser URL or a command, then waits for approval. */
class AuthPlugin implements InProcessPlugin {
  readonly manifest: Manifest;
  /** Account name to flow. */
  flows: Record<string, "device_code" | "browser" | "command"> = { alice: "device_code", bob: "browser", carol: "command" };
  ready = new Set<string>();
  approve: (() => void) | undefined;
  aborted = 0;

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
});
