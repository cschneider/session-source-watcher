// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import { diffRead, type KnownItemState } from "../src/core/diff.js";
import type { ReadInput, ReadResult, UnitResult } from "../src/core/source.js";
import { GitHubApi } from "../src/sources/github/api.js";
import { GitHubIssueSource, parseIssueUrl, type IssueLocator } from "../src/sources/github/issue.js";
import type { PendingView, WatchView } from "../src/protocol/methods.js";
import { FakeAdapter, startHarness } from "./helpers.js";
import { validateSnapshot, type KindSnapshot } from "../src/core/evidenceKinds.js";

type Route = { body?: unknown; status?: number; headers?: Record<string, string> };
let server: Server;
let base: string;
let routes: Map<string, (query: URLSearchParams, etag: string) => Route>;
let graphRoute: (variables: Record<string, unknown>) => Route;
let requests: string[];
const root = "/repos/example/project/issues/42";
const at = "2027-01-04T09:00:00Z";
const later = "2027-01-04T09:30:00Z";

before(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    requests.push(url.pathname + url.search);
    if (url.pathname === "/graphql" || url.pathname === "/api/graphql") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const parsed = JSON.parse(Buffer.concat(chunks).toString()) as { variables: Record<string, unknown> };
      const route = graphRoute(parsed.variables);
      res.writeHead(route.status ?? 200, { "content-type": "application/json", ...route.headers }).end(JSON.stringify(route.body ?? {}));
      return;
    }
    const route = routes.get(url.pathname)?.(url.searchParams, String(req.headers["if-none-match"] ?? "")) ?? { status: 404 };
    res.writeHead(route.status ?? 200, { "content-type": "application/json", ...route.headers }).end(JSON.stringify(route.body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});
after(() => server.close());

