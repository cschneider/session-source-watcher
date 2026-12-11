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
        assert.equal(search, "?per_page=1");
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
