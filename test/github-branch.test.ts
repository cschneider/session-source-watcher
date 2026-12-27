// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { it } from "node:test";
import { githubSources as defaultSources } from "./helpers.js";
import type { PendingView, WatchView } from "../src/protocol/methods.js";
import { GitHubApi } from "../src/sources/github/api.js";
import { GitHubBranchSource } from "../src/sources/github/branch.js";
import { FakeAdapter, startHarness } from "./helpers.js";

const url = "https://github.com/example/project/tree/release/Next";
const root = "/repos/example/project";
const firstSha = "a".repeat(40);
const nextSha = "b".repeat(40);
const forcedSha = "c".repeat(40);
const ref = (name: string, sha: string) => ({ ref: `refs/heads/${name}`, object: { type: "commit", sha } });

it("routes branch URLs and preserves the exact case and slash-separated name", async () => {
  const resolved = await defaultSources().resolve("https://GitHub.com/Example/Project/tree/release%2FNext?tab=readme");
  assert.equal(resolved.adapter.type, "github.branch");
  assert.equal(resolved.key, "github.com/example/project/tree/release/Next");
  assert.equal(resolved.url, "https://github.com/Example/Project/tree/release/Next");
  assert.notEqual((await defaultSources().resolve(url.toLowerCase())).key, resolved.key);
  for (const suffix of ["release/%2E%2E/main", "release/%", "release//next", "release/foo.lock", "release/a%5Cb"]) {
    assert.throws(() => resolved.adapter.canonicalize(`https://github.com/example/project/tree/${suffix}`));
  }
});

it("persists a silent baseline and delivers exact head transitions without ending the watch", async () => {
  let head: string | null = firstSha;
  let refStatus = 200;
  let comparison: string | null = "ahead";
  const adapter = new GitHubBranchSource(new GitHubApi({
    token: async () => "test",
    fetch: async (target) => {
      const { pathname, search } = new URL(String(target));
      if (pathname === "/user") return Response.json({ login: "tester" });
      if (pathname === `${root}/git/matching-refs/heads/release/Next`) {
        return Response.json(
          [...(head ? [ref("release/Next", head)] : []), ref("release/Next-old", firstSha)],
          { status: refStatus },
        );
      }
      if (pathname.startsWith(`${root}/compare/`)) {
        assert.equal(search, "?per_page=50");
        return comparison === null ? Response.json({}, { status: 404 }) : Response.json({ status: comparison });
      }
      return Response.json({}, { status: 404 });
    },
  }));
  const first = await startHarness(undefined, [adapter]);
  let h = first;
  let client = await FakeAdapter.connect(h.paths);
  const pending = () => client.request<PendingView>("watch.pending");
  const poll = async () => {
    h.clock.advance(360_000);
    await h.daemon.collect();
  };
  try {
    const watch = await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    assert.deepEqual((await pending()).events, []);
    client.close();
    await h.daemon.stop();
    h = await startHarness({ dir: first.dir, clock: first.clock, source: first.source }, [adapter]);
    client = await FakeAdapter.connect(h.paths);

    await poll();
    assert.deepEqual((await pending()).events, []);
    head = nextSha;
    await poll();
    await h.daemon.deliver();
    assert.ok(client.last().text.includes(`${firstSha} -> ${nextSha}`));
    assert.ok(client.last().text.includes(`https://github.com/example/project/compare/${firstSha}...${nextSha}`));

    head = forcedSha;
    comparison = "diverged";
    await poll();
    head = null;
    refStatus = 404;
    await poll();
    assert.ok(!(await pending()).events.some(({ summary }) => summary.what === "branch deleted"));
    refStatus = 200;
    await poll();
    head = firstSha;
    await poll();
    comparison = null;
    head = nextSha;
    await poll();

    const events = (await pending()).events;
    assert.equal(events.filter(({ summary }) => summary.what === "branch force-pushed").length, 1);
    assert.equal(events.filter(({ summary }) => summary.what === "branch deleted").length, 1);
    assert.equal(events.filter(({ summary }) => summary.what === "branch created or restored").length, 1);
    assert.ok(events.some(({ summary }) => summary.what === "branch updated" &&
      summary.quote === "Could not determine whether this update was a force-push." &&
      summary.url === `https://github.com/example/project/commit/${nextSha}`));
    const listed = await client.request<{ watches: WatchView[] }>("watch.list");
    assert.equal(listed.watches.find(({ id }) => id === watch.id)?.state, "active");
  } finally {
    client.close();
    if (h !== first) await h.cleanup();
    await first.cleanup();
  }
});

