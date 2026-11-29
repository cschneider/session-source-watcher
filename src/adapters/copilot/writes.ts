// SPDX-License-Identifier: Apache-2.0

export interface WatchedSource {
  /** Canonical key, e.g. github.com/owner/repo#42. */
  key: string;
  url: string;
  headRef?: string | undefined;
  /** owner/repo of the head branch; a push matches only this repository. */
  headRepo?: string | undefined;
}

export interface ObservedWrite {
  source: string;
  item: string;
  change: "create" | "update" | "push" | "state";
  version?: string;
}

export const SHELL_TOOLS = new Set(["bash", "shell", "powershell", "zsh", "sh"]);

function prKey(owner: string, repo: string, number: string, host = "github.com"): string {
  return `${host}/${owner}/${repo}#${number}`.toLowerCase();
}

/** Identifiers in GitHub URLs that a mutating call printed or returned. */
function fromUrls(text: string, watched: Map<string, WatchedSource>): ObservedWrite[] {
  const writes: ObservedWrite[] = [];
  const pattern = /https:\/\/([\w.-]+)\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:\/files)?#(issuecomment|pullrequestreview|discussion_r)-?(\d+)/g;
  for (const match of text.matchAll(pattern)) {
    const [, host, owner, repo, number, kind, id] = match;
    const key = prKey(owner!, repo!, number!, host!);
    const source = watched.get(key);
    if (!source) continue;
    const item = kind === "issuecomment" ? `comment:${id}` : kind === "pullrequestreview" ? `review:${id}` : `review-comment:${id}`;
    writes.push({ source: source.url, item, change: "create" });
  }
  return writes;
}

export function commandOf(args: unknown): string {
  if (typeof args === "string") return args;
  const record = args as Record<string, unknown> | null;
  const command = record?.["command"] ?? record?.["cmd"] ?? record?.["script"];
  return typeof command === "string" ? command : "";
}

/**
 * The command with gh wrapper arguments removed, so `helper gh --repo-dir . -- api ...` reads as
 * `gh api ...`: a wrapper's own options end with `--` before the gh arguments.
 */
/**
 * The command with simple shell variables expanded, so `G="helper gh --"; $G pr merge 7` reads
 * as the gh command it runs. Only plain `NAME=value` and `export NAME=value` assignments in the
 * same command are used; anything else is left as written.
 */
