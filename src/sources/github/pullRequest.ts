// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { POST_MERGE_CI_ITEM, POST_MERGE_CI_LABELS, type PostMergeCIState, type Urgency } from "../../core/model.js";
import { unavailablePullRequestEvidence, type EvidenceField, type PullRequestEvidence } from "../../core/evidence.js";
import type { AccountRef, HintGroup, HintResult, IconPart, KnownItem, ObservedItem, ReadInput, ReadResult, ReadUnit, SourceAdapter, SourceStatus, StatusItem, UnitResult } from "../../core/source.js";
import { GitHubApi, GitHubError, githubBudgetKey } from "./api.js";
import { mergeCIDiscoveryMs, readMergeCISignal } from "./branchBuilds.js";

export interface PullRequestLocator {
  host: string;
  owner: string;
  repo: string;
  number: number;
}

const MAX_PAGES = 10;
const OVERLAP_MS = 60_000;
const FULL_COMMENTS_EVERY_MS = 3_600_000;
const TEXT_LIMIT = 2000;
const FAILING = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "error"]);

const UNITS: readonly ReadUnit[] = [
  { name: "state", category: "state", model: "snapshot" },
  { name: "reviews", category: "reviews", model: "snapshot" },
  { name: "comments.issue", category: "comments", model: "delta" },
  { name: "comments.review", category: "comments", model: "delta" },
  { name: "checks", category: "checks", model: "snapshot" },
  { name: "statuses", category: "checks", model: "snapshot" },
  { name: POST_MERGE_CI_ITEM, category: "checks", model: "snapshot" },
];

const REVIEW_STATES: Record<string, string> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes requested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
  PENDING: "pending",
};

type Json = Record<string, unknown>;

const REVIEW_DECISION = `query PullRequestDecision($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $number) { headRefOid reviewDecision } }
}`;

function complete<T>(value: T): EvidenceField<T> {
  return { coverage: "complete", value };
}

function unavailable(reason: string): EvidenceField<never> {
  return { coverage: "unavailable", reason };
}

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function time(value: unknown): number | undefined {
  const ms = Date.parse(str(value));
  return Number.isFinite(ms) ? ms : undefined;
}

function login(value: unknown): string {
  return str((value as Json | null)?.["login"]);
}

/**
 * A body for change detection: the text itself, plus a hash of the complete text when it is
 * longer than what is stored, so an edit past the stored prefix is still a change.
 */
/**
 * The stored text and a hash of the full text. Every body carries the hash, so an edit past the
 * stored text always changes a shared field (items stored without it gain it silently once).
 */
function body(value: unknown): { body: string; bodyHash: string } {
  const full = str(value);
  return { body: full.slice(0, TEXT_LIMIT), bodyHash: createHash("sha256").update(full).digest("hex") };
}

function text(value: unknown): string {
  return str(value).slice(0, TEXT_LIMIT);
}

export function parsePullRequestUrl(input: string): PullRequestLocator {
  let url: URL;
  try {
    url = new URL(input.includes("://") ? input : `https://${input}`);
  } catch {
    throw new Error(`Not a pull request URL: ${input}`);
  }
  const match = /^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/.exec(url.pathname);
  if (url.protocol !== "https:" || !match) throw new Error(`Not a pull request URL: ${input}`);
  return { host: url.host.toLowerCase(), owner: match[1]!, repo: match[2]!, number: Number(match[3]) };
}

const circle = (cx: number, cy: number): IconPart => ({ shape: "circle", attrs: { cx, cy, r: 1.6 } });
/** 16x16 icons for pull-request states. */
const PR_ICONS = {
  open: [circle(4, 3.5), circle(4, 12.5), circle(12, 12.5), { shape: "path", attrs: { d: "M4 5.1v5.8M12 10.9V6.5a2 2 0 0 0-2-2H7.5M9 3l-1.5 1.5L9 6" } }],
  merged: [circle(4, 3.5), circle(4, 12.5), circle(12, 8), { shape: "path", attrs: { d: "M4 5.1v5.8M4 5.1c0 2.5 2.5 2.9 6.4 2.9" } }],
  closed: [circle(4, 3.5), circle(4, 12.5), circle(12, 12.5), { shape: "path", attrs: { d: "M4 5.1v5.8M10.2 3l3.6 3.6M13.8 3l-3.6 3.6" } }],
} satisfies Record<string, IconPart[]>;

/** Seconds between notification feed reads, unless GitHub asks for longer. */
const NOTIFICATION_POLL_S = 60;
/** Notifications older than this are never hints; regular polling has covered them. */
const NOTIFICATION_WINDOW_MS = 60 * 60_000;
/** Pages of 100 notifications read per account; busy accounts beyond that rely on polling. */
const NOTIFICATION_PAGES = 5;

