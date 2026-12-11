// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakeClock } from "../src/core/clock.js";
import type { AccountRef, Canonical } from "../src/core/source.js";
import { installPlugin, pluginStateDir } from "../src/plugin/install.js";
import { RemoteError } from "../src/protocol/connection.js";
import type { ConnectionView, SourceView, WatchView } from "../src/protocol/methods.js";
import { FakeAdapter, FakeSource, startHarness, user, type Harness } from "./helpers.js";

/** A built-in source shaped like GitHub's: the locator names a host, the owner selects the account. */
class FakeGitHub extends FakeSource {
  override readonly type = "github.issue";

  override canonicalize(input: unknown): Canonical<{ name: string }> {
    const raw = typeof input === "string" ? input : String((input as { url?: string }).url);
    const match = /^gh:\/\/([\w.-]+)\/([\w-]+)\/([\w-]+)$/.exec(raw);
    if (!match) throw new Error(`Not a fake GitHub resource: ${raw}`);
    const [, host, owner, name] = match;
    return { key: `${host}/${owner}/${name}`, locator: { name: name!, host, owner } as { name: string }, url: `https://${host}/${owner}/${name}` };
  }

  override async resolveAccount(locator?: { name: string }): Promise<string | AccountRef> {
    const { host, owner } = locator as unknown as { host: string; owner: string };
    if (host === "git.corp.example.com") return "corp-user";
    return owner === "work" ? "work-user" : "oss-user";
  }
}

const find = (connections: ConnectionView[], id: string) => {
  const found = connections.find((connection) => connection.id === id);
  assert.ok(found, `connection ${id} in ${connections.map((c) => c.id).join(", ")}`);
  return found;
};

