// SPDX-License-Identifier: Apache-2.0
// End-to-end check of the packaged Copilot extension against a stub SDK,
// the bundled daemon and a fake GitHub API. Run with `npm run test:e2e`.
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

const built = "dist/copilot-plugin/com.github.copilot/extensions/session-source-watcher";
const dir = mkdtempSync(join(tmpdir(), "ssw-e2e-"));
const ext = join(dir, "ext");
const sdk = join(ext, "node_modules", "@github", "copilot-sdk");
mkdirSync(sdk, { recursive: true });
copyFileSync(join(built, "extension.mjs"), join(ext, "extension.mjs"));
copyFileSync(join(built, "ssw.mjs"), join(ext, "ssw.mjs"));
writeFileSync(join(sdk, "package.json"), JSON.stringify({ name: "@github/copilot-sdk", type: "module", exports: { "./extension": "./extension.js" } }));
writeFileSync(
  join(sdk, "extension.js"),
  `let config;
const listeners = [];
const sent = [];
export function createCanvas(options) { return { declaration: { id: options.id }, options }; }
export async function joinSession(c) {
  config = c;
  const session = {
    sessionId: "e2e-session",
    workspacePath: process.env.SSW_TEST_WORKSPACE,
    send: async (message) => { sent.push(message); return "msg-" + sent.length; },
    getEvents: async () => [],
    on: (handler) => { listeners.push(handler); return () => {}; },
    log: async () => {},
  };
  process.send({ type: "joined", tools: (c.tools?.definitions ?? []).map((t) => t.name), canvases: (c.canvases?.definitions ?? []).length });
  return session;
}
process.on("message", async (command) => {
  try {
    let result;
    if (command.type === "tool") {
      const tool = config.tools.definitions.find((t) => t.name === command.name);
      result = await tool.handler(command.args, { sessionId: "e2e-session", toolCallId: "c1", toolName: command.name });
    } else if (command.type === "sessionStart") {
      result = await config.hooks.onSessionStart({ source: "startup", sessionId: "e2e-session", timestamp: new Date(), workingDirectory: "/" });
    } else if (command.type === "postToolUse") {
      result = await config.hooks.onPostToolUse({ sessionId: "e2e-session", timestamp: new Date(), workingDirectory: "/", toolName: "bash", toolArgs: command.args, toolResult: { textResultForLlm: "", resultType: "success" } });
    } else if (command.type === "canvas") {
      result = await config.canvases.definitions[0].options.open({ instanceId: command.instanceId ?? "c1" });
    } else if (command.type === "canvasClose") {
      result = (await config.canvases.definitions[0].options.onClose?.({ instanceId: command.instanceId })) ?? {};
    } else if (command.type === "deliverToSession") {
      const message = sent.find(({ prompt }) => prompt?.includes(command.text));
      if (message) {
        for (const listener of listeners) listener({ type: "user.message", data: { clientTurnId: message.clientTurnId } });
        result = message.clientTurnId;
      } else {
        result = null;
      }
    }
    process.send({ type: "result", id: command.id, result });
  } catch (error) {
    process.send({ type: "result", id: command.id, error: String(error) });
  }
});
`,
);

const sha = "b".repeat(40);
let issueComments = [];
const github = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  const send = (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (path === "/user") return send({ login: "e2e-user" });
  if (path === "/repos/octo/app/pulls/7") {
    return send({ state: "open", merged: false, draft: false, commits: 3, title: "Fix", updated_at: "2027-01-04T09:00:00Z", html_url: "https://github.com/octo/app/pull/7", head: { sha, ref: "fix", repo: { full_name: "octo/app" } }, base: { ref: "main" } });
  }
  if (path === "/repos/octo/app/pulls/9") {
    return send({ state: "open", merged: false, merged_at: null, mergeable_state: "blocked", draft: false, title: "Typed", updated_at: "2027-01-04T09:00:00Z", head: { sha, ref: "fix" }, base: { ref: "main" } });
  }
  if (path === "/graphql") return send({ data: { repository: { pullRequest: { headRefOid: sha, reviewDecision: "REVIEW_REQUIRED" } } } });
  if (path === "/repos/octo/app/issues/8") {
    return send({ number: 8, state: "open", state_reason: null, title: "Issue", body: "Details", updated_at: "2027-01-04T09:00:00Z", html_url: "https://github.com/octo/app/issues/8", user: { login: "reporter" }, labels: [], assignees: [], milestone: null });
  }
  if (path === "/repos/octo/app/issues/8/comments") return send(issueComments);
  if (path === "/repos/octo/app/issues/12") {
    return send({ number: 12, state: "open", state_reason: null, title: "Typed issue", body: "", updated_at: "2027-01-04T09:00:00Z", html_url: "https://github.com/octo/app/issues/12", user: { login: "reporter" }, labels: [], assignees: [], milestone: null });
  }
  if (path.endsWith("/check-runs")) return send({ check_runs: [] });
  if (path.endsWith("/status")) return send({ statuses: [] });
  return send([]);
});
await new Promise((resolve) => github.listen(0, "127.0.0.1", resolve));
const apiBase = `http://127.0.0.1:${github.address().port}`;

