// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sessionContext } from "../src/adapters/copilot/guide.js";
import { TOOLS } from "../src/adapters/copilot/tools.js";
import { PacketTracker } from "../src/adapters/copilot/tracker.js";
import { expandVariables, extractWrites, pushCommands, unwrapGh, pushWrites, remoteRepo, type WatchedSource } from "../src/adapters/copilot/writes.js";
import { ulid } from "../src/core/ids.js";

const watched: WatchedSource[] = [{ key: "github.com/octo/app#7", url: "https://github.com/octo/app/pull/7", headRef: "fix-cache", headRepo: "octo/app" }];

describe("extractWrites", () => {
  it("recognizes a comment created with gh pr comment", () => {
    const writes = extractWrites("bash", { command: "gh pr comment 7 --body done" }, "https://github.com/octo/app/pull/7#issuecomment-123\n", watched);
    assert.deepEqual(writes, [{ source: "https://github.com/octo/app/pull/7", item: "comment:123", change: "create" }]);
  });

  it("recognizes gh called through a wrapper that ends its own options with --", () => {
    assert.equal(unwrapGh("python3 helper.py gh --repo-dir . -- api repos/o/r/pulls/7/comments/1/replies -f body=x"), "python3 helper.py gh api repos/o/r/pulls/7/comments/1/replies -f body=x");
    assert.equal(unwrapGh("gh pr view 7"), "gh pr view 7", "plain gh is unchanged");
    assert.equal(unwrapGh(`helper gh --repo-dir "/tmp/my worktree" -- pr comment 7`), "helper gh pr comment 7", "a quoted value with spaces");
    assert.equal(unwrapGh(`helper gh --repo-dir='/tmp/my worktree' -- api x`), "helper gh api x", "single quotes with =");
    const reply = extractWrites(
      "bash",
      { command: "python3 helper.py gh --repo github.com/octo/app -- api repos/octo/app/pulls/7/comments/1/replies -f body=done --jq .html_url" },
      "https://github.com/octo/app/pull/7#discussion_r55\n",
      watched,
    );
    assert.deepEqual(reply, [{ source: "https://github.com/octo/app/pull/7", item: "review-comment:55", change: "create" }]);
    const full = extractWrites(
      "bash",
      { command: "gh api repos/octo/app/pulls/7/comments/1/replies -f body=done" },
      '{"id":56,"pull_request_review_id":901,"html_url":"https://github.com/octo/app/pull/7#discussion_r56"}',
      watched,
    );
    assert.deepEqual(full.map((w) => w.item).sort(), ["review-comment:56", "review:901"], "the reply's review too");
    const comment = extractWrites("bash", { command: "python3 helper.py gh --repo-dir . -- pr comment 7 --body x" }, "https://github.com/octo/app/pull/7#issuecomment-9", watched);
    assert.equal(comment[0]?.item, "comment:9");
  });

  it("recognizes a review", () => {
    const review = extractWrites("bash", { command: "gh pr review 7 --approve" }, "https://github.com/octo/app/pull/7#pullrequestreview-9", watched);
    assert.equal(review[0]?.item, "review:9");
  });
});

describe("shell variables", () => {
  it("expands plain assignments made earlier in the command", () => {
    assert.equal(expandVariables(`G="helper gh --repo x --"; $G pr merge 7`), `G="helper gh --repo x --"; helper gh --repo x -- pr merge 7`);
    assert.equal(expandVariables(`export R=octo/app && gh pr merge 7 --repo \${R}`), `export R=octo/app && gh pr merge 7 --repo octo/app`);
    assert.equal(expandVariables(`gh pr merge 7 --repo $UNSET`), `gh pr merge 7 --repo $UNSET`, "unknown variables stay");
    assert.equal(expandVariables("ACTION=comment\ngh pr $ACTION 7 --body x"), "ACTION=comment\ngh pr comment 7 --body x", "a multiline script");
    assert.equal(expandVariables(`H=$(pwd); git -C $H push`), `H=$(pwd); git -C $H push`, "command substitutions are not evaluated");
  });

  it("recognizes a merge run through a variable", () => {
    const writes = extractWrites("bash", { command: `G="python3 helper.py gh --repo github.com/octo/app --"; $G pr merge 7 --repo octo/app --squash` }, "", watched);
    assert.deepEqual(writes, [{ source: "https://github.com/octo/app/pull/7", item: "pr", change: "state" }]);
  });
});

