// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { it } from "node:test";
import { githubSources as defaultSources } from "./helpers.js";
import type { PendingView, WatchView } from "../src/protocol/methods.js";
import { GitHubApi } from "../src/sources/github/api.js";
import { GitHubWorkflowRunSource } from "../src/sources/github/workflowRun.js";
import { FakeAdapter, startHarness } from "./helpers.js";

const root = "/repos/example/project";
const url = "https://github.com/example/project/actions/runs/101";

interface Job { id: number; name: string; status: string; conclusion: string | null; step?: string }

/** A fake GitHub Actions API for one run, with synthetic payloads. */
class FakeActions {
  status = "in_progress";
  conclusion: string | null = null;
  attempt = 1;
  actor = "someone";
  updated = 1;
  jobs: Record<number, Job[]> = { 1: [] };
  totalOffset = 0;
  runStatus = 200;
  repoStatus = 200;
  deploymentsStatus = 200;
  deployments: Array<{ environment: { id: number; name: string }; current_user_can_approve: boolean }> = [];
  annotationsStatus = 200;
  jobsStatus = 200;
  annotations: Record<number, Array<{ annotation_level: string; message: string; path: string }>> = {};
  requests: string[] = [];

  run(attempt = this.attempt) {
    return {
      id: 101, name: "Release", display_title: "v1.4.0", event: "push", head_branch: "v1.4.0", head_sha: "a".repeat(40),
      status: attempt === this.attempt ? this.status : "completed", conclusion: attempt === this.attempt ? this.conclusion : "failure",
      run_attempt: attempt, html_url: url, updated_at: `2026-01-01T00:00:${String(this.updated).padStart(2, "0")}Z`,
      triggering_actor: { login: this.actor },
    };
  }

  fetch = async (target: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const { pathname, searchParams } = new URL(String(target));
    this.requests.push(pathname + (searchParams.get("page") ? `?page=${searchParams.get("page")}` : ""));
    if (pathname === "/user") return Response.json({ login: "tester" });
    if (pathname === root) return Response.json({ id: 1 }, { status: this.repoStatus });
    const etag = `"${this.status}-${this.conclusion}-${this.attempt}-${this.updated}"`;
    if (pathname === `${root}/actions/runs/101`) {
      if (this.runStatus !== 200) return Response.json({}, { status: this.runStatus });
      if ((init?.headers as Record<string, string> | undefined)?.["if-none-match"] === etag) return new Response(null, { status: 304 });
      return Response.json(this.run(), { headers: { etag } });
    }
    const attemptMatch = /^\/repos\/example\/project\/actions\/runs\/101\/attempts\/(\d+)(\/jobs)?$/.exec(pathname);
    if (attemptMatch && !attemptMatch[2]) return Response.json(this.run(Number(attemptMatch[1])));
    if (attemptMatch && this.jobsStatus !== 200) return Response.json({}, { status: this.jobsStatus });
    if (attemptMatch) {
      const all = (this.jobs[Number(attemptMatch[1])] ?? []).map((job) => ({
        id: job.id, name: job.name, status: job.status, conclusion: job.conclusion,
        html_url: `https://github.com/example/project/actions/runs/101/job/${job.id}`,
        steps: [{ name: "Checkout", conclusion: "success" }, ...(job.step ? [{ name: job.step, conclusion: job.conclusion }] : [])],
        started_at: "2026-01-01T00:00:00Z", completed_at: job.status === "completed" ? `2026-01-01T00:01:${job.id % 60}Z` : null,
      }));
      const page = Number(searchParams.get("page") ?? 1);
      const slice = all.slice((page - 1) * 100, page * 100);
      const jobsEtag = `"jobs-${attemptMatch[1]}-${page}-${JSON.stringify(all.map((j) => [j.status, j.conclusion]))}-${this.totalOffset}"`;
      if (page === 1 && (init?.headers as Record<string, string> | undefined)?.["if-none-match"] === jobsEtag) return new Response(null, { status: 304 });
      const headers: Record<string, string> = { etag: jobsEtag };
      if (page * 100 < all.length) headers["link"] = `<https://api.github.com${pathname}?per_page=100&page=${page + 1}>; rel="next"`;
      return Response.json({ total_count: all.length + this.totalOffset, jobs: slice }, { headers });
    }
    if (pathname === `${root}/actions/runs/101/pending_deployments`) return Response.json(this.deployments, { status: this.deploymentsStatus });
    const annotation = /^\/repos\/example\/project\/check-runs\/(\d+)\/annotations$/.exec(pathname);
    if (annotation) return Response.json(this.annotations[Number(annotation[1])] ?? [], { status: this.annotationsStatus });
    return Response.json({}, { status: 404 });
  };
}