const state = join(dir, "state");
mkdirSync(state, { mode: 0o700 });
writeFileSync(join(state, "settings.json"), JSON.stringify({ batchSeconds: 5 }));
const child = fork(join(ext, "extension.mjs"), [], {
  env: {
    ...process.env,
    SSW_STATE_DIR: state,
    SSW_TEST_WORKSPACE: dir,
    SSW_GITHUB_TOKEN: "test-token",
    SSW_GITHUB_API_BASE: apiBase,
    SSW_DAEMON_COMMAND: JSON.stringify([process.execPath, "--disable-warning=ExperimentalWarning", join(ext, "ssw.mjs"), "daemon"]),
  },
  stdio: ["ignore", "inherit", "inherit", "ipc"],
});

let nextId = 1;
const waiting = new Map();
let joined;
const joinedPromise = new Promise((resolve) => (joined = resolve));
child.on("message", (message) => {
  if (message.type === "joined") joined(message);
  if (message.type === "result") waiting.get(message.id)?.(message);
});
const call = (command) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, (message) => (message.error ? reject(new Error(message.error)) : resolve(message.result)));
    child.send({ ...command, id });
  });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
  for (let i = 0; i < 80; i++) {
    const result = await check();
    if (result) return result;
    await sleep(250);
  }
  throw new Error(`Timed out: ${what}`);
}

