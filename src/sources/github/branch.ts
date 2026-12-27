// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import type { Canonical, IconPart, ReadInput, ReadResult, ReadUnit, SourceAdapter, StatusItem, SourceStatus } from "../../core/source.js";
import type { AccountRef } from "../../core/source.js";
import { GitHubApi, GitHubError, githubBudgetKey } from "./api.js";
import { advanceMergeBuilds, rememberBranchAdvance, rememberBranchBaseline, type BranchRepository } from "./branchBuilds.js";

interface BranchLocator {
  host: string;
  owner: string;
  repo: string;
  branch: string;
}

const UNIT = "head";
const ITEM = "branch";
const CATEGORY = "commits";
const sha = z.string().regex(/^[a-f0-9]{40}$/i);
const refs = z.array(z.object({ ref: z.string(), object: z.object({ type: z.string(), sha }) }));

function encodeBranch(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

function branchUrl({ host, owner, repo, branch }: BranchLocator): string {
  return `https://${host}/${owner}/${repo}/tree/${encodeBranch(branch)}`;
}

export class GitHubBranchSource implements SourceAdapter<BranchLocator> {
  readonly type = "github.branch";
  readonly categories = [CATEGORY] as const;
  readonly units: readonly ReadUnit[] = [{ name: UNIT, category: CATEGORY, model: "snapshot" }];
  readonly defaults = { cadenceS: 300, minCadenceS: 30, until: [] } as const;
  readonly hosts = ["https://github.com"];
  readonly icon: readonly IconPart[] = [
    { shape: "path", attrs: { d: "M4 5v6M12 5c0 3-3 4-8 4" } },
    { shape: "circle", attrs: { cx: 4, cy: 3, r: 2 } },
    { shape: "circle", attrs: { cx: 4, cy: 13, r: 2 } },
    { shape: "circle", attrs: { cx: 12, cy: 3, r: 2 } },
  ];

  constructor(private readonly api: GitHubApi = new GitHubApi()) {}

  canonicalize(input: unknown): Canonical<BranchLocator> {
    // Parse the raw path so URL dot-segment normalization cannot change the ref being watched.
    const match = typeof input === "string"
      ? /^(?:https:\/\/)?([a-z0-9.-]+\.[a-z]{2,})\/([\w.-]+)\/([\w.-]+)\/tree\/([^?#]+?)(?:\/)?(?:[?#].*)?$/i.exec(input)
      : null;
    if (!match || [".", ".."].some((dot) => match[2] === dot || match[3] === dot)) throw new Error("Expected an HTTPS GitHub branch URL (/owner/repo/tree/<branch>).");
    let branch: string;
    try { branch = decodeURIComponent(match[4]!); }
    catch { throw new Error("Invalid URL encoding in GitHub branch name."); }
    if (branch === "@" || branch.startsWith("-") || branch.endsWith(".") || branch.includes("..") || branch.includes("@{")
      || /[\u0000-\u0020\u007f~^:?*\[\\]/.test(branch)
      || branch.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))) {
      throw new Error("Invalid GitHub branch name.");
    }
    const locator: BranchLocator = { host: match[1]!.toLowerCase(), owner: match[2]!, repo: match[3]!, branch };
    const { host, owner, repo } = locator;
    return { key: `${host}/${owner.toLowerCase()}/${repo.toLowerCase()}/tree/${branch}`, locator, url: branchUrl(locator) };
  }

  async resolveAccount({ host, owner, repo }: BranchLocator): Promise<AccountRef> {
    const account = await this.api.login(host, `${owner}/${repo}`);
    return { account, budgetKey: githubBudgetKey(host, account) };
  }

  status(items: ReadonlyMap<string, StatusItem>): SourceStatus | undefined {
    const head = items.get(ITEM)?.projection["head"];
    if (head === undefined) return undefined;
    if (head === null) return { state: "missing", label: "Branch missing", turn: "others", tone: "attention", icon: this.icon };
    if (typeof head === "string") {
      const latest = [...items.values()]
        .filter((item) => typeof item.summary["detail"] === "string" && typeof item.projection["mergedAt"] === "number")
        .sort((a, b) => Number(b.projection["mergedAt"]) - Number(a.projection["mergedAt"]))[0];
      const summary = latest ? `${latest.summary["what"]} · ${latest.summary["detail"]}` : head;
      return { state: "present", label: "Branch present", summary, turn: "others", tone: "active", icon: this.icon };
    }
    return undefined;
  }

  urgency(_category: string, _summary: Record<string, string | number>, kind: string) {
    return kind === "removed" ? "passive" : "immediate";
  }

  async read(input: ReadInput<BranchLocator>): Promise<ReadResult> {
    const { locator, signal, cache } = input;
    if (!input.dueUnits.includes(UNIT)) return { units: {}, cache };
    const { host, owner, repo, branch } = locator;
    const scope = `${owner}/${repo}`;
    const base = `/repos/${scope}`;
    const url = branchUrl(locator);
    const result: ReadResult = { units: {}, cache, calls: 1 };
    try {
      // Unlike an exact-ref 404, a complete successful prefix lookup can establish absence.
      const response = await this.api.get<unknown>(host, `${base}/git/matching-refs/heads/${encodeBranch(branch)}`, { scope, signal });
      const parsed = refs.safeParse(response.body);
      if (!parsed.success) throw new GitHubError("server", "Invalid GitHub matching refs response.");
      const exact = parsed.data.filter((ref) => ref.ref === `refs/heads/${branch}`);
      if (exact.length > 1 || (exact[0] && exact[0].object.type !== "commit") || (!exact.length && response.next)) {
        throw new GitHubError("server", "GitHub matching refs response could not establish the branch head.");
      }
      const head = exact[0]?.object.sha.toLowerCase() ?? null;
      const before = input.items.get(ITEM)?.projection["head"];
      const repository: BranchRepository = { host, scope, branch };
      if (typeof before === "string") rememberBranchBaseline(before, result.cache);
      else if (head) rememberBranchBaseline(head, result.cache);
      let what = "branch head";
      let link = url;
      let quote: string | undefined;
      let rangeIncomplete = false;
      if (typeof before === "string" && head === null) {
        what = "branch deleted";
        link = `https://${host}/${scope}/commit/${before}`;
      } else if (before === null && head !== null) {
        what = "branch created or restored";
        link = `https://${host}/${scope}/commit/${head}`;
      } else if (typeof before === "string" && head !== null && before !== head) {
        what = "branch updated";
        link = `https://${host}/${scope}/compare/${before}...${head}`;
        result.calls = 2;
        try {
          const compare = await this.api.get<{ status?: unknown; commits?: unknown; total_commits?: unknown }>(
            host, `${base}/compare/${before}...${head}?per_page=50`, { scope, signal },
          );
          if (compare.body?.status === "behind" || compare.body?.status === "diverged") what = "branch force-pushed";
          else if (compare.body?.status !== "ahead") quote = "Could not determine whether this update was a force-push.";
          else if (!rememberBranchAdvance(compare.body, head, input.now, result.cache)) {
            rangeIncomplete = true;
            quote = "Post-merge CI coverage is limited: the full commit range could not be queued.";
          }
        } catch (error) {
          if (!(error instanceof GitHubError || error instanceof SyntaxError)) throw error;
          quote = "Could not determine whether this update was a force-push.";
          if (error instanceof GitHubError && error.kind === "not-found") link = `https://${host}/${scope}/commit/${head}`;
          if (error instanceof GitHubError && error.kind === "rate-limit") {
            result.error = { kind: error.kind, message: error.message, ...(error.retryAfterS !== undefined ? { retryAfterS: error.retryAfterS } : {}) };
          }
        }
      }
      const branchItem = {
        key: ITEM, category: CATEGORY, version: head ?? "missing", projection: { head }, transitionFields: ["head"],
        summary: { what, detail: head ?? "missing", url: link, ...(quote ? { quote } : {}) },
      };
      const builds = await advanceMergeBuilds(this.api, repository, input, result);
      result.units[UNIT] = {
        outcome: rangeIncomplete || builds.partial ? "partial" : "full",
        items: [branchItem, ...builds.items],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.error = { kind: error instanceof GitHubError ? error.kind : "server", message,
        ...(error instanceof GitHubError && error.retryAfterS !== undefined ? { retryAfterS: error.retryAfterS } : {}) };
      result.units[UNIT] = { outcome: "failed", error: message };
    }
    if (this.api.rateLimit) result.rateLimit = this.api.rateLimit;
    return result;
  }
}
