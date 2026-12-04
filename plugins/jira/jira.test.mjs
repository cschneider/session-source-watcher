// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { apache, browse, manifest, profiles } from "./config.mjs";
import { collect, context, Jira, sourceKey } from "./jira.mjs";

const privateUrl = "https://jira.example.test/tracker";
const instances = profiles({ instances: [apache, { baseUrl: privateUrl, auth: { mode: "keychain-pat", service: "jira-test", account: "tester" } },
  { baseUrl: "https://jira.example.test/public", auth: { mode: "anonymous" } }] });
const publicInstance = instances.get(apache.baseUrl);
const privateInstance = instances.get(privateUrl);
const scope = () => context(new AbortController().signal);
const limits = { maxItems: 5000, maxMessageBytes: 1024 * 1024, maxProjectionBytes: 65536 };
const date = "2026-01-02T03:04:05.000+0000";
const comment = (id, body = "A synthetic comment.") => ({ id, body, author: { key: "tester", displayName: "Test User" },
  updateAuthor: { key: "editor", displayName: "Test Editor" }, created: date, updated: date });
const issue = (name = "Resolved") => ({ id: "100", key: "TEST-2", fields: {
  summary: "A synthetic issue", status: { name, statusCategory: { key: "done" } }, resolution: { name: "Fixed" },
  assignee: { key: "tester" }, labels: ["test"], priority: null, duedate: "2026-11-01", updated: date,
} });

test("manifest and routing use the full base URL, with unique host claims", () => {
  const [source] = manifest(instances).sources;
  assert.deepEqual(source.hosts, ["https://issues.apache.org", "https://jira.example.test"]);
  assert.equal(source.urlPatterns.length, 3);
  assert.deepEqual(browse(instances, `${privateUrl}/browse/test-1?focusedCommentId=4`), { instance: privateInstance, key: "TEST-1" });
  assert.equal(browse(instances, "https://jira.example.test/browse/TEST-1"), undefined);
  assert.equal(browse(instances, "https://jira.example.test@unknown.example/tracker/browse/TEST-1"), undefined);
  assert.notEqual(sourceKey(privateUrl, "100"), sourceKey(apache.baseUrl, "100"));
  assert.throws(() => profiles({ instances: [apache, { ...apache, baseUrl: `${apache.baseUrl}/` }] }), /only once/);
  assert.throws(() => profiles({ instances: [{ baseUrl: "http://jira.example.test", auth: { mode: "anonymous" } }] }), /HTTPS/);
});

test("a PAT is verified per instance, rotation keeps identity, and a different user cannot read an existing watch", async () => {
  let token = "fake-first-token";
  let key = "user-one";
  let verifications = 0;
  const requests = [];
  const jira = new Jira({ credential: async (auth) => {
    assert.equal(auth.service, "jira-test");
    return token;
  }, fetcher: async (url, options) => {
    requests.push({ url: String(url), options });
    if (url.pathname.endsWith("/myself")) {
      verifications++;
      return Response.json({ key, active: true });
    }
    return Response.json(issue());
  } });
  const first = await jira.authenticate(privateInstance, scope());
  await jira.authenticate(privateInstance, scope(), first.account);
  assert.equal(verifications, 1);
  token = "fake-rotated-token";
  assert.equal((await jira.authenticate(privateInstance, scope(), first.account)).account, first.account);
  assert.equal(verifications, 2);
  token = "fake-other-user-token";
  key = "user-two";
  await assert.rejects(collect(jira, privateInstance, request(privateInstance, first.account), scope(), limits), { kind: "auth" });
  assert.equal(verifications, 3);
  await jira.issue(publicInstance, "TEST-1", (await jira.authenticate(publicInstance, scope())).token, scope());
  assert.equal(requests.length, 4);
  assert.ok(requests.slice(0, 3).every(({ url, options }) => url.startsWith(privateUrl + "/rest/api/2/") && options.headers.authorization));
  assert.equal(requests.at(-1).options.headers.authorization, undefined);
});

test("a protected resource cannot redirect credentials, and rate limits retain Retry-After", async () => {
  let response = new Response(null, { status: 302, headers: { location: "https://elsewhere.example.test" } });
  const jira = new Jira({ fetcher: async (_url, options) => {
    assert.equal(options.redirect, "manual");
    return response;
  } });
  await assert.rejects(jira.issue(privateInstance, "100", "fake-token", scope()), { kind: "server" });
  response = new Response(null, { status: 403 });
  await assert.rejects(jira.issue(privateInstance, "100", "fake-token", scope()), { kind: "not-found" });
  response = new Response(null, { status: 401 });
  await assert.rejects(jira.issue(privateInstance, "100", "fake-token", scope()), { kind: "auth" });
  response = new Response(null, { status: 429, headers: { "retry-after": "60" } });
  await assert.rejects(jira.issue(publicInstance, "100", undefined, scope()), { kind: "rate-limit", retryAfterS: 60 });
});

function request(instance, account) {
  return { locator: { baseUrl: instance.baseUrl, id: "100" }, account, dueUnits: ["fields", "comments"],
    structured: true, now: Date.parse(date), cache: {} };
}

test("canonical issue IDs survive key changes; Resolved keeps the watch open, Closed stops it", async () => {
  let state = "Resolved";
  const jira = new Jira({ fetcher: async (url) => {
    if (!url.pathname.endsWith("/comment")) return Response.json(issue(state));
    const startAt = Number(url.searchParams.get("startAt"));
    return Response.json({ startAt, total: 2, comments: [comment(String(startAt + 1))] });
  } });
  const account = (await jira.authenticate(publicInstance, scope())).account;
  assert.equal((await jira.issue(publicInstance, "TEST-1", undefined, scope())).id, "100");
  const input = request(publicInstance, account);
  const resolved = await collect(jira, publicInstance, input, scope(), limits);
  assert.equal(resolved.terminal, undefined);
  assert.equal(resolved.status.label, "Resolved");
  assert.equal(resolved.evidence.latestComment.coverage, "complete");
  assert.equal(resolved.units.comments.outcome, "full");
  assert.equal(resolved.units.comments.items[1].summary.url, `${apache.baseUrl}/browse/TEST-2?focusedCommentId=2`);
  assert.equal(resolved.units.comments.items[0].projection.body, undefined);
  state = "Closed";
  assert.equal((await collect(jira, publicInstance, input, scope(), limits)).terminal, "closed");
});

test("a changing page count or exhausted budget cannot imply comment removal", async () => {
  const jira = new Jira({ fetcher: async (url) => {
    if (!url.pathname.endsWith("/comment")) return Response.json(issue());
    const startAt = Number(url.searchParams.get("startAt"));
    return Response.json({ startAt, total: startAt === 0 ? 2 : 3, comments: [comment(String(startAt + 1))] });
  } });
  const account = (await jira.authenticate(publicInstance, scope())).account;
  const input = request(publicInstance, account);
  for (const allowance of [2, 18]) {
    const result = await collect(jira, publicInstance, input, context(new AbortController().signal, allowance), limits);
    assert.equal(result.units.comments.outcome, "partial");
    assert.equal(result.units.comments.items.length, 1);
    assert.equal(result.evidence.latestComment.coverage, "unknown");
  }
});