export class GitHubPullRequestSource implements SourceAdapter<PullRequestLocator> {
  readonly type = "github.pull_request";
  readonly categories = ["state", "commits", "reviews", "comments", "checks"] as const;
  readonly units = UNITS;
  readonly defaults = { cadenceS: 120, minCadenceS: 30, until: ["merged", "closed"] } as const;
  readonly evidenceKind = { kind: "change", kindVersion: 1 };
  readonly hosts = ["https://github.com"];

  /** Accounts whose notification feed is unavailable (for example a token without access), until a time. */
  private readonly hintsOff = new Map<string, number>();

  constructor(private readonly api: GitHubApi = new GitHubApi()) {}

  /**
   * Reads each account's notification feed (read-only; nothing is marked as read) and returns the
   * watched pull requests with a notification newer than their last read. Covers pull requests
   * the account participates in or watches; others are found by regular polling.
   */
  async hints(groups: readonly HintGroup<PullRequestLocator>[], signal: AbortSignal, now: number): Promise<HintResult> {
    const byAccount = new Map<string, HintGroup<PullRequestLocator>[]>();
    for (const group of groups) {
      const id = `${group.locator.host}|${group.account}`;
      byAccount.set(id, [...(byAccount.get(id) ?? []), group]);
    }
    const due: string[] = [];
    let wait = NOTIFICATION_POLL_S;
    for (const [id, members] of byAccount) {
      if ((this.hintsOff.get(id) ?? 0) > now) continue;
      const first = members[0]!.locator;
      const oldest = Math.min(...members.map((member) => member.lastReadAt || now - NOTIFICATION_WINDOW_MS));
      const since = new Date(Math.max(oldest - 60_000, now - NOTIFICATION_WINDOW_MS)).toISOString();
      try {
        const threads: Json[] = [];
        let next: string | undefined = `/notifications?all=true&per_page=100&since=${encodeURIComponent(since)}`;
        for (let page = 0; next && page < NOTIFICATION_PAGES; page++) {
          const response: Awaited<ReturnType<GitHubApi["get"]>> = await this.api.get<Json[]>(first.host, next, { signal, scope: `${first.owner}/${first.repo}` });
          if (response.pollInterval) wait = Math.max(wait, response.pollInterval);
          threads.push(...((response.body as Json[] | undefined) ?? []));
          next = response.next;
        }
        const updated = new Map<string, number>();
        for (const thread of threads) {
          const subject = thread["subject"] as Json | undefined;
          if (str(subject?.["type"]) !== "PullRequest") continue;
          const match = /\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(str(subject?.["url"]));
          if (!match) continue;
          const key = `${first.host}/${match[1]}/${match[2]}#${match[3]}`.toLowerCase();
          updated.set(key, Math.max(updated.get(key) ?? 0, Date.parse(str(thread["updated_at"])) || 0));
        }
        for (const member of members) {
          const at = updated.get(member.key.toLowerCase());
          if (at !== undefined && at > member.lastReadAt) due.push(member.key);
        }
      } catch (error) {
        if (error instanceof GitHubError && (error.kind === "auth" || error.kind === "denied" || error.kind === "not-found")) this.hintsOff.set(id, now + 3_600_000);
        else if (error instanceof GitHubError && error.kind === "rate-limit") this.hintsOff.set(id, now + (error.retryAfterS ?? 600) * 1000);
        else throw error;
      }
    }
    return { due, nextAt: now + wait * 1000 };
  }

  canonicalize(input: unknown): { key: string; locator: PullRequestLocator; url: string } {
    const raw = typeof input === "string" ? input : str((input as Json | null)?.["url"]);
    const locator = parsePullRequestUrl(raw);
    return {
      key: `${locator.host}/${locator.owner}/${locator.repo}#${locator.number}`.toLowerCase(),
      locator,
      url: `https://${locator.host}/${locator.owner}/${locator.repo}/pull/${locator.number}`,
    };
  }

  async resolveAccount(locator: PullRequestLocator): Promise<string | AccountRef> {
    const identity = await this.api.credentialAccount(locator.host, `${locator.owner}/${locator.repo}`);
    return { ...identity, budgetKey: githubBudgetKey(locator.host, identity.account) };
  }

  readonly icon = PR_ICONS.open;

