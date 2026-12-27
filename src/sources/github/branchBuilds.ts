// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import type { ObservedItem, ReadInput, ReadResult } from "../../core/source.js";
import { GitHubApi, GitHubError } from "./api.js";

export interface BranchRepository {
  host: string;
  scope: string;
  branch: string;
}

const cacheKey = "mergeBuilds";
const maxTracked = 100;
const readsPerPoll = 10;
const attributionMs = 60 * 60_000;
const verdictMs = 24 * 60 * 60_000;
export const mergeCIDiscoveryMs = 30 * 60_000;
const historyMs = 7 * verdictMs;
const historyKey = "mergeBuilds.lastSignal";
const historyProviderKey = "mergeBuilds.lastProvider";
const probeKey = "mergeBuilds.historyProbe";
const context = "continuous-integration/jenkins/branch";
const sha = z.string().regex(/^[a-f0-9]{40}$/i);
const statusState = z.enum(["pending", "success", "failure", "error"]);
const phase = z.union([statusState, z.enum(["discovering", "waiting", "unreported", "no-signal", "skipped"])]);
const candidatesSchema = z.array(z.object({
  sha,
  observedAt: z.number(),
  pr: z.number().int().positive().optional(),
  mergedAt: z.number().optional(),
  phase: phase.optional(),
  target: z.string().optional(),
  confirmedAt: z.number().optional(),
  pendingAt: z.number().optional(),
  actions: z.boolean().optional(),
})).max(maxTracked);
type Candidate = z.infer<typeof candidatesSchema>[number];
const commits = z.array(z.object({ sha }));
const pulls = z.array(z.object({
  number: z.number().int().positive(),
  merged_at: z.string().nullish(),
  merge_commit_sha: sha.nullish(),
  base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
}));
const statuses = z.object({
  total_count: z.number().int().nonnegative(),
  statuses: z.array(z.object({ context: z.string(), state: z.string(), target_url: z.string().nullish() })),
});
const pushRuns = z.object({
  total_count: z.number().int().nonnegative(),
  workflow_runs: z.array(z.object({
    id: z.number().int().positive(),
    event: z.string(),
    head_branch: z.string().nullable(),
    head_sha: sha,
    status: z.string(),
    conclusion: z.string().nullable(),
  })),
});
type Signal = { state: z.infer<typeof statusState> | "skipped"; target: string; actions?: boolean; runIds?: number[] };
type Provider = "status" | "actions";

function readCache(cache: Record<string, string>): Candidate[] {
  return candidatesSchema.parse(JSON.parse(cache[cacheKey] ?? "[]"));
}

function finished(candidate: Candidate): boolean {
  return candidate.phase !== undefined && !["discovering", "waiting", "pending"].includes(candidate.phase);
}

export function rememberBranchBaseline(head: string, cache: Record<string, string>): void {
  cache[probeKey] ??= head;
}

export function rememberBranchAdvance(
  compare: { commits?: unknown; total_commits?: unknown }, head: string, now: number, cache: Record<string, string>,
): boolean {
  const parsed = commits.safeParse(compare.commits);
  const range = parsed.success ? parsed.data.map((entry) => entry.sha.toLowerCase()) : [];
  const hashes = new Set([...range, head]);
  const candidates = readCache(cache).filter((entry) => !finished(entry) || now - entry.observedAt < 2 * verdictMs);
  for (const hash of hashes) {
    if (candidates.some((entry) => entry.sha === hash)) continue;
    if (candidates.length === maxTracked) {
      const index = candidates.findIndex(finished);
      if (index === -1) break;
      candidates.splice(index, 1);
    }
    candidates.push({ sha: hash, observedAt: now });
  }
  cache[cacheKey] = JSON.stringify(candidates);
  return parsed.success && range.includes(head) && compare.total_commits === range.length &&
    [...hashes].every((hash) => candidates.some((entry) => entry.sha === hash));
}

/** Jenkins' multibranch target identifies the branch. A shared status context alone cannot
 * distinguish two branches that point to the same commit. The target is never fetched. */
function branchTarget(value: string | null | undefined, branch: string): string | undefined {
  if (!value || value.length > 300) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return undefined;
    const match = /\/job\/([^/]+)\/[1-9][0-9]*(?:\/display\/redirect)?\/?$/.exec(url.pathname);
    if (!match) return undefined;
    const name = decodeURIComponent(match[1]!);
    if (name === branch || name === branch.replaceAll("/", "%2F")) return url.toString();
  } catch {
    return undefined;
  }
  return undefined;
}

