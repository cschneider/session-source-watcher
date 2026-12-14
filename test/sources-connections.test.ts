// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FakeClock } from "../src/core/clock.js";
import type { AccountRef, Canonical, ReadInput, ReadResult } from "../src/core/source.js";
import { Collector } from "../src/daemon/collector.js";
import { connectionKey } from "../src/daemon/sources.js";
import type { GroupRow } from "../src/daemon/rows.js";
import { githubBudgetKey } from "../src/sources/github/api.js";
import { installPlugin, pluginStateDir } from "../src/plugin/install.js";
import { RemoteError } from "../src/protocol/connection.js";
import type { ConnectionView, SourceView, WatchView } from "../src/protocol/methods.js";
import type { ConnectionChange } from "../src/protocol/methods.js";
import { FakeAdapter, FakeSource, flush, githubTokens, startHarness, user, type Harness } from "./helpers.js";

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
    const account = host === "git.corp.example.com" ? "corp-user" : owner === "work" ? "work-user" : "oss-user";
    return { account, budgetKey: githubBudgetKey(host, account) };
  }

  /** Remaining rate limit reported per host. */
  remaining: Record<string, number> = {};

  override async read(input: ReadInput<{ name: string }>): Promise<ReadResult> {
    const result = await super.read(input);
    const host = (input.locator as unknown as { host: string }).host;
    const remaining = this.remaining[host];
    return remaining === undefined || result.error ? result : { ...result, rateLimit: { remaining, limit: 5000, resetAt: input.now + 3_600_000 } };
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
    githubTokens.of = async (_host, login) => login === "later-user" ? undefined : "t";
    h = await startHarness({ dir, clock: new FakeClock(), source: new FakeGitHub() }, [], { plugins: { timings: { idleMs: 60_000 } } });
  });

  afterEach(async () => {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
    githubTokens.of = async () => "t";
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
      assert.deepEqual(oss.counts.byType["github.issue"], { active: 1, sleeping: 0, idle: 1, done: 0, disabled: 0, blocked: 0, degraded: 0, overdue: 0 });
      assert.deepEqual(oss.auth, { state: "ready", message: "GitHub CLI token present", lastOkAt: null });
      assert.deepEqual(find(connections, "github:git.corp.example.com/corp-user").covers, ["git.corp.example.com"]);
      const later = find(connections, "github:github.com/later-user");
      assert.deepEqual(later.covers, ["github.com/later"]);
      assert.equal(later.watches, 0);
      assert.deepEqual(later.counts.byType, {});
      assert.equal(later.auth.state, "signin_required");
      assert.match(later.auth.message ?? "", /No GitHub CLI token for later-user on github.com; run "gh auth login --hostname github.com"/);
      assert.doesNotMatch(JSON.stringify(connections), /token-value/);

      // After a read: ready with the time of the last complete read.
      await h.daemon.collect();
      connections = await cli.request<ConnectionView[]>("connections.list");
      assert.equal(find(connections, "github:github.com/oss-user").auth.state, "ready");
      assert.ok(find(connections, "github:github.com/oss-user").auth.lastOkAt);

      // The polling window ends: sleeping; no read for hours: overdue.
      h.clock.advance(4 * 3_600_000);
      connections = await cli.request<ConnectionView[]>("connections.list");
      assert.deepEqual(find(connections, "github:github.com/oss-user").counts.byType["github.issue"],
        { active: 0, sleeping: 1, idle: 1, done: 0, disabled: 0, blocked: 0, degraded: 0, overdue: 1 });

      // An auth failure needs sign-in on each account that read with it.
      h.source.fail = { kind: "auth", message: "Bad credentials" };
      await h.daemon.collect();
      connections = await cli.request<ConnectionView[]>("connections.list");
      const failed = find(connections, "github:github.com/work-user");
      assert.equal(failed.auth.state, "signin_required");
      assert.match(failed.auth.message ?? "", /Bad credentials/);

      h.source.fail = undefined;
      const reload = await cli.request<{ accounts: number }>("sources.accountsReload", { id: "github" });
      // The three that failed, and later-user, whose missing token accounts.describe reported.
      assert.equal(reload.accounts, 4);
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

  it("signals a sign-in problem once per transition to affected sessions and observers", async () => {
    const one = await FakeAdapter.connect(h.paths, "one");
    const two = await FakeAdapter.connect(h.paths, "two");
    const other = await FakeAdapter.connect(h.paths, "other");
    const cli = await user(h.paths);
    const changes: ConnectionChange[] = [];
    cli.onNotification = (method, params) => {
      if (method === "connection.changed") changes.push(params as ConnectionChange);
    };
    const messages = (bindingId: string) => h.daemon.store.all<{ urgency: string; summary_json: string }>(
      `SELECT e.urgency, o.summary_json FROM events e JOIN observations o ON o.id = e.observation_id JOIN subscriptions s ON s.id = e.subscription_id
       WHERE o.category = 'connection' AND s.binding_id = ? ORDER BY e.created_at, o.revision`, bindingId)
      .map((row): Record<string, string> => ({ urgency: row.urgency, ...JSON.parse(row.summary_json) as Record<string, string> }));
    try {
      await cli.request("connections.observe");
      await one.request("watch.add", { source: "gh://github.com/oss/a" });
      await one.request("watch.add", { source: "gh://github.com/oss/b" });
      await two.request("watch.add", { source: "gh://github.com/oss/a" });
      await other.request("watch.add", { source: "gh://github.com/work/c" });
      await h.daemon.collect();
      await h.daemon.sources.check();
      assert.equal(changes.length, 0);

      // Every collector of the account fails: one signal, not one per collector or read.
      h.source.fail = { kind: "auth", message: "Bad credentials" };
      h.clock.advance(3_600_000);
      await h.daemon.collect();
      await h.daemon.sources.check();
      await h.daemon.collect();
      await h.daemon.sources.check();
      await flush();
      assert.deepEqual(changes.map((c) => [c.kind, c.id, c.watches]), [
        ["problem", "github:github.com/oss-user", 3], ["problem", "github:github.com/work-user", 1]]);
      assert.equal(changes[0]!.fix, "gh auth login --hostname github.com");
      const first = messages(one.bindingId);
      assert.equal(first.length, 1);
      assert.equal(first[0]!.urgency, "batched");
      assert.equal(first[0]!["what"], "GitHub github.com/oss-user needs sign-in");
      assert.equal(first[0]!["detail"], "2 watches paused");
      assert.equal(first[0]!["quote"], "Run: gh auth login --hostname github.com");
      assert.equal(messages(two.bindingId).length, 1);
      assert.equal(messages(two.bindingId)[0]!["detail"], "1 watch paused");
      assert.equal(messages(other.bindingId).length, 1);
      h.clock.advance(10 * 60_000);
      for (let i = 0; i < 3; i++) {
        await h.daemon.deliver();
        await flush();
      }
      const text = one.delivered.map((packet) => packet.text).join("\n");
      assert.match(text, /GitHub github\.com\/oss-user needs sign-in · 2 watches paused/);
      assert.match(text, /Run: gh auth login --hostname github\.com/);
      assert.equal(one.delivered.length, 1, "one message for the session, not one per watch");

      const listed = find(await cli.request<ConnectionView[]>("connections.list"), "github:github.com/oss-user");
      assert.deepEqual(listed.problem, { state: "signin_required", message: "Bad credentials", since: new Date(h.clock.now() - 10 * 60_000).toISOString(), fix: "gh auth login --hostname github.com" });
      const status = await cli.request<{ connectionProblems: Array<{ id: string }> }>("status");
      assert.deepEqual(status.connectionProblems.map((p) => p.id), ["github:github.com/oss-user", "github:github.com/work-user"]);

      // A reminder at most once a day while unresolved.
      h.clock.advance(23 * 3_600_000);
      await h.daemon.sources.check();
      assert.equal(messages(one.bindingId).length, 1);
      h.clock.advance(3_600_000);
      await h.daemon.sources.check();
      await h.daemon.sources.check();
      await flush();
      assert.equal(messages(one.bindingId).length, 2);
      assert.equal(messages(one.bindingId)[1]!["detail"], "2 watches paused (still)");
      assert.deepEqual(changes.slice(2).map((c) => c.kind), ["reminder", "reminder"]);

      // Fixed: one recovered message, low urgency; the problem is gone from the views.
      h.source.fail = undefined;
      await cli.request("sources.accountsReload", { id: "github" });
      await h.daemon.collect();
      await h.daemon.sources.check();
      await h.daemon.sources.check();
      await flush();
      assert.deepEqual(changes.slice(4).map((c) => [c.kind, c.id, c.state]), [
        ["recovered", "github:github.com/oss-user", "ready"], ["recovered", "github:github.com/work-user", "ready"]]);
      const last = messages(one.bindingId).at(-1)!;
      assert.equal(last.urgency, "low");
      assert.equal(last["what"], "GitHub github.com/oss-user signed in again");
      assert.equal(find(await cli.request<ConnectionView[]>("connections.list"), "github:github.com/oss-user").problem, undefined);

      // Kept across restarts: a restarted daemon does not signal the same problem again.
      h.source.fail = { kind: "auth", message: "Bad credentials" };
      h.clock.advance(3_600_000);
      await h.daemon.collect();
      await h.daemon.sources.check();
      const before = messages(one.bindingId).length;
      const alerts = new (h.daemon.alerts.constructor as typeof import("../src/daemon/connectionAlerts.js").ConnectionAlerts)(
        h.daemon.app, h.daemon.store, h.clock, { info() {}, warn() {}, error() {} } as never, () => null);
      assert.equal(alerts.update(await h.daemon.sources.connections(false)).length, 0);
      assert.equal(messages(one.bindingId).length, before);
    } finally {
      for (const adapter of [one, two, other]) adapter.close();
      cli.close();
    }
  });

  it("shows a lasting read error on its watch, but not a transient one", async () => {
    const chat = await FakeAdapter.connect(h.paths, "chat");
    try {
      const broken = await chat.request<WatchView>("watch.add", { source: "gh://github.com/oss/broken" });
      await h.daemon.collect();
      const view = async () => (await chat.request<{ watches: WatchView[] }>("watch.list")).watches.find((w) => w.id === broken.id)!;
      const message = "Could not resolve this link; watch its canonical address instead.";
      h.source.failFor.set("github.com/oss/broken", { kind: "server", message });
      h.clock.advance(3_600_000);
      await h.daemon.collect();
      assert.deepEqual((await view()).problem, { kind: "failed", message });
      h.source.failFor.set("github.com/oss/broken", { kind: "network", message: "timeout" });
      h.clock.advance(3_600_000);
      await h.daemon.collect();
      assert.equal((await view()).problem, undefined, "a network failure is retried, not shown as a problem");
    } finally {
      chat.close();
    }
  });

  it("keeps a 403 on one resource on that watch, and denies the connection only when every watch is refused", async () => {
    const chat = await FakeAdapter.connect(h.paths, "chat");
    const cli = await user(h.paths);
    const changes: ConnectionChange[] = [];
    cli.onNotification = (method, params) => {
      if (method === "connection.changed") changes.push(params as ConnectionChange);
    };
    const group = (key: string) => h.daemon.store.get<GroupRow>("SELECT * FROM collection_groups WHERE source_key = ?", key)!;
    try {
      await cli.request("connections.observe");
      const locked = await chat.request<WatchView>("watch.add", { source: "gh://github.com/oss/locked" });
      await chat.request("watch.add", { source: "gh://github.com/oss/open" });
      await chat.request("watch.add", { source: "gh://github.com/oss/other" });
      await h.daemon.collect();
      const denial = { kind: "denied" as const, message: "GitHub denied access to this resource (403): Not permitted" };
      h.source.failFor.set("github.com/oss/locked", denial);
      h.clock.advance(3_600_000);
      await h.daemon.collect();
      await h.daemon.sources.check();
      await flush();

      const oss = find(await cli.request<ConnectionView[]>("connections.list"), "github:github.com/oss-user");
      assert.equal(oss.auth.state, "ready", "one refused resource is not an account problem");
      assert.equal(oss.problem, undefined);
      assert.equal(changes.length, 0, "no sign-in alert");
      const watches = (await chat.request<{ watches: WatchView[] }>("watch.list")).watches;
      const view = watches.find((watch) => watch.id === locked.id)!;
      assert.equal(view.health, "blocked");
      assert.deepEqual(view.problem, { kind: "denied", message: denial.message });
      assert.ok(watches.filter((watch) => watch.id !== locked.id).every((watch) => watch.health === "fresh" && !watch.problem));
      const retry = group("github.com/oss/locked").next_run_at - h.clock.now();
      assert.ok(retry > 0 && retry <= 30 * 60_000, "a denial backs off like a failing read, not a day like a sign-in");
      // Retry with current credentials reads the refused watch again at once.
      await cli.request("watch.wake", { session: chat.bindingId, watch: locked.id });
      assert.equal(group("github.com/oss/locked").next_run_at, h.clock.now(), "a wake skips the denial's backoff");

      // Refused everywhere: the connection is denied, with a fix that is not a sign-in.
      const ip = { kind: "denied" as const, message: "GitHub: the organization allows access only from permitted IP addresses (403); connect to a permitted network, such as the corporate VPN." };
      for (const key of ["github.com/oss/locked", "github.com/oss/open", "github.com/oss/other"]) h.source.failFor.set(key, ip);
      h.clock.advance(3_600_000);
      await h.daemon.collect();
      await h.daemon.sources.check();
      await flush();
      const denied = find(await cli.request<ConnectionView[]>("connections.list"), "github:github.com/oss-user");
      assert.equal(denied.auth.state, "denied");
      assert.match(denied.auth.message ?? "", /permitted IP addresses.*\(all 3 polled watches\)$/);
      // The provider's explanation is the fix: signing in again would not help.
      assert.deepEqual(changes.map((c) => [c.kind, c.state]), [["problem", "denied"]]);
      assert.match(changes[0]!.fix ?? "", /connect to a permitted network, such as the corporate VPN/);

      h.source.failFor.clear();
      h.clock.advance(3_600_000);
      await h.daemon.collect();
      await h.daemon.sources.check();
      await flush();
      assert.equal(find(await cli.request<ConnectionView[]>("connections.list"), "github:github.com/oss-user").auth.state, "ready");
      assert.deepEqual(changes.at(-1)?.kind, "recovered");
    } finally {
      chat.close();
      cli.close();
    }
  });

  it("gives collectors of an older daemon their source's budget key and shows effective poll intervals", async () => {
    const chat = await FakeAdapter.connect(h.paths, "chat");
    const cli = await user(h.paths);
    try {
      await chat.request("watch.add", { source: "gh://git.corp.example.com/team/a" });
      // As an older daemon stored it: a type-scoped default key, grouped by account alone.
      h.daemon.store.run("UPDATE collection_groups SET budget_key = source_type || ':' || account");
      assert.deepEqual((await cli.request<ConnectionView[]>("connections.list")).map((c) => c.id), ["github:corp-user", "github:git.corp.example.com/corp-user"]);
      assert.equal(await h.daemon.collector.refreshBudgetKeys(), 1);
      assert.equal(await h.daemon.collector.refreshBudgetKeys(), 0, "asked once");
      assert.deepEqual((await cli.request<ConnectionView[]>("connections.list")).map((c) => c.id), ["github:git.corp.example.com/corp-user"]);
      const info = await cli.request<{ settings: { pollSeconds: Record<string, number> } }>("daemon.info");
      assert.equal(info.settings.pollSeconds["github.issue"], 300, "the GitHub plugin's default, visible under pollSeconds");
    } finally {
      chat.close();
      cli.close();
    }
  });

  it("drops units a GitHub read returns before they are due instead of rejecting the read", async () => {
    const chat = await FakeAdapter.connect(h.paths, "chat");
    try {
      await chat.request("watch.add", { source: "gh://github.com/oss/a" });
      await h.daemon.collect();
      // Comments are not due; the source reads them anyway, as a notification-woken PR read does.
      h.daemon.store.run("UPDATE checkpoints SET next_due_at = ? WHERE unit = 'comments'", h.clock.now() + 3_600_000);
      h.source.items = [h.source.comment("1", "early")];
      h.clock.advance(400_000);
      await h.daemon.collect();
      const group = h.daemon.store.get<{ health: string; last_error: string | null }>("SELECT health, last_error FROM collection_groups")!;
      assert.equal(group.last_error, null);
      assert.equal(group.health, "fresh");
      assert.deepEqual(h.source.lastInput?.dueUnits, ["state"]);
    } finally {
      chat.close();
    }
  });

  it("keeps a failed unit's error and rate limit when a GitHub source adds empty items to it", async () => {
    const chat = await FakeAdapter.connect(h.paths, "chat");
    try {
      await chat.request("watch.add", { source: "gh://github.com/oss/a" });
      const original = h.source.read.bind(h.source);
      h.source.read = async (input) => ({
        units: Object.fromEntries(input.dueUnits.map((unit) => [unit, { outcome: "failed", error: "rate limited", items: [] } as never])),
        cache: input.cache, error: { kind: "rate-limit", message: "rate limited", retryAfterS: 600 },
      });
      await h.daemon.collect();
      const group = h.daemon.store.get<{ last_error: string | null; next_run_at: number }>("SELECT last_error, next_run_at FROM collection_groups")!;
      assert.match(group.last_error ?? "", /^rate-limit: rate limited/);
      assert.ok(group.next_run_at >= h.clock.now() + 600_000);
      h.source.read = original;
    } finally {
      chat.close();
    }
  });

  it("keeps the sign-in state of one login per server", async () => {
    const chat = await FakeAdapter.connect(h.paths, "chat");
    const cli = await user(h.paths);
    try {
      // The same login on two servers.
      (h.source as FakeGitHub).resolveAccount = async (locator?: { name: string }) => {
        const { host } = locator as unknown as { host: string };
        return { account: "same", budgetKey: githubBudgetKey(host, "same") };
      };
      await chat.request("watch.add", { source: "gh://git.corp.example.com/team/a" });
      await chat.request("watch.add", { source: "gh://github.com/oss/b" });
      await h.daemon.collect();
      h.source.failFor.set("git.corp.example.com/team/a", { kind: "auth", message: "Bad credentials" });
      h.clock.advance(400_000);
      await h.daemon.collect();
      h.source.items = [h.source.comment("2", "still read")];
      h.clock.advance(400_000);
      const reads = h.source.reads;
      await h.daemon.collect();
      assert.ok(h.source.reads > reads, "github.com is still read");
      const health = h.daemon.store.all<{ source_key: string; health: string }>("SELECT source_key, health FROM collection_groups ORDER BY source_key");
      assert.deepEqual(health.map((row) => [row.source_key, row.health]), [["git.corp.example.com/team/a", "blocked"], ["github.com/oss/b", "fresh"]]);
      const connections = await cli.request<ConnectionView[]>("connections.list");
      assert.equal(find(connections, "github:git.corp.example.com/same").auth.state, "signin_required");
      assert.equal(find(connections, "github:github.com/same").auth.state, "ready");
      // Signing in again on the failing server retries only there.
      h.source.failFor.clear();
      await cli.request("sources.accountsReload", { id: "github" });
      await h.daemon.collect();
      assert.equal(h.daemon.store.get<{ health: string }>("SELECT health FROM collection_groups WHERE source_key = 'git.corp.example.com/team/a'")!.health, "fresh");
    } finally {
      chat.close();
      cli.close();
    }
  });

  it("keeps GitHub rate limits and backoff per server and login", async () => {
    const chat = await FakeAdapter.connect(h.paths, "chat");
    const cli = await user(h.paths);
    try {
      h.daemon.store.run("INSERT INTO budgets (provider, account, remaining, rate_limit, reset_at) VALUES ('github', 'oss-user', 1, 5000, ?)", h.clock.now() + 3_600_000);
      await chat.request("watch.add", { source: "gh://git.corp.example.com/team/a" });
      await chat.request("watch.add", { source: "gh://github.com/oss/b" });
      await chat.request("watch.add", { source: "gh://github.com/oss/c" });
      let connections = await cli.request<ConnectionView[]>("connections.list");
      assert.equal(find(connections, "github:github.com/oss-user").budget, null, "a host-less row from before per-server budgets is ignored");

      (h.source as FakeGitHub).remaining = { "git.corp.example.com": 100, "github.com": 4000 };
      await h.daemon.collect();
      // Snapshots are kept per budget key; the row of an older daemon stays unused.
      const rows = h.daemon.store.all<{ provider: string; account: string; remaining: number }>("SELECT provider, account, remaining FROM budgets ORDER BY provider, account");
      assert.deepEqual(rows.map((r) => [r.provider, r.account, r.remaining]), [
        ["budget-key", "github:git.corp.example.com/corp-user", 100], ["budget-key", "github:github.com/oss-user", 4000], ["github", "oss-user", 1]]);
      connections = await cli.request<ConnectionView[]>("connections.list");
      assert.deepEqual(find(connections, "github:git.corp.example.com/corp-user").budget,
        { used: 4900, remaining: 100, limit: 5000, resetAt: new Date(h.clock.now() + 3_600_000).toISOString() });
      assert.equal(find(connections, "github:github.com/oss-user").budget?.remaining, 4000);

      // Every collector of a server and login uses the same key the source resolved.
      for (const group of h.daemon.store.all<GroupRow>("SELECT * FROM collection_groups")) {
        const host = (JSON.parse(group.locator_json) as { host: string }).host;
        assert.equal(Collector.budgetKey(group), githubBudgetKey(host, group.account));
        assert.equal(group.budget_key, githubBudgetKey(host, group.account));
      }

      // A rate limit on one read defers the whole server and login, not other servers.
      h.source.fail = { kind: "rate-limit", message: "limited", retryAfterS: 600 };
      h.clock.advance(3_600_000);
      await h.daemon.collect();
      const now = h.clock.now();
      assert.ok(h.daemon.collector.budgets.deferredUntil("github:github.com/oss-user", now) > now);
      assert.ok(h.daemon.collector.budgets.deferredUntil("github:git.corp.example.com/corp-user", now) > now);
      assert.equal(h.daemon.collector.budgets.deferredUntil("github:github.com/work-user", now), 0);
    } finally {
      chat.close();
      cli.close();
    }
  });

  it("disables and enables GitHub persistently, with user authority only", async () => {
    const chat = await FakeAdapter.connect(h.paths, "chat");
    const cli = await user(h.paths);
    try {
      const watch = await chat.request<WatchView>("watch.add", { source: "gh://github.com/oss/a" });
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
      const connection = find(await cli.request<ConnectionView[]>("connections.list"), "github:github.com/oss-user");
      assert.equal(connection.auth.state, "none");
      assert.deepEqual(connection.counts.byType["github.issue"], { active: 0, sleeping: 0, idle: 0, done: 0, disabled: 1, blocked: 0, degraded: 0, overdue: 0 });
      const view = (await chat.request<{ watches: WatchView[] }>("watch.list")).watches.find((w) => w.id === watch.id)!;
      assert.match(view.coverage, /^source disabled: The GitHub source is disabled/);
      assert.equal(view.nextCheck, undefined);
      assert.equal(view.polling, undefined);
      const status = await cli.request<{ overdueCollectors: number; collectors: Array<{ state: string; overdue: boolean; nextRun: string | null }> }>("status");
      assert.equal(status.overdueCollectors, 0);
      assert.deepEqual(status.collectors.map((c) => [c.state, c.overdue, c.nextRun]), [["disabled", false, null]]);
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
      // The sample implements accounts.describe; plugins without it keep server null and label = account.
      assert.equal(tester.server, "sample://records");
      assert.equal(tester.label, "tester (sample records)");
      assert.deepEqual(tester.signIn, { authorize: true, command: ["ssw", "plugin", "run", "sample", "connect"], help: "Signs in to the local sample provider" });
      assert.equal(tester.watches, 1);
      assert.equal(tester.auth.state, "ready");
      assert.deepEqual(tester.counts.byType["sample-record"], { active: 1, sleeping: 0, idle: 0, done: 0, disabled: 0, blocked: 0, degraded: 0, overdue: 0 });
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

      // A call-budget window past its reset no longer counts.
      h.clock.advance(3_600_001);
      assert.equal(find(await cli.request<ConnectionView[]>("connections.list"), "sample:tester").budget, null);
    } finally {
      chat.close();
      cli.close();
    }
  });

  it("keeps one GitHub connection when the mapping spells the login with different capitalization", async () => {
    writeFileSync(join(h.paths.stateDir, "github-accounts.json"), JSON.stringify({ accounts: { "github.com/oss": "OSS-User" } }));
    const chat = await FakeAdapter.connect(h.paths, "chat");
    const cli = await user(h.paths);
    try {
      await chat.request("watch.add", { source: "gh://github.com/oss/c" });
      const connections = (await cli.request<ConnectionView[]>("connections.list")).filter((c) => c.source === "github");
      assert.equal(connections.length, 1, connections.map((c) => c.id).join(", "));
      assert.equal(connections[0]!.watches, 1);
      assert.deepEqual(connections[0]!.covers, ["github.com/oss"]);
    } finally {
      chat.close();
      cli.close();
    }
  });

  it("addresses a plugin named github as plugin:github, apart from the built-in GitHub source", async () => {
    const copy = join(dir, "github-plugin");
    cpSync(join(process.cwd(), "examples/plugin-sample"), copy, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(copy, "plugin.json"), "utf8")) as { name: string };
    manifest.name = "github";
    writeFileSync(join(copy, "plugin.json"), JSON.stringify(manifest));
    installPlugin(h.paths, copy, []);
    await h.daemon.plugins.reload();
    const cli = await user(h.paths);
    try {
      const ids = (await cli.request<SourceView[]>("sources.list")).map((source) => [source.id, source.kind]);
      assert.deepEqual(ids, [["github", "builtin"], ["plugin:github", "plugin"]]);
      const plugin = await cli.request<SourceView>("sources.disable", { id: "plugin:github" });
      assert.equal(plugin.kind, "plugin");
      assert.equal(plugin.enabled, false);
      const builtin = (await cli.request<SourceView[]>("sources.list")).find((source) => source.id === "github")!;
      assert.equal(builtin.enabled, true, "disabling the plugin leaves the built-in source alone");
    } finally {
      cli.close();
    }
  });
});

describe("connection keys", () => {
  it("use a source's own budget key only when it names more than the account", () => {
    assert.equal(connectionKey("github", "github.issue", "me", "github:github.com/me"), "github.com/me");
    assert.equal(connectionKey("adobe", "slack-thread", "adobe:abc", "adobe:abc"), "adobe:abc", "a budget key equal to the account");
    assert.equal(connectionKey("adobe", "slack-thread", "adobe:abc:slack:T1", "adobe:abc"), "adobe:abc:slack:T1", "a key shared by an identity's accounts");
    assert.equal(connectionKey("sample", "sample-record", "me", "sample-record:me"), "me", "the default key per type");
    assert.equal(connectionKey("sample", "sample-record", "me", null), "me");
  });
});
