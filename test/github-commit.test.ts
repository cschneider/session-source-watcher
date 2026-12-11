// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { it } from "node:test";
import { githubSources as defaultSources } from "./helpers.js";
import type { PendingView, WatchView } from "../src/protocol/methods.js";
import { GitHubApi } from "../src/sources/github/api.js";
import { GitHubCommitSource } from "../src/sources/github/commit.js";
import { FakeAdapter, startHarness } from "./helpers.js";

const sha = "d".repeat(40);
const root = `/repos/example/project/commits/${sha}`;
const url = `https://github.com/example/project/commit/${sha}`;

interface Status { context: string; state: string; description?: string }
interface Check { id: number; name: string; status: string; conclusion: string | null; started?: string; suite?: number }

/** A fake GitHub API for one commit's combined status and check runs, with synthetic payloads. */
class FakeCommit {
  statuses: Status[] = [];
  checks: Check[] = [];
  statusCode = 200;
  checksCode = 200;
  checksTotalOffset = 0;
  requests: string[] = [];

  fetch = async (target: string | URL | Request): Promise<Response> => {
    const { pathname, searchParams } = new URL(String(target));
    this.requests.push(pathname);
    if (pathname === "/user") return Response.json({ login: "tester" });
    if (pathname === `${root}/status`) {
      assert.equal(searchParams.get("per_page"), "100");
      return Response.json({
        state: "ignored", total_count: this.statuses.length,
        statuses: this.statuses.map((s) => ({
          ...s, target_url: `https://ci.example.test/job/${encodeURIComponent(s.context)}/1/`,
          updated_at: `2026-01-01T00:00:00Z-${s.state}`, creator: { login: "ci-bot" },
        })),
      }, { status: this.statusCode });
    }
    if (pathname === `${root}/check-runs`) {
      return Response.json({
        total_count: this.checks.length + this.checksTotalOffset,
        check_runs: this.checks.map((c) => ({
          id: c.id, name: c.name, status: c.status, conclusion: c.conclusion, started_at: c.started ?? "2026-01-01T00:00:00Z",
          html_url: `https://github.com/example/project/runs/${c.id}`, app: { id: 1, slug: "actions" },
          check_suite: { id: c.suite ?? 1 },
        })),
      }, { status: this.checksCode });
    }
    return Response.json({}, { status: 404 });
  };
}

async function setup(commit: FakeCommit) {
  const adapter = new GitHubCommitSource(new GitHubApi({ token: async () => "test", fetch: commit.fetch as typeof fetch }));
  const h = await startHarness(undefined, [adapter]);
  const client = await FakeAdapter.connect(h.paths);
  const pending = async () => (await client.request<PendingView>("watch.pending")).events;
  const poll = async (ms = 70_000) => {
    h.clock.advance(ms);
    await h.daemon.collect();
  };
  const watch = async (id: string) => (await client.request<{ watches: WatchView[] }>("watch.list")).watches.find((w) => w.id === id)!;
  return { h, client, pending, poll, watch, adapter };
}

it("routes github.com and GitHub Enterprise commit URLs and rejects others", async () => {
  const sources = defaultSources();
  const commit = await sources.resolve(`https://GitHub.com/Example/Project/commit/${sha.toUpperCase()}?diff=split`);
  assert.equal(commit.adapter.type, "github.commit");
  assert.equal(commit.key, `github.com/example/project/commit/${sha}`);
  assert.equal(commit.url, `https://github.com/Example/Project/commit/${sha}`);
  const ghe = await sources.resolve(`https://git.example.test/Org/repo.name/commit/${sha}`);
  assert.equal(ghe.adapter.type, "github.commit");
  assert.deepEqual(ghe.locator, { host: "git.example.test", owner: "Org", repo: "repo.name", sha });
  for (const bad of [`https://github.com/example/project/commit/${sha.slice(0, 7)}`, `https://github.com/example/project/commit/${"g".repeat(40)}`,
    `https://github.com/example/../commit/${sha}`]) {
    assert.throws(() => commit.adapter.canonicalize(bad));
  }
  assert.deepEqual(commit.adapter.defaults.until, ["completed"]);
});

