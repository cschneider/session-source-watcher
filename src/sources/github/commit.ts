// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import type { Urgency } from "../../core/model.js";
import type {
  Canonical, IconPart, ObservedItem, ReadInput, ReadResult, ReadUnit, SourceAdapter, SourceStatus, StatusItem, UnitResult,
} from "../../core/source.js";
import type { AccountRef } from "../../core/source.js";
import { GitHubApi, GitHubError, githubBudgetKey, type GitHubResponse } from "./api.js";

export interface CommitLocator {
  host: string;
  owner: string;
  repo: string;
  sha: string;
}

const STATUSES = "statuses";
const CHECKS = "checks";
const COMBINED = "combined";
const MAX_PAGES = 5;
/** Conclusions and commit status states that mean the commit failed a check. */
const FAILING = new Set(["failure", "error", "timed_out", "cancelled", "action_required", "startup_failure"]);

const statusEntry = z.object({
  context: z.string(),
  state: z.string(),
  description: z.string().nullish(),
  target_url: z.string().nullish(),
  updated_at: z.string().nullish(),
  creator: z.object({ login: z.string() }).nullish(),
});
const statusPage = z.object({ total_count: z.number().int().nonnegative(), statuses: z.array(statusEntry) });
const checkRun = z.object({
  id: z.number(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullish(),
  html_url: z.string().nullish(),
  details_url: z.string().nullish(),
  started_at: z.string().nullish(),
  completed_at: z.string().nullish(),
  app: z.object({ id: z.number().nullish(), slug: z.string().nullish() }).nullish(),
  check_suite: z.object({ id: z.number() }).nullish(),
});
const checkPage = z.object({ total_count: z.number().int().nonnegative(), check_runs: z.array(checkRun) });

const ICON: readonly IconPart[] = [
  { shape: "circle", attrs: { cx: 8, cy: 8, r: 3 } },
  { shape: "line", attrs: { x1: 1, y1: 8, x2: 5, y2: 8 } },
  { shape: "line", attrs: { x1: 11, y1: 8, x2: 15, y2: 8 } },
];

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function commitUrl({ host, owner, repo, sha }: CommitLocator): string {
  return `https://${host}/${owner}/${repo}/commit/${sha}`;
}

function errorOf(error: unknown): NonNullable<ReadResult["error"]> {
  const message = error instanceof Error ? error.message : String(error);
  return {
    kind: error instanceof GitHubError ? error.kind : "server",
    message,
    ...(error instanceof GitHubError && error.retryAfterS !== undefined ? { retryAfterS: error.retryAfterS } : {}),
  };
}

/** Pending, success or failure of one status or check projection. */
function outcomeOf(projection: Record<string, unknown>): "pending" | "success" | "failure" {
  if ("state" in projection) {
    const state = str(projection["state"]);
    return state === "pending" ? "pending" : FAILING.has(state) ? "failure" : "success";
  }
  if (projection["status"] !== "completed") return "pending";
  return FAILING.has(str(projection["conclusion"])) ? "failure" : "success";
}

/**
 * One commit's combined commit status and check runs, such as the result a CI server reports
 * back for a branch build. The watch ends when every status and check has completed.
 */
export class GitHubCommitSource implements SourceAdapter<CommitLocator> {
  readonly type = "github.commit";
  readonly categories = ["state", "checks"] as const;
  readonly units: readonly ReadUnit[] = [
    { name: STATUSES, category: "checks", model: "snapshot" },
    { name: CHECKS, category: "checks", model: "snapshot" },
    { name: COMBINED, category: "state", model: "snapshot" },
  ];
  readonly defaults = { cadenceS: 60, minCadenceS: 30, until: ["completed"] } as const;
  readonly maxExpiryS = 3 * 24 * 3600;
  readonly hosts = ["https://github.com"];
  readonly icon = ICON;

  constructor(private readonly api: GitHubApi = new GitHubApi()) {}

  canonicalize(input: unknown): Canonical<CommitLocator> {
    const raw = typeof input === "string" ? input : str((input as { url?: unknown } | null)?.url);
    const match = /^(?:https:\/\/)?([a-z0-9.-]+\.[a-z]{2,})\/([\w.-]+)\/([\w.-]+)\/commit\/([a-f0-9]{40})\/?(?:[?#].*)?$/i.exec(raw);
    if (!match || [".", ".."].some((dot) => match[2] === dot || match[3] === dot)) {
      throw new Error("Expected an HTTPS GitHub commit URL with a full SHA (/owner/repo/commit/<sha>).");
    }
    const locator: CommitLocator = { host: match[1]!.toLowerCase(), owner: match[2]!, repo: match[3]!, sha: match[4]!.toLowerCase() };
    return {
      key: `${locator.host}/${locator.owner.toLowerCase()}/${locator.repo.toLowerCase()}/commit/${locator.sha}`,
      locator,
      url: commitUrl(locator),
    };
  }

  async resolveAccount({ host, owner, repo }: CommitLocator): Promise<AccountRef> {
    const account = await this.api.login(host, `${owner}/${repo}`);
    return { account, budgetKey: githubBudgetKey(host, account) };
  }

  status(items: ReadonlyMap<string, StatusItem>): SourceStatus | undefined {
    const combined = items.get(COMBINED)?.projection;
    if (!combined) return undefined;
    const checks = [...items.entries()].filter(([key]) => key !== COMBINED).map(([, item]) => item);
    const outcomes = checks.map((item) => outcomeOf(item.projection));
    const done = outcomes.filter((o) => o !== "pending").length;
    const failed = checks.filter((_, i) => outcomes[i] === "failure");
    const names = failed.slice(0, 3).map((item) => str(item.summary["name"])).filter(Boolean);
    const summary = checks.length
      ? [`checks ${done}/${checks.length} done${failed.length ? `, ${failed.length} failed` : ""}`, names.length ? `failing: ${names.join(", ")}` : ""].filter(Boolean).join(" · ")
      : "no statuses or checks reported yet";
    const make = (state: string, label: string, turn: SourceStatus["turn"], tone: SourceStatus["tone"], urgency?: Urgency): SourceStatus =>
      ({ state, label, summary, turn, tone, icon: ICON, ...(urgency ? { urgency } : {}) });
    // The combined item's change is the message; the status only updates the watch list.
    switch (combined["state"]) {
      case "none": return make("waiting", "Waiting for checks", "others", "active");
      case "pending": return failed.length ? make("failing", "Failing", "session", "attention", "passive") : make("running", "Running", "others", "active");
      case "success": return make("succeeded", "Succeeded", "none", "done", "passive");
      case "failure": return make("failed", "Failed", "none", "closed", "passive");
      default: return undefined;
    }
  }

  urgency(category: string, summary: Record<string, string | number>, kind: string): Urgency {
    if (kind === "removed") return "passive";
    if (category === "checks") return summary["failing"] === 1 ? "immediate" : "passive";
    if (summary["completed"] === 1) return summary["failing"] === 1 ? "immediate" : "batched";
    return "passive";
  }

  /** Results matter whoever reported them; CI often reports with the watching account's token. */
  keepsOwnUrgency(observation: { category: string; summary: Record<string, string | number> }): boolean {
    return observation.summary["failing"] === 1 || observation.summary["completed"] === 1;
  }

  /** A commit whose checks already completed when the watch is added is reported once. */
  baselineItems(items: ReadonlyMap<string, StatusItem>): string[] {
    const state = items.get(COMBINED)?.projection["state"];
    return state === "success" || state === "failure" ? [COMBINED] : [];
  }

  async read(input: ReadInput<CommitLocator>): Promise<ReadResult> {
    const { locator } = input;
    const cache = { ...input.cache };
    const scope = `${locator.owner}/${locator.repo}`;
    const base = `/repos/${scope}/commits/${locator.sha}`;
    const result: ReadResult = { units: {}, cache, calls: 0 };

    const statuses = await this.readStatuses(input, base, scope, result);
    const checks = await this.readChecks(input, base, scope, result);
    result.units[STATUSES] = statuses;
    result.units[CHECKS] = checks;

    const complete = statuses.outcome === "full" && checks.outcome === "full";
    if (!complete) {
      result.units[COMBINED] = { outcome: "unchanged" };
    } else {
      const items = [...statuses.items, ...checks.items];
      const outcomes = items.map((item) => outcomeOf(item.projection));
      const done = outcomes.filter((o) => o !== "pending").length;
      const failing = outcomes.filter((o) => o === "failure").length;
      const state = !items.length ? "none" : done < items.length ? "pending" : failing ? "failure" : "success";
      const completed = state === "success" || state === "failure";
      result.units[COMBINED] = { outcome: "full", items: [{
        key: COMBINED,
        category: "state",
        version: `${state}:${done}/${items.length}:${failing}`,
        projection: { state },
        summary: {
          what: "commit checks",
          detail: state === "none" ? "no statuses or checks yet" : `${state} · ${done}/${items.length} done${failing ? `, ${failing} failed` : ""}`,
          sha: locator.sha.slice(0, 7),
          completed: completed ? 1 : 0,
          failing: state === "failure" ? 1 : 0,
          url: commitUrl(locator),
        },
      }] };
      // Only a complete read of both parts can end the watch.
      if (completed) result.terminal = "completed";
    }
    if (this.api.rateLimit) result.rateLimit = this.api.rateLimit;
    return result;
  }

  private async pages<T>(
    input: ReadInput<CommitLocator>, first: string, scope: string, result: ReadResult, parse: (body: unknown) => { total: number; entries: T[] } | undefined,
  ): Promise<{ entries: T[]; complete: boolean }> {
    const entries: T[] = [];
    let url: string | undefined = first;
    let total = 0;
    let pages = 0;
    while (url) {
      if (pages >= MAX_PAGES) return { entries, complete: false };
      result.calls! += 1;
      const response: GitHubResponse<unknown> = await this.api.get<unknown>(input.locator.host, url, { scope, signal: input.signal });
      const page = parse(response.body);
      if (!page) return { entries, complete: false };
      if (pages === 0) total = page.total;
      entries.push(...page.entries);
      pages++;
      url = response.next;
    }
    return { entries, complete: entries.length >= total };
  }

  private async readStatuses(
    input: ReadInput<CommitLocator>, base: string, scope: string, result: ReadResult,
  ): Promise<Extract<UnitResult, { outcome: "full" | "partial" }> | { outcome: "failed"; error: string; items: [] }> {
    try {
      const read = await this.pages(input, `${base}/status?per_page=100`, scope, result, (body) => {
        const parsed = statusPage.safeParse(body);
        return parsed.success ? { total: parsed.data.total_count, entries: parsed.data.statuses } : undefined;
      });
      // The combined status lists the latest status of each context.
      const items = read.entries.map((status): ObservedItem => {
        const failing = FAILING.has(status.state);
        return {
          key: `status:${status.context}`,
          category: "checks",
          version: str(status.updated_at) || undefined,
          projection: { state: status.state, description: str(status.description).slice(0, 200) },
          ...(status.creator?.login ? { actor: status.creator.login } : {}),
          summary: {
            what: `status ${status.context}`,
            name: status.context,
            detail: status.state,
            ...(status.description ? { quote: status.description.slice(0, 200) } : {}),
            failing: failing ? 1 : 0,
            // The packet links only the watched host; the CI build page travels as an external target.
            url: commitUrl(input.locator),
            ...(status.target_url ? { target: status.target_url } : {}),
          },
        };
      });
      return { outcome: read.complete ? "full" : "partial", items };
    } catch (error) {
      result.error = errorOf(error);
      return { outcome: "failed", error: result.error.message, items: [] };
    }
  }

  private async readChecks(
    input: ReadInput<CommitLocator>, base: string, scope: string, result: ReadResult,
  ): Promise<Extract<UnitResult, { outcome: "full" | "partial" }> | { outcome: "failed"; error: string; items: [] }> {
    try {
      const read = await this.pages(input, `${base}/check-runs?per_page=100`, scope, result, (body) => {
        const parsed = checkPage.safeParse(body);
        return parsed.success ? { total: parsed.data.total_count, entries: parsed.data.check_runs } : undefined;
      });
      // Re-runs add check runs with the same name to the same suite; only the latest counts. Runs
      // in different suites, such as same-named jobs of two workflows, are separate checks.
      const latest = new Map<string, z.infer<typeof checkRun>>();
      for (const run of read.entries) {
        const id = `${run.check_suite?.id ?? `app-${run.app?.id ?? run.app?.slug ?? "unknown"}`}:${run.name}`;
        const current = latest.get(id);
        if (!current || str(run.started_at) > str(current.started_at) || (str(run.started_at) === str(current.started_at) && run.id > current.id)) latest.set(id, run);
      }
      const items = [...latest.entries()].map(([id, run]): ObservedItem => {
        const conclusion = run.conclusion ?? null;
        const failing = run.status === "completed" && FAILING.has(conclusion ?? "");
        return {
          key: `check:${id}`,
          category: "checks",
          version: `${run.id}:${run.status}:${conclusion ?? ""}`,
          projection: { id: run.id, status: run.status, conclusion },
          summary: {
            what: `check ${run.name}`,
            name: run.name,
            detail: run.status === "completed" ? conclusion ?? "completed" : run.status,
            failing: failing ? 1 : 0,
            url: str(run.html_url) || str(run.details_url) || commitUrl(input.locator),
          },
        };
      });
      return { outcome: read.complete ? "full" : "partial", items };
    } catch (error) {
      result.error = errorOf(error);
      return { outcome: "failed", error: result.error.message, items: [] };
    }
  }
}