describe("sources and connections", () => {
  let h: Harness;
  let dir: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "ssw-sources-"));
    h = await startHarness({ dir, clock: new FakeClock(), source: new FakeGitHub() }, [], { plugins: { timings: { idleMs: 60_000 } } });
  });

  afterEach(async () => {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  it("splits GitHub by host and account, counts collectors and lists mapped accounts without watches", async () => {
    writeFileSync(join(h.paths.stateDir, "github-accounts.json"), JSON.stringify({ accounts: {
      "git.corp.example.com": "corp-user", "github.com/work": "work-user", "github.com/later": "later-user",
    } }));
    const chat = await FakeAdapter.connect(h.paths, "chat");
    const cli = await user(h.paths);
    try {
      await chat.request("watch.add", { source: "gh://git.corp.example.com/team/a" });
      await chat.request("watch.add", { source: "gh://github.com/work/b" });
      await chat.request("watch.add", { source: "gh://github.com/oss/c" });
      const paused = await chat.request<WatchView>("watch.add", { source: "gh://github.com/oss/d" });
      await chat.request("watch.pause", { watch: paused.id });

      let connections = await cli.request<ConnectionView[]>("connections.list");
      assert.deepEqual(connections.map((c) => c.id), [
        "github:git.corp.example.com/corp-user", "github:github.com/later-user", "github:github.com/oss-user", "github:github.com/work-user",
      ]);
      const oss = find(connections, "github:github.com/oss-user");
      assert.equal(oss.server, "github.com");
      assert.equal(oss.watches, 2);
      assert.deepEqual(oss.counts.byType["github.issue"], { active: 1, sleeping: 0, idle: 1, done: 0, blocked: 0, degraded: 0, overdue: 0 });
      assert.equal(oss.auth.state, "unknown");
      assert.deepEqual(find(connections, "github:git.corp.example.com/corp-user").covers, ["git.corp.example.com"]);
      const later = find(connections, "github:github.com/later-user");
      assert.deepEqual(later.covers, ["github.com/later"]);
      assert.equal(later.watches, 0);
      assert.deepEqual(later.counts.byType, {});

      // After a read: ready with the time of the last complete read.
      await h.daemon.collect();
      connections = await cli.request<ConnectionView[]>("connections.list");
      assert.equal(find(connections, "github:github.com/oss-user").auth.state, "ready");
      assert.ok(find(connections, "github:github.com/oss-user").auth.lastOkAt);

      // The polling window ends: sleeping; no read for hours: overdue.
      h.clock.advance(4 * 3_600_000);
      connections = await cli.request<ConnectionView[]>("connections.list");
      assert.deepEqual(find(connections, "github:github.com/oss-user").counts.byType["github.issue"],
        { active: 0, sleeping: 1, idle: 1, done: 0, blocked: 0, degraded: 0, overdue: 1 });

      // An auth failure needs sign-in on each account that read with it.
      h.source.fail = { kind: "auth", message: "Bad credentials" };
      await h.daemon.collect();
      connections = await cli.request<ConnectionView[]>("connections.list");
      const failed = find(connections, "github:github.com/work-user");
      assert.equal(failed.auth.state, "signin_required");
      assert.match(failed.auth.message ?? "", /Bad credentials/);

      h.source.fail = undefined;
      const reload = await cli.request<{ accounts: number }>("sources.accountsReload", { id: "github" });
      assert.equal(reload.accounts, 3);
      await h.daemon.collect();
      connections = await cli.request<ConnectionView[]>("connections.list");
      assert.equal(find(connections, "github:github.com/work-user").auth.state, "ready");

      const sources = await chat.request<SourceView[]>("sources.list");
      assert.deepEqual(sources.map((s) => [s.id, s.kind, s.enabled, s.connections]), [["github", "builtin", true, 4]]);
      assert.ok(sources[0]!.types.includes("github.issue"));
    } finally {
      chat.close();
      cli.close();
    }
  });

  it("disables and enables GitHub persistently, with user authority only", async () => {
    const chat = await FakeAdapter.connect(h.paths, "chat");
    const cli = await user(h.paths);
    try {
      await chat.request("watch.add", { source: "gh://github.com/oss/a" });
      await h.daemon.collect();
      const reads = h.source.reads;

      await assert.rejects(chat.request("sources.disable", { id: "github" }), (error: RemoteError) => /user authority/.test(error.message));
      await assert.rejects(chat.request("sources.accountsReload", { id: "github" }),
        (error: RemoteError) => /user authority/.test(error.message));
      const disabled = await cli.request<SourceView>("sources.disable", { id: "github" });
      assert.equal(disabled.enabled, false);
      assert.equal(disabled.state, "disabled");
      await assert.rejects(chat.request("watch.add", { source: "gh://github.com/oss/b" }), (error: RemoteError) => /GitHub source is disabled/.test(error.message));
      await assert.rejects(cli.request("source.read", { source: "gh://github.com/oss/b" }), (error: RemoteError) => /GitHub source is disabled/.test(error.message));
      h.clock.advance(3_600_000);
      await h.daemon.collect();
      assert.equal(h.source.reads, reads, "no reads while disabled");
      assert.equal(find(await cli.request<ConnectionView[]>("connections.list"), "github:github.com/oss-user").auth.state, "none");
    } finally {
      chat.close();
      cli.close();
    }

    // Persists across a restart.
    await h.daemon.stop();
    h = await startHarness({ dir, clock: h.clock, source: h.source }, [], { plugins: false });
    const cli2 = await user(h.paths);
    try {
      assert.equal((await cli2.request<SourceView[]>("sources.list"))[0]!.enabled, false);
      const reads = h.source.reads;
      await cli2.request("sources.enable", { id: "github" });
      await h.daemon.collect();
      assert.equal(h.source.reads, reads + 1, "reads resume once enabled");
    } finally {
      cli2.close();
    }
  });

  it("lists plugin sources and accounts, including accounts without watches, and keeps the plugins.* aliases", async () => {
    installPlugin(h.paths, join(process.cwd(), "examples/plugin-sample"), [{ type: "github.pull_request", hosts: ["https://github.com"] }]);
    const stateDir = pluginStateDir(h.paths, "sample");
    writeFileSync(join(stateDir, "account.json"), JSON.stringify({ account: "tester", generation: 1 }));
    writeFileSync(join(stateDir, "records.json"), JSON.stringify({
      one: { state: "open", status: "Open", title: "Record", assignees: [], labels: [], priority: "high", priorityScore: 7, dueDate: null,
        updated: 1000, notes: [] },
    }));
    await h.daemon.plugins.reload();
    const chat = await FakeAdapter.connect(h.paths, "chat");
    const cli = await user(h.paths);
    try {
      await chat.request("watch.add", { source: "sample://records/one" });
      await h.daemon.collect();
      h.daemon.plugins.set("sample", "someone-else", "sign-in-required", "Sign in first");

      const connections = await cli.request<ConnectionView[]>("connections.list");
      const tester = find(connections, "sample:tester");
      assert.equal(tester.server, null);
      assert.equal(tester.watches, 1);
      assert.equal(tester.auth.state, "ready");
      assert.deepEqual(tester.counts.byType["sample-record"], { active: 1, sleeping: 0, idle: 0, done: 0, blocked: 0, degraded: 0, overdue: 0 });
      assert.equal(tester.budget?.limit, 600);
      assert.ok((tester.budget?.used ?? 0) > 0);
      const other = find(connections, "sample:someone-else");
      assert.equal(other.watches, 0);
      assert.equal(other.auth.state, "signin_required");
      assert.equal(other.auth.message, "Sign in first");

      const sources = await cli.request<SourceView[]>("sources.list");
      const plugin = sources.find((source) => source.id === "sample")!;
      assert.equal(plugin.kind, "plugin");
      assert.equal(plugin.connections, 2);
      assert.match(plugin.signIn ?? "", /ssw plugin run sample connect/);

      // Deprecated aliases still answer.
      assert.equal((await cli.request<Array<{ name: string }>>("plugins.list"))[0]?.name, "sample");
      assert.deepEqual(await cli.request("plugins.accountsReload", { name: "sample" }), { notified: true, accounts: 1 });
      assert.deepEqual(await cli.request("sources.accountsReload", { id: "sample" }), { notified: true, accounts: 0 });

      const disabled = await cli.request<SourceView>("sources.disable", { id: "sample" });
      assert.equal(disabled.enabled, false);
      assert.equal(find(await cli.request<ConnectionView[]>("connections.list"), "sample:tester").auth.state, "none");
      assert.equal((await cli.request<SourceView>("sources.enable", { id: "sample" })).enabled, true);
      await assert.rejects(cli.request("sources.enable", { id: "nothing" }), (error: RemoteError) => /No source named nothing/.test(error.message));
    } finally {
      chat.close();
      cli.close();
    }
  });
});