async function setup(actions: FakeActions) {
  const adapter = new GitHubWorkflowRunSource(new GitHubApi({ token: async () => "test", fetch: actions.fetch as typeof fetch }));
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

it("routes run, attempt and job URLs and rejects others", async () => {
  const sources = defaultSources();
  const run = await sources.resolve("https://GitHub.com/Example/Project/actions/runs/101?check_suite_focus=true");
  assert.equal(run.adapter.type, "github.workflow_run");
  assert.equal(run.key, "github.com/example/project/actions/runs/101");
  assert.equal(run.url, "https://github.com/Example/Project/actions/runs/101");
  assert.equal((await sources.resolve(`${url}/job/555`)).key, run.key);
  const attempt = await sources.resolve(`${url}/attempts/2`);
  assert.equal(attempt.key, `${run.key}/attempts/2`);
  for (const bad of [`${root}/actions/runs/abc`, "https://github.com/example/project/actions/runs/0", "https://github.com/example/project/actions/runs/101/attempts/0"]) {
    assert.throws(() => run.adapter.canonicalize(bad));
  }
});

it("reports an early job failure at once, then the failed run, and completes the watch", async () => {
  const actions = new FakeActions();
  actions.actor = "tester"; // the watching account pushed the tag
  actions.jobs[1] = [{ id: 1, name: "build", status: "in_progress", conclusion: null }];
  const { h, client, pending, poll, watch } = await setup(actions);
  try {
    const added = await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    assert.deepEqual(await pending(), []);

    actions.updated++;
    actions.jobs[1] = [
      { id: 1, name: "build", status: "completed", conclusion: "failure", step: "Compile" },
      { id: 2, name: "publish", status: "in_progress", conclusion: null },
    ];
    actions.annotations[1] = [{ annotation_level: "warning", message: "ignored", path: "a" }, { annotation_level: "failure", message: "error TS2322", path: "src/x.ts" }];
    await poll();
    const failure = (await pending()).find((e) => e.category === "jobs" && e.summary.what === "job build");
    assert.equal(failure?.urgency, "immediate");
    assert.equal(failure?.summary.step, "Compile");
    assert.equal(failure?.summary.quote, "src/x.ts: error TS2322");
    // A job start, even by the watching account, never wakes the session.
    assert.equal((await pending()).find((e) => e.summary.what === "job publish")?.urgency, "passive");

    actions.updated++;
    actions.status = "completed";
    actions.conclusion = "failure";
    actions.jobs[1] = actions.jobs[1].map((job) => ({ ...job, status: "completed", conclusion: job.conclusion ?? "success" }));
    await poll();
    await poll();
    const transition = (await pending()).find((e) => e.summary.what === "run" && e.summary.detail === "completed · failure");
    assert.equal(transition?.urgency, "immediate");
    assert.equal((await watch(added.id)).state, "completed");
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("reports success batched, as its own turn, and completes the watch", async () => {
  const actions = new FakeActions();
  actions.actor = "tester";
  actions.jobs[1] = [{ id: 1, name: "build", status: "in_progress", conclusion: null }];
  const { h, client, pending, poll, watch } = await setup(actions);
  try {
    const added = await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    actions.updated++;
    actions.status = "completed";
    actions.conclusion = "success";
    actions.jobs[1] = [{ id: 1, name: "build", status: "completed", conclusion: "success" }];
    await poll();
    await poll();
    const transition = (await pending()).find((e) => e.summary.what === "run" && e.summary.detail === "completed · success");
    assert.equal(transition?.summary.quote, "Release: v1.4.0 (push on v1.4.0)");
    assert.equal(transition?.urgency, "batched");
    assert.equal((await watch(added.id)).state, "completed");
    // Nothing else is pending: the batch wait alone sends it.
    h.clock.advance(31_000);
    await h.daemon.deliver();
    assert.ok(client.last().text.includes("completed · success"));
    assert.equal(client.last().urgency, "batched");
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("reports a run that had already failed when the watch is added once, and completes the watch", async () => {
  const actions = new FakeActions();
  actions.status = "completed";
  actions.conclusion = "failure";
  actions.jobs[1] = [
    { id: 1, name: "build", status: "completed", conclusion: "success" },
    { id: 2, name: "test", status: "completed", conclusion: "failure", step: "Run tests" },
  ];
  const { h, client, pending, poll, watch } = await setup(actions);
  try {
    const added = await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    await poll();
    const events = await pending();
    // Reported once through the generic finish report, with the run's status as detail.
    assert.deepEqual(events.map((e) => [e.summary.what, e.summary.detail]), [["finished", "Failed"]]);
    assert.ok(events.every((e) => e.urgency === "batched"));
    assert.equal((await watch(added.id)).state, "completed");
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("leaves a gap on approvals only when pending deployments are not readable", async () => {
  const actions = new FakeActions();
  actions.jobs[1] = [{ id: 1, name: "deploy", status: "waiting", conclusion: null }];
  const { h, client, pending, poll } = await setup(actions);
  try {
    await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    actions.updated++;
    actions.status = "waiting";
    actions.deploymentsStatus = 403;
    await poll();
    const listed = (await client.request<{ watches: Array<WatchView & { coverage?: unknown; health?: string }> }>("watch.list")).watches[0]!;
    assert.notEqual(listed.health, "blocked");
    await poll();
    await poll();
    const waiting = (await pending()).find((e) => e.summary.what === "status");
    assert.equal(waiting?.summary.detail, "Waiting for approval");
    assert.equal(waiting?.urgency, "immediate");
    assert.equal(actions.requests.filter((r) => r.endsWith("/pending_deployments")).length, 1);
    assert.ok(actions.requests.filter((r) => r === `${root}/actions/runs/101`).length >= 4);
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("follows a new attempt on a run watch, and an attempt watch ends with its own attempt", async () => {
  const actions = new FakeActions();
  actions.jobs[1] = [{ id: 1, name: "build", status: "in_progress", conclusion: null }];
  const { h, client, pending, poll, watch } = await setup(actions);
  try {
    const runWatch = await client.request<WatchView>("watch.add", { source: url });
    const attemptWatch = await client.request<WatchView>("watch.add", { source: `${url}/attempts/1` });
    await h.daemon.collect();
    actions.attempt = 2;
    actions.updated++;
    actions.status = "queued";
    actions.jobs[2] = [{ id: 11, name: "build", status: "queued", conclusion: null }];
    await poll();
    await poll();
    const events = await pending();
    assert.ok(events.some((e) => e.watch === runWatch.label && e.summary.what === "new attempt" && e.urgency === "batched"));
    assert.ok(!events.some((e) => e.kind === "removed"));
    assert.equal((await watch(attemptWatch.id)).state, "completed");
    assert.equal((await watch(runWatch.id)).state, "active");
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("ends the watch as deleted after two not-found reads of a readable repository", async () => {
  const actions = new FakeActions();
  const { h, client, poll, watch } = await setup(actions);
  try {
    const added = await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    actions.runStatus = 404;
    actions.repoStatus = 404; // access lost: never deleted
    await poll(); await poll(); await poll();
    assert.equal((await watch(added.id)).state, "active");
    actions.repoStatus = 200;
    await poll(400_000); await poll(400_000); await poll(400_000); await poll(400_000);
    assert.equal((await watch(added.id)).state, "completed");
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("pages jobs, uses ETags, and reports a count mismatch as partial", async () => {
  const actions = new FakeActions();
  actions.jobs[1] = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, name: `job ${i}`, status: "in_progress", conclusion: null }));
  const adapter = new GitHubWorkflowRunSource(new GitHubApi({ token: async () => "test", fetch: actions.fetch as typeof fetch }));
  const canonical = adapter.canonicalize(url);
  const base = {
    key: canonical.key, locator: canonical.locator, account: "tester", dueUnits: ["run", "jobs", "approvals", "annotations"],
    categories: ["state", "jobs"], items: new Map(), checkpoints: new Map(), final: false, cadenceS: 60, now: 0, signal: AbortSignal.timeout(5_000),
  };
  const first = await adapter.read({ ...base, cache: {} });
  assert.equal(first.units["jobs"]?.outcome, "full");
  assert.equal((first.units["jobs"] as { items: unknown[] }).items.length, 150);
  assert.equal(first.terminal, undefined);
  actions.status = "completed";
  actions.conclusion = "success";
  actions.jobs[1] = actions.jobs[1]!.map((job) => ({ ...job, status: "completed", conclusion: "success" }));
  const done = await adapter.read({ ...base, cache: first.cache });
  assert.equal(done.terminal, "completed");
  const unchanged = await adapter.read({ ...base, cache: done.cache });
  assert.equal(unchanged.units["run"]?.outcome, "unchanged");
  // More than one page: no ETag shortcut, every page is read again.
  assert.equal(unchanged.units["jobs"]?.outcome, "full");
  assert.equal(unchanged.calls, 3);
  actions.totalOffset = 1;
  const mismatch = await adapter.read({ ...base, cache: {} });
  assert.equal(mismatch.units["jobs"]?.outcome, "partial");
  actions.totalOffset = 0;
  actions.annotationsStatus = 403;
  actions.jobs[1] = [{ id: 1, name: "build", status: "completed", conclusion: "failure" }];
  const failed = await adapter.read({ ...base, cache: {} });
  assert.equal(failed.units["annotations"]?.outcome, "partial");
  assert.equal(failed.units["jobs"]?.outcome, "full");
  assert.equal(failed.error, undefined);
});

it("caps agent watch expiry at three days", async () => {
  const actions = new FakeActions();
  const { h, client } = await setup(actions);
  try {
    const added = await client.request<WatchView>("watch.add", {
      source: url, reason: "release", policy: { expiresAt: new Date(h.clock.now() + 10 * 86_400_000).toISOString() },
    });
    assert.ok(Date.parse(added.expiresAt!) <= h.clock.now() + 3 * 86_400_000);
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("retries a failed final jobs read instead of ending the watch without the jobs", async () => {
  const actions = new FakeActions();
  actions.jobs[1] = [{ id: 1, name: "build", status: "in_progress", conclusion: null }];
  const { h, client, pending, poll, watch } = await setup(actions);
  try {
    const added = await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    actions.updated++;
    actions.status = "completed";
    actions.conclusion = "failure";
    actions.jobs[1] = [{ id: 1, name: "build", status: "completed", conclusion: "failure", step: "Compile" }];
    actions.jobsStatus = 502;
    await poll(); await poll();
    assert.equal((await watch(added.id)).state, "active");
    actions.jobsStatus = 200;
    await poll(400_000); await poll(400_000); await poll(400_000);
    assert.equal((await watch(added.id)).state, "completed");
    assert.ok((await pending()).some((e) => e.summary.what === "job build" && e.urgency === "immediate"));
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("reports a finished run once even when the first read failed", async () => {
  const actions = new FakeActions();
  actions.status = "completed";
  actions.conclusion = "failure";
  actions.jobs[1] = [{ id: 2, name: "test", status: "completed", conclusion: "failure" }];
  actions.runStatus = 502;
  const { h, client, pending, poll } = await setup(actions);
  try {
    await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    actions.runStatus = 200;
    await poll(400_000); await poll(400_000);
    assert.ok((await pending()).some((e) => e.summary.what === "finished" && e.summary.detail === "Failed"));
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("does not report the previous attempt's failure when a run URL is added again after a re-run", async () => {
  const actions = new FakeActions();
  actions.status = "completed";
  actions.conclusion = "failure";
  actions.jobs[1] = [{ id: 2, name: "test", status: "completed", conclusion: "failure" }];
  const { h, client, pending, poll, watch } = await setup(actions);
  try {
    const first = await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect(); await poll();
    assert.equal((await watch(first.id)).state, "completed");
    const before = (await pending()).length;
    actions.attempt = 2; actions.updated++; actions.status = "queued"; actions.conclusion = null;
    actions.jobs[2] = [{ id: 12, name: "test", status: "queued", conclusion: null }];
    const second = await client.request<WatchView>("watch.add", { source: url });
    await poll();
    assert.ok(!(await pending()).slice(before).some((e) => e.watch === second.label && e.urgency === "immediate"));
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("keeps watch_update within the three-day cap and links attempt watches to their attempt", async () => {
  const actions = new FakeActions();
  const { h, client } = await setup(actions);
  try {
    const added = await client.request<WatchView>("watch.add", { source: `${url}/attempts/1` });
    const updated = await client.request<WatchView>("watch.update", {
      watch: added.id, expectedRevision: added.revision, policy: { expiresAt: new Date(h.clock.now() + 20 * 86_400_000).toISOString() },
    });
    assert.ok(Date.parse(updated.expiresAt!) <= h.clock.now() + 3 * 86_400_000);
    const adapter = new GitHubWorkflowRunSource(new GitHubApi({ token: async () => "test", fetch: actions.fetch as typeof fetch }));
    const c = adapter.canonicalize(`${url}/attempts/1`);
    const read = await adapter.read({ key: c.key, locator: c.locator, account: "t", dueUnits: ["run", "jobs", "approvals", "annotations"],
      categories: ["state", "jobs"], items: new Map(), checkpoints: new Map(), cache: {}, final: false, cadenceS: 60, now: 0, signal: AbortSignal.timeout(5_000) });
    const run = (read.units["run"] as { items: Array<{ summary: Record<string, unknown> }> }).items[0]!;
    assert.equal(run.summary["url"], `${url}/attempts/1`);
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("does not keep a jobs ETag after a failed later page or for runs over one page", async () => {
  const actions = new FakeActions();
  actions.jobs[1] = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, name: `j${i}`, status: "in_progress", conclusion: null }));
  const adapter = new GitHubWorkflowRunSource(new GitHubApi({ token: async () => "test", fetch: actions.fetch as typeof fetch }));
  const c = adapter.canonicalize(url);
  const read = await adapter.read({ key: c.key, locator: c.locator, account: "t", dueUnits: ["run", "jobs", "approvals", "annotations"],
    categories: ["state", "jobs"], items: new Map(), checkpoints: new Map(), cache: {}, final: false, cadenceS: 60, now: 0, signal: AbortSignal.timeout(5_000) });
  assert.equal(read.cache["jobs.etag"], undefined);
});

it("reports a run's completion even when its jobs are never read completely", async () => {
  const actions = new FakeActions();
  actions.jobs[1] = [{ id: 1, name: "build", status: "in_progress", conclusion: null }];
  const { h, client, pending, poll, watch } = await setup(actions);
  try {
    const added = await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    actions.updated++;
    actions.status = "completed";
    actions.conclusion = "success";
    actions.jobs[1] = [{ id: 1, name: "build", status: "completed", conclusion: "success" }];
    actions.totalOffset = 5; // the declared count never matches: jobs stay partial
    await poll(); await poll(); await poll();
    assert.equal((await watch(added.id)).state, "completed");
    assert.ok((await pending()).some((e) => e.summary.what === "run" && e.summary.detail === "completed · success" && e.urgency === "batched"));
  } finally {
    client.close();
    await h.cleanup();
  }
});

it("reports a re-run that already failed when first seen at once", async () => {
  const actions = new FakeActions();
  actions.jobs[1] = [{ id: 1, name: "build", status: "in_progress", conclusion: null }];
  const { h, client, pending, poll } = await setup(actions);
  try {
    await client.request<WatchView>("watch.add", { source: url });
    await h.daemon.collect();
    actions.attempt = 2; actions.updated++; actions.status = "completed"; actions.conclusion = "failure";
    actions.jobs[2] = [{ id: 11, name: "build", status: "completed", conclusion: "failure" }];
    await poll();
    const run = (await pending()).find((e) => e.summary.what === "new attempt");
    assert.equal(run?.urgency, "immediate");
  } finally {
    client.close();
    await h.cleanup();
  }
});
