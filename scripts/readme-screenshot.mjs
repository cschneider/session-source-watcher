// SPDX-License-Identifier: Apache-2.0
// Renders docs/assets/openchamber-watches.png: a chat beside the real Watches panel, as OpenChamber
// shows them, with synthetic example data. Run `npm run build && npm run package:opencode` first.
import { chromium } from "playwright";
import { CanvasServer } from "../dist/adapters/copilot/canvas.js";
import { GitHubPullRequestSource } from "../dist/sources/github/pullRequest.js";
import { GitHubWorkflowRunSource } from "../dist/sources/github/workflowRun.js";
import { GitHubIssueSource } from "../dist/sources/github/issue.js";
import { openChamberHost } from "../test/e2e/openchamber-host.mjs";

const repo = "https://github.com/example/project";
const minutes = (n) => new Date(Date.now() - n * 60_000).toISOString();
const pr = new GitHubPullRequestSource();
const runs = new GitHubWorkflowRunSource();
const issues = new GitHubIssueSource();

function watch(id, type, url, reason, extra, key = new URL(url).host + new URL(url).pathname) {
  return {
    id, label: id, source: { type, key, url },
    state: "active", health: "fresh", pending: 0, changes: ["state"], coverage: "complete, read just now", origin: "agent",
    revision: 1, reason, polling: { state: "active" }, nextCheck: { state: "scheduled" }, ...extra,
  };
}
const runItems = (status, conclusion, jobs) => new Map([
  ["run", { projection: { status, conclusion, attempt: 1 }, summary: { name: "Release", title: "v1.4.0", event: "push", ref: "v1.4.0" } }],
  ...jobs.map(([id, name, jobStatus, jobConclusion]) => [`job:1:${id}`, { projection: { status: jobStatus, conclusion: jobConclusion }, summary: { name } }]),
]);
const failing = runs.status(runItems("in_progress", null, [[1, "build", "completed", "success"], [2, "test", "completed", "failure"], [3, "publish", "queued", null]]));
const deployed = runs.status(runItems("completed", "success", [[1, "deploy", "completed", "success"]]));

const watches = [
  watch("w-run", "github.workflow_run", `${repo}/actions/runs/1001`, "Release run for v1.4.0", {
    status: failing, icon: runs.icon,
    latestUpdate: { kind: "updated", category: "jobs", url: `${repo}/actions/runs/1001/job/2`, observedAt: minutes(1), summary: { what: "job test", detail: "failure · step Run tests" } },
  }),
  watch("w-pr", "github.pull_request", `${repo}/pull/42`, "Waiting for review of the cache fix", {
    status: { state: "ready", label: "Ready to merge", summary: "1 approval · 4/4 checks passed", turn: "session", tone: "active", icon: pr.icon }, icon: pr.icon,
    latestUpdate: { kind: "created", category: "reviews", url: `${repo}/pull/42#pullrequestreview-1`, observedAt: minutes(6), summary: { what: "review", detail: "approved" } },
  }, "github.com/example/project#42"),
  watch("w-issue", "github.issue", `${repo}/issues/57`, "Asked the reporter for steps to reproduce", {
    status: { state: "answered", label: "Reply received", summary: "the reporter answered", turn: "session", tone: "attention", icon: issues.icon }, icon: issues.icon,
    latestUpdate: { kind: "created", category: "comments", url: `${repo}/issues/57#issuecomment-1`, observedAt: minutes(22), summary: { what: "comment", quote: "It happens only with the locale set to de-CH." } },
  }),
  watch("w-deploy", "github.workflow_run", `${repo}/actions/runs/998`, "Staging deployment", {
    state: "completed", status: { ...deployed, summary: "Deploy: staging (workflow dispatch on main) · jobs 1/1 done" }, icon: runs.icon,
    latestUpdate: { kind: "updated", category: "state", url: `${repo}/actions/runs/998`, observedAt: minutes(41), summary: { what: "run", detail: "completed · success" } },
  }),
];

const server = new CanvasServer({
  async state() { return { watches, removed: [], pending: { events: [], history: [] } }; },
  async action() { return {}; },
});

const chat = `
<div class="chat">
  <div class="msg user"><p>Release v1.4.0 and tell me if anything breaks.</p></div>
  <div class="msg agent"><p>Pushed tag <code>v1.4.0</code>. The release run is queued; I'm watching it and will pick it up when something changes.</p></div>
  <div class="update"><div class="head">&lt;watch-update&gt; · github.workflow_run · example/project run 1001</div>
    <div>job <b>test</b> failed · step "Run tests"</div>
    <div class="q">test/cache.test.ts: Expected "de-CH", received "de"</div></div>
  <div class="msg agent"><p>The <b>test</b> job failed in the release run: the cache key ignores the region part of the locale. I'll fix it on a branch and re-run the release once it's merged.</p></div>
</div>`;

const css = `
  body{margin:0;font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0d1117;color:#e6edf3;display:flex;height:100vh}
  .chat{flex:1;padding:24px 28px;display:flex;flex-direction:column;gap:14px;border-right:1px solid #30363d}
  .msg{max-width:90%;padding:10px 14px;border-radius:10px}.msg p{margin:0}
  .user{align-self:flex-end;background:#1f6feb33}.agent{background:#161b22}
  .update{background:#161b22;border-left:3px solid #d29922;padding:10px 14px;border-radius:6px;font-size:12px}
  .update .head{color:#8b949e;margin-bottom:4px;font-family:ui-monospace,monospace}.update .q{color:#8b949e;margin-top:4px}
  code{font-family:ui-monospace,monospace;background:#30363d;padding:1px 4px;border-radius:4px}
  iframe{width:420px;height:100%;border:0;flex:none}`;

let browser;
try {
  const url = await server.start();
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1100, height: 560 }, colorScheme: "dark", deviceScaleFactor: 2 });
  const host = await openChamberHost(page, url);
  await page.goto(host);
  // Put a chat column beside the panel; restyling does not reload the iframe.
  await page.evaluate(({ chat, css }) => {
    document.querySelector("style").textContent = css;
    document.querySelector("iframe").insertAdjacentHTML("beforebegin", chat);
  }, { chat, css });
  const view = page.frameLocator("iframe");
  await view.getByText("Failing", { exact: true }).first().waitFor();
  await page.waitForTimeout(500);
  await page.screenshot({ path: "docs/assets/openchamber-watches.png", animations: "disabled" });
  console.log("Wrote docs/assets/openchamber-watches.png");
} finally {
  await browser?.close();
  server.stop();
}
