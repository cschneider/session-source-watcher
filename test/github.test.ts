// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import { runConformance } from "../src/plugin/conformance.js";
import { GitHubPlugin } from "../src/sources/github/plugin.js";
import type { Checkpoint, KnownItem, ReadInput, ReadResult } from "../src/core/source.js";
import type { PullRequestEvidence } from "../src/core/evidence.js";
import { diffRead, fingerprint } from "../src/core/diff.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubApi, mappedAccount } from "../src/sources/github/api.js";
import { GitHubPullRequestSource, parsePullRequestUrl, type PullRequestLocator } from "../src/sources/github/pullRequest.js";
import type { WatchView } from "../src/protocol/methods.js";
import { FakeAdapter, flush, startHarness } from "./helpers.js";

interface Route {
  status?: number;
  body?: unknown;
  etag?: string;
  headers?: Record<string, string>;
}

let server: Server;
let base = "";
let routes = new Map<string, Route | ((query: URLSearchParams, req: { etag?: string }) => Route)>();
const requests: string[] = [];

before(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    requests.push(`${url.pathname}${url.search}`);
    const entry = routes.get(url.pathname);
    const route = typeof entry === "function" ? entry(url.searchParams, { etag: String(req.headers["if-none-match"] ?? "") }) : entry;
    if (!route) {
      res.writeHead(404).end("{}");
      return;
    }
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-ratelimit-remaining": "4999",
      "x-ratelimit-limit": "5000",
      "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
      ...route.headers,
    };
    if (route.etag) {
      headers["etag"] = route.etag;
      if (req.headers["if-none-match"] === route.etag) {
        res.writeHead(304, headers).end();
        return;
      }
    }
    res.writeHead(route.status ?? 200, headers).end(JSON.stringify(route.body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

after(() => server.close());

const repo = "/repos/octo/app";
const sha = "a".repeat(40);

function pr(overrides: Record<string, unknown> = {}) {
  return {
    state: "open",
    merged: false,
    draft: false,
    title: "Fix cache",
    updated_at: "2027-01-04T09:00:00Z",
    html_url: "https://github.com/octo/app/pull/7",
    head: { sha, ref: "fix-cache" },
    base: { ref: "main" },
    ...overrides,
  };
}

function source(): GitHubPullRequestSource {
  return new GitHubPullRequestSource(new GitHubApi({ token: async () => "t", apiBase: { "github.com": base } }));
}

function input(overrides: Partial<ReadInput<PullRequestLocator>> = {}): ReadInput<PullRequestLocator> {
  return {
    locator: parsePullRequestUrl("https://github.com/octo/app/pull/7"),
    account: "me",
    dueUnits: ["state", "reviews", "comments.issue", "comments.review", "checks", "statuses"],
    categories: ["state", "commits", "reviews", "comments", "checks"],
    items: new Map<string, KnownItem>(),
    checkpoints: new Map<string, Checkpoint>(),
    cache: {},
    final: false,
    cadenceS: 120,
    now: Date.UTC(2027, 0, 4, 10),
    signal: AbortSignal.timeout(5000),
    ...overrides,
  };
}

function itemsOf(result: ReadResult, unit: string) {
  const outcome = result.units[unit];
  return outcome && "items" in outcome ? outcome.items : [];
}

beforeEach(() => {
  requests.length = 0;
  routes = new Map();
  routes.set(`${repo}/pulls/7`, { body: pr(), etag: '"pr1"' });
  routes.set(`${repo}/pulls/7/reviews`, { body: [{ id: 11, state: "CHANGES_REQUESTED", body: "Locale missing", submitted_at: "2027-01-04T09:30:00Z", user: { login: "rev" }, html_url: "https://github.com/octo/app/pull/7#pullrequestreview-11" }] });
  routes.set(`${repo}/issues/7/comments`, { body: [{ id: 21, body: "LGTM", updated_at: "2027-01-04T09:40:00Z", user: { login: "rev" }, html_url: "https://github.com/octo/app/pull/7#issuecomment-21" }] });
  routes.set(`${repo}/pulls/7/comments`, { body: [] });
  routes.set(`${repo}/commits/${sha}/check-runs`, {
    body: {
      check_runs: [
        { id: 1, name: "unit", app: { id: 15 }, status: "completed", conclusion: "success", started_at: "2027-01-04T09:00:00Z", html_url: "https://github.com/octo/app/runs/1" },
        { id: 2, name: "unit", app: { id: 15 }, status: "completed", conclusion: "failure", started_at: "2027-01-04T09:10:00Z", html_url: "https://github.com/octo/app/runs/2" },
      ],
    },
  });
  routes.set(`${repo}/commits/${sha}/status`, { body: { statuses: [{ context: "ci/legacy", state: "pending" }] } });
});

describe("GitHub pull-request source", () => {
  it("declares a URL pattern per GitHub type, so pattern routing picks the right type", () => {
    const { manifest } = new GitHubPlugin({ token: async () => "t", cliAccounts: () => [] });
    const typeOf = (url: string) => manifest.sources.filter((entry) => entry.urlPatterns.some((pattern) => new RegExp(pattern, "u").test(url))).map((entry) => entry.type);
    assert.deepEqual(typeOf("https://github.com/o/r/pull/1"), ["github.pull_request"]);
    assert.deepEqual(typeOf("https://github.com/o/r/issues/2"), ["github.issue"]);
    assert.deepEqual(typeOf("https://github.com/o/r/tree/release/next"), ["github.branch"]);
    assert.deepEqual(typeOf("https://github.com/o/r/actions/runs/3"), ["github.workflow_run"]);
    assert.deepEqual(typeOf("https://github.com/o/r/commit/abcdef1"), ["github.commit"]);
  });

  it("passes the plugin conformance check as the built-in GitHub plugin", async () => {
    const github = source();
    github.resolveAccount = async () => ({ account: "me", budgetKey: "github:github.com/me" });
    const plugin = new GitHubPlugin({ sources: [github], token: async () => "t", accountsFile: "/nonexistent/github-accounts.json",
      cliAccounts: () => [{ host: "github.com", login: "me" }] });
    const results = await runConformance("", { inProcess: plugin, urls: ["https://github.com/octo/app/pull/7"], timeoutMs: 10_000 });
    assert.deepEqual(results.filter((result) => result.status === "fail"), [], JSON.stringify(results, null, 2));
    assert.ok(results.some((result) => result.name.endsWith("first read") && result.status === "pass"));
  });


  for (const host of ["github.com", "git.enterprise.example"]) {
    it(`keeps typed provider values and reports head and review gaps on ${host}`, async () => {
      const scopes: Array<string | undefined> = [];
      const prefix = host === "github.com" ? "" : "/api/v3";
      const graph = host === "github.com" ? "/graphql" : "/api/graphql";
      const api = new GitHubApi({
        apiBase: { [host]: `${base}${prefix}` },
        token: async (_host, scope) => { scopes.push(scope); return "fake-token"; },
      });
      const adapter = new GitHubPullRequestSource(api);
      routes.set(`${prefix}${repo}/pulls/7`, { body: pr({ mergeable_state: "blocked", merged_at: null }) });
      routes.set(graph, { body: { data: { repository: { pullRequest: { headRefOid: sha, reviewDecision: "REVIEW_REQUIRED" } } } } });
      const read = () => adapter.read(input({
        locator: parsePullRequestUrl(`https://${host}/octo/app/pull/7`),
        structured: true, categories: ["state"],
      }));
      const blocked = await read();
      assert.deepEqual(blocked.evidence?.mergeability, { coverage: "complete", value: "blocked" });
      assert.deepEqual(blocked.evidence?.reviewDecision, { coverage: "complete", value: "REVIEW_REQUIRED" });
      assert.deepEqual(scopes, ["octo/app", "octo/app"]);
      routes.set(`${prefix}${repo}/pulls/7`, { body: pr({ mergeable_state: "unknown", merged_at: null }) });
      routes.set(graph, { body: { data: { repository: { pullRequest: { headRefOid: "b".repeat(40), reviewDecision: "APPROVED" } } } } });
      const computing = await read();
      assert.deepEqual(computing.evidence?.mergeability, { coverage: "unknown", reason: "provider-computing" });
      assert.deepEqual(computing.evidence?.reviewDecision, { coverage: "unknown", reason: "head-changed-during-read" });
      routes.set(graph, { body: { errors: [{ message: "Field is unsupported" }] } });
      routes.set(`${prefix}${repo}/pulls/7`, { body: pr({ state: "closed", merged: true, merged_at: "2027-01-04T10:00:00Z" }) });
      const finished = await read();
      assert.deepEqual(finished.evidence?.state, { coverage: "complete", value: "merged" });
      assert.deepEqual(finished.evidence?.mergedAt, { coverage: "complete", value: "2027-01-04T10:00:00.000Z" });
      assert.equal((finished.evidence as PullRequestEvidence | undefined)?.reviewDecision.coverage, "unavailable");
    });
  }

  it("preserves structured evidence and provider backoff when review lookup is throttled", async () => {
    routes.set(`${repo}/pulls/7`, { body: pr({ mergeable_state: "blocked", merged_at: null }) });
    routes.set("/graphql", { status: 429, headers: { "retry-after": "120" } });
    const result = await source().read(input({ structured: true, categories: ["state"] }));
    assert.deepEqual(result.evidence?.state, { coverage: "complete", value: "open" });
    assert.deepEqual(result.evidence?.reviewDecision, { coverage: "unavailable", reason: "review-decision-rate-limit" });
    assert.equal(result.error?.kind, "rate-limit");
    assert.equal(result.error?.retryAfterS, 120);
  });

  it("uses the provider reset for a rate limit reported in a successful GraphQL response", async () => {
    routes.set(`${repo}/pulls/7`, { body: pr({ mergeable_state: "blocked", merged_at: null }) });
    const reset = Math.floor(Date.now() / 1000) + 600;
    routes.set("/graphql", {
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
      body: { data: null, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] },
    });
    const result = await source().read(input({ structured: true, categories: ["state"] }));
    assert.deepEqual(result.evidence?.state, { coverage: "complete", value: "open" });
    assert.deepEqual(result.evidence?.reviewDecision, { coverage: "unavailable", reason: "review-decision-rate-limit" });
    assert.equal(result.error?.kind, "rate-limit");
    const remaining = reset - Math.floor(Date.now() / 1000);
    assert.ok(result.error.retryAfterS! >= remaining && result.error.retryAfterS! <= 600);
  });

  it("delivers unchanged structured evidence after renewing an expired watch", async () => {
    routes.set("/user", { body: { login: "me" } });
    routes.set(`${repo}/pulls/7`, { body: pr({ mergeable_state: "blocked", merged_at: null }) });
    routes.set("/graphql", { body: { data: { repository: { pullRequest: { headRefOid: sha, reviewDecision: "REVIEW_REQUIRED" } } } } });
    const h = await startHarness(undefined, [source()]);
    try {
      const adapter = await FakeAdapter.connect(h.paths, "board", true);
      const watch = await adapter.request<WatchView>("watch.add", {
        source: "https://github.com/octo/app/pull/7", delivery: "structured", changes: ["state"],
        policy: { expiresAt: new Date(h.clock.now() + 1_000).toISOString() },
      });
      await h.daemon.collect();
      assert.equal(requests.filter((path) => path === "/graphql").length, 1);
      h.clock.advance(1_001);
      await h.daemon.collect();
      await h.daemon.deliver();
      assert.equal(adapter.structured.length, 0);

      const expiresAt = new Date(h.clock.now() + 180_000).toISOString();
      const renewed = await adapter.request<WatchView>("watch.update", { watch: watch.id, policy: { expiresAt } });
      assert.equal(renewed.state, "active");
      await h.daemon.collect();
      await h.daemon.deliver();
      assert.equal(adapter.structured.length, 1);
      const packet = adapter.structured[0]!;
      assert.equal(packet.events[0]?.watch, watch.id);
      assert.equal(packet.events[0]?.generation, 2);
      assert.deepEqual(packet.evidence[0]?.snapshot.reviewDecision, { coverage: "complete", value: "REVIEW_REQUIRED" });
    } finally {
      await h.cleanup();
    }
  });

  it("reconciles an undelivered snapshot after undo and replaces an expired structured watch", async () => {
    routes.set("/user", { body: { login: "me" } });
    routes.set(`${repo}/pulls/7`, { body: pr({ mergeable_state: "blocked", merged_at: null }) });
    routes.set("/graphql", { body: { data: { repository: { pullRequest: { headRefOid: sha, reviewDecision: "REVIEW_REQUIRED" } } } } });
    const h = await startHarness(undefined, [source()]);
    try {
      const adapter = await FakeAdapter.connect(h.paths, "board", true);
      const args = { source: "https://github.com/octo/app/pull/7", delivery: "structured", changes: ["state"] };
      const watch = await adapter.request<WatchView>("watch.add", {
        ...args, policy: { expiresAt: new Date(h.clock.now() + 180_000).toISOString() },
      });
      adapter.structuredAnswer = () => ({ status: "not-admitted" });
      await h.daemon.collect();
      await h.daemon.deliver();
      const original = adapter.structured[0]!;
      assert.equal(original.events[0]?.kind, "initial");
      await adapter.request("watch.remove", { watch: watch.id });
      await adapter.request("watch.restore", { watch: watch.id });
      h.clock.advance(31_000);
      await h.daemon.collect();
      await h.daemon.deliver();
      await h.daemon.deliver();
      const replacement = adapter.structured[1]!;
      assert.notEqual(replacement.packet, original.packet);
      assert.equal(replacement.events[0]?.watch, watch.id);
      assert.equal(replacement.events[0]?.generation, 3);
      assert.deepEqual(replacement.evidence[0]?.snapshot.state, { coverage: "complete", value: "open" });

      h.clock.advance(180_000);
      await h.daemon.collect();
      const expiresAt = new Date(h.clock.now() + 180_000).toISOString();
      const renewed = await adapter.request<WatchView>("watch.add", { ...args, policy: { expiresAt } });
      assert.notEqual(renewed.id, watch.id);
      assert.equal(renewed.state, "active");
      assert.equal(renewed.expiresAt, expiresAt);
      assert.equal(renewed.structuredBaseline, "unverified");
    } finally {
      await h.cleanup();
    }
  });

  it("delivers shared baselines, coverage and terminal evidence on a separate negotiated lane", async () => {
    routes.set("/user", { body: { login: "me" } });
    const url = "https://github.com/octo/app/pull/7";
    const setMerge = (mergeable_state: string, extra: Record<string, unknown> = {}) => {
      routes.set(`${repo}/pulls/7`, { body: pr({ mergeable_state, merged_at: null, ...extra }) });
    };
    const setReview = (reviewDecision: string, head = sha) => {
      routes.set("/graphql", { body: { data: { repository: { pullRequest: { headRefOid: head, reviewDecision } } } } });
    };
    setMerge("blocked");
    setReview("REVIEW_REQUIRED");
    const h = await startHarness(undefined, [source()]);
    try {
      const adapter = await FakeAdapter.connect(h.paths, "board", true);
      const legacy = await FakeAdapter.connect(h.paths, "legacy");
      const cycle = async () => {
        await h.daemon.collect();
        await h.daemon.deliver();
        await flush();
      };
      await assert.rejects(legacy.request("watch.add", { source: url, delivery: "structured" }), /registered receiver/);
      await legacy.request("watch.add", { source: url, changes: ["state"] });
      await adapter.request("watch.add", { source: "test://chat" });
      await cycle();
      let markReceived!: () => void;
      let admitChat!: (reply: { status: "admitted"; receipt: string }) => void;
      const received = new Promise<void>((resolve) => { markReceived = resolve; });
      const chatReply = new Promise<{ status: "admitted"; receipt: string }>((resolve) => { admitChat = resolve; });
      adapter.answer = () => {
        markReceived();
        return chatReply;
      };
      h.source.items = [h.source.comment("1", "Leave this chat packet open")];
      h.clock.advance(61_000);
      await h.daemon.collect();
      const blockedChat = h.daemon.deliver();
      await received;
      assert.equal(adapter.delivered.length, 1);
      setReview("REVIEW_REQUIRED", "b".repeat(40));
      const watch = await adapter.request<WatchView>("watch.add", { source: url, delivery: "structured", changes: ["state"],
        policy: { postMergeCI: false } });
      assert.equal(watch.structuredBaseline, "unverified");
      await assert.rejects(adapter.request("watch.add", { source: url }), /structured watch already exists/);
      await cycle();
      const initialGap = adapter.structured[0]!;
      assert.equal(initialGap.events[0]?.kind, "coverage-gap");
      assert.equal((await adapter.request<{ watches: WatchView[] }>("watch.list")).watches.find((item) => item.id === watch.id)?.structuredBaseline, "unverified");
      const assess = (packet: typeof initialGap) => ({ packet: packet.packet, outcome: "handled", events: packet.events.map((event) => event.id) });
      await adapter.request("watch.ack", assess(initialGap));
      setReview("REVIEW_REQUIRED");
      h.clock.advance(61_000);
      await cycle();
      const initial = adapter.structured[1]!;
      assert.equal(initial.events[0]?.kind, "initial");
      assert.equal(initial.events[0]?.evidenceRevision, initial.evidence[0]?.revision);
      assert.equal(initial.events[0]?.watch, watch.id);
      assert.equal(adapter.delivered.length, 1);
      admitChat({ status: "admitted", receipt: "msg-1" });
      await blockedChat;
      await assert.rejects(legacy.request("watch.ack", assess(initial)), /No watcher message/);
      await assert.rejects(adapter.request("watch.ack", { ...assess(initial), events: [] }), /exact event IDs/);
      await adapter.request("watch.ack", assess(initial));
      h.clock.advance(61_000);
      await cycle();
      assert.equal(adapter.structured.length, 2, "poll timestamps do not create evidence changes");

      setMerge("unstable");
      adapter.structuredAnswer = () => ({ status: "not-admitted" });
      h.clock.advance(61_000);
      await cycle();
      const changed = adapter.structured[2]!;
      assert.deepEqual(changed.evidence[0]?.snapshot.mergeability, { coverage: "complete", value: "unstable" });
      const withoutReceiver = await FakeAdapter.connect(h.paths, "board");
      setMerge("unknown");
      h.clock.advance(61_000);
      await cycle();
      const listed = await withoutReceiver.request<{ watches: WatchView[] }>("watch.list");
      assert.match(listed.watches.find((item) => item.id === watch.id)?.deliveryGap ?? "", /receiver/);
      assert.equal(withoutReceiver.delivered.length, 0, "structured evidence never downgrades to chat");
      await assert.rejects(adapter.request("watch.ack", assess(changed)), /replaced/);

      const reconnected = await FakeAdapter.connect(h.paths, "board", true);
      await cycle();
      const replay = reconnected.structured[0]!;
      assert.deepEqual(replay, { ...changed, epoch: reconnected.epoch });
      await reconnected.request("watch.ack", assess(replay));
      await cycle();
      const gap = reconnected.structured[1]!;
      assert.equal(gap.events[0]?.kind, "coverage-gap");
      assert.deepEqual(gap.evidence[0]?.snapshot.mergeability, { coverage: "unknown", reason: "provider-computing" });
      await reconnected.request("watch.ack", assess(gap));

      setMerge("clean");
      h.clock.advance(61_000);
      await cycle();
      const recovery = reconnected.structured[2]!;
      assert.equal(recovery.events[0]?.kind, "snapshot");
      for (const merge of ["unstable", "blocked"]) {
        setMerge(merge);
        h.clock.advance(61_000);
        await cycle();
      }
      await reconnected.request("watch.ack", assess(recovery));
      await cycle();
      const latest = reconnected.structured[3]!;
      assert.deepEqual(latest.evidence[0]?.snapshot.mergeability, { coverage: "complete", value: "blocked" });
      await reconnected.request("watch.ack", assess(latest));

      setReview("REVIEW_REQUIRED", "b".repeat(40));
      setMerge("unknown", { state: "closed", merged: true, merged_at: "2027-01-04T10:00:00Z" });
      h.clock.advance(61_000);
      await cycle();
      await cycle();
      const terminal = reconnected.structured[4]!;
      assert.equal(terminal.events[0]?.kind, "terminal");
      assert.deepEqual(terminal.evidence[0]?.snapshot.state, { coverage: "complete", value: "merged" });
      assert.notEqual(terminal.evidence[0]?.snapshot.reviewDecision.coverage, "complete");
      assert.equal((await reconnected.request<{ watches: WatchView[] }>("watch.list")).watches.find((item) => item.id === watch.id)?.state, "completed");
      assert.deepEqual(await reconnected.request("watch.ack", assess(terminal)), { assessed: 1, packetClosed: true });
    } finally {
      await h.cleanup();
    }
  });

  it("reports network permission denial without treating it as missing credentials", async () => {
    const api = new GitHubApi({
      token: async () => "test",
      fetch: async () => { throw new Error("fetch failed", { cause: Object.assign(new Error("blocked"), { code: "EPERM" }) }); },
    });
    await assert.rejects(api.get("github.com", "/user", { signal: AbortSignal.timeout(1000) }),
      /GitHub network access denied \(EPERM\).*sandbox permissions/);
  });

  it("maps repositories and owners to gh accounts, longest match first", () => {
    const file = join(mkdtempSync(join(tmpdir(), "ssw-accounts-")), "github-accounts.json");
    writeFileSync(file, JSON.stringify({ accounts: { "github.com": "work", "github.com/Octo": "personal", "github.com/octo/Special": "bot", "ghe.example.com": "bad name;" } }));
    assert.equal(mappedAccount("github.com", "octo", file), "personal");
    assert.equal(mappedAccount("github.com", "octo/special", file), "bot", "a repository mapping wins over its owner");
    assert.equal(mappedAccount("github.com", "octo/app", file), "personal", "other repositories use the owner mapping");
    assert.equal(mappedAccount("github.com", "other", file), "work");
    assert.equal(mappedAccount("github.com", undefined, file), "work");
    assert.equal(mappedAccount("ghe.example.com", "octo", file), undefined, "invalid logins are ignored");
    assert.equal(mappedAccount("github.com", "octo", join(tmpdir(), "missing-ssw.json")), undefined);
  });

  it("follows notification pages", async () => {
    const now = Date.UTC(2027, 0, 4, 10);
    const filler = Array.from({ length: 100 }, (_, i) => ({ updated_at: "2027-01-04T09:59:00Z", subject: { type: "PullRequest", url: `${base}/repos/octo/other/pulls/${i}` } }));
    routes.set("/notifications", (query) =>
      query.get("page") === "2"
        ? { body: [{ updated_at: "2027-01-04T09:59:00Z", subject: { type: "PullRequest", url: `${base}/repos/octo/app/pulls/7` } }] }
        : { body: filler, headers: { link: `<${base}/notifications?all=true&page=2>; rel="next"` } },
    );
    const result = await source().hints(
      [{ key: "github.com/octo/app#7", locator: parsePullRequestUrl("https://github.com/octo/app/pull/7"), account: "me", lastReadAt: now - 120_000 }],
      AbortSignal.timeout(5000),
      now,
    );
    assert.deepEqual(result.due, ["github.com/octo/app#7"]);
  });

  it("brings reads forward for watched pull requests with newer notifications", async () => {
    const now = Date.UTC(2027, 0, 4, 10);
    const thread = (n: number, at: string, type = "PullRequest") => ({ updated_at: at, subject: { type, url: `${base}/repos/octo/app/pulls/${n}` } });
    routes.set("/notifications", {
      headers: { "x-poll-interval": "90" },
      body: [thread(7, "2027-01-04T09:59:00Z"), thread(8, "2027-01-04T09:00:00Z"), thread(9, "2027-01-04T09:59:00Z"), thread(10, "2027-01-04T09:59:00Z", "Issue")],
    });
    const group = (n: number, lastReadAt: number) => ({ key: `github.com/octo/app#${n}`, locator: parsePullRequestUrl(`https://github.com/octo/app/pull/${n}`), account: "me", lastReadAt });
    const s = source();
    const result = await s.hints([group(7, now - 120_000), group(8, now - 120_000), group(10, now - 120_000)], AbortSignal.timeout(5000), now);
    assert.deepEqual(result.due, ["github.com/octo/app#7"], "only a newer notification of a watched pull request");
    assert.equal(result.nextAt, now + 90_000, "GitHub's poll interval");
    const query = new URLSearchParams(requests.find((r) => r.startsWith("/notifications"))!.split("?")[1]);
    assert.equal(query.get("all"), "true", "read notifications count too");

    routes.set("/notifications", { status: 403, body: {} });
    requests.length = 0;
    assert.deepEqual((await s.hints([group(7, 0)], AbortSignal.timeout(5000), now)).due, []);
    await s.hints([group(7, 0)], AbortSignal.timeout(5000), now + 60_000);
    assert.equal(requests.filter((r) => r.startsWith("/notifications")).length, 1, "an account without access is skipped for a while");
  });

  it("classifies a 403 by what GitHub refuses: one resource, single sign-on, an IP allow list or a secondary rate limit", async () => {
    const api = new GitHubApi({ token: async () => "t", apiBase: { "github.com": base } });
    const failure = async (route: Route) => {
      routes.set("/repos/octo/locked", route);
      try {
        await api.get("github.com", "/repos/octo/locked", { signal: AbortSignal.timeout(5000) });
      } catch (error) {
        return error as { kind: string; message: string; retryAfterS?: number };
      }
      assert.fail("expected a GitHub error");
    };
    const plain = await failure({ status: 403, body: { message: "Resource not accessible by integration" } });
    assert.equal(plain.kind, "denied");
    assert.equal(plain.message, "GitHub denied access to this resource (403): Resource not accessible by integration");
    const ip = await failure({ status: 403, body: { message: "Although you appear to have the correct authorization credentials, the `octo` organization has an IP allow list enabled, and your IP address is not permitted to access this resource." } });
    assert.equal(ip.kind, "denied");
    assert.match(ip.message, /permitted IP addresses \(403\); connect to a permitted network, such as the corporate VPN/);
    const sso = await failure({ status: 403, headers: { "x-github-sso": "required; url=https://github.com/orgs/octo/sso?authorization_request=x" }, body: { message: "Resource protected by organization SAML enforcement." } });
    assert.equal(sso.kind, "denied");
    assert.match(sso.message, /authorize the token at https:\/\/github\.com\/orgs\/octo\/sso\?authorization_request=x$/);
    const secondary = await failure({ status: 403, body: { message: "You have exceeded a secondary rate limit." } });
    assert.equal(secondary.kind, "rate-limit");
    assert.equal(secondary.retryAfterS, 60);
    const login = await failure({ status: 401, body: { message: "Bad credentials" } });
    assert.equal(login.kind, "auth");
  });

  it("fails only the refused check unit, not the watch, and still reads the other units", async () => {
    routes.set(`${repo}/pulls/7`, { body: pr({ head: { sha, ref: "fix-cache" } }) });
    routes.set(`${repo}/pulls/7/reviews`, { body: [] });
    routes.set(`${repo}/issues/7/comments`, { body: [] });
    routes.set(`${repo}/pulls/7/comments`, { body: [] });
    routes.set(`${repo}/commits/${sha}/check-runs`, { status: 403, body: { message: "Resource not accessible" } });
    routes.set(`${repo}/commits/${sha}/status`, { body: { statuses: [] } });
    const result = await source().read(input({ dueUnits: ["state", "reviews", "comments.issue", "comments.review", "checks", "statuses"] }));
    assert.equal(result.error, undefined, "one refused unit does not refuse the whole watch");
    assert.equal(result.units["checks"]?.outcome, "failed");
    assert.equal(result.units["statuses"]?.outcome, "full", "a denial does not stop the other units");
    routes.delete(`${repo}/commits/${sha}/check-runs`);
  });

  it("canonicalizes pull request URLs", () => {
    const s = source();
    assert.equal(s.canonicalize("https://github.com/Octo/App/pull/7").key, "github.com/octo/app#7");
    assert.throws(() => s.canonicalize("https://github.com/octo/app/issues/7"), /Not a pull request URL/);
    assert.throws(() => s.canonicalize("http://github.com/octo/app/pull/7"), /Not a pull request URL/);
  });

  it("reads every unit and keys checks by head SHA and app", async () => {
    const result = await source().read(input());
    assert.equal(result.error, undefined);
    assert.deepEqual(itemsOf(result, "state").map((i) => i.key), ["pr", "merge", "head"]);
    assert.equal(itemsOf(result, "reviews")[0]?.summary["detail"], "changes requested");
    const checks = itemsOf(result, "checks");
    assert.equal(checks.length, 1, "latest run per app and name");
    assert.equal(checks[0]?.key, `check:${sha}:15:unit`);
    assert.equal(checks[0]?.summary["failing"], 1);
    assert.equal(result.units["checks"]?.outcome === "full" && result.units["checks"].scope, `check:${sha}:`);
    assert.equal(itemsOf(result, "statuses")[0]?.summary["intermediate"], 1);
    assert.equal(result.rateLimit?.limit, 5000);
  });

  it("distinguishes long comments that differ only past the stored text", async () => {
    const long = (tail: string) => [{ id: 22, body: "x".repeat(2500) + tail, updated_at: "2027-01-04T09:41:00Z", user: { login: "rev" }, html_url: "https://github.com/octo/app/pull/7#issuecomment-22" }];
    routes.set(`${repo}/issues/7/comments`, { body: long("a") });
    const first = itemsOf(await source().read(input()), "comments.issue")[0]!;
    routes.set(`${repo}/issues/7/comments`, { body: long("b") });
    const second = itemsOf(await source().read(input()), "comments.issue")[0]!;
    assert.notDeepEqual(first.projection, second.projection, "a change past the limit is a change");
    // A comment of exactly the stored length that is then extended still changes a shared field.
    const exact = (text: string) => [{ id: 23, body: text, updated_at: "2027-01-04T09:42:00Z", user: { login: "rev" }, html_url: "https://github.com/octo/app/pull/7#issuecomment-23" }];
    routes.set(`${repo}/issues/7/comments`, { body: exact("y".repeat(2000)) });
    const before = itemsOf(await source().read(input()), "comments.issue")[0]!;
    routes.set(`${repo}/issues/7/comments`, { body: exact("y".repeat(2000) + " and more") });
    const after = itemsOf(await source().read(input()), "comments.issue")[0]!;
    assert.equal(before.projection["body"], after.projection["body"], "the stored text is the same");
    assert.notEqual(before.projection["bodyHash"], after.projection["bodyHash"], "the hash differs");
    const known = new Map([[before.key, { key: before.key, unit: "comments.issue", revision: 1, fingerprint: fingerprint(before.projection), projection: before.projection, missingCount: 0, summary: before.summary, removed: false }]]);
    const diff = diffRead({ "comments.issue": { outcome: "delta", items: [after], cursor: "2027-01-04T09:42:00Z" } }, known, new Set());
    assert.equal(diff.observations.length, 1, "the edit is reported");
  });

  it("takes the pusher of a new head from the repository's activity, not the commit's author", async () => {
    routes.set(`${repo}/pulls/7`, { body: pr({ head: { sha, ref: "fix", repo: { full_name: "octo/app" } } }), etag: '"pra"' });
    routes.set(`${repo}/commits/${sha}`, { body: { sha, author: { login: "claimed-author" } } });
    routes.set(`${repo}/activity`, (query) => {
      assert.equal(query.get("ref"), "refs/heads/fix");
      return { body: [{ after: "b".repeat(40), actor: { login: "other" } }, { after: sha, actor: { login: "pusher" } }] };
    });
    const head = itemsOf(await source().read(input()), "state").find((i) => i.key === "head")!;
    assert.equal(head.actor, "pusher");
    routes.set(`${repo}/activity`, { body: [] });
    const unknown = itemsOf(await source().read(input()), "state").find((i) => i.key === "head")!;
    assert.equal(unknown.actor, undefined, "no matching push, no actor");
    requests.length = 0;
    const known = new Map<string, KnownItem>([["head", { key: "head", unit: "state", revision: 1, fingerprint: "f", projection: { sha }, missingCount: 0 }]]);
    await source().read(input({ items: known }));
    assert.ok(!requests.some((path) => path.includes("/activity")), "an unchanged head is not looked up again");
  });

  it("names the head repository in the pull request summary", async () => {
    routes.set(`${repo}/pulls/7`, { body: pr({ head: { sha, ref: "fix", repo: { full_name: "fork/app" } } }), etag: '"prf"' });
    const item = itemsOf(await source().read(input()), "state").find((i) => i.key === "pr")!;
    assert.equal(item.summary["headRepo"], "fork/app");
    assert.equal("headRepo" in item.projection, false, "not part of the change projection");
  });

  it("uses ETags and reads reviews only when hinted or due", async () => {
    const s = source();
    const first = await s.read(input());
    requests.length = 0;
    const second = await s.read(input({ cache: first.cache, dueUnits: ["state"] }));
    assert.equal(second.units["state"]?.outcome, "unchanged");
    assert.ok(!requests.some((path) => path.includes("/reviews")), "no review read without a hint");

    routes.set(`${repo}/pulls/7`, { body: pr({ updated_at: "2027-01-04T10:00:00Z" }), etag: '"pr2"' });
    requests.length = 0;
    await s.read(input({ cache: first.cache, dueUnits: ["state"] }));
    assert.ok(requests.some((path) => path.includes("/reviews")), "updated_at moved: reviews read");
  });

  it("reads every PR unit on the collector's cadence and brings them forward on a new head", async () => {
    const now = Date.UTC(2027, 0, 4, 10);
    const nextSha = "b".repeat(40);
    const laterSha = "c".repeat(40);
    const knownHead = (head: string) => new Map<string, KnownItem>([["head", {
      key: "head", unit: "state", revision: 1, fingerprint: "f", projection: { sha: head }, missingCount: 0,
    }]]);
    const setHead = (head: string) => {
      routes.set(`${repo}/pulls/7`, { body: pr({ head: { sha: head, ref: "fix-cache" } }), etag: `"${head}"` });
      routes.set(`${repo}/commits/${head}/check-runs`, { body: { check_runs: [] } });
      routes.set(`${repo}/commits/${head}/status`, { body: { statuses: [] } });
    };
    const s = source();
    setHead(nextSha);
    const first = await s.read(input({ items: knownHead(sha), dueUnits: ["state"], now }));
    assert.equal(first.units["reviews"]?.outcome, "full", "the new head brings reviews forward");
    assert.equal(first.units["checks"]?.outcome, "full", "the new head brings checks forward");
    assert.equal(first.units["comments.issue"]?.outcome, "full", "conversation comments are brought forward");
    assert.equal(first.units["comments.review"]?.outcome, "full", "inline comments are brought forward");
    assert.equal(first.nextDueS?.["reviews"], 120);
    assert.equal(first.nextDueS?.["checks"], 120);
    assert.equal(first.nextDueS?.["statuses"], 120);
    assert.equal(first.nextDueS?.["comments.issue"], 120);
    assert.equal(first.nextDueS?.["comments.review"], 120);

    const during = await s.read(input({ items: knownHead(nextSha), cache: first.cache, now: now + 30_000 }));
    assert.equal(during.units["state"]?.outcome, "unchanged");
    assert.equal(during.nextDueS?.["reviews"], 120);
    assert.equal(during.nextDueS?.["checks"], 120);

    setHead(laterSha);
    const extended = await s.read(input({ items: knownHead(nextSha), cache: during.cache, dueUnits: ["state"], now: now + 9 * 60_000 }));
    assert.equal(extended.cache["head.activeUntil"], undefined);
    const expired = await s.read(input({ items: knownHead(laterSha), cache: extended.cache, now: now + 19 * 60_000 }));
    assert.equal(expired.cache["head.activeUntil"], undefined);
    assert.equal(expired.nextDueS?.["reviews"], 120);
    assert.equal(expired.nextDueS?.["comments.review"], 120);
    assert.equal(expired.nextDueS?.["checks"], 120);
  });

  it("persists the accelerated collector schedule across restart and respects rate limits", async () => {
    const github = source();
    github.resolveAccount = async () => "me";
    const first = await startHarness(undefined, [github]);
    let active = first;
    let client = await FakeAdapter.connect(first.paths);
    try {
      await client.request("watch.add", { source: "https://github.com/octo/app/pull/7", reason: "follow the review" });
      await active.daemon.collect();
      const nextSha = "b".repeat(40);
      routes.set(`${repo}/pulls/7`, { body: pr({ head: { sha: nextSha, ref: "fix-cache" } }), etag: '"pr2"' });
      routes.set(`${repo}/commits/${nextSha}/check-runs`, { body: { check_runs: [] } });
      routes.set(`${repo}/commits/${nextSha}/status`, { body: { statuses: [] } });
      active.clock.advance(120_000);
      await active.daemon.collect();
      const group = () => active.daemon.store.get<{ next_run_at: number; cache_json: string }>("SELECT next_run_at, cache_json FROM collection_groups WHERE source_type = 'github.pull_request'")!;
      assert.ok(group().next_run_at <= active.clock.now() + 30_000, "status confirmation may run sooner");
      const due = active.daemon.store.get<{ next_due_at: number }>("SELECT next_due_at FROM checkpoints WHERE unit = 'reviews'")!;
      assert.equal(due.next_due_at, active.clock.now() + 30_000);
      assert.equal(active.daemon.store.get<{ active_until: number }>("SELECT active_until FROM subscriptions")!.active_until, active.clock.now() + 600_000);

      client.close();
      await active.daemon.stop();
      active = await startHarness({ dir: first.dir, clock: first.clock, source: first.source }, [github]);
      client = await FakeAdapter.connect(active.paths);
      active.clock.advance(20_000);
      requests.length = 0;
      await active.daemon.collect();
      // A plugin does not see when the daemon reads a unit next: nearly due units wait for their own read.
      assert.ok(!requests.some((path) => path.startsWith(`${repo}/pulls/7/reviews`)));
      assert.equal(group().next_run_at, active.clock.now() + 30_000);

      routes.set(`${repo}/pulls/7/reviews`, { status: 403, headers: { "x-ratelimit-remaining": "0", "retry-after": "120" } });
      active.clock.advance(30_000);
      await active.daemon.collect();
      assert.ok(group().next_run_at >= active.clock.now() + 120_000, "rate-limit retry overrides the fast schedule");
    } finally {
      client.close();
      await active.cleanup();
      if (active !== first) await first.cleanup();
    }
  });

  it("immediately delivers the watching account's PR commit and merge", async () => {
    const github = source();
    github.resolveAccount = async () => "me";
    const h = await startHarness(undefined, [github]);
    const client = await FakeAdapter.connect(h.paths);
    try {
      await client.request("watch.add", { source: "https://github.com/octo/app/pull/7", reason: "follow the review" });
      await h.daemon.collect();
      const next = "b".repeat(40);
      routes.set(`${repo}/pulls/7`, { body: pr({ head: { sha: next, ref: "fix-cache", repo: { full_name: "octo/app" } } }), etag: '"pr2"' });
      routes.set(`${repo}/activity`, { body: [{ after: next, actor: { login: "me" } }] });
      routes.set(`${repo}/commits/${next}/check-runs`, { body: { check_runs: [] } });
      routes.set(`${repo}/commits/${next}/status`, { body: { statuses: [] } });
      h.clock.advance(120_000);
      await h.daemon.collect();
      await h.daemon.deliver();
      assert.equal(client.delivered.length, 1);
      assert.equal(client.last().urgency, "immediate");
      assert.match(client.last().text, /new commit/);
      await client.request("packet.progress", { packet: client.last().packet, epoch: client.epoch, status: "consumed" });

      routes.set(`${repo}/pulls/7`, {
        body: pr({ state: "closed", merged: true, merged_by: { login: "me" }, head: { sha: next, ref: "fix-cache" } }),
        etag: '"pr3"',
      });
      h.clock.advance(30_000);
      await h.daemon.collect();
      await h.daemon.deliver();
      assert.equal(client.delivered.length, 2);
      assert.equal(client.last().urgency, "immediate");
      assert.match(client.last().text, /merged/);
    } finally {
      client.close();
      await h.cleanup();
    }
  });

  it("uses the supplied cadence for all selected units", async () => {
    const baseline = await source().read(input());
    assert.equal(baseline.cache["head.activeUntil"], undefined);
    assert.equal(baseline.nextDueS?.["reviews"], 120);

    const old = "b".repeat(40);
    const items = new Map<string, KnownItem>([["head", {
      key: "head", unit: "state", revision: 1, fingerprint: "f", projection: { sha: old }, missingCount: 0,
    }]]);
    const constrained = await source().read(input({ items, cadenceS: 480, categories: ["reviews", "checks"], dueUnits: ["state"] }));
    assert.equal(constrained.nextDueS?.["reviews"], 480);
    assert.equal(constrained.nextDueS?.["checks"], 480);
    assert.equal(constrained.units["comments.issue"], undefined);
  });

  it("follows late Jenkins CI for the exact merge and isolates the opt-out", async () => {
    const github = source();
    github.resolveAccount = async () => "me";
    const first = await startHarness(undefined, [github]);
    let h = first;
    let client = await FakeAdapter.connect(h.paths);
    const optedOut = await FakeAdapter.connect(h.paths, "other-session");
    const args = { source: "https://github.com/octo/app/pull/7", changes: ["state"] };
    const current = async (adapter: FakeAdapter) => (await adapter.request<{ watches: WatchView[] }>("watch.list")).watches[0]!;
    const merge = "b".repeat(40);
    const build = "https://ci.example.com/job/app/job/main/42/";
    const otherBuild = "https://ci.example.com/job/app/job/other/43/";
    const newerBuild = "https://ci.example.com/job/app/job/main/44/";
    const context = "continuous-integration/jenkins/branch";
    const status = (state: string, target_url: string) => ({ context, state, target_url });
    const report = (...statuses: ReturnType<typeof status>[]) => routes.set(`${repo}/commits/${merge}/status`, {
      body: { total_count: statuses.length, statuses },
    });
    const tick = async (ms = 120_000) => {
      h.clock.advance(ms);
      await h.daemon.collect();
      await h.daemon.collect();
    };
    try {
      await client.request("watch.add", args);
      await optedOut.request("watch.add", { ...args, changes: ["state", "checks"], policy: { postMergeCI: false } });
      await h.daemon.collect();
      assert.equal((await current(client)).postMergeCI, undefined);
      assert.ok(!requests.some((path) => path.startsWith(`${repo}/actions/runs`)));
      routes.set(`${repo}/pulls/7`, { body: pr({ state: "closed", merged: true, merge_commit_sha: merge }), etag: '"merged"' });
      report(status("success", otherBuild));
      await tick();
      assert.equal((await current(client)).status?.label, "Merged");
      assert.equal((await current(client)).state, "active");
      assert.deepEqual((await current(client)).postMergeCI, {
        state: "waiting", label: "Waiting for CI", sha: merge, branch: "main",
      });
      assert.equal((await current(optedOut)).state, "completed");
      assert.equal((await current(optedOut)).postMergeCI, undefined);

      report(status("pending", build));
      await tick();
      assert.equal((await current(client)).postMergeCI?.state, "running");
      assert.equal((await current(client)).postMergeCI?.url, build);
      client.close();
      optedOut.close();
      await first.daemon.stop();
      h = await startHarness(first, [github]);
      client = await FakeAdapter.connect(h.paths);

      // The newest combined status has moved to a different numbered build. The
      // original exact status is still available in the commit's status history.
      report(status("success", newerBuild));
      routes.set(`${repo}/commits/${merge}/statuses`, { body: [status("success", newerBuild), status("success", build)] });
      await tick(31 * 60_000);
      const final = await current(client);
      assert.equal(final.state, "completed");
      assert.equal(final.status?.label, "Merged");
      assert.deepEqual(final.postMergeCI, { state: "passed", label: "Passed", sha: merge, branch: "main", url: build });
      assert.equal(h.daemon.store.get<{ n: number }>("SELECT count(*) AS n FROM collection_groups")?.n, 1);
    } finally {
      client.close();
      optedOut.close();
      await h.cleanup();
      if (h !== first) await first.cleanup();
    }
  });

  for (const scenario of ["failure", "unreported", "unavailable", "closed"] as const) {
    it(`finishes a PR watch with ${scenario} without treating green PR checks as CI`, async () => {
      const github = source();
      github.resolveAccount = async () => "me";
      const h = await startHarness(undefined, [github]);
      const client = await FakeAdapter.connect(h.paths);
      const list = async () => (await client.request<{ watches: WatchView[] }>("watch.list")).watches[0]!;
      const merge = "b".repeat(40);
      const action = { id: 42, event: "push", head_branch: "main", head_sha: merge, status: "in_progress", conclusion: null };
      const actions = (workflow_runs: unknown[]) => routes.set(`${repo}/actions/runs`, { body: { total_count: workflow_runs.length, workflow_runs } });
      const unrelated = [{ ...action, id: 43, event: "pull_request", status: "completed", conclusion: "success" },
        { ...action, id: 44, head_sha: sha, status: "completed", conclusion: "success" },
        { ...action, id: 45, head_branch: "other", status: "completed", conclusion: "success" }];
      try {
        await client.request("watch.add", { source: "https://github.com/octo/app/pull/7" });
        await h.daemon.collect();
        routes.set(`${repo}/pulls/7`, { body: pr({ state: "closed", merged: scenario !== "closed", merge_commit_sha: merge }), etag: '"closed"' });
        routes.set(`${repo}/commits/${merge}/status`, { body: { total_count: 0, statuses: [] } });
        if (scenario === "unavailable") {
          routes.set(`${repo}/actions/runs`, { status: 403, body: { message: "Resource not accessible" } });
        } else {
          actions(scenario === "failure" ? [...unrelated, action] : unrelated);
        }
        h.clock.advance(120_000);
        await h.daemon.collect();
        if (scenario === "failure") {
          assert.equal((await list()).postMergeCI?.state, "running");
          actions([...unrelated, { ...action, id: 46, status: "completed", conclusion: "success" }]);
          h.clock.advance(120_000);
          await h.daemon.collect();
          assert.equal((await list()).postMergeCI?.state, "running");
          actions([...unrelated, { ...action, status: "completed", conclusion: "failure" }]);
        } else if (scenario !== "closed") {
          assert.equal((await list()).postMergeCI?.state, "waiting");
        }
        h.clock.advance(scenario === "unreported" || scenario === "unavailable" ? 30 * 60_000 : 120_000);
        await h.daemon.collect();
        await h.daemon.collect();
        const final = await list();
        assert.equal(final.state, "completed");
        assert.equal(final.status?.label, scenario === "closed" ? "Closed" : "Merged");
        assert.equal(final.postMergeCI?.state, scenario === "closed" ? undefined : scenario === "failure" ? "failed" : scenario);
        if (scenario === "failure") assert.equal(final.postMergeCI?.url, "https://github.com/octo/app/actions/runs/42");
        if (scenario === "closed") assert.ok(!requests.some((path) => path.includes(merge)));
      } finally {
        client.close();
        await h.cleanup();
      }
    });
  }

  it("reads comments incrementally with an overlapping watermark", async () => {
    const s = source();
    const checkpoints = new Map<string, Checkpoint>([
      ["comments.issue", { unit: "comments.issue", coverage: "complete", cursor: "2027-01-04T09:40:00Z", lastFullAt: Date.UTC(2027, 0, 4, 9, 50), nextDueAt: 0 }],
    ]);
    const result = await s.read(input({ checkpoints, dueUnits: ["state", "comments.issue"] }));
    assert.equal(result.units["comments.issue"]?.outcome, "delta");
    assert.ok(requests.some((path) => path.includes("since=2027-01-04T09%3A39%3A00.000Z") || path.includes("since=2027-01-04T09:39:00.000Z")));
  });

  it("sets a watermark on full comment reads so later reads are incremental", async () => {
    const s = source();
    const result = await s.read(input({ dueUnits: ["state", "comments.issue"] }));
    const outcome = result.units["comments.issue"];
    assert.equal(outcome?.outcome, "full");
    assert.equal(outcome?.outcome === "full" && outcome.cursor, "2027-01-04T09:40:00Z");
  });

  it("marks a unit partial when it has more pages than one tick reads", async () => {
    routes.set(`${repo}/pulls/7/reviews`, (query) => ({
      body: [{ id: Number(query.get("page") ?? 1), state: "COMMENTED", user: { login: "r" } }],
      headers: { link: `<${base}${repo}/pulls/7/reviews?per_page=100&page=${Number(query.get("page") ?? 1) + 1}>; rel="next"` },
    }));
    const result = await source().read(input());
    assert.equal(result.units["reviews"]?.outcome, "partial");
    assert.equal(itemsOf(result, "reviews").length, 10);
  });

  it("reports the terminal state and stops on rate limits", async () => {
    routes.set(`${repo}/pulls/7`, { body: pr({ state: "closed", merged: true, merged_by: { login: "lead" } }) });
    routes.set(`${repo}/pulls/7/reviews`, { status: 403, headers: { "x-ratelimit-remaining": "0", "retry-after": "30" } });
    const result = await source().read(input());
    assert.equal(result.terminal, "merged");
    assert.equal(result.units["reviews"]?.outcome, "failed");
    assert.equal(result.error?.kind, "rate-limit");
    assert.equal(result.error?.retryAfterS, 30);
    assert.equal(result.units["checks"], undefined, "no further reads after a rate limit");
  });

  it("maps authentication failures", async () => {
    routes.set(`${repo}/pulls/7`, { status: 401 });
    const result = await source().read(input());
    assert.equal(result.error?.kind, "auth");
    assert.equal(result.units["state"]?.outcome, "failed");
  });
});

describe("GitHub pull-request status", () => {
  type Items = Array<[string, Record<string, unknown>, Record<string, string | number>?]>;
  const status = (entries: Items) => source().status(new Map(entries.map(([key, projection, summary]) => [key, { projection, summary: summary ?? {} }])));
  const open: Items = [["pr", { state: "open", draft: false }], ["head", { sha: "abc" }], ["merge", { readiness: "not-ready" }]];

  it("reports finished pull requests", () => {
    assert.deepEqual(
      [status([["pr", { state: "merged" }, { actor: "sam" }]])?.state, status([["pr", { state: "merged" }, { actor: "sam" }]])?.summary],
      ["merged", "merged by @sam"],
    );
    assert.equal(status([["pr", { state: "closed" }]])?.turn, "none");
    assert.equal(status([]), undefined);
  });

  it("keeps deleted comments and text-less reply reviews informational", () => {
    const s = source();
    assert.equal(s.urgency("comments", { what: "comment" }, "removed"), "passive", "a bot deleting its progress comment");
    assert.equal(s.urgency("reviews", { what: "review", detail: "commented", quote: "" }, "created"), "passive", "the review a thread reply creates");
    assert.equal(s.urgency("reviews", { what: "review", detail: "commented", quote: "Outcome: action required" }, "created"), "immediate");
    assert.equal(s.urgency("reviews", { what: "review", detail: "approved", quote: "" }, "created"), "immediate", "an approval without text");
    assert.equal(s.urgency("reviews", { what: "review" }, "removed"), "immediate", "a dismissed review");
  });

  it("does not report a review comment that only moved to another line", async () => {
    routes.set(`${repo}/pulls/7/comments`, { body: [{ id: 31, body: "nit", path: "a.ts", line: 10, updated_at: "2027-01-04T09:41:00Z", user: { login: "rev" }, html_url: "https://github.com/octo/app/pull/7#discussion_r31" }] });
    const first = itemsOf(await source().read(input()), "comments.review")[0]!;
    routes.set(`${repo}/pulls/7/comments`, { body: [{ id: 31, body: "nit", path: "a.ts", line: 20, updated_at: "2027-01-04T09:41:00Z", user: { login: "rev" }, html_url: "https://github.com/octo/app/pull/7#discussion_r31" }] });
    const moved = itemsOf(await source().read(input()), "comments.review")[0]!;
    assert.deepEqual(first.projection, moved.projection);
    assert.equal(moved.summary["path"], "a.ts:20", "the current line is still shown");
  });

  it("explains whose turn it is", () => {
    const running = status([...open, ["check:abc:1:Linux", { status: "in_progress", conclusion: "" }, { what: "check Linux" }]])!;
    assert.deepEqual([running.state, running.turn, running.summary], ["checks-running", "others", "checks 0/1 done · no reviews yet"]);

    const failing = status([...open, ["check:abc:1:Linux", { status: "completed", conclusion: "failure" }, { what: "check Linux" }]])!;
    assert.deepEqual([failing.state, failing.turn, failing.summary], ["checks-failing", "session", "1 check failing (Linux) · no reviews yet"]);

    const changes = status([...open, ["review:1", { state: "CHANGES_REQUESTED" }, { actor: "sam" }]])!;
    assert.deepEqual([changes.state, changes.summary], ["changes-requested", "@sam requested changes"]);

    const ready = status([
      ["pr", { state: "open", draft: false }], ["head", { sha: "abc" }], ["merge", { readiness: "ready" }],
      ["review:1", { state: "CHANGES_REQUESTED" }, { actor: "sam" }], ["review:2", { state: "APPROVED" }, { actor: "sam" }],
      ["check:abc:1:Linux", { status: "completed", conclusion: "success" }, { what: "check Linux" }],
      ["check:old:1:Linux", { status: "completed", conclusion: "failure" }, { what: "check Linux" }],
    ])!;
    assert.deepEqual([ready.state, ready.label, ready.turn, ready.summary], ["ready", "Ready to merge", "session", "1 approval · 1/1 checks passed"]);
  });

  it("waits while GitHub computes mergeability", () => {
    assert.equal(status([["pr", { state: "open", draft: false }], ["head", { sha: "abc" }], ["merge", { readiness: "pending" }]]), undefined);
  });
});

it("backfills the PR commit count without reusing the old state validator", async () => {
  const github = source();
  routes.set(`${repo}/pulls/7`, { body: pr({ commits: 3 }), etag: '"pr1"' });
  const refreshed = await github.read(input({ cache: { state: '"pr1"' } }));
  assert.equal(itemsOf(refreshed, "state").find((item) => item.key === "pr")?.summary["commitCount"], 3);
  const unchanged = await github.read(input({ cache: refreshed.cache }));
  assert.equal(unchanged.units["state"]?.outcome, "unchanged");
});

describe("GitHub pull-request merge readiness", () => {
  const readiness = (result: ReadResult) => itemsOf(result, "state").find((item) => item.key === "merge");

  it("reads readiness from mergeable_state and keeps it while GitHub computes it", async () => {
    routes.set(`${repo}/pulls/7`, { body: pr({ mergeable_state: "clean" }) });
    const ready = readiness(await source().read(input()))!;
    assert.equal(ready.projection["readiness"], "ready");
    assert.equal(source().urgency("state", ready.summary, "updated"), "passive", "the status reports it, not the item");

    routes.set(`${repo}/pulls/7`, { body: pr({ mergeable_state: "unknown" }) });
    const known = new Map<string, KnownItem>([["merge", { key: "merge", unit: "state", revision: 1, fingerprint: "f", projection: { readiness: "ready" }, missingCount: 0 }]]);
    assert.equal(readiness(await source().read(input({ items: known })))!.projection["readiness"], "ready", "unknown keeps the previous value");
  });
});