describe("pushes", () => {
  it("finds the directory, remote and refspec of each push", () => {
    assert.deepEqual(pushCommands("cd /tmp/wt && git add -A && git commit -q -m x && git push -q git@github.com:octo/app.git HEAD:refs/heads/fix-cache 2>&1 | grep -v remote"), [
      { dir: "/tmp/wt", remote: "git@github.com:octo/app.git", src: "HEAD", dst: "fix-cache" },
    ]);
    assert.deepEqual(pushCommands("git -C /r push -u origin +topic"), [{ dir: "/r", remote: "origin", src: "topic", dst: "topic" }]);
    assert.deepEqual(pushCommands(`git -C "/tmp/wt" push origin topic`), [{ dir: "/tmp/wt", remote: "origin", src: "topic", dst: "topic" }], "quoted -C");
    assert.deepEqual(pushCommands(`cd '/tmp/wt' && git push origin topic`), [{ dir: "/tmp/wt", remote: "origin", src: "topic", dst: "topic" }], "quoted cd");
    assert.deepEqual(pushCommands("cd rel && git push origin a"), [{ remote: "origin", src: "a", dst: "a" }], "a relative cd is not trusted");
    assert.deepEqual(pushCommands("git push -u origin HEAD"), [{ remote: "origin", src: "HEAD" }], "the current branch");
    assert.deepEqual(pushCommands("git push"), [{ src: "HEAD" }], "the current branch to its push remote");
    for (const skipped of ["git push -n", "git push -n origin a", "git push --delete origin a", "git push origin --tags"]) {
      assert.deepEqual(pushCommands(skipped), [], skipped);
    }
  });

  it("parses remote URLs", () => {
    assert.equal(remoteRepo("git@github.com:Octo/App.git"), "github.com/octo/app");
    assert.equal(remoteRepo("https://github.com/octo/app"), "github.com/octo/app");
    assert.equal(remoteRepo("ssh://git@ghe.example.com:2222/octo/app.git"), "ghe.example.com/octo/app");
    assert.equal(remoteRepo("origin"), undefined);
  });

  it("matches only the head repository and branch of a watched pull request", () => {
    const sha = "5d6e7f8a9b";
    assert.deepEqual(pushWrites("github.com/octo/app", "fix-cache", sha, watched), [{ source: "https://github.com/octo/app/pull/7", item: "head", change: "push", version: sha }]);
    assert.deepEqual(pushWrites("github.com/fork/app", "fix-cache", sha, watched), [], "same branch name in another repository");
    assert.deepEqual(pushWrites("github.com/octo/app", "other", sha, watched), [], "another branch");
    assert.deepEqual(pushWrites("github.com/octo/app", "fix-cache", "not-a-sha", watched), [], "no commit");
    assert.deepEqual(pushWrites("github.com/octo/app", "fix-cache", sha, [{ ...watched[0]!, headRepo: undefined }]), [], "head repository not read yet");
  });
});

describe("extractWrites state changes", () => {

  it("recognizes merges and other state changes of a watched pull request", () => {
    const state = [{ source: "https://github.com/octo/app/pull/7", item: "pr", change: "state" }];
    assert.deepEqual(extractWrites("bash", { command: "gh pr merge 7 --repo octo/app --squash --match-head-commit abc" }, "", watched), state);
    assert.deepEqual(extractWrites("bash", { command: "gh pr merge https://github.com/octo/app/pull/7 --squash" }, "", watched), state);
    assert.deepEqual(extractWrites("bash", { command: "python3 helper.py gh -- pr close 7 2>&1 | tail -2" }, "", watched), state, "a number only one watch has");
    assert.deepEqual(extractWrites("bash", { command: "gh pr merge --squash" }, "✓ Squashed and merged pull request octo/app#7", watched), state, "named in the output");
    assert.deepEqual(extractWrites("bash", { command: "gh pr merge 8 --repo octo/app" }, "", watched), [], "another pull request");
    assert.deepEqual(extractWrites("bash", { command: "gh pr view 7 --repo octo/app" }, "", watched), [], "read-only");
  });

  it("ignores read-only commands and unwatched pull requests", () => {
    assert.deepEqual(extractWrites("bash", { command: "gh pr view 7 --comments" }, "https://github.com/octo/app/pull/7#issuecomment-123", watched), []);
    assert.deepEqual(extractWrites("bash", { command: "gh pr comment 8 -b x" }, "https://github.com/octo/app/pull/8#issuecomment-5", watched), []);
    assert.deepEqual(extractWrites("view", { path: "x" }, "https://github.com/octo/app/pull/7#issuecomment-1", watched), []);
  });

  it("records edits with their resulting version", () => {
    const body = '{"id":123,"html_url":"https://github.com/octo/app/pull/7#issuecomment-123","updated_at":"2027-01-04T10:00:00Z"}';
    const writes = extractWrites("bash", { command: "gh api -X PATCH repos/octo/app/issues/comments/123 -f body=x" }, body, watched);
    assert.ok(writes.some((w) => w.change === "update" && w.version === "2027-01-04T10:00:00Z"));
  });

  it("recognizes GitHub MCP tools that create comments", () => {
    const writes = extractWrites("github-mcp-server-add_issue_comment", {}, '{"html_url":"https://github.com/octo/app/pull/7#issuecomment-77"}', watched);
    assert.equal(writes[0]?.item, "comment:77");
  });
});

