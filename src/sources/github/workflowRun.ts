// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import type { Urgency } from "../../core/model.js";
import type {
  Canonical, IconPart, ObservedItem, ReadInput, ReadResult, ReadUnit, SourceAdapter, SourceStatus, StatusItem, UnitResult,
} from "../../core/source.js";
import type { AccountRef } from "../../core/source.js";
import { GitHubApi, GitHubError, githubBudgetKey, type GitHubResponse } from "./api.js";

export interface WorkflowRunLocator {
  host: string;
  owner: string;
  repo: string;
  runId: number;
  /** Set for an `/attempts/<n>` watch, which follows that attempt only. */
  attempt?: number;
}

const RUN = "run";
const JOBS = "jobs";
const APPROVALS = "approvals";
const ANNOTATIONS = "annotations";
const MAX_JOB_PAGES = 10;
const ANNOTATIONS_PER_READ = 3;
const FAILED = new Set(["failure", "timed_out", "cancelled"]);
const RUN_FAILED = new Set(["failure", "timed_out", "startup_failure", "cancelled"]);

const run = z.object({
  id: z.number(),
  name: z.string().nullish(),
  display_title: z.string().nullish(),
  event: z.string().nullish(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  run_attempt: z.number().int().positive().nullish(),
  head_branch: z.string().nullish(),
  head_sha: z.string().nullish(),
  html_url: z.string().nullish(),
  updated_at: z.string().nullish(),
  run_started_at: z.string().nullish(),
  triggering_actor: z.object({ login: z.string() }).nullish(),
  actor: z.object({ login: z.string() }).nullish(),
});
const step = z.object({ name: z.string().nullish(), conclusion: z.string().nullish() });
const job = z.object({
  id: z.number(),
  name: z.string().nullish(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  started_at: z.string().nullish(),
  completed_at: z.string().nullish(),
  html_url: z.string().nullish(),
  steps: z.array(step).nullish(),
});
const jobsPage = z.object({ total_count: z.number().int().nonnegative(), jobs: z.array(job) });
const deployments = z.array(z.object({
  environment: z.object({ id: z.number(), name: z.string().nullish() }),
  current_user_can_approve: z.boolean().nullish(),
}));
const annotations = z.array(z.object({
  annotation_level: z.string().nullish(),
  message: z.string().nullish(),
  path: z.string().nullish(),
}));

type Run = z.infer<typeof run>;
type Annotation = { message: string; path: string } | null;

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function runPath({ host, owner, repo, runId }: WorkflowRunLocator): string {
  return `https://${host}/${owner}/${repo}/actions/runs/${runId}`;
}

function errorOf(error: unknown): NonNullable<ReadResult["error"]> {
  const message = error instanceof Error ? error.message : String(error);
  return {
    kind: error instanceof GitHubError ? error.kind : "server",
    message,
    ...(error instanceof GitHubError && error.retryAfterS !== undefined ? { retryAfterS: error.retryAfterS } : {}),
  };
}

/** What the run is about: workflow, title and trigger, such as "Release: v1.4.0 (push to v1.4.0)". */
function describe(summary: Record<string, string | number>): string {
  const name = str(summary["name"]);
  const title = str(summary["title"]);
  const event = str(summary["event"]);
  const ref = str(summary["ref"]);
  const head = [name, title && title !== name ? title : ""].filter(Boolean).join(": ");
  const trigger = event ? `${event.replace(/_/g, " ")}${ref ? ` on ${ref}` : ""}` : ref;
  return [head, trigger ? `(${trigger})` : ""].filter(Boolean).join(" ");
}

const ICON: readonly IconPart[] = [
  { shape: "circle", attrs: { cx: 8, cy: 8, r: 6 } },
  { shape: "path", attrs: { d: "M6.5 5.5v5l4-2.5z" } },
];

/** One GitHub Actions workflow run, followed from queued to completed. */
export class GitHubWorkflowRunSource implements SourceAdapter<WorkflowRunLocator> {
  readonly type = "github.workflow_run";
  readonly categories = ["state", "jobs"] as const;
  readonly units: readonly ReadUnit[] = [
    { name: RUN, category: "state", model: "snapshot" },
    { name: JOBS, category: "jobs", model: "snapshot" },
    { name: APPROVALS, category: "state", model: "snapshot" },
    { name: ANNOTATIONS, category: "jobs", model: "snapshot" },
  ];
  readonly defaults = { cadenceS: 60, minCadenceS: 30, until: ["completed", "deleted"] } as const;
  readonly maxExpiryS = 3 * 24 * 3600;
  readonly hosts = ["https://github.com"];
  readonly icon = ICON;

  constructor(private readonly api: GitHubApi = new GitHubApi()) {}

  canonicalize(input: unknown): Canonical<WorkflowRunLocator> {
    const raw = typeof input === "string" ? input : str((input as { url?: unknown } | null)?.url);
    const match = /^(?:https:\/\/)?([a-z0-9.-]+\.[a-z]{2,})\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/(\d+)(?:\/attempts\/(\d+)|\/job\/\d+)?\/?(?:[?#].*)?$/i.exec(raw);
    if (!match || [".", ".."].some((dot) => match[2] === dot || match[3] === dot)) {
      throw new Error("Expected an HTTPS GitHub Actions run URL (/owner/repo/actions/runs/<id>).");
    }
    const runId = Number(match[4]);
    const attempt = match[5] === undefined ? undefined : Number(match[5]);
    if (!Number.isSafeInteger(runId) || runId < 1 || (attempt !== undefined && (!Number.isSafeInteger(attempt) || attempt < 1))) {
      throw new Error("GitHub Actions run IDs and attempt numbers are positive integers.");
    }
    const locator: WorkflowRunLocator = { host: match[1]!.toLowerCase(), owner: match[2]!, repo: match[3]!, runId, ...(attempt ? { attempt } : {}) };
    const suffix = attempt ? `/attempts/${attempt}` : "";
    return {
      key: `${locator.host}/${locator.owner.toLowerCase()}/${locator.repo.toLowerCase()}/actions/runs/${runId}${suffix}`,
      locator,
      url: `${runPath(locator)}${suffix}`,
    };
  }

  async resolveAccount({ host, owner, repo }: WorkflowRunLocator): Promise<AccountRef> {
    const account = await this.api.login(host, `${owner}/${repo}`);
    return { account, budgetKey: githubBudgetKey(host, account) };
  }

  status(items: ReadonlyMap<string, StatusItem>): SourceStatus | undefined {
    const current = items.get(RUN)?.projection;
    if (!current) return undefined;
    const status = str(current["status"]);
    const conclusion = str(current["conclusion"]);
    if (status === "deleted") return { state: "deleted", label: "Run deleted", turn: "none", tone: "closed", urgency: "immediate", icon: ICON };
    const attempt = Number(current["attempt"] ?? 1);
    const jobs = [...items.entries()].filter(([key]) => key.startsWith(`job:${attempt}:`)).map(([, item]) => item);
    const done = jobs.filter((item) => item.projection["status"] === "completed");
    const failed = jobs.filter((item) => FAILED.has(str(item.projection["conclusion"])));
    const names = failed.slice(0, 3).map((item) => str(item.summary["name"])).filter(Boolean);
    const counts = jobs.length ? `jobs ${done.length}/${jobs.length} done${failed.length ? `, ${failed.length} failed` : ""}` : "";
    const summary = [describe(items.get(RUN)!.summary), counts, names.length ? `failing: ${names.join(", ")}` : ""].filter(Boolean).join(" · ") || undefined;
    const make = (state: string, label: string, turn: SourceStatus["turn"], tone: SourceStatus["tone"], urgency?: Urgency): SourceStatus =>
      ({ state, label, turn, tone, icon: ICON, ...(summary ? { summary } : {}), ...(urgency ? { urgency } : {}) });
    if (status === "completed") {
      // GitHub can report a run completed while it still finalizes jobs; wait for it to settle.
      if (jobs.some((item) => item.projection["status"] !== "completed")) return undefined;
      // The run's own completion change is the message; the status only updates the watch list,
      // because it needs complete job coverage, which a very large run may never reach.
      if (conclusion === "success") return make("succeeded", "Succeeded", "none", "done", "passive");
      if (conclusion === "cancelled") return make("cancelled", "Cancelled", "none", "closed", "passive");
      if (RUN_FAILED.has(conclusion)) return make("failed", "Failed", "none", "closed", "passive");
      return make("other", `Completed (${conclusion || "no conclusion"})`, "none", "done", "passive");
    }
    if (status === "waiting") {
      const envs = [...items.entries()].filter(([key]) => key.startsWith("approval:")).map(([, item]) => str(item.summary["name"])).filter(Boolean);
      const waiting = [describe(items.get(RUN)!.summary), envs.length ? `environments: ${envs.join(", ")}` : ""].filter(Boolean).join(" · ");
      return { state: "waiting", label: "Waiting for approval", turn: "session", tone: "attention", urgency: "immediate", icon: ICON,
        ...(waiting ? { summary: waiting } : {}) };
    }
    if (status === "in_progress") {
      return failed.length ? make("failing", "Failing", "session", "attention", "batched") : make("running", "Running", "others", "active");
    }
    if (["queued", "requested", "pending"].includes(status)) return make("queued", "Queued", "others", "active");
    return undefined;
  }

  urgency(category: string, summary: Record<string, string | number>, kind: string): Urgency {
    if (category === "jobs") return summary["failing"] === 1 && kind !== "removed" ? "immediate" : "passive";
    // The run's completion, also of a new attempt seen only once finished, and of a run that had
    // already finished when the watch was added: a failure at once, any other conclusion batched.
    if (summary["completed"] === 1 && kind !== "removed") return summary["failing"] === 1 ? "immediate" : "batched";
    if (summary["what"] === "new attempt") return "batched";
    return "passive";
  }

  /** Job failures stay urgent when the watching account started the run, as it usually did. */
  keepsOwnUrgency(observation: { category: string; summary: Record<string, string | number> }): boolean {
    return (observation.category === "jobs" && observation.summary["failing"] === 1) || observation.summary["completed"] === 1;
  }

  /** A run that already finished when the watch is added is reported once. */
  baselineItems(items: ReadonlyMap<string, StatusItem>): string[] {
    const current = items.get(RUN)?.projection;
    if (!current || current["status"] !== "completed") return [];
    const attempt = Number(current["attempt"] ?? 1);
    return [RUN, ...[...items.entries()]
      .filter(([key, item]) => key.startsWith(`job:${attempt}:`) && FAILED.has(str(item.projection["conclusion"])))
      .map(([key]) => key)];
  }

  async read(input: ReadInput<WorkflowRunLocator>): Promise<ReadResult> {
    const { locator, signal } = input;
    const cache = { ...input.cache };
    const scope = `${locator.owner}/${locator.repo}`;
    const base = `/repos/${scope}`;
    const result: ReadResult = { units: {}, cache, calls: 0 };
    const fresh = input.final || input.snapshotRequired === true;
    const finish = (): ReadResult => {
      if (this.api.rateLimit) result.rateLimit = this.api.rateLimit;
      return result;
    };

    // 1. The run, conditional on its ETag.
    const runUrl = `${base}/actions/runs/${locator.runId}${locator.attempt ? `/attempts/${locator.attempt}` : ""}`;
    let current: Run | undefined;
    let runChanged = false;
    try {
      result.calls! += 1;
      const response = await this.api.get<unknown>(locator.host, runUrl, { etag: fresh ? undefined : cache["run.etag"], scope, signal });
      if (response.pollInterval && response.pollInterval > input.cadenceS) result.nextDueS = { [RUN]: response.pollInterval };
      delete cache["run.missing"];
      if (response.status === 304 && cache["run.body"]) {
        current = run.parse(JSON.parse(cache["run.body"]));
        result.units[RUN] = { outcome: "unchanged" };
      } else {
        const parsed = run.safeParse(response.body);
        if (!parsed.success) throw new GitHubError("server", "Invalid GitHub workflow run response.");
        current = parsed.data;
        runChanged = true;
        cache["run.body"] = JSON.stringify(current);
        if (response.etag) cache["run.etag"] = response.etag;
        else delete cache["run.etag"];
        result.units[RUN] = { outcome: "full", items: [this.runItem(input, current)] };
      }
    } catch (error) {
      if (error instanceof GitHubError && error.kind === "not-found") return this.missing(input, result, base, scope, error);
      result.error = errorOf(error);
      result.units[RUN] = { outcome: "failed", error: result.error.message };
      return finish();
    }

    const attempt = locator.attempt ?? current.run_attempt ?? 1;
    const status = current.status ?? "";
    const completed = status === "completed";

    // 2. Jobs of the current attempt.
    let jobItems: ObservedItem[] | undefined;
    const jobsKnown = cache["jobs.attempt"] === String(attempt) && cache["jobs.etag"] !== undefined;
    // Failed jobs without an annotation yet are read again, so the annotation reaches their item.
    const awaitingAnnotation = this.pendingFailures(input, attempt, result, cache).next().done === false;
    if (runChanged || !completed || fresh || !jobsKnown || awaitingAnnotation) {
      try {
        const read = await this.jobs(input, base, scope, attempt, cache, fresh || !jobsKnown || awaitingAnnotation, result);
        if (read.outcome === "unchanged") {
          result.units[JOBS] = read;
        } else {
          jobItems = read.items;
          result.units[JOBS] = read.outcome === "full"
            ? { outcome: "full", items: read.items, scope: `job:${attempt}:` }
            : { outcome: "partial", items: read.items };
        }
      } catch (error) {
        result.error = errorOf(error);
        result.units[JOBS] = { outcome: "failed", error: result.error.message };
      }
    } else {
      result.units[JOBS] = { outcome: "unchanged" };
    }

    // A completed run ends the watch only after its jobs were read, so a failed final sweep is
    // retried instead of ending the watch without the job results. A partial read (more jobs
    // than the page limit) is as complete as it will get and ends it with a visible gap.
    if (completed && result.units[JOBS]?.outcome !== "failed") result.terminal = "completed";

    // 3. Pending deployments, only while the run waits.
    result.units[APPROVALS] = await this.approvals(input, base, scope, status, cache, result);

    // 4. The first failure annotation of newly failed jobs.
    result.units[ANNOTATIONS] = await this.annotations(input, base, scope, attempt, cache, result);
    if (jobItems) {
      // Attach annotations read just now, so a failure and its cause arrive together.
      for (const item of jobItems) this.attachAnnotation(item, cache);
    }
    return finish();
  }

  private runItem(input: ReadInput<WorkflowRunLocator>, current: Run): ObservedItem {
    const attempt = input.locator.attempt ?? current.run_attempt ?? 1;
    const before = input.items.get(RUN)?.projection;
    const newAttempt = typeof before?.["attempt"] === "number" && before["attempt"] !== attempt;
    const actor = current.triggering_actor?.login ?? current.actor?.login;
    const ref = str(current.head_branch);
    return {
      key: RUN,
      category: "state",
      version: `${attempt}:${str(current.updated_at)}`,
      projection: { status: current.status ?? null, conclusion: current.conclusion ?? null, attempt },
      transitionFields: ["attempt"],
      ...(actor ? { actor } : {}),
      summary: {
        what: newAttempt ? "new attempt" : "run",
        detail: [str(current.status), str(current.conclusion)].filter(Boolean).join(" · ") || "unknown",
        quote: describe({ name: str(current.name), title: str(current.display_title), event: str(current.event), ref }),
        name: str(current.name),
        title: str(current.display_title),
        event: str(current.event),
        ref,
        sha: str(current.head_sha).slice(0, 7),
        attempt,
        completed: current.status === "completed" ? 1 : 0,
        failing: current.status === "completed" && RUN_FAILED.has(str(current.conclusion)) ? 1 : 0,
        url: `${runPath(input.locator)}${input.locator.attempt ? `/attempts/${input.locator.attempt}` : ""}`,
      },
    };
  }

  /** A 404 on the run: deleted only when the repository stays readable on two consecutive reads. */
  private async missing(input: ReadInput<WorkflowRunLocator>, result: ReadResult, base: string, scope: string, notFound: GitHubError): Promise<ReadResult> {
    const { locator, signal } = input;
    const cache = result.cache;
    if (input.items.get(RUN)?.projection["status"] === "deleted") {
      result.terminal = "deleted";
      for (const unit of [RUN, JOBS, APPROVALS, ANNOTATIONS]) result.units[unit] = { outcome: "unchanged" };
      return result;
    }
    try {
      result.calls! += 1;
      await this.api.get<unknown>(locator.host, base, { scope, signal });
    } catch (error) {
      delete cache["run.missing"];
      result.error = errorOf(error);
      result.units[RUN] = { outcome: "failed", error: result.error.message };
      if (this.api.rateLimit) result.rateLimit = this.api.rateLimit;
      return result;
    }
    const count = Number(cache["run.missing"] ?? 0) + 1;
    if (count < 2) {
      cache["run.missing"] = String(count);
      result.error = errorOf(notFound);
      result.units[RUN] = { outcome: "failed", error: "Workflow run not found; checking again before ending the watch." };
    } else {
      delete cache["run.missing"];
      delete cache["run.etag"];
      result.terminal = "deleted";
      const previous = input.items.get(RUN)?.projection;
      result.units[RUN] = { outcome: "full", items: [{
        key: RUN, category: "state", version: "deleted",
        projection: { status: "deleted", conclusion: null, attempt: previous?.["attempt"] ?? null },
        summary: { what: "run", detail: "deleted", url: runPath(locator) },
      }] };
      for (const unit of [JOBS, APPROVALS, ANNOTATIONS]) result.units[unit] = { outcome: "unchanged" };
    }
    if (this.api.rateLimit) result.rateLimit = this.api.rateLimit;
    return result;
  }

  private async jobs(
    input: ReadInput<WorkflowRunLocator>, base: string, scope: string, attempt: number, cache: Record<string, string>, force: boolean, result: ReadResult,
  ): Promise<{ outcome: "unchanged" } | { outcome: "full" | "partial"; items: ObservedItem[] }> {
    const { locator, signal } = input;
    const etag = !force && cache["jobs.attempt"] === String(attempt) ? cache["jobs.etag"] : undefined;
    let url: string | undefined = `${base}/actions/runs/${locator.runId}/attempts/${attempt}/jobs?per_page=100`;
    const jobs: z.infer<typeof job>[] = [];
    let total = 0;
    let pages = 0;
    let complete = true;
    let firstEtag: string | undefined;
    while (url) {
      if (pages >= MAX_JOB_PAGES) { complete = false; break; }
      result.calls! += 1;
      const response: GitHubResponse<unknown> = await this.api.get<unknown>(locator.host, url, { ...(pages === 0 ? { etag } : {}), scope, signal });
      if (response.status === 304) return { outcome: "unchanged" };
      const parsed = jobsPage.safeParse(response.body);
      if (!parsed.success) { complete = false; break; }
      if (pages === 0) {
        total = parsed.data.total_count;
        firstEtag = response.etag;
        // Any earlier ETag no longer describes a stored snapshot once this read starts.
        delete cache["jobs.etag"];
        cache["jobs.attempt"] = String(attempt);
      }
      jobs.push(...parsed.data.jobs);
      pages++;
      url = response.next;
    }
    if (jobs.length !== total) complete = false;
    // The first page's ETag covers only that page, so it is a valid shortcut only when the whole
    // run fits on it and every page was read.
    if (complete && pages === 1 && firstEtag) cache["jobs.etag"] = firstEtag;
    const items = jobs.map((entry): ObservedItem => {
      const conclusion = entry.conclusion ?? null;
      const failing = FAILED.has(conclusion ?? "");
      const failedStep = failing ? entry.steps?.find((s) => FAILED.has(s.conclusion ?? ""))?.name ?? null : null;
      const link = str(entry.html_url).startsWith(`https://${locator.host}/`) ? str(entry.html_url) : `${runPath(locator)}/job/${entry.id}`;
      return {
        key: `job:${attempt}:${entry.id}`,
        category: "jobs",
        version: str(entry.completed_at) || str(entry.started_at) || undefined,
        projection: { status: entry.status ?? null, conclusion, failedStep, annotation: null },
        summary: {
          what: `job ${str(entry.name)}`,
          name: str(entry.name),
          detail: conclusion ?? entry.status ?? "unknown",
          ...(failedStep ? { step: failedStep } : {}),
          failing: failing ? 1 : 0,
          jobId: entry.id,
          url: link,
        },
      };
    });
    return { outcome: complete ? "full" : "partial", items };
  }

  private async approvals(
    input: ReadInput<WorkflowRunLocator>, base: string, scope: string, status: string, cache: Record<string, string>, result: ReadResult,
  ): Promise<UnitResult> {
    if (status !== "waiting") {
      delete cache["approvals.denied"];
      return { outcome: "full", items: [] };
    }
    const unreadable = (reason: string): ObservedItem => ({
      key: "approval:unreadable", category: "state",
      projection: { environment: null, canApprove: false },
      summary: { what: "pending deployments", name: "", detail: reason },
    });
    // Access to pending deployments needs more than reading the run: report the gap once, then keep coverage complete.
    if (cache["approvals.denied"]) return { outcome: "full", items: [unreadable(cache["approvals.denied"])] };
    try {
      result.calls! += 1;
      const response = await this.api.get<unknown>(input.locator.host, `${base}/actions/runs/${input.locator.runId}/pending_deployments`, { scope, signal: input.signal });
      const parsed = deployments.safeParse(response.body);
      if (!parsed.success) return { outcome: "partial", items: [] };
      return { outcome: "full", items: parsed.data.map((entry) => ({
        key: `approval:${entry.environment.id}`,
        category: "state",
        projection: { environment: entry.environment.name ?? null, canApprove: entry.current_user_can_approve === true },
        summary: { what: "pending deployment", name: str(entry.environment.name), detail: entry.current_user_can_approve ? "you can approve" : "awaiting approval" },
      })) };
    } catch (error) {
      if (error instanceof GitHubError && (error.kind === "auth" || error.kind === "denied" || error.kind === "not-found")) {
        cache["approvals.denied"] = "No access to pending deployments; environments unknown.";
        return { outcome: "partial", items: [unreadable(cache["approvals.denied"])] };
      }
      if (error instanceof GitHubError && error.kind === "rate-limit") result.error = errorOf(error);
      return { outcome: "partial", items: [] };
    }
  }

  private async annotations(
    input: ReadInput<WorkflowRunLocator>, base: string, scope: string, attempt: number, cache: Record<string, string>, result: ReadResult,
  ): Promise<UnitResult> {
    const failed = [...this.pendingFailures(input, attempt, result, cache)];
    let gap = false;
    for (const jobId of failed.slice(0, ANNOTATIONS_PER_READ)) {
      try {
        result.calls! += 1;
        const response = await this.api.get<unknown>(input.locator.host, `${base}/check-runs/${jobId}/annotations?per_page=50`, { scope, signal: input.signal });
        const parsed = annotations.safeParse(response.body);
        if (!parsed.success) throw new GitHubError("server", "Invalid GitHub annotations response.");
        const first = parsed.data.find((entry) => entry.annotation_level === "failure");
        const value: Annotation = first ? { message: str(first.message).slice(0, 280), path: str(first.path).slice(0, 200) } : null;
        cache[`ann:${jobId}`] = JSON.stringify(value);
      } catch (error) {
        // Not retried: the job failure is reported without an annotation, with a gap on this read.
        cache[`ann:${jobId}`] = "null";
        gap = true;
        if (error instanceof GitHubError && error.kind === "rate-limit") { result.error = errorOf(error); break; }
      }
    }
    if (failed.length > ANNOTATIONS_PER_READ) result.nextDueS = { ...result.nextDueS, [ANNOTATIONS]: 1 };
    return gap ? { outcome: "partial", items: [] } : { outcome: "full", items: [] };
  }

  /** Failed jobs of the attempt whose annotation has not been read. */
  private *pendingFailures(input: ReadInput<WorkflowRunLocator>, attempt: number, result: ReadResult, cache: Record<string, string>): Generator<number> {
    const jobs = result.units[JOBS];
    const fromRead = jobs && (jobs.outcome === "full" || jobs.outcome === "partial") ? jobs.items : undefined;
    const sources: Array<{ key: string; projection: Record<string, unknown>; summary?: Record<string, string | number> }> = fromRead
      ?? [...input.items.values()].map((item) => ({ key: item.key, projection: item.projection }));
    for (const item of sources) {
      if (!item.key.startsWith(`job:${attempt}:`) || !FAILED.has(str(item.projection["conclusion"]))) continue;
      const jobId = Number(item.key.split(":")[2]);
      if (Number.isSafeInteger(jobId) && cache[`ann:${jobId}`] === undefined) yield jobId;
    }
  }

  private attachAnnotation(item: ObservedItem, cache: Record<string, string>): void {
    const jobId = item.summary["jobId"];
    const raw = cache[`ann:${jobId}`];
    if (!raw) return;
    let value: Annotation = null;
    try { value = JSON.parse(raw) as Annotation; } catch { value = null; }
    if (!value) return;
    item.projection["annotation"] = value;
    item.summary["quote"] = value.path ? `${value.path}: ${value.message}` : value.message;
  }
}