function issue(overrides: Record<string, unknown> = {}) {
  return { state: "open", state_reason: null, title: "Test issue", body: "Description", updated_at: at,
    html_url: "https://github.com/example/project/issues/42", labels: [], assignees: [], milestone: null, ...overrides };
}
function comment(id: number, overrides: Record<string, unknown> = {}) {
  return { id, body: "hello", user: { login: "author" }, created_at: at, updated_at: at,
    html_url: `https://github.com/example/project/issues/42#issuecomment-${id}`, ...overrides };
}
function source() { return new GitHubIssueSource(new GitHubApi({ token: async () => "test", apiBase: { "github.com": base } })); }
function input(overrides: Partial<ReadInput<IssueLocator>> = {}): ReadInput<IssueLocator> {
  return { locator: parseIssueUrl("https://github.com/example/project/issues/42"), account: "me", dueUnits: ["state", "comments", "activity"],
    categories: ["state", "comments", "activity"], items: new Map(), checkpoints: new Map(), cache: {}, final: false,
    cadenceS: 120, now: Date.parse(later), signal: AbortSignal.timeout(5000), ...overrides };
}
function items(result: ReadResult, unit: string) {
  const entry = result.units[unit];
  return entry && "items" in entry ? entry.items : [];
}
function known(result: UnitResult, unit: string, previous = new Map<string, KnownItemState>()): Map<string, KnownItemState> {
  const diff = diffRead({ [unit]: result }, previous, new Set());
  const next = new Map(previous);
  for (const item of diff.items) next.set(item.key, item);
  return next;
}
beforeEach(() => {
  routes = new Map();
  graphRoute = () => ({ body: { data: { repository: { issue: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } } });
  requests = [];
  routes.set(root, () => ({ body: issue(), headers: { etag: '"state1"' } }));
  routes.set(`${root}/comments`, () => ({ body: [] }));
  routes.set(`${root}/timeline`, () => ({ body: [] }));
});

describe("GitHub issue source", () => {
  it("uses distinct icons for open and closed issues", async () => {
    const adapter = source();
    const open = await adapter.read(input());
    const openStatus = adapter.status(new Map([["issue", items(open, "state")[0]!]]));
    routes.set(root, () => ({ body: issue({ state: "closed", state_reason: "completed" }) }));
    const closed = await adapter.read(input());
    const closedStatus = adapter.status(new Map([["issue", items(closed, "state")[0]!]]));
    routes.set(root, () => ({ body: issue({ state: "closed", state_reason: "not_planned" }) }));
    const notPlanned = await adapter.read(input());
    const notPlannedStatus = adapter.status(new Map([["issue", items(notPlanned, "state")[0]!]]));
    assert.deepEqual(openStatus?.icon, adapter.icon);
    assert.equal(closedStatus?.label, "Done");
    assert.equal(closedStatus?.tone, "done");
    assert.equal(notPlannedStatus?.label, "Not planned");
    assert.notDeepEqual(openStatus?.icon, closedStatus?.icon);
    assert.notDeepEqual(notPlannedStatus?.icon, closedStatus?.icon);
  });

  it("canonicalizes issue URLs and rejects pull request URLs", () => {
    const adapter = source();
    assert.equal(adapter.canonicalize("https://github.com/Example/Project/issues/42?x=1").key, "github.com/example/project#42");
    assert.deepEqual(adapter.defaults.until, ["closed"]);
    for (const url of ["https://github.com/example/project/pull/42", "https://github.com/example/project/issues/0", "http://github.com/example/project/issues/42"]) {
      assert.throws(() => adapter.canonicalize(url));
    }
  });

  it("rejects PRs returned by the issues endpoint without advancing the cache", async () => {
    routes.set(root, () => ({ body: issue({ pull_request: {} }), headers: { etag: '"new"' } }));
    const result = await source().read(input({ cache: { state: '"old"' } }));
    assert.equal(result.units["state"]?.outcome, "failed");
    assert.equal(result.error?.kind, "not-found");
    assert.equal(result.cache["state"], '"old"');
    assert.equal(requests.length, 1);
  });

  it("reports state, body, labels, assignees and milestone changes without guessing an actor", async () => {
    const adapter = source();
    const first = await adapter.read(input());
    const before = known(first.units["state"]!, "state");
    routes.set(root, () => ({ body: issue({ state: "closed", state_reason: "not_planned", title: "New title", body: "Changed", updated_at: later,
      labels: [{ name: "bug" }], assignees: [{ login: "helper" }], milestone: { number: 2, title: "Later" } }) }));
    const second = await adapter.read(input());
    const item = items(second, "state")[0]!;
    assert.equal(item.actor, undefined);
    assert.equal(item.projection["reason"], "not_planned");
    assert.equal(second.terminal, "closed");
    const diff = diffRead({ state: second.units["state"]! }, before, new Set());
    assert.equal(diff.observations[0]?.kind, "transition");
    assert.deepEqual(diff.observations.map((observation) => observation.itemKey),
      ["issue", "issue:title", "issue:body", "issue:labels", "issue:assignees", "issue:milestone"]);
    assert.ok(diff.observations.every((observation) => observation.actor === undefined));
    const summaries = new Map(diff.observations.map((observation) => [observation.itemKey, observation.summary]));
    assert.equal(summaries.get("issue:title")?.["detail"], "New title");
    assert.equal(summaries.get("issue:body")?.["quote"], "Changed");
    assert.equal(summaries.get("issue:labels")?.["detail"], "bug");
    assert.equal(summaries.get("issue:assignees")?.["detail"], "@helper");
    assert.equal(summaries.get("issue:milestone")?.["detail"], "Later");
    assert.equal(diff.observations.find((observation) => observation.itemKey === "issue:labels")?.previous?.["detail"], "none");
    assert.equal(adapter.status(new Map([["issue", item]]))?.label, "Not planned");
  });

  it("detects long body edits after the displayed prefix", async () => {
    const first = await source().read(input());
    routes.set(root, () => ({ body: issue({ body: "x".repeat(2200) + "a" }) }));
    const a = await source().read(input());
    routes.set(root, () => ({ body: issue({ body: "x".repeat(2200) + "b" }) }));
    const b = await source().read(input());
    const body = (result: ReadResult) => items(result, "state").find((item) => item.key === "issue:body")!;
    assert.notEqual(body(a).projection["bodyHash"], body(b).projection["bodyHash"]);
    assert.notEqual(body(first).projection["bodyHash"], body(a).projection["bodyHash"]);
  });

  it("reports clearing metadata while ignoring label and assignee reordering", async () => {
    const adapter = source();
    routes.set(root, () => ({ body: issue({ labels: [{ name: "b" }, { name: "a" }],
      assignees: [{ login: "second" }, { login: "first" }], milestone: { number: 1, title: "Next" } }) }));
    const first = await adapter.read(input());
    const before = known(first.units["state"]!, "state");
    routes.set(root, () => ({ body: issue({ labels: [{ name: "a" }, { name: "b" }],
      assignees: [{ login: "first" }, { login: "second" }], milestone: { number: 1, title: "Next" } }) }));
    const reordered = await adapter.read(input());
    assert.equal(diffRead({ state: reordered.units["state"]! }, before, new Set()).observations.length, 0);
    routes.set(root, () => ({ body: issue() }));
    const cleared = await adapter.read(input());
    const diff = diffRead({ state: cleared.units["state"]! }, before, new Set());
    assert.deepEqual(diff.observations.map((observation) => observation.itemKey),
      ["issue:labels", "issue:assignees", "issue:milestone"]);
    assert.ok(diff.observations.every((observation) => observation.summary["detail"] === "none"));
  });

  it("attributes only unedited comments to their author", async () => {
    routes.set(`${root}/comments`, () => ({ body: [comment(1), comment(2, { updated_at: later })] }));
    const result = await source().read(input());
    assert.equal(items(result, "comments")[0]?.actor, "author");
    assert.equal(items(result, "comments")[1]?.actor, undefined);
    assert.equal(items(result, "comments")[1]?.summary["actor"], undefined);
    const previous = known(result.units["comments"]!, "comments");
    routes.set(`${root}/comments`, () => ({ body: [comment(1, { body: "edited within the timestamp resolution" })] }));
    const edited = await source().read(input({ items: previous }));
    assert.equal(items(edited, "comments")[0]?.actor, undefined);
    assert.equal(diffRead({ comments: edited.units["comments"]! }, previous, new Set()).observations[0]?.actor, undefined);
    assert.equal(source().urgency("comments", {}, "removed"), "passive");
  });

  it("records timeline actors and cross references without duplicate comment events", async () => {
    routes.set(`${root}/timeline`, () => ({ body: [
      { id: 8, event: "labeled", actor: { login: "maintainer" }, created_at: at, label: { name: "bug" } },
      { event: "cross-referenced", actor: { login: "other" }, created_at: later, updated_at: later,
        source: { issue: { title: "Related work", html_url: "https://github.com/example/project/pull/3" } } },
      { id: 10, event: "commented", actor: { login: "author" }, created_at: at },
      { event: "commented" },
    ] }));
    const result = await source().read(input());
    assert.equal(result.units["activity"]?.outcome, "full");
    assert.equal(items(result, "activity").length, 2);
    assert.equal(items(result, "activity")[0]?.actor, "maintainer");
    assert.equal(items(result, "activity")[1]?.summary["url"], "https://github.com/example/project/pull/3");
    const prior = known(result.units["activity"]!, "activity");
    routes.set(`${root}/timeline`, () => ({ body: [{ event: "cross-referenced", actor: { login: "other" }, created_at: later, updated_at: at,
      source: { issue: { title: "Renamed work", html_url: "https://github.com/example/project/pull/3" } } }] }));
    const changed = await source().read(input({ items: prior }));
    assert.equal(items(changed, "activity")[0]?.key, items(result, "activity")[1]?.key);
    assert.equal(items(changed, "activity")[0]?.actor, undefined);
    assert.equal(diffRead({ activity: changed.units["activity"]! }, prior, new Set()).observations[0]?.actor, undefined);
  });

  it("paginates without trusting a link host and does not drop older comments on a partial read", async () => {
    routes.set(`${root}/comments`, (query) => query.get("page") === "2"
      ? { body: [comment(2)] }
      : { body: [comment(1)], headers: { link: `<https://elsewhere.invalid${root}/comments?per_page=100&page=2>; rel="next"` } });
    const full = await source().read(input());
    assert.equal(full.units["comments"]?.outcome, "full");
    assert.equal(items(full, "comments").length, 2);
    let existing = known(full.units["comments"]!, "comments");
    routes.set(`${root}/comments`, (query) => query.get("page") === "2"
      ? { status: 503 } : { body: [comment(1)], headers: { link: `<${base}${root}/comments?page=2>; rel="next"` } });
    const partial = await source().read(input({ items: existing }));
    assert.equal(partial.units["comments"]?.outcome, "failed");
    assert.equal(partial.error?.kind, "server");
    existing = known(partial.units["comments"]!, "comments", existing);
    assert.equal(existing.get("comment:2")?.missingCount, 0);
    routes.set(`${root}/comments`, () => ({ body: [comment(1)] }));
    const one = await source().read(input());
    existing = known(one.units["comments"]!, "comments", existing);
    assert.equal(existing.get("comment:2")?.missingCount, 1);
    const two = await source().read(input());
    const diff = diffRead({ comments: two.units["comments"]! }, existing, new Set());
    assert.equal(diff.observations.find((o) => o.itemKey === "comment:2")?.kind, "removed");
  });

  it("follows GitHub repository-ID pagination links through the original endpoint", async () => {
    routes.set(`${root}/comments`, (query) => query.get("page") === "2"
      ? { body: [comment(2)] }
      : { body: [comment(1)], headers: { link: `<https://api.github.com/repositories/123/issues/42/comments?per_page=100&page=2>; rel="next"` } });
    const result = await source().read(input());
    assert.equal(result.units["comments"]?.outcome, "full");
    assert.equal(items(result, "comments").length, 2);
    assert.ok(requests.includes(`${root}/comments?per_page=100&page=2`));
  });

  it("follows enterprise repository-ID pagination through the original endpoint", async () => {
    routes.set(`${root}/comments`, (query) => query.get("page") === "2"
      ? { body: [comment(2)] }
      : { body: [comment(1)], headers: { link: `<https://enterprise.example/api/v3/repositories/123/issues/42/comments?page=2>; rel="next"` } });
    const result = await source().read(input());
    assert.equal(result.units["comments"]?.outcome, "full");
    assert.equal(items(result, "comments").length, 2);
  });

  it("accepts comments with unavailable authors", async () => {
    routes.set(`${root}/comments`, () => ({ body: [comment(1, { user: null })] }));
    const result = await source().read(input());
    assert.equal(result.units["comments"]?.outcome, "full");
    assert.equal(items(result, "comments")[0]?.actor, undefined);
  });

  it("uses the enterprise GraphQL endpoint", async () => {
    const api = new GitHubApi({ token: async () => "test", apiBase: { enterprise: `${base}/api/v3` } });
    await api.graphql("enterprise", "query { viewer { login } }", {}, { signal: AbortSignal.timeout(5000) });
    assert.ok(requests.includes("/api/graphql"));
  });

  it("keeps malformed pages partial and retains unknown activity", async () => {
    routes.set(root, () => ({ body: issue({ labels: "invalid" }), headers: { etag: '"invalid"' } }));
    routes.set(`${root}/comments`, () => ({ body: [comment(1), { body: "malformed" }] }));
    routes.set(`${root}/timeline`, () => ({ body: [{ id: 7, event: "new-kind", created_at: at, actor: { login: "someone" }, extra: "data" }] }));
    const result = await source().read(input({ cache: { state: '"old"', "state.updatedAt": at } }));
    assert.equal(result.units["state"]?.outcome, "partial");
    assert.equal(result.cache["state"], '"old"');
    assert.equal(result.units["comments"]?.outcome, "partial");
    assert.equal(result.units["activity"]?.outcome, "full");
    assert.match(String(items(result, "activity")[0]?.projection["unknown"]), /new-kind/);
  });

  it("establishes a start-time baseline when history exceeds the page limit", async () => {
    routes.set(root, (_q, etag) => etag === '"state1"' ? { status: 304 } : { body: issue(), headers: { etag: '"state1"' } });
    routes.set(`${root}/comments`, (query) => {
      const page = Number(query.get("page") ?? "1");
      return { body: [comment(page)], headers: { link: `<${base}${root}/comments?page=${page + 1}>; rel="next"` } };
    });
    const first = await source().read(input());
    assert.equal(first.units["comments"]?.outcome, "delta");
    assert.equal(items(first, "comments").length, 0);
    assert.equal(first.cache["issue.comments.from-start"], "1");
    const second = await source().read(input({ cache: first.cache, dueUnits: [] }));
    assert.equal(second.units["state"]?.outcome, "unchanged");
  });

  it("preserves cache on authentication failure and rejects invalid timeline details", async () => {
    routes.set(root, () => ({ status: 401 }));
    const failed = await source().read(input({ cache: { state: '"old"' } }));
    assert.equal(failed.units["state"]?.outcome, "failed");
    assert.equal(failed.error?.kind, "auth");
    assert.equal(failed.cache["state"], '"old"');
    routes.set(root, () => ({ body: issue() }));
    routes.set(`${root}/timeline`, () => ({ body: [{ id: 8, event: "labeled", created_at: at }] }));
    const partial = await source().read(input());
    assert.equal(partial.units["activity"]?.outcome, "partial");
    assert.equal(items(partial, "activity").length, 1);
  });

  it("reports a later page rate limit for collector backoff", async () => {
    routes.set(`${root}/comments`, (query) => query.get("page") === "2"
      ? { status: 429, headers: { "retry-after": "120" } }
      : { body: [comment(1)], headers: { link: `<${base}${root}/comments?page=2>; rel="next"` } });
    const result = await source().read(input());
    assert.equal(result.units["comments"]?.outcome, "failed");
    assert.equal(result.error?.kind, "rate-limit");
    assert.equal(result.error?.retryAfterS, 120);
    assert.equal(result.units["activity"], undefined);
  });

  it("does not complete a close on a failed or partial final sweep, then completes on recovery", async () => {
    routes.set(root, () => ({ body: issue({ state: "closed", state_reason: "completed" }) }));
    const adapter = source();
    assert.equal((await adapter.read(input())).terminal, "closed");
    routes.set(`${root}/comments`, () => ({ status: 503 }));
    let result = await adapter.read(input({ final: true }));
    assert.equal(result.units["comments"]?.outcome, "failed");
    assert.equal(result.terminal, undefined);
    routes.set(`${root}/comments`, () => ({ body: [comment(1)] }));
    routes.set(`${root}/timeline`, () => ({ body: [{ event: "unknown", created_at: at }] }));
    result = await adapter.read(input({ final: true }));
    assert.equal(result.units["activity"]?.outcome, "partial");
    assert.equal(result.terminal, undefined);
    routes.set(`${root}/timeline`, () => ({ body: [] }));
    result = await adapter.read(input({ final: true }));
    assert.equal(result.units["comments"]?.outcome, "full");
    assert.equal(result.units["activity"]?.outcome, "full");
    assert.equal(result.terminal, "closed");
    routes.set(`${root}/timeline`, () => ({ status: 503 }));
    result = await adapter.read(input({ final: true, categories: ["state", "comments"] }));
    assert.equal(result.terminal, "closed");
  });

  it("initializes large histories at watch start without completing a final sweep early", async () => {
    routes.set(root, () => ({ body: issue({ state: "closed", state_reason: "completed" }) }));
    for (const kind of ["comments", "timeline"] as const) {
      routes.set(`${root}/${kind}`, (query) => {
        const page = Number(query.get("page") ?? "1");
        const body = Array.from({ length: 100 }, (_, index) => {
          const number = (page - 1) * 100 + index + 1;
          return kind === "comments" ? comment(number) : { id: number, event: "labeled", created_at: at, label: { name: "test" } };
        });
        return { body, headers: { link: `<${base}${root}/${kind}?page=${page + 1}>; rel="next"` } };
      });
    }
    const result = await source().read(input({ final: true, startedAt: Date.parse(at) }));
    assert.equal(result.units["comments"]?.outcome, "delta");
    assert.equal(result.units["activity"]?.outcome, "delta");
    assert.equal(items(result, "comments").length, 0);
    assert.equal(items(result, "activity").length, 0);
    assert.equal(result.terminal, undefined);
    assert.equal("cursor" in result.units["comments"]! && result.units["comments"].cursor, "2027-01-04T08:59:59.999Z");
    assert.equal(result.cache["issue.activity.from-start"], "1");
  });

  it("reports new comments and timeline events using the persisted starting point", async () => {
    routes.set(`${root}/comments`, (query) => {
      assert.equal(query.get("since"), "2027-01-04T09:00:00.000Z");
      return { body: [comment(99, { created_at: later, updated_at: later })] };
    });
    graphRoute = (variables) => {
      assert.equal(variables["since"], "2027-01-04T09:00:00.000Z");
      return { body: { data: { repository: { issue: { timelineItems: {
        nodes: [{ __typename: "LabeledEvent", id: "LE_new", createdAt: later, actor: { login: "reviewer" }, label: { name: "bug" } }],
        pageInfo: { hasNextPage: false, endCursor: null },
      } } } } } };
    };
    const checkpoint = (unit: string) => ({ unit, coverage: "complete" as const, cursor: "2027-01-04T09:00:00.000Z", nextDueAt: 0 });
    const result = await source().read(input({
      cache: { "issue.comments.from-start": "1", "issue.activity.from-start": "1" },
      checkpoints: new Map([["comments", checkpoint("comments")], ["activity", checkpoint("activity")]]),
    }));
    assert.equal(result.units["comments"]?.outcome, "delta");
    assert.equal(result.units["activity"]?.outcome, "delta");
    assert.equal(items(result, "comments")[0]?.key, "comment:99");
    assert.equal(items(result, "activity")[0]?.actor, "reviewer");
    assert.equal(items(result, "activity")[0]?.summary["detail"], "labeled: bug");
  });

  it("uses the same activity identity when switching from REST to GraphQL", async () => {
    routes.set(`${root}/timeline`, () => ({ body: [{
      id: 8, node_id: "LE_same", event: "labeled", created_at: later, actor: { login: "reviewer" }, label: { name: "bug" },
    }] }));
    const first = await source().read(input());
    const prior = known(first.units["activity"]!, "activity");
    graphRoute = () => ({ body: { data: { repository: { issue: { timelineItems: {
      nodes: [{ __typename: "LabeledEvent", id: "LE_same", createdAt: later, actor: { login: "reviewer" }, label: { name: "bug" } }],
      pageInfo: { hasNextPage: false, endCursor: null },
    } } } } } });
    const second = await source().read(input({
      items: prior, cache: { "issue.activity.from-start": "1" },
      checkpoints: new Map([["activity", { unit: "activity", coverage: "complete", cursor: at, nextDueAt: 0 }]]),
    }));
    assert.equal(diffRead({ activity: second.units["activity"]! }, prior, new Set()).observations.length, 0);
  });

  it("uses incremental reads after a full baseline and periodically reconciles deletions", async () => {
    const adapter = source();
    const first = await adapter.read(input());
    const cursor = "cursor" in first.units["comments"]! ? first.units["comments"].cursor : undefined;
    assert.ok(cursor);
    const checkpoints = new Map([
      ["comments", { unit: "comments", coverage: "complete" as const, cursor, lastFullAt: Date.parse(later), nextDueAt: 0 }],
      ["activity", { unit: "activity", coverage: "complete" as const, cursor, lastFullAt: Date.parse(later), nextDueAt: 0 }],
    ]);
    requests = [];
    graphRoute = () => ({ body: { data: { repository: { issue: { timelineItems: {
      nodes: [{ __typename: "AddedToProjectEvent", id: "PE_1" }], pageInfo: { hasNextPage: false, endCursor: null },
    } } } } } });
    const next = await adapter.read(input({ cache: first.cache, checkpoints }));
    assert.equal(next.units["comments"]?.outcome, "delta");
    assert.equal(next.units["activity"]?.outcome, "delta");
    assert.equal(items(next, "activity")[0]?.summary["detail"], "added_to_project");
    assert.ok(requests.some((path) => path.startsWith(`${root}/comments?`) && path.includes("since=")));
    assert.ok(!requests.some((path) => path.startsWith(`${root}/timeline`)));
    const reconciled = await adapter.read(input({ cache: next.cache, checkpoints, now: Date.parse(later) + 86_400_000 }));
    assert.equal(reconciled.units["comments"]?.outcome, "full");
    assert.equal(reconciled.units["activity"]?.outcome, "full");
  });

  it("does not advance an incremental timeline watermark on an incomplete traversal", async () => {
    routes.set(root, () => ({ body: issue({ state: "closed", state_reason: "completed" }) }));
    let pages = 0;
    graphRoute = () => {
      pages++;
      return { body: { data: { repository: { issue: { timelineItems: {
        nodes: [{ __typename: "LabeledEvent", id: `LE_${pages}`, createdAt: later, actor: { login: "reviewer" }, label: { name: "bug" } }],
        pageInfo: { hasNextPage: true, endCursor: `page-${pages}` },
      } } } } } };
    };
    const checkpoint = { unit: "activity", coverage: "complete" as const, cursor: "2027-01-04T09:00:00.000Z", nextDueAt: 0 };
    const result = await source().read(input({
      categories: ["state", "activity"],
      cache: { "issue.activity.from-start": "1" },
      checkpoints: new Map([["activity", checkpoint]]),
      final: true,
    }));
    assert.equal(pages, 10);
    assert.equal(result.units["activity"]?.outcome, "partial");
    assert.equal("cursor" in result.units["activity"]!, false);
    assert.equal(items(result, "activity").length, 10);
    assert.equal(result.terminal, undefined);
  });

  it("resumes large incremental traversals without advancing the watermark early", async () => {
    routes.set(`${root}/comments`, (query) => {
      const page = Number(query.get("page") ?? 1);
      return { body: [comment(page, { updated_at: later })], ...(page < 11
        ? { headers: { link: `<${base}${root}/comments?since=${encodeURIComponent(at)}&page=${page + 1}>; rel="next"` } } : {}) };
    });
    graphRoute = (variables) => {
      const page = variables["after"] ? Number(String(variables["after"]).slice(5)) + 1 : 1;
      return { body: { data: { repository: { issue: { timelineItems: {
        nodes: [{ __typename: "LabeledEvent", id: `LE_${page}`, createdAt: later, label: { name: "test" } }],
        pageInfo: { hasNextPage: page < 11, endCursor: `page-${page}` },
      } } } } } };
    };
    const checkpoint = (unit: string) => ({ unit, coverage: "complete" as const, cursor: at, nextDueAt: 0 });
    const checkpoints = new Map([["comments", checkpoint("comments")], ["activity", checkpoint("activity")]]);
    const first = await source().read(input({ cache: { "issue.comments.from-start": "1", "issue.activity.from-start": "1" }, checkpoints }));
    assert.equal(first.units["comments"]?.outcome, "partial");
    assert.equal(first.units["activity"]?.outcome, "partial");
    const second = await source().read(input({ cache: first.cache, checkpoints, now: Date.parse(later) + 600_000 }));
    assert.equal(second.units["comments"]?.outcome, "delta");
    assert.equal(second.units["activity"]?.outcome, "delta");
    assert.equal(items(second, "comments")[0]?.key, "comment:11");
    assert.equal(items(second, "activity")[0]?.key, "activity:graphql:LE_11");
    assert.equal("cursor" in second.units["activity"]! && second.units["activity"].cursor, "2027-01-04T09:29:00.000Z");
  });

  it("reports GraphQL errors instead of advancing the timeline watermark", async () => {
    graphRoute = () => ({ body: { errors: [{ message: "timeline unavailable" }] } });
    const result = await source().read(input({
      categories: ["state", "activity"],
      cache: { "issue.activity.from-start": "1" },
      checkpoints: new Map([["activity", { unit: "activity", coverage: "complete", cursor: at, nextDueAt: 0 }]]),
    }));
    assert.equal(result.units["activity"]?.outcome, "failed");
    assert.match(result.error?.message ?? "", /timeline unavailable/);
  });

  it("persists the start boundary across restart and delivers new activity before closing", async () => {
    routes.set(`${root}/comments`, (query) => {
      const page = Number(query.get("page") ?? "1");
      return !query.has("since")
        ? { body: [comment(page)], headers: { link: `<${base}${root}/comments?page=${page + 1}>; rel="next"` } }
        : { body: [comment(99, { body: "new after watch", created_at: "2027-01-04T09:01:00Z", updated_at: "2027-01-04T09:01:00Z" })] };
    });
    const issueSource = source();
    issueSource.resolveAccount = async () => "me";
    const first = await startHarness(undefined, [issueSource]);
    let active = first;
    let client = await FakeAdapter.connect(first.paths);
    try {
      const watch = await client.request<WatchView>("watch.add", {
        source: "https://github.com/example/project/issues/42", reason: "follow the issue",
      });
      await active.daemon.collect();
      const checkpoint = () => active.daemon.store.get<{ coverage: string; complete_through: number | null }>(
        "SELECT coverage, complete_through FROM checkpoints WHERE unit = 'comments'",
      );
      assert.equal(checkpoint()?.coverage, "complete");
      assert.notEqual(checkpoint()?.complete_through, null);
      client.close();
      await active.daemon.stop();
      active = await startHarness({ dir: first.dir, clock: first.clock, source: first.source }, [issueSource]);
      client = await FakeAdapter.connect(active.paths);
      assert.equal(checkpoint()?.coverage, "complete");

      routes.set(root, () => ({ body: issue({ state: "closed", state_reason: "completed", updated_at: later }) }));
      active.clock.advance(180_000);
      await active.daemon.collect();
      await active.daemon.collect();
      const watches = await client.request<{ watches: WatchView[] }>("watch.list");
      assert.equal(watches.watches.find((item) => item.id === watch.id)?.state, "completed");
      const saved = active.daemon.store.get<{ status_json: string }>("SELECT status_json FROM collection_groups WHERE source_type = 'github.issue'")!;
      const oldStatus = JSON.parse(saved.status_json);
      oldStatus.icon = [{ shape: "circle", attrs: { cx: 8, cy: 8, r: 3 } }];
      oldStatus.label = "Closed";
      oldStatus.tone = "closed";
      oldStatus.summary = "closed (completed)";
      active.daemon.store.run("UPDATE collection_groups SET status_json = ? WHERE source_type = 'github.issue'", JSON.stringify(oldStatus));
      const originalStatus = issueSource.status.bind(issueSource);
      const viewedKeys: string[][] = [];
      issueSource.status = (items) => {
        viewedKeys.push([...items.keys()]);
        return originalStatus(items);
      };
      const afterUpgrade = await client.request<{ watches: WatchView[] }>("watch.list");
      assert.notDeepEqual(afterUpgrade.watches[0]?.icon, oldStatus.icon, "completed issues use their current state icon without polling");
      assert.equal(afterUpgrade.watches[0]?.status?.label, "Done");
      assert.equal(afterUpgrade.watches[0]?.status?.tone, "done");
      assert.equal(afterUpgrade.watches[0]?.status?.summary, undefined);
      assert.equal(afterUpgrade.watches[0]?.status?.state, oldStatus.state);
      assert.deepEqual(viewedKeys, [["issue"]], "refreshing the icon does not load issue history");
      assert.equal(checkpoint()?.coverage, "complete");
      const observed = active.daemon.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM observations WHERE item_key = 'comment:99'");
      assert.equal(observed?.n, 1);
      const pending = await client.request<PendingView>("watch.pending");
      assert.equal(pending.events.some((event) => event.summary["quote"] === "new after watch"), true);
    } finally {
      client.close();
      await active.cleanup();
      if (active !== first) await first.cleanup();
    }
  });

  it("produces issue v1 evidence with GitHub's mapping and a verified latest comment", async () => {
    routes.set(root, () => ({ body: issue({ state: "closed", state_reason: "not_planned", labels: [{ name: "b" }, { name: "a" }],
      assignees: [{ login: "zed" }, { login: "amy" }] }) }));
    routes.set(`${root}/comments`, () => ({ body: [comment(1), comment(2, { updated_at: later, user: { login: "other" } })] }));
    const adapter = source();
    const first = await adapter.read(input({ structured: true, categories: ["state"] }));
    const evidence = first.evidence as KindSnapshot;
    assert.equal(validateSnapshot(evidence).ok, true);
    assert.deepEqual(evidence["state"], { coverage: "complete", value: "closed" });
    assert.deepEqual(evidence["resolution"], { coverage: "complete", value: "not_planned" });
    assert.deepEqual(evidence["labels"], { coverage: "complete", value: ["a", "b"] });
    assert.deepEqual(evidence["assignees"], { coverage: "complete", value: ["amy", "zed"] });
    assert.deepEqual(evidence["dueDate"], { coverage: "unavailable", reason: "unsupported" });
    assert.deepEqual(evidence["latestComment"], { coverage: "complete", value: { id: "2", author: "other", updated: Date.parse(later) } });

    // A delta read builds on the verified value; without one the field is unknown, never old.
    const delta = await adapter.read(input({
      structured: true, categories: ["state", "comments"], cache: { ...first.cache, "issue.comments.from-start": "1" },
      checkpoints: new Map([["comments", { unit: "comments", coverage: "complete", cursor: at, nextDueAt: 0 }]]),
    }));
    assert.equal(delta.units["comments"]?.outcome, "delta");
    assert.deepEqual((delta.evidence as KindSnapshot)["latestComment"], evidence["latestComment"]);
    routes.set(`${root}/comments`, () => ({ status: 500 }));
    const failed = await adapter.read(input({ structured: true, categories: ["state"] }));
    assert.deepEqual((failed.evidence as KindSnapshot)["latestComment"], { coverage: "unknown", reason: "comments-read-failed" });
    routes.set(root, () => ({ status: 500 }));
    const gap = (await adapter.read(input({ structured: true }))).evidence as KindSnapshot;
    assert.deepEqual(gap["state"], { coverage: "unavailable", reason: "state-read-failed" });
    assert.deepEqual(gap["priority"], { coverage: "unavailable", reason: "unsupported" });
  });

  it("reads the issue again, despite its ETag, for a structured watch that joins a chat watch", async () => {
    routes.set(root, (_query, etag) => etag === '"state1"' ? { status: 304 } : { body: issue(), headers: { etag: '"state1"' } });
    const issueSource = source();
    issueSource.resolveAccount = async () => "me";
    const h = await startHarness(undefined, [issueSource]);
    const chat = await FakeAdapter.connect(h.paths, "s-chat");
    const typed = await FakeAdapter.connect(h.paths, "s-typed", { issue: [1] });
    try {
      await chat.request("watch.add", { source: "https://github.com/example/project/issues/42" });
      await h.daemon.collect();
      await typed.request("watch.add", { source: "https://github.com/example/project/issues/42", delivery: "structured" });
      h.clock.advance(181_000);
      await h.daemon.collect();
      await h.daemon.deliver();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(typed.v2[0]?.events[0]?.kind, "initial");
    } finally {
      chat.close();
      typed.close();
      await h.cleanup();
    }
  });

  it("delivers GitHub issue evidence only to receivers accepting issue v1", async () => {
    const issueSource = source();
    issueSource.resolveAccount = async () => "me";
    const h = await startHarness(undefined, [issueSource]);
    const modern = await FakeAdapter.connect(h.paths, "s-1", { issue: [1] });
    try {
      const watch = await modern.request<WatchView>("watch.add", { source: "https://github.com/example/project/issues/42", delivery: "structured" });
      await h.daemon.collect();
      await h.daemon.deliver();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const packet = modern.v2[0]!;
      assert.equal(packet.events[0]?.kind, "initial");
      assert.equal(packet.events[0]?.watch, watch.id);
      assert.equal(packet.evidence[0]?.snapshot.kind, "issue");
    } finally {
      modern.close();
      await h.cleanup();
    }
  });

  it("uses paged issue notification hints, without treating PR notifications as issues", async () => {
    routes.set("/notifications", (query) => query.get("page") === "2"
      ? { body: [{ updated_at: later, subject: { type: "Issue", url: `${base}${root}` } }] }
      : { body: [{ updated_at: later, subject: { type: "PullRequest", url: `${base}${root}` } }],
        headers: { link: `<${base}/notifications?page=2>; rel="next"`, "x-poll-interval": "90" } });
    const adapter = source();
    const entry = adapter.canonicalize("https://github.com/example/project/issues/42");
    const hints = await adapter.hints([{ key: entry.key, locator: entry.locator, account: "me", lastReadAt: Date.parse(at) }],
      AbortSignal.timeout(5000), Date.parse(later));
    assert.deepEqual(hints.due, [entry.key]);
    assert.equal(hints.nextAt, Date.parse(later) + 90_000);
    assert.equal(requests.filter((r) => r.startsWith("/notifications")).length, 2);
  });
});