describe("PacketTracker", () => {
  it("reports consumption and completion of a sent packet", () => {
    const tracker = new PacketTracker();
    const reports: string[] = [];
    tracker.report = (packet, status) => reports.push(`${packet}:${status}`);
    const packet = ulid();
    tracker.recordSend(packet, "m1", false);
    tracker.observe({ type: "user.message", data: { clientTurnId: packet } });
    tracker.observe({ type: "abort", agentId: "sub-1", data: {} });
    assert.deepEqual(reports, [`${packet}:consumed`], "a sub-agent abort is not a stop");
    tracker.observe({ type: "session.idle", data: {} });
    assert.deepEqual(reports, [`${packet}:consumed`, `${packet}:completed`]);
  });

  it("waits for Autopilot continuations before completing", () => {
    const tracker = new PacketTracker();
    const reports: string[] = [];
    tracker.report = (packet, status) => reports.push(`${packet}:${status}`);
    const packet = ulid();
    tracker.recordSend(packet, "m1", false);
    tracker.observe({ type: "user.message", data: { clientTurnId: packet, source: "automation-session-source-watcher" } });
    tracker.observe({ type: "assistant.idle", data: {} });
    tracker.observe({ type: "user.message", data: { clientTurnId: packet, source: "autopilot" } });
    assert.deepEqual(reports, [`${packet}:consumed`], "a continuation is neither a new consumption nor the end");
    tracker.observe({ type: "session.idle", data: {} });
    assert.deepEqual(reports, [`${packet}:consumed`, `${packet}:completed`]);
  });

  it("reconciles from history", () => {
    const tracker = new PacketTracker();
    const sent = ulid();
    const failed = ulid();
    const earlier = ulid();
    tracker.recordSend(sent, "m1", false);
    tracker.recordSend(failed, undefined, true);
    assert.deepEqual(tracker.reconcile(sent, []), { status: "admitted", receipt: "m1" });
    assert.equal(tracker.reconcile(failed, []).status, "unknown");
    assert.equal(tracker.reconcile(earlier, [{ type: "user.message", data: { clientTurnId: earlier } }]).status, "completed");
    assert.equal(tracker.reconcile(sent, [{ type: "user.message", data: { clientTurnId: sent } }]).status, "consumed");
  });

  it("reports non-admission only when the session was resumed after the send", () => {
    const tracker = new PacketTracker();
    const lost = ulid();
    const sentAt = Date.parse("2027-01-04T10:00:00Z");
    const resumed = [{ type: "session.resume", timestamp: "2027-01-04T10:05:00Z" }];
    assert.equal(tracker.reconcile(lost, resumed, sentAt).status, "not-admitted");
    assert.equal(tracker.reconcile(lost, [{ type: "session.resume", timestamp: "2027-01-04T09:00:00Z" }], sentAt).status, "unknown", "resumed before the send");
    assert.equal(tracker.reconcile(lost, resumed).status, "unknown", "no send time");
    assert.equal(tracker.reconcile(lost, [...resumed, { type: "user.message", data: { clientTurnId: lost } }], sentAt).status, "completed", "consumed wins");
  });
});

describe("sessionContext", () => {
  it("lists the session's active watches after the guide", () => {
    const text = sessionContext([
      {
        id: "x",
        label: "w-abc123",
        source: { type: "github.pull_request", key: "github.com/octo/app#7", url: "https://github.com/octo/app/pull/7" },
        changes: ["reviews"],
        icon: [],
        origin: "agent",
        reason: "waiting for review",
        state: "active",
        health: "fresh",
        revision: 1,
        expiresAt: null,
        until: ["merged"],
        checkedAt: null,
        coverage: "complete",
        pending: 0,
      },
    ]);
    assert.match(text, /watch_add/);
    assert.match(text, /w-abc123 github.com\/octo\/app#7 \(reviews\) active: waiting for review/);
  });
});

describe("watch_pending result", () => {
  it("lists changes that need an answer and only counts passive ones", () => {
    const tool = TOOLS.find((spec) => spec.name === "watch_pending")!;
    const event = (id: string, urgency: string, what: string) =>
      ({ id, watch: "w-abc123", state: "pending", urgency, kind: "created", category: "checks", summary: { what }, packet: null, deferUntil: null });
    const text = tool.format({ events: [event("e1", "batched", "comment"), event("e2", "passive", "check Linux"), event("e3", "passive", "check macOS")], packets: [] });
    assert.match(text, /\[e1\] w-abc123 pending: comment/);
    assert.doesNotMatch(text, /check Linux/);
    assert.match(text, /2 informational changes/);
  });
});