it("reports a failing status at once with its context and target URL, then the failed commit, and completes the watch", async () => {
  const commit = new FakeCommit();
  commit.statuses = [{ context: "continuous-integration/jenkins/branch", state: "pending", description: "This commit is being built" }];
  const { h, client, pending, poll, watch } = await setup(commit);
  try {
    const added = await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    assert.deepEqual(await pending(), []);
    assert.equal((await watch(added.id)).status?.state, "running");

    commit.statuses = [{ context: "continuous-integration/jenkins/branch", state: "failure", description: "This commit cannot be built" }];
    await poll();
    await poll();
    const events = await pending();
    const status = events.find((e) => e.summary.what === "status continuous-integration/jenkins/branch");
    assert.equal(status?.urgency, "immediate");
    assert.equal(status?.summary.detail, "failure");
    assert.equal(status?.summary.url, url);
    assert.equal(status?.summary.target, "https://ci.example.test/job/continuous-integration%2Fjenkins%2Fbranch/1/");
    h.clock.advance(31_000);
    await h.daemon.deliver();
    assert.ok(client.last().text.includes("target (external): https://ci.example.test/job/continuous-integration%2Fjenkins%2Fbranch/1/"));
    const combined = events.find((e) => e.summary.what === "commit checks");
    assert.equal(combined?.urgency, "immediate");
    assert.equal((await watch(added.id)).state, "completed");
    assert.equal((await watch(added.id)).status?.state, "failed");
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("waits for every status and check run, reports success batched, and keeps routine results passive", async () => {
  const commit = new FakeCommit();
  commit.statuses = [{ context: "ci/jenkins", state: "pending" }];
  commit.checks = [{ id: 1, name: "lint", status: "in_progress", conclusion: null }];
  const { h, client, pending, poll, watch } = await setup(commit);
  try {
    const added = await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    commit.statuses = [{ context: "ci/jenkins", state: "success" }];
    await poll();
    assert.equal((await watch(added.id)).state, "active");
    assert.ok((await pending()).every((e) => e.urgency === "passive"));

    // A re-run creates a newer check run with the same name; only the latest counts.
    commit.checks = [
      { id: 1, name: "lint", status: "completed", conclusion: "failure" },
      { id: 2, name: "lint", status: "completed", conclusion: "success", started: "2026-01-01T00:05:00Z" },
    ];
    await poll();
    await poll();
    const combined = (await pending()).find((e) => e.summary.what === "commit checks" && e.summary.completed === 1);
    assert.equal(combined?.urgency, "batched");
    assert.equal((await watch(added.id)).state, "completed");
    assert.equal((await watch(added.id)).status?.state, "succeeded");
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("keeps following past completion with until: [] and reports a new status", async () => {
  const commit = new FakeCommit();
  commit.statuses = [{ context: "ci/jenkins", state: "success" }];
  const { h, client, pending, poll, watch } = await setup(commit);
  try {
    const added = await client.request<WatchView>("watch.add", { source: url, policy: { until: [] } });
    await h.daemon.collect();
    await poll();
    await poll();
    assert.equal((await watch(added.id)).state, "active");
    commit.statuses = [{ context: "ci/jenkins", state: "success" }, { context: "ci/deploy", state: "error" }];
    await poll();
    assert.equal((await pending()).find((e) => e.summary.what === "status ci/deploy")?.urgency, "immediate");
    assert.equal((await watch(added.id)).state, "active");
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("does not complete without any statuses or on an incomplete or failed read", async () => {
  const commit = new FakeCommit();
  const { h, client, poll, watch } = await setup(commit);
  try {
    const added = await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    await poll();
    assert.equal((await watch(added.id)).state, "active");
    assert.equal((await watch(added.id)).status?.state, "waiting");

    commit.statuses = [{ context: "ci/jenkins", state: "success" }];
    commit.checksTotalOffset = 1;
    await poll();
    await poll();
    assert.equal((await watch(added.id)).state, "active");

    commit.checksTotalOffset = 0;
    commit.checksCode = 502;
    await poll();
    await poll();
    assert.equal((await watch(added.id)).state, "active");

    commit.checksCode = 200;
    // Failed reads back off before the next attempt.
    await poll(600_000);
    await poll(600_000);
    assert.equal((await watch(added.id)).state, "completed");
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("reports a commit whose checks had already completed when the watch is added once", async () => {
  const commit = new FakeCommit();
  commit.statuses = [{ context: "ci/jenkins", state: "success" }];
  const { h, client, pending, poll, watch } = await setup(commit);
  try {
    const added = await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    await poll();
    const events = await pending();
    assert.deepEqual(events.map((e) => e.summary.what), ["commit checks"]);
    assert.equal(events[0]?.urgency, "batched");
    assert.equal((await watch(added.id)).state, "completed");
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("reports a commit whose checks had already failed when the watch is added at once, naming the failing check", async () => {
  const commit = new FakeCommit();
  commit.statuses = [{ context: "ci/jenkins", state: "failure" }, { context: "ci/lint", state: "success" }];
  const { h, client, pending, poll, watch } = await setup(commit);
  try {
    const added = await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    await poll();
    const events = await pending();
    assert.equal(events.length, 1);
    assert.equal(events[0]?.urgency, "immediate");
    assert.match(String(events[0]?.summary.quote), /failing: .*ci\/jenkins/);
    assert.equal((await watch(added.id)).state, "completed");
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("reports an already-failed commit at once to a watch that keeps following it with until: []", async () => {
  const commit = new FakeCommit();
  commit.statuses = [{ context: "ci/jenkins", state: "failure" }];
  const { h, client, pending, poll, watch } = await setup(commit);
  try {
    const added = await client.request<WatchView>("watch.add", { source: url, policy: { until: [] } });
    await h.daemon.collect();
    await poll();
    await poll();
    const events = await pending();
    assert.equal(events.length, 1);
    assert.equal(events[0]?.urgency, "immediate");
    assert.match(String(events[0]?.summary.quote), /ci\/jenkins/);
    assert.equal((await watch(added.id)).state, "active");
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("keeps same-named check runs of different check suites apart", async () => {
  const commit = new FakeCommit();
  commit.checks = [
    { id: 1, name: "build", status: "completed", conclusion: "success", suite: 1, started: "2026-01-01T00:05:00Z" },
    { id: 2, name: "build", status: "in_progress", conclusion: null, suite: 2 },
  ];
  const { h, client, poll, watch } = await setup(commit);
  try {
    const added = await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    await poll();
    await poll();
    assert.equal((await watch(added.id)).state, "active");
    assert.equal((await watch(added.id)).status?.state, "running");
    commit.checks[1] = { id: 2, name: "build", status: "completed", conclusion: "failure", suite: 2 };
    await poll();
    await poll();
    assert.equal((await watch(added.id)).status?.state, "failed");
  } finally {
    client.close();
    await h.cleanup();
  }
});
