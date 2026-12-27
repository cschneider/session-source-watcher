// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { CanvasServer } from "../../dist/adapters/copilot/canvas.js";
import { GitHubIssueSource } from "../../dist/sources/github/issue.js";
import { openChamberHost } from "./openchamber-host.mjs";

const openChamber = process.argv.includes("--openchamber");

const repo = "https://github.com/example/project";
const head = "b".repeat(40);
const compare = `${repo}/compare/${"a".repeat(40)}...${head}`;
const observedAt = new Date().toISOString();
function watch(id, type, path, extra) {
  const url = `${repo}/${path}`;
  return {
    id, label: id, source: { type, key: new URL(url).host + new URL(url).pathname, url },
    state: "active", health: "healthy", pending: 0, changes: ["state"], coverage: "complete", origin: "agent", revision: 1,
    ...extra,
  };
}
const branch = watch("branch", "github.branch", "tree/release/Next", {
  polling: { state: "sleeping" },
  nextCheck: { state: "checking" },
  status: { label: "Branch present", tone: "active", summary: head },
  latestUpdate: { kind: "transition", category: "commits", url: compare, observedAt, summary: { what: "branch updated", detail: head } },
});
const completed = new GitHubIssueSource().status(new Map([["issue", {
  projection: { state: "closed", reason: "completed" }, summary: {},
}]]));
const watches = [
  branch,
  {
    ...watch("thread", "chat-thread", "unused", {
      status: { label: "Thread", tone: "active", summary: "#sample-channel" },
      threadContext: { actor: "Reader", quote: "<b>Opening question</b> " + "context ".repeat(30) },
      latestUpdate: { kind: "created", category: "messages", url: "https://chat.example/thread/42/reply/7", observedAt, summary: { what: "Message", quote: "Newest answer" } },
    }),
    source: { type: "chat-thread", key: "thread:42", url: "https://chat.example/thread/42" },
  },
  {
    ...watch("dm", "chat-thread", "unused", {
      status: { label: "Thread", tone: "active", summary: "DM with Sample Reader" },
      threadContext: { actor: "Me", quote: "A private question about the project" },
    }),
    source: { type: "chat-thread", key: "thread:43", url: "https://chat.example/thread/43" },
  },
  watch("issue", "github.issue", "issues/42", {
    health: "blocked", deliveryGaps: 1,
    latestUpdate: { kind: "updated", url: "javascript:void(0)", observedAt, summary: { what: "<b>Literal fixture text</b>" } },
  }),
  watch("completed-issue", "github.issue", "issues/43", { state: "completed", status: completed, icon: completed.icon }),
  watch("pr", "github.pull_request", "pull/17", { state: "completed", status: { label: "Merged", tone: "done" },
    postMergeCI: { state: "passed", label: "Passed", branch: "main", sha: head, url: `${repo}/actions/runs/42` } }),
  watch("running-pr", "github.pull_request", "pull/18", { status: { label: "Merged", tone: "done" },
    postMergeCI: { state: "running", label: "Running", branch: "main", sha: head } }),
];
const removed = new Map();
const calls = [];
let stateReads = 0;
const server = new CanvasServer({
  async state() {
    stateReads++;
    return {
      watches,
      removed: [...removed.values()].map(({ id, source }) => ({ watch: id, source: source.key, url: source.url, removedBy: "user", undoable: true })),
      pending: { events: [{ watch: "issue", state: "unconfirmed", urgency: "immediate", summary: { what: "Issue reply" } }] },
    };
  },
  async action(action, id) {
    calls.push([action, id]);
    if (action === "refresh") return {};
    if (action === "restore") {
      assert.ok(removed.has(id));
      watches.push(removed.get(id));
      removed.delete(id);
      return {};
    }
    const index = watches.findIndex((entry) => entry.id === id);
    assert.notEqual(index, -1);
    const entry = watches[index];
    if (action === "remove") {
      watches.splice(index, 1);
      removed.set(id, entry);
    } else if (action === "wake") {
      entry.polling = { state: "active" };
      entry.health = "healthy";
      entry.nextCheck = { state: "scheduled" };
    }
    else if (action === "pause") entry.state = "paused";
    else if (action === "resume") entry.state = "active";
    else assert.fail(`Unexpected action: ${action}`);
    return {};
  },
});