export function expandVariables(command: string): string {
  const values = new Map<string, string>();
  let out = "";
  for (const part of command.split(/(&&|\|\||;|\||\n)/)) {
    const assignment = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"$`]*)"|'([^']*)'|([^\s"'$`;&|]*))\s*$/.exec(part);
    if (assignment) values.set(assignment[1]!, assignment[2] ?? assignment[3] ?? assignment[4] ?? "");
    out += part.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (match, name: string) => values.get(name) ?? match);
  }
  return out;
}

export function unwrapGh(command: string): string {
  // Option values may be quoted and contain spaces, e.g. --repo-dir "/tmp/my worktree".
  return command.replace(/\bgh(?:\s+--?[\w-]+(?:[= ](?!-)(?:"[^"]*"|'[^']*'|[^\s;&|"']+))?)*\s+--\s+/g, "gh ");
}

function isMutatingGh(command: string): boolean {
  if (/\bgh\s+pr\s+(comment|review)\b/.test(command)) return true;
  if (/\bgh\s+api\b/.test(command) && /(-X|--method)\s*(POST|PATCH|PUT)\b/i.test(command)) return true;
  if (/\bgh\s+api\b/.test(command) && /\s(-f|-F|--field|--raw-field|--input)\s/.test(command) && !/(-X|--method)\s*GET\b/i.test(command)) return true;
  return false;
}

/** Writes made by a successful tool call, limited to watched sources. */
export function extractWrites(toolName: string, toolArgs: unknown, resultText: string, sources: readonly WatchedSource[]): ObservedWrite[] {
  if (!sources.length) return [];
  const watched = new Map(sources.map((source) => [source.key.toLowerCase(), source]));
  const name = toolName.toLowerCase();
  const writes: ObservedWrite[] = [];

  if (SHELL_TOOLS.has(name)) {
    const command = unwrapGh(expandVariables(commandOf(toolArgs)));
    if (isMutatingGh(command)) {
      const created = fromUrls(resultText, watched);
      writes.push(...created);
      // A review comment or reply also creates a review, named only by its ID in the response.
      const review = /"pull_request_review_id"\s*:\s*(\d+)/.exec(resultText)?.[1];
      if (review) for (const write of created) writes.push({ source: write.source, item: `review:${review}`, change: "create" });
      // gh api responses for edits carry the updated comment as JSON.
      if (/(-X|--method)\s*PATCH\b/i.test(command)) {
        for (const match of resultText.matchAll(/"html_url"\s*:\s*"([^"]+)"[\s\S]*?"updated_at"\s*:\s*"([^"]+)"/g)) {
          for (const write of fromUrls(match[1]!, watched)) writes.push({ ...write, change: "update", version: match[2]! });
        }
      }
    }
    writes.push(...stateWrites(command, resultText, sources));
    return dedupe(writes);
  }

  // GitHub MCP tools that create or update comments and reviews.
  if (/github/.test(name) && /(create|add|update|submit|reply|edit)/.test(name)) {
    const isUpdate = /(update|edit)/.test(name);
    for (const match of resultText.matchAll(/"html_url"\s*:\s*"([^"]+)"/g)) {
      for (const write of fromUrls(match[1]!, watched)) {
        if (!isUpdate) writes.push(write);
        else {
          const updated = /"updated_at"\s*:\s*"([^"]+)"/.exec(resultText)?.[1];
          if (updated) writes.push({ ...write, change: "update", version: updated });
        }
      }
    }
  }
  return dedupe(writes);
}

function dedupe(writes: ObservedWrite[]): ObservedWrite[] {
  const seen = new Set<string>();
  return writes.filter((write) => {
    const key = `${write.source}|${write.item}|${write.change}|${write.version ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A `git push` found in a shell command, to be resolved with git in its directory. */
export interface PushCommand {
  /** Directory the push ran in: a preceding absolute `cd` or `git -C`, if any. */
  dir?: string;
  /** Remote name or URL; absent when git chooses the current branch's push remote. */
  remote?: string;
  /** Local ref that was pushed, such as HEAD or a branch. */
  src: string;
  /** Destination branch; absent for the current branch (`git push`, `git push origin HEAD`). */
  dst?: string;
}

/**
 * Pushes in a command. A push without a refspec, or of HEAD, writes the current branch; it is
 * resolved with git. Dry runs, deletions and bulk pushes are skipped.
 */
/** An absolute directory argument with surrounding quotes removed, or undefined if relative. */
function absoluteDir(word: string | undefined): string | undefined {
  const unquoted = word?.replace(/^(["'])(.*)\1$/, "$2");
  return unquoted && unquoted.startsWith("/") ? unquoted : undefined;
}

export function pushCommands(command: string): PushCommand[] {
  const pushes: PushCommand[] = [];
  let dir: string | undefined;
  for (const segment of command.split(/&&|\|\||;|\|/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    if (words[0] === "cd") {
      dir = absoluteDir(words[1]);
      continue;
    }
    const git = words.indexOf("git");
    if (git < 0) continue;
    let at = git + 1;
    let segmentDir = dir;
    while (words[at] === "-C" && words[at + 1]) {
      segmentDir = absoluteDir(words[at + 1]);
      at += 2;
    }
    if (words[at] !== "push") continue;
    const rest = words.slice(at + 1);
    if (rest.some((word) => /^(-n|--dry-run|-d|--delete|--mirror|--all|--tags)$/.test(word))) continue;
    const args = rest.filter((word) => !word.startsWith("-") && !/^\d?>/.test(word) && !word.startsWith("2>"));
    const [remote, ...specs] = args;
    const where = { ...(segmentDir ? { dir: segmentDir } : {}), ...(remote ? { remote } : {}) };
    if (!specs.length) {
      pushes.push({ ...where, src: "HEAD" });
      continue;
    }
    for (const spec of specs) {
      const clean = spec.replace(/^\+/, "");
      if (clean === "HEAD") {
        pushes.push({ ...where, src: "HEAD" });
        continue;
      }
      const [src, dst] = clean.includes(":") ? [clean.slice(0, clean.lastIndexOf(":")), clean.slice(clean.lastIndexOf(":") + 1)] : [clean, clean];
      const branch = dst.replace(/^refs\/heads\//, "");
      if (!src || !branch || branch === "HEAD" || branch.startsWith("refs/")) continue;
      pushes.push({ ...where, src, dst: branch });
    }
  }
  return pushes;
}

/** host/owner/repo of a git remote URL such as git@github.com:o/r.git or https://github.com/o/r. */
export function remoteRepo(url: string): string | undefined {
  const match = /^(?:[\w+.-]+:\/\/)?(?:[^@/]+@)?([\w.-]+)(?::\d+)?[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match ? `${match[1]}/${match[2]}/${match[3]}`.toLowerCase() : undefined;
}

/** A resolved push matches watched pull requests whose head repository and branch it updated. */
export function pushWrites(repo: string, branch: string, sha: string, sources: readonly WatchedSource[]): ObservedWrite[] {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) return [];
  return sources
    .filter((source) => {
      if (source.headRef !== branch || !source.headRepo) return false;
      const host = source.key.split("/")[0]!;
      return `${host}/${source.headRepo}`.toLowerCase() === repo;
    })
    .map((source) => ({ source: source.url, item: "head", change: "push" as const, version: sha.toLowerCase() }));
}

const STATE_COMMANDS = /\bgh\s+pr\s+(merge|close|reopen|ready)\b/;

/**
 * `gh pr merge|close|reopen|ready` change a pull request's state. The pull request is named by a
 * URL, by a number with `--repo`/`-R`, by `owner/repo#n` in the output, or by a number that only
 * one watched pull request has.
 */
export function stateWrites(command: string, resultText: string, sources: readonly WatchedSource[]): ObservedWrite[] {
  const writes: ObservedWrite[] = [];
  for (const segment of command.split(/&&|\|\||;|\|/)) {
    if (!STATE_COMMANDS.test(segment)) continue;
    const words = segment.trim().split(/\s+/);
    const at = words.findIndex((word, i) => words[i - 1] === "pr" && /^(merge|close|reopen|ready)$/.test(word));
    let repo: string | undefined;
    let target: string | undefined;
    for (let i = at + 1; i < words.length; i++) {
      const word = words[i]!;
      if (word === "--repo" || word === "-R") repo = words[++i];
      else if (word.startsWith("--repo=")) repo = word.slice(7);
      else if (!word.startsWith("-") && target === undefined) target = word;
    }
    const keys = new Set<string>();
    const url = /^https:\/\/([\w.-]+)\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(target ?? "");
    if (url) keys.add(prKey(url[2]!, url[3]!, url[4]!, url[1]!));
    else if (target && /^\d+$/.test(target)) {
      const parts = repo?.split("/") ?? [];
      if (parts.length === 2) keys.add(prKey(parts[0]!, parts[1]!, target));
      else if (parts.length === 3) keys.add(prKey(parts[1]!, parts[2]!, target, parts[0]!));
      else {
        const same = sources.filter((source) => source.key.endsWith(`#${target}`));
        if (same.length === 1) keys.add(same[0]!.key.toLowerCase());
      }
    }
    for (const match of resultText.matchAll(/\b([\w.-]+)\/([\w.-]+)#(\d+)\b/g)) {
      for (const source of sources) if (source.key.toLowerCase().endsWith(`/${match[1]}/${match[2]}#${match[3]}`.toLowerCase())) keys.add(source.key.toLowerCase());
    }
    for (const source of sources) if (keys.has(source.key.toLowerCase())) writes.push({ source: source.url, item: "pr", change: "state" });
  }
  return writes;
}