let receiver;
try {
  const info = await joinedPromise;
  assert.ok(info.tools.includes("watch_add"), "watch tools registered");
  assert.ok(!info.tools.includes("watch_ack"), "delivery does not depend on a model tool");
  assert.equal(info.canvases, 1, "canvas registered");

  const start = await call({ type: "sessionStart" });
  assert.match(start.additionalContext, /watch_add/, "watching guide in context");

  const added = await call({ type: "tool", name: "watch_add", args: { source: "https://github.com/octo/app/pull/7", reason: "e2e check" } });
  assert.equal(added.resultType, "success", added.textResultForLlm);
  assert.match(added.textResultForLlm, /^Watching w-[0-9a-z]{6}: github.com\/octo\/app#7/);
  assert.match(added.textResultForLlm, /open the Watches panel/, "first watch suggests the panel");
  const again = await call({ type: "tool", name: "watch_add", args: { source: "https://github.com/octo/app/pull/7", reason: "again" } });
  assert.doesNotMatch(again.textResultForLlm, /Watches panel/, "the panel is suggested only once");

  let listed;
  for (let i = 0; i < 20; i++) {
    await sleep(250);
    listed = await call({ type: "tool", name: "watch_list", args: {} });
    if (/coverage complete/.test(listed.textResultForLlm)) break;
  }
  assert.match(listed.textResultForLlm, /coverage complete/, "daemon read the pull request");

  const issue = await call({ type: "tool", name: "watch_add", args: { source: "https://github.com/octo/app/issues/8", reason: "waiting for a reply", changes: ["state", "comments", "activity"] } });
  assert.equal(issue.resultType, "success", issue.textResultForLlm);
  assert.match(issue.textResultForLlm, /^Watching .*octo\/app#8/, "issue URL resolves in the packaged daemon");
  for (let i = 0; i < 20; i++) {
    await sleep(250);
    listed = await call({ type: "tool", name: "watch_list", args: {} });
    if (/octo\/app#8.*coverage complete/.test(listed.textResultForLlm)) break;
  }
  assert.match(listed.textResultForLlm, /octo\/app#8.*coverage complete/, "daemon read the issue");

  const bad = await call({ type: "tool", name: "watch_add", args: { source: "https://example.com/nope", reason: "x" } });
  assert.equal(bad.resultType, "failure");

  const canvas = await call({ type: "canvas" });
  // A second panel shares the page server; closing it must not break the first.
  const second = await call({ type: "canvas", instanceId: "c2" });
  assert.equal(second.url, canvas.url, "panels share one page server");
  await call({ type: "canvasClose", instanceId: "c2" });
  assert.match(canvas.url, /^http:\/\/127\.0\.0\.1:\d+\/\?t=/);
  const page = await fetch(canvas.url);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /function link\(text, href\)/, "the page links sources");
  const latestSource = html.match(/function latestUpdateRow\(watch, mayBeOmitted\) \{[\s\S]*?\n\}/)?.[0];
  const linkSource = html.match(/function link\(text, href\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(latestSource, "the page renders the latest update");
  const renderLatest = runInNewContext(`(function () {
    function el(tag, text, cls) {
      return { tag, textContent: text, className: cls, children: [],
        append(...children) { this.children.push(...children); } };
    }
    const document = { createElement: tag => el(tag) };
    const ago = () => "2 min ago";
    ${linkSource}
    ${latestSource}
    return latestUpdateRow;
  })()`, { URL });
  const latestFixture = {
    observedAt: "2027-01-04T09:01:00Z", kind: "created", category: "comments",
    summary: { what: "comment", quote: "<b>latest reply</b>", actor: "reviewer" },
    url: "https://github.com/octo/app/issues/8#issuecomment-21",
  };
  const latestRow = renderLatest({ latestUpdate: latestFixture });
  assert.equal(latestRow.children[1].href, latestFixture.url, "latest update links to its evidence");
  assert.equal(latestRow.children[1].textContent, "comment · @reviewer · <b>latest reply</b>", "source content is text, never HTML");
  assert.equal(latestRow.children[1].target, "_blank");
  assert.match(latestRow.children[2].textContent, /2 min ago/);
  assert.match(latestRow.title, /2027-01-04T09:01:00Z/);
  assert.equal(renderLatest({}).textContent, "No updates observed yet.", "an unread or baseline-only watch has an explicit empty state");
  assert.equal(renderLatest({ latestUpdate: { ...latestFixture, url: "javascript:alert(1)" } }).children[1].tag, "span", "unsafe evidence links stay inert");
  assert.match(renderLatest({ latestUpdate: { ...latestFixture, kind: "removed" } }).children[1].textContent, /^removed comment/);
  assert.match(html, /head\.append\(latestUpdateRow\(watch, data\.latestUpdatesOmitted\)\)/, "the update is visible in the collapsed watch header");
  const labelSource = html.match(/function sourceLabel\(key, url, type\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(labelSource, "the page formats source labels");
  const sourceLabel = runInNewContext(`(${labelSource})`, { URL });
  assert.equal(sourceLabel("github.com/octo/app#8", "https://github.com/octo/app/issues/8"), "https://github.com/octo/app/issues/8", "issue labels visibly include the issue URL");
  assert.equal(sourceLabel("github.com/octo/app#7", "https://github.com/octo/app/pull/7"), "github.com/octo/app#7", "pull request labels stay compact");
  assert.equal(sourceLabel("example", "not a URL"), "example", "invalid URLs retain the source key");
  assert.equal(sourceLabel("tracker-issue:tracker.example:4711", "https://tracker.example/browse/ABC-1", "tracker-issue"), "tracker.example/browse/ABC-1", "plugin sources show a readable URL instead of an opaque key");
  const historySource = html.match(/function statusHistory\(history, label\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(historySource, "the page renders status history");
  const createHistory = runInNewContext(`(function () {
    const historyExpanded = new Map();
    function el(tag, text) { return { tag, text, open: false, children: [], append(child) { this.children.push(child); } }; }
    ${historySource}
    return statusHistory;
  })()`);
  const history = [{ summary: { detail: "Ready" } }];
  const firstHistory = createHistory(history, "watch-1");
  firstHistory.open = true;
  firstHistory.ontoggle();
  assert.equal(createHistory(history, "watch-1").open, true, "history stays expanded after refresh");
  assert.equal(createHistory(history, "watch-2").open, false, "history expansion is per watch");
  assert.match(html, /link\(watch\.status\?\.title \|\| sourceLabel\(watch\.source\.key, watch\.source\.url, watch\.source\.type\), watch\.source\.url\)/, "active and completed watches use the status title, else the source label");
  assert.match(html, /link\(sourceLabel\(r\.source, r\.url\), r\.url\)/, "removed watches use the source label");
  const token = new URL(canvas.url).searchParams.get("t");
  const stateResponse = await fetch(new URL("/api/state", canvas.url), { headers: { "x-token": token } });
  const view = await stateResponse.json();
  assert.equal(view.watches.length, 2);
  assert.equal(view.watches[0].source.url, "https://github.com/octo/app/pull/7", "the state carries the source link");
  assert.equal(view.watches[0].commitCount, 3, "the state carries the GitHub PR commit count");
  assert.equal(view.watches[1].commitCount, undefined, "issues have no PR commit count");
  const appendCount = html.match(/if \(watch\.commitCount !== undefined\) head\.append\([^\n]+/)?.[0];
  assert.ok(appendCount, "the row header renders the count");
  const renderCount = runInNewContext(`(watch) => {
    const el = (tag, text) => text;
    const labels = [];
    const head = { append: text => labels.push(text) };
    ${appendCount}
    return labels.join("");
  }`);
  assert.equal(renderCount(view.watches[0]), " · 3 commits");
  assert.equal(renderCount({ commitCount: 1 }), " · 1 commit");
  assert.equal(renderCount(view.watches[1]), "");
  assert.equal(view.watches[0].nextCheck?.state, "scheduled", "the packaged daemon exposes the schedule");
  assert.ok(Number.isFinite(Date.parse(view.watches[0].nextCheck.at)));
  assert.doesNotMatch(html, /data-next-check|Next scheduled check in|updateCountdowns/, "the panel does not display a countdown");
  assert.match(html, /watch\.nextCheck\?\.state === "checking"/, "the panel still indicates an active check");
  assert.match(html, /\.ibtn\.pause\{opacity:0\}/, "pause is hidden by default");
  assert.match(html, /\.row:hover \.ibtn\.pause,\.row:focus-within \.ibtn\.pause/, "pause appears on hover or keyboard focus");
  assert.match(html, /@media\(hover:none\)\{\.ibtn\.pause\{opacity:\.6\}\}/, "pause stays available on touch devices");
  assert.match(html, /\.row:hover \.ibtn\.remove/, "remove shows on hover");
  assert.match(html, /function removeDoneButton/, "finished watches can be removed together");
  issueComments = [{
    id: 21, user: { login: "reviewer" }, body: "Here is the requested detail.",
    created_at: "2027-01-04T09:01:00Z", updated_at: "2027-01-04T09:01:00Z",
    html_url: "https://github.com/octo/app/issues/8#issuecomment-21",
  }];
  const refreshed = await fetch(new URL("/api/action", canvas.url), {
    method: "POST",
    headers: { "x-token": token, "content-type": "application/json", origin: new URL(canvas.url).origin },
    body: JSON.stringify({ action: "refresh", target: "" }),
  });
  assert.equal(refreshed.status, 200, "the refresh button reaches the daemon");
  assert.equal(typeof (await refreshed.json()).refreshed, "number");
  let pending;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    pending = await call({ type: "tool", name: "watch_pending", args: {} });
    if (/reviewer/.test(pending.textResultForLlm)) break;
  }
  assert.match(pending.textResultForLlm, /reviewer/, "new issue comment reaches the pending queue");
  assert.match(pending.textResultForLlm, /issuecomment-21/, "the queued comment links to the evidence");
  await until(() => call({ type: "deliverToSession", text: "issuecomment-21" }), "host receives the issue comment");
  await until(async () => !(await call({ type: "tool", name: "watch_pending", args: {} })).textResultForLlm.includes("issuecomment-21"),
    "host receipt clears the update without a model turn");
  const deliveredState = await (await fetch(new URL("/api/state", canvas.url), { headers: { "x-token": token } })).json();
  const deliveredIssue = deliveredState.watches.find(watch => watch.source.type === "github.issue");
  assert.equal(deliveredIssue.latestUpdate.url, "https://github.com/octo/app/issues/8#issuecomment-21", "the panel keeps the evidence link after delivery");
  assert.equal(deliveredIssue.latestUpdate.summary.quote, "Here is the requested detail.");
  assert.ok(Number.isFinite(Date.parse(deliveredIssue.latestUpdate.observedAt)));
  assert.doesNotMatch(html, /"Resolve", "resolve"|Needs action/, "the panel offers no notification follow-up actions");
  const forged = await fetch(new URL("/api/action", canvas.url), {
    method: "POST",
    headers: { "x-token": token, "content-type": "application/json", origin: "http://evil.example" },
    body: JSON.stringify({ action: "remove", target: view.watches[0].id }),
  });
  assert.equal(forged.status, 403, "cross-origin action refused");

  const structuredArgs = { source: "https://github.com/octo/app/pull/9", reason: "typed fixture", delivery: "structured" };
  const notRegistered = await call({ type: "tool", name: "watch_add", args: structuredArgs });
  assert.equal(notRegistered.resultType, "failure", "registration is required");
  const route = join(dir, "session-source-watcher/receiver.json");
  await until(() => existsSync(route), "receiver route");
  const descriptor = JSON.parse(readFileSync(route, "utf8"));
  const processed = new Map();
  let first;
  async function register(handle, registration = { schemaVersion: 1 }) {
    receiver = createConnection({ port: descriptor.port, host: "127.0.0.1" });
    const lines = createInterface({ input: receiver });
    const write = (value) => receiver.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
    return new Promise((resolve, reject) => {
      receiver.once("error", reject);
      lines.on("line", (line) => {
        const request = JSON.parse(line);
        if (request.method) {
          write({ id: request.id, result: handle(request) });
        } else if (request.error) {
          reject(new Error(request.error.message));
        } else {
          resolve(request.result);
        }
      });
      write({ id: "registration", method: "receiver.register", params: { ...registration, token: descriptor.token } });
    });
  }
  await register(({ method, params }) => {
    if (method === "packet.deliver") {
      first = params;
      processed.set(params.packet, params.events.map(({ id }) => id));
    }
    return { status: "admitted" };
  });
  const structured = await until(async () => {
    const added = await call({ type: "tool", name: "watch_add", args: structuredArgs });
    return added.resultType === "success" && added;
  }, "structured negotiation");
  assert.match(structured.textResultForLlm, /structured/);
  await until(() => first, "baseline over the local receiver route");
  assert.equal(first.events[0].kind, "initial");
  assert.equal(first.evidence[0].snapshot.mergeability.value, "blocked");
  receiver.destroy();
  await until(async () => /Structured receiver is not connected/.test(
    (await call({ type: "tool", name: "watch_list", args: {} })).textResultForLlm,
  ), "gap after receiver disconnect");
  await register(({ params }) => processed.has(params.packet)
    ? { status: "admitted", processed: processed.get(params.packet) }
    : { status: "not-admitted" });
  await until(() => {
    const db = new DatabaseSync(join(state, "state.db"), { readOnly: true });
    try {
      return db.prepare("SELECT close_reason FROM packets WHERE id = ?").get(first.packet)?.close_reason === "delivered";
    } finally {
      db.close();
    }
  }, "persisted processing receipt acknowledged after reconnect");

  // A receiver for kind-based packets gets issue evidence; the adapter forwards its receipt.
  receiver.destroy();
  let kindBased;
  const registered = await register(({ method, params }) => {
    if (method === "packet.deliver" && params.schemaVersion === 2 && params.evidence[0]?.snapshot.kind === "issue") kindBased = params;
    return method === "packet.deliver" ? { status: "admitted", processed: params.events.map(({ id }) => id) } : { status: "not-admitted" };
  }, { schemaVersion: 2, accepts: { issue: [1], change: [1] } });
  assert.deepEqual(registered, { schemaVersion: 2 });
  await until(async () => {
    const added = await call({ type: "tool", name: "watch_add", args: { source: "https://github.com/octo/app/issues/12", delivery: "structured", reason: "typed issue" } });
    return added.resultType === "success" && added;
  }, "kind-based negotiation");
  await until(() => kindBased, "issue evidence over the local receiver route");
  assert.equal(kindBased.events[0].kind, "initial");
  assert.deepEqual(kindBased.evidence[0].snapshot.state, { coverage: "complete", value: "open" });

  // Turned off for the user: the extension joins without tools and starts no daemon.
  const offState = join(dir, "off-state");
  mkdirSync(offState, { recursive: true });
  writeFileSync(join(offState, "disabled"), "");
  const off = fork(join(ext, "extension.mjs"), [], { env: { ...process.env, SSW_STATE_DIR: offState }, stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const offJoined = await new Promise((resolve) => off.on("message", (message) => message.type === "joined" && resolve(message)));
  off.kill("SIGTERM");
  assert.deepEqual(offJoined.tools, [], "no tools when disabled");
  assert.equal(existsSync(join(offState, "daemon.lock")), false, "no daemon when disabled");
  console.log("copilot extension e2e: ok");
} finally {
  receiver?.destroy();
  child.kill("SIGTERM");
  github.close();
  try {
    const pid = Number(readFileSync(join(state, "daemon.lock"), "utf8"));
    if (pid) process.kill(pid, "SIGTERM");
  } catch {
    // Daemon not started.
  }
  await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}