it("tracks two merged PRs by exact SHA, waits for late branch CI, and resumes after restart", async () => {
  let head = firstSha;
  let status = "success";
  let targetBranch = "another-branch";
  const requests: string[] = [];
  const adapter = new GitHubBranchSource(new GitHubApi({
    token: async () => "test",
    fetch: async (target) => {
      const { pathname } = new URL(String(target));
      requests.push(pathname);
      if (pathname === "/user") return Response.json({ login: "tester" });
      if (pathname === `${root}/git/matching-refs/heads/release/Next`) return Response.json([ref("release/Next", head)]);
      if (pathname === `${root}/compare/${firstSha}...${forcedSha}`) {
        return Response.json({ status: "ahead", total_commits: 2, commits: [{ sha: nextSha }, { sha: forcedSha }] });
      }
      if (pathname === `${root}/commits/${firstSha}/status`) {
        return Response.json({ total_count: 0, statuses: [] });
      }
      if (pathname === `${root}/actions/runs`) {
        return Response.json({ total_count: 0, workflow_runs: [] });
      }
      for (const [hash, number] of [[nextSha, 10], [forcedSha, 11]] as const) {
        const commit = `${root}/commits/${hash}`;
        if (pathname === `${commit}/pulls`) {
          return Response.json([{
            number, merge_commit_sha: hash, merged_at: `2026-01-0${number - 9}T00:00:00Z`,
            base: { ref: "release/Next", repo: { full_name: "example/project" } },
          }]);
        }
        if (pathname === `${commit}/status`) {
          const statuses: { context: string; state: string; target_url?: string }[] = [
            { context: "unrelated", state: "success" },
          ];
          if (hash === nextSha) {
            statuses.push({
              context: "continuous-integration/jenkins/branch", state: status,
              target_url: `https://ci.example.test/job/project/job/${targetBranch}/42/display/redirect`,
            });
          }
          return Response.json({ state: "success", total_count: statuses.length, statuses });
        }
      }
      throw new Error(`Unexpected request ${pathname}`);
    },
  }));
  const first = await startHarness(undefined, [adapter]);
  let h = first;
  let client = await FakeAdapter.connect(h.paths);
  const poll = async (ms = 360_000) => {
    h.clock.advance(ms);
    await h.daemon.collect();
  };
  const events = async () => (await client.request<PendingView>("watch.pending")).events;
  try {
    const watch = await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    assert.deepEqual(await events(), []);
    head = forcedSha;
    await poll();
    await poll();
    const merges = (await events()).filter((event) => event.summary.detail === "Looking for branch CI");
    assert.deepEqual(merges.map((event) => event.summary.what).sort(), ["PR #10 merged", "PR #11 merged"]);
    assert.ok(!(await events()).some((event) => event.summary.detail === "GitHub reports branch CI passed"));

    targetBranch = "release%252FNext";
    status = "pending";
    await poll();
    client.close();
    await h.daemon.stop();
    h = await startHarness({ dir: first.dir, clock: first.clock, source: first.source }, [adapter]);
    client = await FakeAdapter.connect(h.paths);

    status = "success";
    await poll();
    await poll();
    const passed = (await events()).filter((event) => event.summary.detail === "GitHub reports branch CI passed");
    assert.equal(passed.length, 1);
    assert.equal(passed[0]?.summary.what, "PR #10 merged");
    assert.equal(passed[0]?.summary.quote, `Merge commit ${nextSha}`);
    assert.match(String(passed[0]?.summary.target), /\/42\/display\/redirect$/);
    assert.ok(requests.includes(`${root}/commits/${forcedSha}/status`));
    await poll(24 * 60 * 60_000);
    assert.ok((await events()).some((event) => event.summary.what === "PR #11 merged" &&
      event.summary.detail === "No branch CI verdict reported"));
    const listed = await client.request<{ watches: WatchView[] }>("watch.list");
    assert.equal(listed.watches.find(({ id }) => id === watch.id)?.state, "active");
  } finally {
    client.close();
    if (h !== first) await h.cleanup();
    await first.cleanup();
  }
});