  status(items: ReadonlyMap<string, StatusItem>): SourceStatus | undefined {
    const pr = items.get("pr")?.projection;
    const state = typeof pr?.["state"] === "string" ? pr["state"] : undefined;
    if (!pr || !state) return undefined;
    const merged = (summary: string): SourceStatus => ({ state: "merged", label: "Merged", summary, turn: "none", tone: "done", icon: PR_ICONS.merged });
    if (state === "merged") return merged(items.get("pr")?.summary["actor"] ? `merged by @${items.get("pr")!.summary["actor"]}` : "merged");
    if (state === "closed") return { state: "closed", label: "Closed", summary: "closed without merging", turn: "none", tone: "closed", icon: PR_ICONS.closed };

    // Latest decisive review per reviewer.
    const reviews = new Map<string, string>();
    for (const [key, item] of items) {
      if (!key.startsWith("review:")) continue;
      const decision = String(item.projection["state"] ?? "");
      const actor = String(item.summary["actor"] ?? "");
      if (actor && (decision === "APPROVED" || decision === "CHANGES_REQUESTED" || decision === "DISMISSED")) reviews.set(actor, decision);
    }
    const approvals = [...reviews.values()].filter((d) => d === "APPROVED").length;
    const requesters = [...reviews].filter(([, d]) => d === "CHANGES_REQUESTED").map(([actor]) => `@${actor}`);

    // Checks and commit statuses of the current head commit only.
    const sha = String(items.get("head")?.projection["sha"] ?? "");
    let total = 0;
    let done = 0;
    const failing: string[] = [];
    for (const [key, item] of items) {
      if (!sha || !(key.startsWith(`check:${sha}:`) || key.startsWith(`status:${sha}:`))) continue;
      total++;
      const name = String(item.summary["what"] ?? "").replace(/^(check|status) /, "");
      if (key.startsWith("check:")) {
        if (item.projection["status"] === "completed") done++;
        if (FAILING.has(String(item.projection["conclusion"] ?? ""))) failing.push(name);
      } else {
        const s = String(item.projection["state"] ?? "");
        if (s !== "pending") done++;
        if (s === "failure" || s === "error") failing.push(name);
      }
    }
    const checks = !total
      ? ""
      : failing.length
        ? `${failing.length} check${failing.length > 1 ? "s" : ""} failing (${failing.slice(0, 3).join(", ")})`
        : done < total
          ? `checks ${done}/${total} done`
          : `${total}/${total} checks passed`;
    const parts = (...values: string[]) => values.filter(Boolean).join(" · ");
    const reviewText = requesters.length
      ? `${requesters.slice(0, 3).join(", ")} requested changes`
      : approvals
        ? `${approvals} approval${approvals > 1 ? "s" : ""}`
        : "no reviews yet";
    const readiness = items.get("merge")?.projection["readiness"];
    const open = (status: string, label: string, turn: SourceStatus["turn"], tone: SourceStatus["tone"], summary: string): SourceStatus => ({
      state: status, label, summary, turn, tone, icon: PR_ICONS.open,
    });

    if (pr["draft"] === true) return open("draft", "Draft", "session", "draft", parts(checks, reviewText));
    if (readiness === "conflicts") return open("conflicts", "Merge conflicts", "session", "attention", parts("conflicts with the base branch", checks));
    if (failing.length) return open("checks-failing", "Checks failing", "session", "attention", parts(checks, reviewText));
    if (requesters.length) return open("changes-requested", "Changes requested", "session", "attention", parts(reviewText, checks));
    if (total && done < total) return open("checks-running", "Checks running", "others", "active", parts(checks, reviewText));
    if (readiness === "ready") return open("ready", "Ready to merge", "session", "active", parts(reviewText, checks));
    if (readiness === "behind") return open("behind", "Behind base", "session", "attention", parts("the base branch has newer commits", checks));
    if (readiness === "pending") return undefined; // GitHub has not computed mergeability yet
    return open("awaiting-review", "Awaiting review", "others", "active", parts(reviewText, checks));
  }

  /** The session's own commits and merges still matter to it, so they keep their urgency. */
  keepsOwnUrgency(observation: { category: string; summary: Record<string, string | number> }): boolean {
    return observation.category === "commits" ||
      (observation.category === "state" && observation.summary["what"] === "pull request" && observation.summary["detail"] === "merged");
  }

  urgency(category: string, summary: Record<string, string | number>, kind: string): Urgency {
    // Readiness only feeds the status, which reports the change.
    if (summary["what"] === "merge readiness") return "passive";
    if (kind === "transition" || kind === "removed" && category === "reviews") return "immediate";
    // Bots delete their own progress comments; a deleted comment needs no action.
    if (kind === "removed" && category === "comments") return "passive";
    switch (category) {
      case "commits":
        return "immediate";
      case "reviews":
        // A comment-only review without text, as GitHub creates for each thread reply,
        // carries nothing beyond its inline comments, which are reported themselves.
        if (summary["detail"] === "commented" && !summary["quote"]) return "passive";
        return "immediate";
      case "checks":
        if (summary["failing"] === 1) return "immediate";
        return "passive";
      case "state":
        return "batched";
      default:
        return "batched";
    }
  }