export async function readMergeCISignal(
  api: GitHubApi, repository: BranchRepository, hash: string, signal: AbortSignal, result: ReadResult,
  provider?: Provider, pinnedTarget?: string, pinnedRuns: readonly number[] = [],
): Promise<{ signal?: Signal; partial: boolean }> {
  const { host, scope, branch } = repository;
  const options = { scope, signal };
  const base = `/repos/${scope}`;
  let partial = false;
  if (provider !== "actions") {
    result.calls = (result.calls ?? 0) + 1;
    const response = await api.get<unknown>(host, `${base}/commits/${hash}/status?per_page=100`, options);
    const parsed = statuses.safeParse(response.body);
    partial = !parsed.success || !!response.next || parsed.data.statuses.length !== parsed.data.total_count;
    if (!partial && parsed.success) {
      const matches = parsed.data.statuses.filter((status) => status.context === context);
      if (matches.length > 1) return { partial: true };
      const expected = matches[0];
      const target = branchTarget(expected?.target_url, branch);
      if (expected && target && (!pinnedTarget || pinnedTarget === target)) {
        const state = statusState.safeParse(expected.state);
        return state.success ? { signal: { state: state.data, target }, partial: false } : { partial: true };
      }
      if (pinnedTarget) {
        // The combined endpoint hides older entries for a context. Another branch can publish
        // that same context on the SHA while the pinned Jenkins build is still running.
        result.calls++;
        const history = await api.get<unknown>(host, `${base}/commits/${hash}/statuses?per_page=100`, options);
        const entries = statuses.shape.statuses.safeParse(history.body);
        if (!entries.success) return { partial: true };
        const pinned = entries.data.find((status) => status.context === context &&
          branchTarget(status.target_url, branch) === pinnedTarget);
        if (pinned) {
          const state = statusState.safeParse(pinned.state);
          return state.success ? { signal: { state: state.data, target: pinnedTarget }, partial: false } : { partial: true };
        }
        return { partial: !!history.next };
      }
    }
  }
  if (provider === "status") return { partial };
  const query = new URLSearchParams({ event: "push", branch, head_sha: hash, per_page: "100" });
  result.calls = (result.calls ?? 0) + 1;
  try {
    const runs = await api.get<unknown>(host, `${base}/actions/runs?${query}`, options);
    const parsedRuns = pushRuns.safeParse(runs.body);
    if (!parsedRuns.success || runs.next || parsedRuns.data.workflow_runs.length !== parsedRuns.data.total_count) {
      return { partial: true };
    }
    const exact = parsedRuns.data.workflow_runs.filter((run) => run.event === "push" &&
      run.head_branch === branch && run.head_sha.toLowerCase() === hash);
    if (pinnedRuns.some((id) => !exact.some((run) => run.id === id))) return { partial: true };
    if (!exact.length) return { partial };
    const observed = (state: Signal["state"], id: number) => ({
      signal: { state, target: `https://${host}/${scope}/actions/runs/${id}`, actions: true, runIds: exact.map((run) => run.id) }, partial,
    });
    const pending = exact.find((run) => run.status !== "completed");
    if (pending) return observed("pending", pending.id);
    const failures = ["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"];
    const failed = exact.find((run) => failures.includes(run.conclusion ?? ""));
    if (failed) return observed("failure", failed.id);
    const passed = exact.find((run) => run.conclusion === "success");
    if (passed && exact.every((run) => ["success", "neutral", "skipped"].includes(run.conclusion ?? ""))) {
      return observed("success", passed.id);
    }
    // A skipped or neutral run is evidence of a configured workflow, not a passing build.
    return exact.every((run) => ["neutral", "skipped"].includes(run.conclusion ?? "")) ? observed("skipped", exact[0]!.id) : { partial: true };
  } catch (error) {
    // Some repositories and servers do not expose Actions. Keep the status observation.
    if (error instanceof GitHubError && error.kind === "not-found") return { partial };
    if (error instanceof GitHubError && error.kind === "denied") return { partial: true };
    throw error;
  }
}

function observation(repository: BranchRepository, candidate: Candidate): ObservedItem {
  const { sha: hash, pr, phase, target, mergedAt } = candidate;
  const { host, scope } = repository;
  const detail = {
    discovering: "Looking for branch CI",
    waiting: "Branch CI expected · waiting for a report",
    pending: candidate.actions ? "Actions push run pending" : "GitHub reports branch CI pending",
    success: candidate.actions ? "Observed Actions push runs passed" : "GitHub reports branch CI passed",
    failure: candidate.actions ? "Observed Actions push runs did not pass" : "GitHub reports branch CI failed",
    error: "GitHub reports branch CI error",
    unreported: "No branch CI verdict reported",
    "no-signal": "No branch CI signal found",
    skipped: "Observed Actions push runs skipped or neutral",
  }[phase!];
  return {
    key: `merge:${hash}`,
    category: "commits",
    projection: { phase, pr, mergedAt, detail },
    transitionFields: ["phase"],
    ...(phase === "pending" ? { urgency: "passive" as const } : {}),
    summary: {
      what: `PR #${pr} merged`,
      detail,
      quote: `Merge commit ${hash}`,
      url: `https://${host}/${scope}/pull/${pr}`,
      ...(target ? { target } : {}),
    },
  };
}