for (const history of [false, true]) {
  it(`uses a short discovery window only when branch CI is unknown (history: ${history})`, async () => {
    let head = firstSha;
    let actionsConclusion: string | undefined;
    const adapter = new GitHubBranchSource(new GitHubApi({
      token: async () => "test",
      fetch: async (target) => {
        const { pathname, searchParams } = new URL(String(target));
        if (pathname === "/user") return Response.json({ login: "tester" });
        if (pathname === `${root}/git/matching-refs/heads/release/Next`) return Response.json([ref("release/Next", head)]);
        if (pathname === `${root}/compare/${firstSha}...${nextSha}`) {
          return Response.json({ status: "ahead", total_commits: 1, commits: [{ sha: nextSha }] });
        }
        if (pathname === `${root}/commits/${nextSha}/pulls`) {
          return Response.json([{
            number: 12, merge_commit_sha: nextSha, merged_at: "2026-01-01T00:00:00Z",
            base: { ref: "release/Next", repo: { full_name: "example/project" } },
          }]);
        }
        if (pathname.endsWith("/status")) return Response.json({ total_count: 0, statuses: [] });
        if (pathname === `${root}/actions/runs`) {
          assert.equal(searchParams.get("event"), "push");
          assert.equal(searchParams.get("branch"), "release/Next");
          const hash = searchParams.get("head_sha");
          const conclusion = hash === firstSha && history ? "success" : hash === nextSha ? actionsConclusion : undefined;
          const run = { id: 20, event: "push", head_branch: "release/Next", head_sha: hash };
          const workflow_runs = [
            { ...run, id: 19, event: "pull_request", status: "completed", conclusion: "success" },
            ...(conclusion ? [{ ...run, status: conclusion === "pending" ? "in_progress" : "completed",
              conclusion: conclusion === "pending" ? null : conclusion }] : []),
          ];
          return Response.json({ total_count: workflow_runs.length, workflow_runs });
        }
        throw new Error(`Unexpected request ${pathname}`);
      },
    }));
    const h = await startHarness(undefined, [adapter]);
    const client = await FakeAdapter.connect(h.paths);
    const poll = async (minutes: number) => {
      h.clock.advance(minutes * 60_000);
      await h.daemon.collect();
    };
    const details = async () => (await client.request<PendingView>("watch.pending")).events.map((event) => event.summary.detail);
    try {
      await client.request<WatchView>("watch.add", { source: url });
      await h.daemon.collect();
      assert.deepEqual(await details(), []);
      head = nextSha;
      await poll(6);
      assert.ok((await details()).includes(history ? "Branch CI expected · waiting for a report" : "Looking for branch CI"));
      await poll(31);
      assert.equal((await details()).includes("No branch CI signal found"), !history);
      if (history) {
        await poll(23 * 60);
        actionsConclusion = "pending";
        await poll(6);
        await poll(60);
        assert.ok(!(await details()).includes("No branch CI verdict reported"));
        actionsConclusion = "success";
        await poll(6);
        assert.ok((await details()).includes("Observed Actions push runs passed"));
      }
    } finally {
      client.close();
      await h.cleanup();
    }
  });
}