  async read(input: ReadInput<PullRequestLocator>): Promise<ReadResult> {
    const { locator } = input;
    const base = `/repos/${locator.owner}/${locator.repo}`;
    const units: Record<string, UnitResult> = {};
    const cache = { ...input.cache };
    const nextDueS: Record<string, number> = {};
    const wanted = (unit: string) => {
      const category = UNITS.find((u) => u.name === unit)?.category;
      return unit === "state" || (category !== undefined && input.categories.includes(category));
    };
    const due = (unit: string) => wanted(unit) && (input.final || input.dueUnits.includes(unit));
    const result: ReadResult = { units, cache, nextDueS };
    const signal = input.signal;
    let stop: GitHubError | undefined;

    // 1. Pull request state, every tick, conditional.
    let pr: Json | undefined;
    let updatedHint = false;
    let headChanged = false;
    let headSha = str(input.items.get("head")?.projection["sha"]);
    try {
      // Old validators can return 304 before an existing watch has collected the commit count.
      const knownPR = input.items.get("pr")?.projection;
      const refreshMerge = input.postMergeCI && knownPR?.["state"] === "merged" && !knownPR["mergeSha"];
      const response = await this.api.get<Json>(locator.host, `${base}/pulls/${locator.number}`, { etag: input.structured || refreshMerge ? undefined : cache["state.v2"], signal });
      if (response.status === 304) {
        units["state"] = { outcome: "unchanged" };
      } else {
        pr = response.body!;
        if (response.etag) cache["state.v2"] = response.etag;
        const updatedAt = str(pr["updated_at"]);
        updatedHint = cache["state.updatedAt"] !== updatedAt;
        cache["state.updatedAt"] = updatedAt;
        const previousHead = headSha;
        headSha = str((pr["head"] as Json)?.["sha"]);
        headChanged = !!previousHead && !!headSha && headSha !== previousHead;
        delete cache["head.activeUntil"];
        const items = this.stateItems(pr, input.items.get("merge"));
        // The pull request does not say who pushed. The repository's activity records the pusher of
        // each push (a commit's author can be set to anyone), so the daemon can rate the session's
        // own pushes lower. Without a matching activity the push is rated like anyone's.
        const headRef = str((pr["head"] as Json)?.["ref"]);
        const headRepo = str(((pr["head"] as Json)?.["repo"] as Json | null)?.["full_name"]);
        if (headSha && headSha !== previousHead && headRef && headRepo) {
          try {
            const activity = await this.api.get<Json[]>(
              locator.host,
              `/repos/${headRepo}/activity?ref=${encodeURIComponent(`refs/heads/${headRef}`)}&activity_type=push&per_page=10`,
              { signal },
            );
            const push = ((activity.body as Json[] | undefined) ?? []).find((entry) => str(entry["after"]) === headSha);
            const pusher = login(push?.["actor"]);
            const head = items.find((item) => item.key === "head");
            if (head && pusher) {
              head.actor = pusher;
              head.summary = { ...head.summary, actor: pusher };
            }
          } catch {
            // Without the pusher the push is rated like anyone's.
          }
        }
        units["state"] = { outcome: "full", items };
      }
      nextDueS["state"] = input.cadenceS;
    } catch (error) {
      if (input.structured) result.evidence = unavailablePullRequestEvidence(input.now);
      return this.fail(result, error, "state");
    }

    const prState = (pr ?? input.items.get("pr")?.projection) as Json | undefined;
    const merged = pr ? pr["merged"] === true : prState?.["state"] === "merged";
    const state = pr ? str(pr["state"]) : str(prState?.["state"]);
    result.terminal = merged ? "merged" : state === "closed" ? "closed" : undefined;
    // 2. Reviews and comments when hinted, due, or on the final sweep.
    // A status-confirmation read can happen 20 seconds into the 30-second window. Read units
    // nearly due with it so the collector's minimum cadence does not delay them to 50 seconds.
    const nearlyDue = (unit: string) => {
      const next = input.checkpoints.get(unit)?.nextDueAt;
      return next !== undefined && next <= input.now + 10_000;
    };
    const hinted = (unit: string) => wanted(unit) && (updatedHint || due(unit) || nearlyDue(unit) || headChanged);
    const run = async (unit: string, fn: () => Promise<UnitResult>, nextS: number) => {
      if (stop) return;
      try {
        units[unit] = await fn();
      } catch (error) {
        const gh = error instanceof GitHubError ? error : new GitHubError("server", String(error));
        units[unit] = { outcome: "failed", error: gh.message };
        // One refused endpoint, such as checks, fails only its unit; the other units stay readable
        // and the watch itself is not refused.
        if (gh.kind === "rate-limit" || gh.kind === "auth") stop = gh;
      }
      nextDueS[unit] = nextS;
    };

    if (input.dueUnits.includes(POST_MERGE_CI_ITEM)) {
      const read = merged && input.postMergeCI
        ? await this.postMergeCI(input, result, prState) : undefined;
      // Establish a baseline while open so the first CI observation after merge is a change.
      units[POST_MERGE_CI_ITEM] = read?.unit ?? { outcome: "unchanged" };
      nextDueS[POST_MERGE_CI_ITEM] = read?.pending ? Math.min(input.cadenceS, 120) : input.cadenceS;
      if (read) result.postMergeCIPending = read.pending;
      stop = read?.stop;
    }
    if (merged && input.postMergeCI === false) {
      // A policy can change while a read is in flight. Only finish opted-out watches
      // unless a prior read actually settled the CI result.
      const phase = input.items.get(POST_MERGE_CI_ITEM)?.projection["state"];
      result.postMergeCIPending = !phase || phase === "waiting" || phase === "running";
    }

    if (hinted("reviews")) {
      await run("reviews", () => this.reviews(input, base, cache), input.cadenceS);
    }
    if (hinted("comments.issue")) {
      await run("comments.issue", () => this.comments(input, `${base}/issues/${locator.number}/comments`, "comment", "comments.issue"), input.cadenceS);
    }
    if (hinted("comments.review")) {
      await run(
        "comments.review",
        () => this.comments(input, `${base}/pulls/${locator.number}/comments`, "review-comment", "comments.review", "&sort=updated&direction=asc"),
        input.cadenceS,
      );
    }

    // 3. Checks and statuses for the current head.
    if (headSha && (due("checks") || due("statuses") || nearlyDue("checks") || nearlyDue("statuses") || headChanged)) {
      if (wanted("checks")) {
        await run("checks", async () => {
          const items = await this.checks(input, base, headSha, cache);
          if (items === "unchanged") return { outcome: "unchanged" };
          return { outcome: "full", items, scope: `check:${headSha}:` };
        }, input.cadenceS);
        await run("statuses", async () => {
          const items = await this.statuses(input, base, headSha, cache);
          if (items === "unchanged") return { outcome: "unchanged" };
          return { outcome: "full", items, scope: `status:${headSha}:` };
        }, input.cadenceS);
      }
    }

    if (input.structured) {
      if (pr) {
        const { snapshot, rateLimitError } = await this.evidence(pr, input, stop);
        result.evidence = snapshot;
        stop ??= rateLimitError;
      } else {
        result.evidence = unavailablePullRequestEvidence(input.now);
      }
    }
    if (this.api.rateLimit) result.rateLimit = this.api.rateLimit;
    if (stop) result.error = { kind: stop.kind, message: stop.message, ...(stop.retryAfterS ? { retryAfterS: stop.retryAfterS } : {}) };
    return result;
  }