export async function advanceMergeBuilds(
  api: GitHubApi, repository: BranchRepository, input: Pick<ReadInput<unknown>, "now" | "signal" | "callAllowance">,
  result: ReadResult,
): Promise<{ items: ObservedItem[]; partial: boolean }> {
  const { host, scope, branch } = repository;
  const { now, signal } = input;
  const candidates = readCache(result.cache);
  let partial = false;
  const budget = Math.min(readsPerPoll, (input.callAllowance ?? Infinity) - (result.calls ?? 0));
  const initialCalls = result.calls ?? 0;
  const hasBudget = (needed: number) => (result.calls ?? 0) - initialCalls + needed <= budget && !result.error;
  const expected = () => result.cache[historyKey] !== undefined && now - Number(result.cache[historyKey]) < historyMs;
  const rememberSignal = (observed: Signal) => {
    result.cache[historyKey] = String(now);
    result.cache[historyProviderKey] = observed.actions ? "actions" : "status";
  };
  const readError = (error: unknown) => {
    partial = true;
    if (error instanceof GitHubError && ["auth", "denied", "rate-limit"].includes(error.kind)) {
      result.error = { kind: error.kind, message: error.message, ...(error.retryAfterS !== undefined && { retryAfterS: error.retryAfterS }) };
    }
  };
  const probe = result.cache[probeKey];
  if (probe && probe !== "done" && hasBudget(2)) {
    try {
      const history = await readMergeCISignal(api, repository, probe, signal, result);
      if (history.signal) rememberSignal(history.signal);
    } catch (error) {
      // History is advisory. Failure to seed it must not prevent the branch baseline.
      if (error instanceof GitHubError && error.kind === "rate-limit") {
        result.error = { kind: error.kind, message: error.message, ...(error.retryAfterS !== undefined && { retryAfterS: error.retryAfterS }) };
      }
    }
    if (!result.error) result.cache[probeKey] = "done";
  }
  for (const candidate of candidates.slice()) {
    if (finished(candidate)) continue;
    if (candidate.pr === undefined && now - candidate.observedAt >= attributionMs) {
      candidates.splice(candidates.indexOf(candidate), 1);
      continue;
    }
    if (!hasBudget(candidate.pr === undefined ? 1 : 2)) continue;
    // Rotate the attempted entries, so busy branches and delayed publishers cannot starve later candidates.
    candidates.splice(candidates.indexOf(candidate), 1);
    candidates.push(candidate);
    const base = `/repos/${scope}/commits/${candidate.sha}`;
    try {
      if (candidate.pr === undefined) {
        result.calls = (result.calls ?? 0) + 1;
        const response = await api.get<unknown>(host, `${base}/pulls?per_page=100`, { scope, signal });
        const associated = pulls.safeParse(response.body);
        if (!associated.success || response.next) {
          partial = true;
          continue;
        }
        const matching = associated.data.filter((pr) => pr.merge_commit_sha?.toLowerCase() === candidate.sha &&
          pr.base.ref === branch && pr.base.repo?.full_name.toLowerCase() === scope.toLowerCase() &&
          pr.merged_at && Number.isFinite(Date.parse(pr.merged_at)));
        if (matching.length === 1) {
          candidate.pr = matching[0]!.number;
          candidate.mergedAt = Date.parse(matching[0]!.merged_at!);
          candidate.confirmedAt = now;
          candidate.phase = expected() ? "waiting" : "discovering";
        } else if (matching.length > 1) {
          partial = true;
        }
      } else {
        const knownStatus = expected() && result.cache[historyProviderKey] === "status";
        const provider = candidate.phase === "pending" ? (candidate.actions ? "actions" : "status") :
          knownStatus ? "status" : undefined;
        const read = await readMergeCISignal(api, repository, candidate.sha, signal, result, provider);
        partial ||= read.partial;
        if (read.partial) continue;
        if (read.signal) {
          rememberSignal(read.signal);
          candidate.phase = read.signal.state;
          candidate.target = read.signal.target;
          if (read.signal.actions) candidate.actions = true;
          else delete candidate.actions;
          if (candidate.phase === "pending") candidate.pendingAt ??= now;
        }
        if (!read.signal && candidate.phase !== "pending") candidate.phase = expected() ? "waiting" : "discovering";
        const since = candidate.pendingAt ?? candidate.confirmedAt ?? candidate.observedAt;
        if (candidate.phase === "discovering" && !read.partial && now - since >= mergeCIDiscoveryMs) candidate.phase = "no-signal";
      }
    } catch (error) {
      readError(error);
    }
  }
  for (const candidate of candidates) {
    const since = candidate.pendingAt ?? candidate.confirmedAt ?? candidate.observedAt;
    if (candidate.pr !== undefined && !finished(candidate) && now - since >= verdictMs) candidate.phase = "unreported";
  }
  const retained = candidates.filter((candidate) => !finished(candidate) || now - (candidate.pendingAt ?? candidate.observedAt) < 2 * verdictMs);
  result.cache[cacheKey] = JSON.stringify(retained);
  return { partial, items: retained.filter((candidate) => candidate.pr !== undefined).map((candidate) => observation(repository, candidate)) };
}