let browser;
try {
  const url = await server.start();
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 440, height: 750 }, colorScheme: "light" });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(openChamber ? await openChamberHost(page, url) : url);
  const view = openChamber ? page.frameLocator("iframe") : page;
  for (const group of [/^Monitoring blocked/, /^Watching/, /^Done/]) await view.getByRole("heading", { name: group }).waitFor();
  await view.getByText("Delivery gap", { exact: true }).waitFor();
  assert.equal(await view.getByRole("link", { name: /branch updated/ }).getAttribute("href"), compare);
  if (openChamber) {
    await view.getByRole("link", { name: /branch updated/ }).click();
    await page.waitForFunction((expected) => window.lastOpened === expected, compare);
  }
  await view.getByText("<b>Literal fixture text</b>", { exact: false }).waitFor();
  assert.equal(await view.locator('a[href^="javascript:"]').count(), 0);
  const threadRow = view.locator("details.row").filter({ hasText: "chat.example/thread/42" });
  assert.equal(await threadRow.getAttribute("open"), null, "thread context is visible without expanding");
  const context = threadRow.locator(".thread-context");
  await context.waitFor();
  await threadRow.locator("summary").getByText("#sample-channel", { exact: true }).waitFor();
  const dmRow = view.locator("details.row").filter({ hasText: "chat.example/thread/43" });
  assert.equal(await dmRow.getAttribute("open"), null);
  await dmRow.locator("summary").getByText("DM with Sample Reader", { exact: true }).waitFor();
  assert.equal(await context.getByRole("link").getAttribute("href"), "https://chat.example/thread/42");
  assert.match(await context.textContent(), /@Reader.*<b>Opening question<\/b>/);
  assert.equal(await context.locator("b").count(), 0, "source markup remains literal text");
  assert.equal(await threadRow.getByRole("link", { name: /Newest answer/ }).getAttribute("href"), "https://chat.example/thread/42/reply/7");
  const completedRow = view.locator("details.row").filter({ hasText: "issues/43" });
  await completedRow.getByText("Done", { exact: true }).waitFor();
  const completedIcon = completedRow.locator('[title="github issue · Done"] svg');
  assert.equal(await completedIcon.locator("path").getAttribute("d"), "M5 8l2 2 4-4");
  assert.equal(await completedIcon.evaluate((svg) => getComputedStyle(svg).stroke), "rgb(26, 127, 55)");
  const mergedRow = view.locator("details.row").filter({ hasText: "pull/17" });
  await mergedRow.getByText("Merged", { exact: true }).waitFor();
  assert.equal(await mergedRow.getByRole("link", { name: "Passed", exact: true }).getAttribute("href"), `${repo}/actions/runs/42`);
  const runningRow = view.locator("details.row").filter({ hasText: "pull/18" });
  await runningRow.getByText("Merged", { exact: true }).waitFor();
  await runningRow.getByText("Post-merge CI: Running", { exact: true }).waitFor();

  const branchRow = view.locator("details.row").filter({ hasText: "release/Next" });
  for (const [width, scheme] of [[240, "light"], [240, "dark"], [320, "light"], [440, "light"], [900, "light"]]) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width, height: 750 });
    branch.polling.state = "sleeping";
    branch.nextCheck = { state: "checking" };
    await page.reload();
    const spinner = branchRow.getByRole("status", { name: "Checking for updates" });
    await spinner.waitFor();
    assert.equal(await branchRow.locator(".actions .checking").count(), 1);
    assert.equal(await spinner.locator("svg").evaluate((svg) => getComputedStyle(svg).animationName), "spin");
    assert.equal(await spinner.locator("button").count(), 0, "checking is status, not an action");
    assert.doesNotMatch(await branchRow.textContent(), /Checking/);
    const control = branchRow.getByRole("button", { name: "Wake for faster checks" });
    await control.waitFor();
    const hit = await control.evaluate((button) => {
      const rect = button.getBoundingClientRect();
      const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return { clickable: button.contains(target), target: target?.outerHTML, height: button.closest("summary").getBoundingClientRect().height };
    });
    assert.ok(hit.clickable, `${width}px wake hit target: ${JSON.stringify(hit)}`);
    if (width === 240) assert.ok(hit.height > 60, "the narrow row wraps");
    const count = calls.length;
    await control.click();
    await control.waitFor({ state: "detached" });
    await spinner.waitFor({ state: "detached" });
    assert.deepEqual(calls.slice(count), [["wake", "branch"]]);
    assert.equal(await branchRow.getAttribute("open"), null, "wake must not expand the row");
  }
  calls.length = 0;
  branch.polling.state = "sleeping";
  await page.reload();
  const blockedRow = view.locator("details.row").filter({ hasText: "issues/42" });
  const retry = blockedRow.getByRole("button", { name: "Retry with current credentials" });
  await page.setViewportSize({ width: 240, height: 750 });
  await retry.click();
  await retry.waitFor({ state: "detached" });
  await view.getByRole("heading", { name: /^Monitoring blocked/ }).waitFor({ state: "detached" });
  assert.equal(await blockedRow.getAttribute("open"), "", "retry preserves row expansion");
  const undo = view.getByRole("status").getByRole("button", { name: "Undo", exact: true });
  const wake = branchRow.getByRole("button", { name: "Wake for faster checks" });
  await wake.click();
  await wake.waitFor({ state: "detached" });
  await branchRow.getByRole("button", { name: "Pause watching" }).click();
  await branchRow.getByRole("button", { name: "Resume watching" }).click();
  await branchRow.getByRole("button", { name: "Pause watching" }).waitFor();
  await branchRow.getByRole("button", { name: "Remove this watch" }).click();
  await branchRow.waitFor({ state: "detached" });
  await undo.click();
  await branchRow.waitFor();
  await view.getByRole("button", { name: "Remove all" }).click();
  await view.getByRole("heading", { name: /^Done/ }).waitFor({ state: "detached" });
  await undo.click();
  await view.getByRole("heading", { name: /^Done/ }).waitFor();
  const readsBefore = stateReads;
  const refreshAction = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/action" &&
    response.request().method() === "POST" && response.request().postDataJSON()?.action === "refresh" && response.ok());
  const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/state" &&
    calls.at(-1)?.[0] === "refresh" && response.ok());
  await view.getByRole("button", { name: "Read all watches now" }).click();
  await Promise.all([refreshAction, refreshed]);
  assert.ok(stateReads > readsBefore);
  assert.deepEqual(calls, [
    ["wake", "issue"],
    ["wake", "branch"], ["pause", "branch"], ["resume", "branch"], ["remove", "branch"], ["restore", "branch"],
    ["remove", "completed-issue"], ["remove", "pr"], ["restore", "completed-issue"], ["restore", "pr"], ["refresh", ""],
  ]);
  const rowBeforePoll = await branchRow.elementHandle();
  await page.waitForResponse((response) => new URL(response.url()).pathname === "/api/state" && response.ok());
  assert.ok(await rowBeforePoll.evaluate((row) => row.isConnected), "an unchanged poll keeps the row and its controls mounted");
  assert.deepEqual(errors, []);

  const screenshotDir = process.env.WATCHES_SCREENSHOT_DIR;
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
  for (const [width, scheme, background] of [[440, "light", "rgb(255, 255, 255)"], [320, "dark", "rgb(13, 17, 23)"]]) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width, height: 750 });
    if (openChamber) await view.locator(`html[style*="color-scheme: ${scheme}"]`).waitFor();
    const layout = await view.locator("html").evaluate(() => ({
      width: document.documentElement.scrollWidth,
      background: getComputedStyle(document.body).backgroundColor,
    }));
    assert.equal(layout.background, background);
    assert.equal(layout.width, width, `${width}px panel must not scroll horizontally`);
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, `${openChamber ? "openchamber-" : ""}${scheme}-${width}px.png`), animations: "disabled" });
    assert.equal(await threadRow.getAttribute("open"), null);
    await threadRow.locator("summary").getByText("#sample-channel", { exact: true }).waitFor();
    assert.equal(await dmRow.getAttribute("open"), null);
    await dmRow.locator("summary").getByText("DM with Sample Reader", { exact: true }).waitFor();
    const contextHeight = await context.evaluate((node) => node.getBoundingClientRect().height);
    assert.ok(contextHeight <= 36, "the opening message stays within two lines");
  }
  if (openChamber) {
    await page.evaluate(() => window.switchSession("ses_other"));
    await view.getByText("No watches.", { exact: true }).waitFor();
    assert.equal(await branchRow.count(), 0);
  }
  console.log(`${openChamber ? "OpenChamber" : "Copilot"} Watches panel browser test passed.`);
} finally {
  await browser?.close();
  server.stop();
}