  private async postMergeCI(input: ReadInput<PullRequestLocator>, result: ReadResult, pr: Json | undefined): Promise<{
    unit: UnitResult; pending: boolean; stop?: GitHubError;
  } | undefined> {
    const previous = input.items.get(POST_MERGE_CI_ITEM)?.projection;
    const lastState = previous?.["state"] as PostMergeCIState | undefined;
    if (lastState && lastState !== "waiting" && lastState !== "running") return undefined;
    const rawSha = str(previous?.["sha"]) || str(pr?.["merge_commit_sha"] ?? pr?.["mergeSha"]).toLowerCase();
    const sha = /^[0-9a-f]{40}$/.test(rawSha) ? rawSha : "";
    const branch = str(previous?.["branch"]) || str((pr?.["base"] as Json | undefined)?.["ref"] ?? pr?.["baseRef"]);
    const since = Number(previous?.["since"] ?? input.now);
    let state: PostMergeCIState = lastState ?? "waiting";
    let target = str(previous?.["target"]);
    let actions = previous?.["actions"] === true;
    let runIds = Array.isArray(previous?.["runIds"]) ? previous["runIds"] as number[] : [];
    let partial = !sha || !branch;
    let stop: GitHubError | undefined;
    const { host, owner, repo, number } = input.locator;
    const scope = `${owner}/${repo}`;
    if (!partial) {
      try {
        const provider = state === "running" ? (actions ? "actions" : "status") : undefined;
        const read = await readMergeCISignal(this.api, { host, scope, branch }, sha,
          input.signal, result, provider, provider === "status" ? target : undefined, runIds);
        partial = read.partial;
        if (!partial && read.signal) {
          const signal = read.signal;
          state = signal.state === "pending" ? "running" : signal.state === "success" ? "passed" :
            signal.state === "skipped" ? "skipped" : "failed";
          target = signal.target;
          actions = signal.actions === true;
          runIds = signal.runIds ?? [];
        }
      } catch (error) {
        partial = true;
        if (error instanceof GitHubError && (error.kind === "auth" || error.kind === "rate-limit")) stop = error;
      }
    }
    if (state === "waiting" && input.now - since >= mergeCIDiscoveryMs) {
      state = partial ? "unavailable" : "unreported";
    }
    const label = POST_MERGE_CI_LABELS[state];
    const pending = state === "waiting" || state === "running";
    const item: ObservedItem = {
      key: POST_MERGE_CI_ITEM,
      category: "checks",
      projection: { state, since, sha, branch, target, actions, runIds },
      transitionFields: ["state"],
      urgency: state === "failed" ? "immediate" : pending ? "passive" : "batched",
      summary: {
        what: "Post-merge CI", detail: label, url: `https://${host}/${scope}/pull/${number}`,
        ...(sha && branch ? { quote: `${branch} · ${sha}` } : {}),
        ...(target ? { target } : {}),
      },
    };
    return { unit: { outcome: partial ? "partial" : "full", items: [item] }, pending, ...(stop ? { stop } : {}) };
  }

