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
const context = "continuous-integration/jenkins/branch";
const sha = z.string().regex(/^[a-f0-9]{40}$/i);
const statusState = z.enum(["pending", "success", "failure", "error"]);
const phase = z.union([statusState, z.enum(["waiting", "unreported"])]);
const candidatesSchema = z.array(z.object({
  sha,
  observedAt: z.number(),
  pr: z.number().int().positive().optional(),
  mergedAt: z.number().optional(),
  phase: phase.optional(),
  target: z.string().optional(),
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

function readCache(cache: Record<string, string>): Candidate[] {
  return candidatesSchema.parse(JSON.parse(cache[cacheKey] ?? "[]"));
}

function finished(candidate: Candidate): boolean {
  return candidate.phase !== undefined && candidate.phase !== "waiting" && candidate.phase !== "pending";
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

function observation(repository: BranchRepository, candidate: Candidate): ObservedItem {
  const { sha: hash, pr, phase, target, mergedAt } = candidate;
  const { host, scope } = repository;
  const detail = {
    waiting: "Waiting for branch CI",
    pending: "GitHub reports branch CI pending",
    success: "GitHub reports branch CI passed",
    failure: "GitHub reports branch CI failed",
    error: "GitHub reports branch CI error",
    unreported: "No branch CI verdict reported",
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
  let remaining = Math.min(readsPerPoll, (input.callAllowance ?? Infinity) - (result.calls ?? 0));
  for (const candidate of candidates.slice()) {
    if (finished(candidate)) continue;
    if (candidate.pr === undefined && now - candidate.observedAt >= attributionMs) {
      candidates.splice(candidates.indexOf(candidate), 1);
      continue;
    }
    if (candidate.pr !== undefined && now - candidate.observedAt >= verdictMs) {
      candidate.phase = "unreported";
      continue;
    }
    if (remaining <= 0 || result.error) continue;
    remaining--;
    result.calls = (result.calls ?? 0) + 1;
    // Rotate the attempted entries, so busy branches and delayed publishers cannot starve later candidates.
    candidates.splice(candidates.indexOf(candidate), 1);
    candidates.push(candidate);
    const base = `/repos/${scope}/commits/${candidate.sha}`;
    try {
      if (candidate.pr === undefined) {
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
          candidate.phase = "waiting";
        } else if (matching.length > 1) {
          partial = true;
        }
      } else {
        const response = await api.get<unknown>(host, `${base}/status?per_page=100`, { scope, signal });
        const parsed = statuses.safeParse(response.body);
        if (!parsed.success || response.next || parsed.data.statuses.length !== parsed.data.total_count) {
          partial = true;
          continue;
        }
        const matches = parsed.data.statuses.filter((status) => status.context === context);
        if (matches.length > 1) {
          partial = true;
          continue;
        }
        const expected = matches[0];
        const target = branchTarget(expected?.target_url, branch);
        if (!expected || !target) continue;
        const state = statusState.safeParse(expected.state);
        if (!state.success) {
          partial = true;
          continue;
        }
        candidate.phase = state.data;
        candidate.target = target;
      }
    } catch (error) {
      partial = true;
      if (error instanceof GitHubError && ["auth", "denied", "rate-limit"].includes(error.kind)) {
        result.error = { kind: error.kind, message: error.message, ...(error.retryAfterS !== undefined && { retryAfterS: error.retryAfterS }) };
      }
    }
  }
  const retained = candidates.filter((candidate) => now - candidate.observedAt < 2 * verdictMs);
  result.cache[cacheKey] = JSON.stringify(retained);
  return { partial, items: retained.filter((candidate) => candidate.pr !== undefined).map((candidate) => observation(repository, candidate)) };
}