  private async evidence(pr: Json, input: ReadInput<PullRequestLocator>, stopped?: GitHubError): Promise<{
    snapshot: PullRequestEvidence; rateLimitError?: GitHubError;
  }> {
    const snapshot = unavailablePullRequestEvidence(input.now);
    const { host, owner, repo, number } = input.locator;
    const state = pr["state"];
    const merged = pr["merged"];
    const rawSha = (pr["head"] as Json | undefined)?.["sha"];
    const mergeability = pr["mergeable_state"];
    const mergedAt = pr["merged_at"];
    const draft = pr["draft"];
    snapshot.state = typeof merged === "boolean" && (state === "closed" || (state === "open" && !merged))
      ? complete(merged ? "merged" : state) : unavailable("invalid-state");
    snapshot.draft = typeof draft === "boolean" ? complete(draft) : unavailable("invalid-draft");
    snapshot.headSha = typeof rawSha === "string" && /^[0-9a-f]{40}$/i.test(rawSha)
      ? complete(rawSha.toLowerCase()) : unavailable("invalid-head");
    snapshot.mergeability = snapshot.state.coverage === "complete" && snapshot.state.value !== "open"
      ? complete(null)
      : mergeability === "unknown"
        ? { coverage: "unknown", reason: "provider-computing" }
        : typeof mergeability === "string" && /^(behind|blocked|clean|dirty|draft|has_hooks|unstable)$/.test(mergeability)
          ? complete(mergeability) : unavailable("invalid-mergeability");
    const mergeTime = typeof mergedAt === "string" ? Date.parse(mergedAt) : NaN;
    snapshot.mergedAt = snapshot.state.coverage === "complete" && snapshot.state.value !== "merged" && mergedAt === null
      ? complete(null)
      : merged === true && Number.isFinite(mergeTime)
        ? complete(new Date(mergeTime).toISOString()) : unavailable("invalid-merge-time");
    snapshot.reviewDecision = unavailable("review-decision-not-read");
    if (snapshot.headSha.coverage !== "complete" || stopped) return { snapshot };
    try {
      const data = await this.api.graphql<{ repository?: { pullRequest?: { headRefOid?: unknown; reviewDecision?: unknown } } }>(
        host, REVIEW_DECISION, { owner, repo, number }, { signal: input.signal, scope: `${owner}/${repo}` },
      );
      const review = data.repository?.pullRequest;
      const decision = review?.reviewDecision;
      snapshot.reviewDecision = typeof review?.headRefOid !== "string"
        ? unavailable("invalid-review-head")
        : review.headRefOid.toLowerCase() !== snapshot.headSha.value
          ? { coverage: "unknown", reason: "head-changed-during-read" }
          : decision === null || decision === "APPROVED" || decision === "CHANGES_REQUESTED" || decision === "REVIEW_REQUIRED"
            ? complete(decision) : unavailable("invalid-review-decision");
    } catch (error) {
      snapshot.reviewDecision = unavailable(error instanceof GitHubError ? `review-decision-${error.kind}` : "review-decision-failed");
      if (error instanceof GitHubError && error.kind === "rate-limit") return { snapshot, rateLimitError: error };
    }
    return { snapshot };
  }

  private fail(result: ReadResult, error: unknown, unit: string): ReadResult {
    const gh = error instanceof GitHubError ? error : new GitHubError("server", String(error));
    result.units[unit] = { outcome: "failed", error: gh.message };
    result.error = { kind: gh.kind, message: gh.message, ...(gh.retryAfterS ? { retryAfterS: gh.retryAfterS } : {}) };
    if (this.api.rateLimit) result.rateLimit = this.api.rateLimit;
    return result;
  }

  private stateItems(pr: Json, previous?: KnownItem): ObservedItem[] {
    const head = pr["head"] as Json;
    const base = pr["base"] as Json;
    const merged = pr["merged"] === true;
    const state = merged ? "merged" : str(pr["state"]);
    const htmlUrl = str(pr["html_url"]);
    const sha = str(head?.["sha"]);
    const commitCount = pr["commits"];
    return [
      {
        key: "pr",
        category: "state",
        version: str(pr["updated_at"]),
        projection: {
          state,
          draft: pr["draft"] === true,
          title: text(pr["title"]).slice(0, 200),
          baseRef: str(base?.["ref"]),
          ...(merged ? { mergeSha: str(pr["merge_commit_sha"]) } : {}),
          headRef: str(head?.["ref"]),
        },
        transitionFields: ["state", "draft"],
        actor: merged ? login(pr["merged_by"]) : undefined,
        occurredAt: time(pr["merged_at"] ?? pr["closed_at"] ?? pr["updated_at"]),
        summary: {
          what: "pull request",
          detail: pr["draft"] === true && state === "open" ? "draft" : state,
          actor: merged ? login(pr["merged_by"]) : "",
          url: htmlUrl,
          settled: 1,
          ...(typeof commitCount === "number" && Number.isSafeInteger(commitCount) && commitCount >= 0 ? { commitCount } : {}),
          // Repository of the head branch (a fork for cross-repository pull requests), for own-push matching.
          headRepo: str((head?.["repo"] as Json | null)?.["full_name"]),
        },
      },
      this.readinessItem(pr, state, htmlUrl, previous),
      {
        key: "head",
        category: "commits",
        version: sha,
        projection: { sha },
        summary: { what: "new commit", detail: sha.slice(0, 7), url: `${htmlUrl}/commits/${sha}` },
      },
    ];
  }

  /**
   * Whether the pull request can be merged, from GitHub's mergeable_state. GitHub computes it
   * asynchronously and reports "unknown" meanwhile; the previous value is kept then.
   */
  private readinessItem(pr: Json, state: string, htmlUrl: string, previous?: KnownItem): ObservedItem {
    const known: Record<string, string> = {
      clean: "ready",
      dirty: "conflicts",
      behind: "behind",
      blocked: "not-ready",
      unstable: "not-ready",
      has_hooks: "not-ready",
      draft: "draft",
    };
    const prior = typeof previous?.projection["readiness"] === "string" ? (previous.projection["readiness"] as string) : "pending";
    const readiness = state !== "open" ? "closed" : pr["draft"] === true ? "draft" : (known[str(pr["mergeable_state"])] ?? prior);
    const detail: Record<string, string> = {
      ready: "ready to merge",
      conflicts: "has merge conflicts",
      behind: "behind its base branch",
      "not-ready": "not ready to merge yet",
      draft: "draft",
      closed: state,
      pending: "readiness not computed yet",
    };
    return {
      key: "merge",
      category: "state",
      projection: { readiness },
      summary: { what: "merge readiness", detail: detail[readiness] ?? readiness, url: htmlUrl },
    };
  }

  private async pages<T>(
    input: ReadInput<PullRequestLocator>,
    path: string,
    etag?: string,
  ): Promise<{ items: T[]; complete: boolean; etag?: string | undefined; unchanged: boolean }> {
    const items: T[] = [];
    let next: string | undefined = path;
    let firstEtag: string | undefined;
    for (let page = 0; next && page < MAX_PAGES; page++) {
      const response: Awaited<ReturnType<GitHubApi["get"]>> = await this.api.get<T[]>(input.locator.host, next, {
        etag: page === 0 ? etag : undefined,
        signal: input.signal,
      });
      if (response.status === 304) return { items, complete: true, unchanged: true };
      if (page === 0) firstEtag = response.etag;
      items.push(...((response.body as T[]) ?? []));
      next = response.next;
    }
    return { items, complete: next === undefined, etag: firstEtag, unchanged: false };
  }

  private async reviews(input: ReadInput<PullRequestLocator>, base: string, cache: Record<string, string>): Promise<UnitResult> {
    const read = await this.pages<Json>(input, `${base}/pulls/${input.locator.number}/reviews?per_page=100`, cache["reviews"]);
    if (read.unchanged) return { outcome: "unchanged" };
    const items = read.items.map((review): ObservedItem => {
      const state = str(review["state"]);
      return {
        key: `review:${str(review["id"])}`,
        category: "reviews",
        version: str(review["id"]),
        projection: { state, submittedAt: str(review["submitted_at"]), ...body(review["body"]) },
        actor: login(review["user"]),
        occurredAt: time(review["submitted_at"]),
        summary: {
          what: "review",
          detail: REVIEW_STATES[state] ?? state.toLowerCase(),
          actor: login(review["user"]),
          quote: str(review["body"]),
          url: str(review["html_url"]),
          settled: 1,
        },
      };
    });
    if (!read.complete) return { outcome: "partial", items };
    if (read.etag) cache["reviews"] = read.etag;
    return { outcome: "full", items };
  }

  private async comments(
    input: ReadInput<PullRequestLocator>,
    path: string,
    prefix: string,
    unit: string,
    extra = "",
  ): Promise<UnitResult> {
    const checkpoint = input.checkpoints.get(unit);
    const full = input.final || !checkpoint?.cursor || !checkpoint.lastFullAt || input.now - checkpoint.lastFullAt >= FULL_COMMENTS_EVERY_MS;
    const sinceMs = !full && checkpoint?.cursor ? Date.parse(checkpoint.cursor) - OVERLAP_MS : undefined;
    const since = sinceMs !== undefined && Number.isFinite(sinceMs) ? `&since=${new Date(sinceMs).toISOString()}` : "";
    const read = await this.pages<Json>(input, `${path}?per_page=100${extra}${since}`);
    let cursor = checkpoint?.cursor ?? "";
    const items = read.items.map((comment): ObservedItem => {
      const updatedAt = str(comment["updated_at"]);
      if (updatedAt > cursor) cursor = updatedAt;
      const line = comment["line"] ?? comment["original_line"];
      const filePath = str(comment["path"]);
      return {
        key: `${prefix}:${str(comment["id"])}`,
        category: "comments",
        version: updatedAt,
        // The line moves with later commits; it is shown, but a move is not a change of the comment.
        projection: { ...body(comment["body"]), author: login(comment["user"]), path: filePath },
        actor: login(comment["user"]),
        occurredAt: time(updatedAt),
        summary: {
          what: prefix === "comment" ? "comment" : "review comment",
          actor: login(comment["user"]),
          path: filePath ? `${filePath}${line ? `:${String(line)}` : ""}` : "",
          quote: str(comment["body"]),
          url: str(comment["html_url"]),
        },
      };
    });
    const watermark = cursor || new Date(input.now).toISOString();
    // Without a watermark, a partial first read starts delta reads from now.
    if (!read.complete) return checkpoint?.cursor ? { outcome: "partial", items } : { outcome: "partial", items, cursor: new Date(input.now).toISOString() };
    if (full) return { outcome: "full", items, cursor: watermark };
    return { outcome: "delta", items, cursor: watermark };
  }

  private async checks(
    input: ReadInput<PullRequestLocator>,
    base: string,
    sha: string,
    cache: Record<string, string>,
  ): Promise<ObservedItem[] | "unchanged"> {
    const key = `checks:${sha}`;
    const response = await this.api.get<{ check_runs?: Json[] }>(input.locator.host, `${base}/commits/${sha}/check-runs?per_page=100`, {
      etag: cache[key],
      signal: input.signal,
    });
    if (response.status === 304) return "unchanged";
    for (const k of Object.keys(cache)) if (k.startsWith("checks:") && k !== key) delete cache[k];
    if (response.etag) cache[key] = response.etag;
    const latest = new Map<string, Json>();
    for (const run of response.body?.check_runs ?? []) {
      const app = str((run["app"] as Json | null)?.["id"]) || "app";
      const id = `${app}:${str(run["name"])}`;
      const current = latest.get(id);
      if (!current || str(run["started_at"]) >= str(current["started_at"])) latest.set(id, run);
    }
    return [...latest.entries()].map(([id, run]): ObservedItem => {
      const status = str(run["status"]);
      const conclusion = str(run["conclusion"]);
      const detail = status === "completed" ? conclusion || "completed" : status;
      return {
        key: `check:${sha}:${id}`,
        category: "checks",
        projection: { id: str(run["id"]), status, conclusion },
        occurredAt: time(run["completed_at"] ?? run["started_at"]),
        summary: {
          what: `check ${str(run["name"])}`,
          detail,
          url: str(run["html_url"]),
          failing: FAILING.has(conclusion) ? 1 : 0,
          intermediate: status === "completed" ? 0 : 1,
        },
      };
    });
  }

  private async statuses(
    input: ReadInput<PullRequestLocator>,
    base: string,
    sha: string,
    cache: Record<string, string>,
  ): Promise<ObservedItem[] | "unchanged"> {
    const key = `statuses:${sha}`;
    const response = await this.api.get<{ statuses?: Json[] }>(input.locator.host, `${base}/commits/${sha}/status`, {
      etag: cache[key],
      signal: input.signal,
    });
    if (response.status === 304) return "unchanged";
    for (const k of Object.keys(cache)) if (k.startsWith("statuses:") && k !== key) delete cache[k];
    if (response.etag) cache[key] = response.etag;
    return (response.body?.statuses ?? []).map((status): ObservedItem => {
      const state = str(status["state"]);
      return {
        key: `status:${sha}:${str(status["context"])}`,
        category: "checks",
        projection: { state, description: text(status["description"]).slice(0, 200) },
        occurredAt: time(status["updated_at"]),
        summary: {
          what: `status ${str(status["context"])}`,
          detail: state,
          url: str(status["target_url"]),
          failing: FAILING.has(state) ? 1 : 0,
          intermediate: state === "pending" ? 1 : 0,
        },
      };
    });
  }
}
