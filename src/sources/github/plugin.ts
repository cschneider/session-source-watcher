// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { classify, fingerprint } from "../../core/diff.js";
import { isKindSnapshot, changeFromPullRequest, unavailableSnapshot } from "../../core/evidenceKinds.js";
import type { PullRequestEvidence } from "../../core/evidence.js";
import { POST_MERGE_CI_ITEM, type Urgency } from "../../core/model.js";
import {
  safeStatus, type AccountRef, type Checkpoint, type KnownItem, type ObservedItem, type ReadInput, type ReadResult, type SourceAdapter,
  type StatusItem, type UnitResult,
} from "../../core/source.js";
import { RELEASE } from "../../core/version.js";
import { resolvePaths } from "../../protocol/paths.js";
import { LIMITS } from "../../plugin/host.js";
import { PluginError, type InProcessContext, type InProcessPlugin } from "../../plugin/inProcess.js";
import type { BuiltInPlugin } from "../../plugin/manager.js";
import { check, manifest as manifestSchema, PLUGIN_ERR, type Manifest } from "../../plugin/protocol.js";
import { GitHubApi, GitHubError, githubBudgetKey } from "./api.js";
import { GitHubBranchSource } from "./branch.js";
import { GitHubCommitSource } from "./commit.js";
import { GitHubIssueSource } from "./issue.js";
import { GitHubPullRequestSource } from "./pullRequest.js";
import { GitHubWorkflowRunSource } from "./workflowRun.js";

export const GITHUB = "github";
const TOKEN_TTL_MS = 60_000;
const TOKEN_TIMEOUT_MS = 5_000;
const AUTHORIZE_POLL_MS = 2_000;
const SUMMARY_TEXT = 2000;
/** github.com URLs per type, so tools that route by pattern (the conformance check) pick the right type. */
const URL_PATTERNS: Record<string, string> = {
  "github.pull_request": "^https://github\\.com/[^/]+/[^/]+/pull/\\d+",
  "github.issue": "^https://github\\.com/[^/]+/[^/]+/issues/\\d+",
  "github.branch": "^https://github\\.com/[^/]+/[^/]+/tree/.+",
  "github.workflow_run": "^https://github\\.com/[^/]+/[^/]+/actions/runs/\\d+",
  "github.commit": "^https://github\\.com/[^/]+/[^/]+/commit/[0-9A-Fa-f]{7,40}",
};

/** Sleeping intervals of the types whose watcher setting defaulted to these; `pollSeconds` overrides them. */
const SLEEPING_CADENCE_S: Record<string, number> = { "github.issue": 300, "github.pull_request": 300, "github.workflow_run": 60 };

/**
 * A fingerprint of the GitHub CLI's token for a login on a host, or undefined without one. Local
 * only (no network); the token itself is discarded, never logged, stored or returned, and the
 * fingerprint stays in memory to notice a new sign-in.
 */
export function ghTokenFingerprint(host: string, login: string): Promise<string | undefined> {
  const override = process.env["SSW_GITHUB_TOKEN"];
  if (override) return Promise.resolve(createHash("sha256").update(override).digest("hex").slice(0, 16));
  return new Promise((resolve) => {
    execFile("gh", ["auth", "token", "--hostname", host, "--user", login], { timeout: TOKEN_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        const token = stdout.trim();
        resolve(!error && token ? createHash("sha256").update(token).digest("hex").slice(0, 16) : undefined);
      });
  });
}

/**
 * Accounts the GitHub CLI is signed in with, per host, from its hosts.yml (local; no network, no
 * tokens: only host and login lines are read).
 */
export function ghCliAccounts(): Array<{ host: string; login: string }> {
  const dir = process.env["GH_CONFIG_DIR"] ?? join(process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"), "gh");
  let text: string;
  try {
    text = readFileSync(join(dir, "hosts.yml"), "utf8");
  } catch {
    return [];
  }
  const accounts: Array<{ host: string; login: string }> = [];
  let host: string | undefined;
  let inUsers = false;
  for (const line of text.split("\n")) {
    const top = /^([A-Za-z0-9.-]+):\s*$/.exec(line);
    if (top) {
      host = top[1]!.toLowerCase();
      inUsers = false;
      continue;
    }
    if (/^ {4}users:\s*$/.test(line)) {
      inUsers = true;
      continue;
    }
    const user = /^ {8}([A-Za-z0-9][A-Za-z0-9_-]{0,99}):\s*$/.exec(line);
    if (inUsers && host && user) accounts.push({ host, login: user[1]! });
    else if (/^ {4}\S/.test(line)) inUsers = false;
  }
  return accounts.slice(0, 50);
}

export interface GitHubPluginOptions {
  /** Accounts the GitHub CLI is signed in with; read from its hosts.yml by default. */
  cliAccounts?: () => Array<{ host: string; login: string }>;
  /** The GitHub source types; the five built-in ones by default. */
  sources?: SourceAdapter[];
  /** github-accounts.json; the state directory's by default. */
  accountsFile?: string;
  /** Local token check (a fingerprint, or undefined without a token); replaceable in tests. */
  token?: (host: string, login: string) => Promise<string | undefined>;
}

export function defaultGitHubSources(api = new GitHubApi()): SourceAdapter[] {
  return [
    new GitHubPullRequestSource(api), new GitHubIssueSource(api), new GitHubBranchSource(api),
    new GitHubWorkflowRunSource(api), new GitHubCommitSource(api),
  ] as SourceAdapter[];
}

/** The manifest entry of one GitHub source type, from its adapter. */
function manifestSource(adapter: SourceAdapter): Manifest["sources"][number] {
  const urgency: Record<string, Urgency> = {};
  const removedUrgency: Record<string, Urgency> = {};
  for (const category of adapter.categories) {
    // Used for changes without a per-item urgency: a finish reported when a watch is added, and removals.
    urgency[category] = adapter.urgency(category, { completed: 1 }, "transition");
    removedUrgency[category] = adapter.urgency(category, {}, "removed");
  }
  return {
    type: adapter.type,
    hosts: [...(adapter.hosts ?? ["https://github.com"])],
    urlPatterns: [URL_PATTERNS[adapter.type] ?? "^https://github\\.com/[^/]+/[^/]+"],
    units: adapter.units.map((unit) => ({ ...unit })),
    categories: [...adapter.categories],
    defaults: { cadenceS: SLEEPING_CADENCE_S[adapter.type] ?? adapter.defaults.cadenceS, minCadenceS: adapter.defaults.minCadenceS, until: [...adapter.defaults.until] },
    activePolling: true,
    ...(adapter.batchOwnChanges !== undefined ? { batchOwnChanges: adapter.batchOwnChanges } : {}),
    ...(adapter.readDeadlineS !== undefined ? { readDeadlineS: adapter.readDeadlineS } : {}),
    ...(adapter.maxExpiryS !== undefined ? { maxExpiryS: adapter.maxExpiryS } : {}),
    projectionVersion: adapter.projectionVersion ?? 1,
    urgency,
    removedUrgency,
    ...(adapter.evidenceKind ? { evidence: { kind: adapter.evidenceKind.kind, kindVersion: adapter.evidenceKind.kindVersion } } : {}),
  };
}

type Mapped = { host: string; account: string; covers: string[] };

/** A bounded summary as the protocol accepts it. */
function boundedSummary(summary: Record<string, string | number>): Record<string, string | number> {
  const result: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(summary).slice(0, 50)) {
    if (key.length > 50) continue;
    result[key] = typeof value === "string" ? value.slice(0, SUMMARY_TEXT) : value;
  }
  return result;
}

/**
 * GitHub as a source plugin built into the daemon: the five GitHub source types answer the plugin
 * protocol through an in-memory transport, like any installed plugin. Sign-in stays with the
 * GitHub CLI (`gh auth login`); the watcher never handles tokens.
 */
export class GitHubPlugin implements InProcessPlugin {
  readonly manifest: Manifest;
  private readonly sources = new Map<string, SourceAdapter>();
  private daemonCapabilities: Record<string, boolean> = {};
  /** Hosts and logins the daemon read with, so accounts.describe can name them. */
  private readonly seen = new Map<string, { host: string; account: string }>();
  private readonly tokens = new Map<string, { at: number; fingerprint: Promise<string | undefined> }>();
  /** The token GitHub rejected per host and login; a different one is a new sign-in. */
  private readonly rejected = new Map<string, string | undefined>();
  private readonly accountsFile: string | undefined;
  private readonly tokenOf: (host: string, login: string) => Promise<string | undefined>;
  private readonly cliAccounts: () => Array<{ host: string; login: string }>;

  constructor(options: GitHubPluginOptions = {}) {
    for (const adapter of options.sources ?? defaultGitHubSources()) this.sources.set(adapter.type, adapter);
    this.accountsFile = options.accountsFile;
    this.tokenOf = options.token ?? ghTokenFingerprint;
    this.cliAccounts = options.cliAccounts ?? ghCliAccounts;
    const manifest = {
      protocol: 1,
      name: GITHUB,
      version: /^\d+\.\d+\.\d+/.test(RELEASE) ? RELEASE.replace(/^v/, "") : "0.0.0-dev",
      command: ["node", "built-in"],
      concurrency: 8,
      sources: [...this.sources.values()].map(manifestSource),
    };
    const parsed = check(manifestSchema, manifest, "github manifest");
    if (!parsed.ok) throw new Error(`Invalid built-in GitHub manifest: ${parsed.error}`);
    this.manifest = parsed.value;
  }

  private source(type: unknown): SourceAdapter {
    const adapter = typeof type === "string" ? this.sources.get(type) : undefined;
    if (!adapter) throw new PluginError(PLUGIN_ERR.params, `Unknown source type ${String(type)}`);
    return adapter;
  }

  initialize(params: Record<string, unknown>): unknown {
    this.daemonCapabilities = (params["capabilities"] ?? {}) as Record<string, boolean>;
    return {
      name: this.manifest.name, version: this.manifest.version, sources: this.manifest.sources.map((source) => source.type),
      capabilities: { accountsDescribe: true, authorize: true, hints: true, itemContext: true },
    };
  }

  notify(method: string): void {
    if (method === "accounts.reload") {
      // The user signed in or asks to retry: check tokens again and give rejected ones another read.
      this.tokens.clear();
      this.rejected.clear();
    }
  }

  async handle(method: string, params: Record<string, unknown>, context: InProcessContext): Promise<unknown> {
    try {
      switch (method) {
        case "canonicalize": {
          const adapter = this.source(params["type"]);
          let canonical;
          try {
            canonical = await adapter.canonicalize(params["url"], context.signal);
          } catch (error) {
            throw new PluginError(PLUGIN_ERR.params, error instanceof Error ? error.message : String(error));
          }
          return { key: canonical.key, locator: canonical.locator, url: canonical.url };
        }
        case "resolveAccount": {
          const adapter = this.source(params["type"]);
          const resolved = await adapter.resolveAccount(params["locator"], context.signal);
          const ref: AccountRef = typeof resolved === "string" ? { account: resolved, budgetKey: `${adapter.type}:${resolved}` } : resolved;
          this.remember(params["locator"], ref.account);
          return { account: ref.account, budgetKey: ref.budgetKey };
        }
        case "read":
          return await this.read(params, context);
        case "hints": {
          const adapter = this.source(params["type"]);
          if (!adapter.hints) return { due: [], nextAt: Number(params["now"]) + 3_600_000 };
          const groups = params["groups"] as Array<{ key: string; locator: unknown; account: string; lastReadAt: number }>;
          const result = await adapter.hints(groups, context.signal, Number(params["now"]));
          return { due: result.due.slice(0, 5000), nextAt: Math.max(0, Math.round(result.nextAt)) };
        }
        case "accounts.describe":
          return { accounts: await this.describe() };
        case "authorize":
          return await this.authorize(String(params["account"]), typeof params["server"] === "string" ? params["server"] : undefined,
            String(params["requestId"]), Number(params["deadline"]), context);
        case "shutdown":
          return {};
        default:
          throw new PluginError(PLUGIN_ERR.method, `Unknown method ${method}`);
      }
    } catch (error) {
      if (error instanceof GitHubError) {
        if (error.kind === "auth") throw new PluginError(PLUGIN_ERR.signIn, error.message);
        if (error.kind === "not-found") throw new PluginError(PLUGIN_ERR.notFound, error.message);
        if (error.kind === "rate-limit") throw new PluginError(PLUGIN_ERR.rateLimited, error.message, error.retryAfterS ? { retryAfterS: error.retryAfterS } : undefined);
      }
      throw error;
    }
  }

  private hostOf(locator: unknown): string {
    return typeof (locator as { host?: unknown })?.host === "string" ? ((locator as { host: string }).host).toLowerCase() : "github.com";
  }

  private remember(locator: unknown, account: string): void {
    const host = this.hostOf(locator);
    const key = githubBudgetKey(host, account);
    if (!this.seen.has(key) && this.seen.size < 1000) this.seen.set(key, { host, account });
  }

  private async read(params: Record<string, unknown>, context: InProcessContext): Promise<unknown> {
    const adapter = this.source(params["type"]);
    const account = String(params["account"]);
    this.remember(params["locator"], account);
    const contextItems = (params["itemContext"] ?? []) as Array<{ key: string; unit: string; projection: Record<string, unknown>; summary: Record<string, string | number> }>;
    const known = new Map<string, KnownItem & { summary: Record<string, string | number> }>();
    for (const item of contextItems) {
      known.set(item.key, { key: item.key, unit: item.unit, revision: 0, fingerprint: fingerprint(item.projection), projection: item.projection, summary: item.summary, missingCount: 0 });
    }
    for (const item of (params["items"] ?? []) as Array<{ key: string; unit: string; version?: string; fingerprint: string }>) {
      const stored = known.get(item.key);
      known.set(item.key, { key: item.key, unit: item.unit, revision: 0, fingerprint: item.fingerprint, version: item.version,
        projection: stored?.projection ?? {}, summary: stored?.summary ?? {}, missingCount: 0 });
    }
    const checkpoints = new Map<string, Checkpoint>(Object.entries((params["checkpoints"] ?? {}) as Record<string, { coverage: Checkpoint["coverage"]; cursor?: string; lastFullAt?: number }>)
      // A plugin does not see when the daemon reads a unit next.
      .map(([unit, checkpoint]) => [unit, { unit, ...checkpoint, nextDueAt: Number.POSITIVE_INFINITY }]));
    const now = Number(params["now"]);
    const input: ReadInput<unknown> = {
      key: String(params["key"]),
      locator: params["locator"],
      account,
      dueUnits: params["dueUnits"] as string[],
      categories: params["categories"] as string[],
      items: known,
      checkpoints,
      cache: { ...(params["cache"] as Record<string, string>) },
      final: params["final"] === true,
      cadenceS: Number(params["cadenceS"]),
      now,
      structured: params["structured"] === true,
      ...(typeof params["postMergeCI"] === "boolean" ? { postMergeCI: params["postMergeCI"] } : {}),
      snapshotRequired: params["snapshotRequired"] === true,
      startedAt: Number(params["startedAt"] ?? now),
      signal: context.signal,
      deadline: Number(params["deadline"]),
      ...(params["callAllowance"] !== undefined ? { callAllowance: Number(params["callAllowance"]) } : {}),
    };
    const result = await adapter.read(input);
    // A cancelled read is answered as cancelled, whatever the source made of the aborted requests.
    if (context.signal.aborted) throw new PluginError(PLUGIN_ERR.cancelled, "Cancelled");
    if (!result.error) this.rejected.delete(`${this.hostOf(params["locator"])}/${account}`);
    if (result.error?.kind === "auth") {
      // Remember the rejected token, so accounts.describe reports sign-in until it changes.
      const host = this.hostOf(params["locator"]);
      this.tokens.delete(`${host}/${account}`);
      this.rejected.set(`${host}/${account}`, await this.token(host, account));
    }
    return this.toProtocol(adapter, input, known, result, account);
  }

  /** A read result as the plugin protocol carries it. */
  private toProtocol(adapter: SourceAdapter, input: ReadInput<unknown>, known: Map<string, KnownItem & { summary: Record<string, string | number> }>,
    result: ReadResult, account: string): unknown {
    const itemUrgency = this.daemonCapabilities["itemUrgency"] === true;
    const units: Record<string, unknown> = {};
    // Items after this read, for the status: stored items overlaid with what the read returned.
    const after = new Map<string, StatusItem>([...known].map(([key, item]) => [key, { projection: item.projection, summary: item.summary }]));
    const categoryOf = new Map<string, string>([...known].map(([key, item]) => [key, String(item.summary["category"] ?? "")]));
    for (const [unit, outcome] of Object.entries(result.units)) {
      // GitHub reads some units early, such as a pull request's comments when a notification
      // wakes it; the protocol takes due units only, and the others are read when they are due.
      if (!input.dueUnits.includes(unit)) continue;
      if (outcome.outcome === "failed") {
        // The protocol's failed outcome carries no items; the read's own error keeps its kind.
        units[unit] = { outcome: "failed", error: outcome.error.slice(0, 2000) };
        continue;
      }
      if (!("items" in outcome)) {
        units[unit] = outcome;
        continue;
      }
      if (outcome.outcome === "full") for (const [key, item] of known) if (item.unit === unit) after.delete(key);
      let items = outcome.items.filter((item) => Buffer.byteLength(JSON.stringify(item.projection)) <= LIMITS.maxProjectionBytes);
      let partial = items.length < outcome.items.length;
      if (items.length > LIMITS.maxItems) {
        // The rest arrives with later reads; a partial read never advances a cursor.
        items = items.slice(0, LIMITS.maxItems);
        partial = true;
      }
      const converted = items.map((item) => this.item(adapter, item, known.get(item.key), account, itemUrgency));
      for (const item of items) {
        after.set(item.key, { projection: item.projection, summary: item.summary });
        categoryOf.set(item.key, item.category);
      }
      if (!partial && outcome.outcome === "partial" && result.terminal && !result.error && unit !== POST_MERGE_CI_ITEM) {
        // A finished source whose unit GitHub never lists completely (a run's job count that
        // never matches): what was read is final. A delta keeps unread items and lets the
        // daemon confirm the finish, as the GitHub source always did.
        units[unit] = { outcome: "delta", items: converted, cursor: input.checkpoints.get(unit)?.cursor ?? "final" };
        continue;
      }
      units[unit] = partial
        ? { outcome: "partial", items: converted }
        : { ...outcome, items: converted } as UnitResult;
    }
    // GitHub reads only units of categories some watch selected; the others have nothing to report.
    for (const unit of adapter.units) {
      if (units[unit.name] === undefined && input.dueUnits.includes(unit.name) && !input.categories.includes(unit.category) && !result.error) {
        units[unit.name] = { outcome: "unchanged" };
      }
    }
    const status = adapter.status ? safeStatus(adapter.status(after)) : safeStatus(result.status);
    let evidence = result.evidence;
    if (evidence && !isKindSnapshot(evidence)) evidence = changeFromPullRequest(evidence as PullRequestEvidence);
    if (!evidence && input.structured && adapter.evidenceKind && adapter.type === "github.pull_request") {
      // A structured pull request watch always gets evidence, possibly unavailable.
      evidence = unavailableSnapshot(adapter.evidenceKind.kind, adapter.evidenceKind.kindVersion, input.now, "read-failed");
    }
    return {
      units,
      cache: Object.fromEntries(Object.entries(result.cache).filter(([key, value]) => key.length <= 200 && value.length <= 4000)),
      ...(result.nextDueS ? { nextDueS: Object.fromEntries(Object.entries(result.nextDueS).map(([unit, s]) => [unit, Math.max(0, Math.min(86_400, Math.round(s)))])) } : {}),
      ...(status ? { status } : {}),
      ...(evidence ? { evidence } : {}),
      ...(result.terminal ? { terminal: result.terminal } : {}),
      ...(result.postMergeCIPending ? { postMergeCIPending: true } : {}),
      ...(result.terminalEvent ? { terminalEvent: { category: result.terminalEvent.category, summary: boundedSummary(result.terminalEvent.summary) } } : {}),
      ...(result.terminal ? this.finishedReport(adapter, after, categoryOf, status) : {}),
      ...(result.calls !== undefined ? { calls: Math.min(10_000, result.calls) } : {}),
      ...(result.rateLimit ? { rateLimit: result.rateLimit } : {}),
      ...(result.error ? { error: { kind: result.error.kind, message: result.error.message.slice(0, 500),
        ...(result.error.retryAfterS ? { retryAfterS: Math.max(1, Math.min(86_400, Math.round(result.error.retryAfterS))) } : {}) } } : {}),
    };
  }

  /**
   * What a watch added after the source finished is told: the items GitHub reports for a finished
   * run or commit (the run and its failing jobs, the combined checks), at their urgency, so a
   * failure stays urgent and names what failed.
   */
  private finishedReport(adapter: SourceAdapter, items: ReadonlyMap<string, StatusItem>, categoryOf: ReadonlyMap<string, string>,
    status: { summary?: string } | undefined): { finishedReport?: unknown } {
    const keys = adapter.baselineItems?.(items) ?? [];
    const selected = keys.map((key) => ({ key, item: items.get(key), category: categoryOf.get(key) ?? "" }))
      .filter((entry): entry is { key: string; item: StatusItem; category: string } => !!entry.item && adapter.categories.includes(entry.category));
    const [primary, ...others] = selected;
    if (!primary) return {};
    const rank: Record<Urgency, number> = { passive: 0, low: 1, batched: 2, immediate: 3 };
    const urgency = selected.map((entry) => adapter.urgency(entry.category, entry.item.summary, "existing"))
      .reduce((best, next) => rank[next] > rank[best] ? next : best, "passive" as Urgency);
    const names = others.map((entry) => String(entry.item.summary["what"] ?? entry.key)).filter(Boolean);
    // Without failing items of their own (a commit's combined checks), the status names what failed.
    const failing = names.length ? `failing: ${names.slice(0, 10).join(", ")}${names.length > 10 ? `, ${names.length - 10} more` : ""}`
      : /failing: /.test(status?.summary ?? "") ? status!.summary!.slice(status!.summary!.indexOf("failing: ")) : undefined;
    const summary = boundedSummary({ ...primary.item.summary, ...(failing ? { quote: failing } : {}) });
    delete summary["category"];
    return { finishedReport: { category: primary.category, summary, urgency: urgency === "passive" ? "batched" : urgency } };
  }

  /** One observed item with the urgency and own-change rules GitHub applies to it. */
  private item(adapter: SourceAdapter, item: ObservedItem, prior: (KnownItem & { summary: Record<string, string | number> }) | undefined,
    account: string, itemUrgency: boolean): ObservedItem {
    const summary = boundedSummary(item.summary);
    const kind = classify(prior && Object.keys(prior.projection).length ? { projection: prior.projection, removed: false } : undefined, item);
    const keep = item.keepOwnUrgency || adapter.keepsOwnUrgency?.({ category: item.category, kind, summary });
    const { actor, version, ...rest } = item;
    return {
      ...rest,
      // The protocol has no empty actors or versions: an empty value means none.
      ...(actor ? { actor: actor.slice(0, 200) } : {}),
      ...(version ? { version: version.slice(0, 200) } : {}),
      summary,
      ...(keep ? { keepOwnUrgency: true } : {}),
      ...(itemUrgency ? { urgency: item.key === POST_MERGE_CI_ITEM && item.urgency
        ? item.urgency : adapter.urgency(item.category, summary, kind) } : {}),
    };
  }

  /** github-accounts.json: scopes (`host`, `host/owner`, `host/owner/repo`) mapped to logins. */
  private mapped(): Map<string, Mapped> {
    const result = new Map<string, Mapped>();
    let map: Record<string, unknown> = {};
    try {
      const file = this.accountsFile ?? join(resolvePaths().stateDir, "github-accounts.json");
      map = (JSON.parse(readFileSync(file, "utf8")) as { accounts?: Record<string, unknown> }).accounts ?? {};
    } catch {
      return result;
    }
    for (const [scope, login] of Object.entries(map)) {
      if (typeof login !== "string") continue;
      const host = scope.split("/")[0]!.toLowerCase();
      const key = githubBudgetKey(host, login);
      const entry = result.get(key) ?? { host, account: login, covers: [] };
      entry.covers.push(scope);
      result.set(key, entry);
    }
    return result;
  }

  private token(host: string, login: string, now = Date.now()): Promise<string | undefined> {
    const key = `${host}/${login}`;
    let cached = this.tokens.get(key);
    if (!cached || now - cached.at >= TOKEN_TTL_MS) {
      cached = { at: now, fingerprint: this.tokenOf(host, login).catch(() => "unknown") };
      this.tokens.set(key, cached);
    }
    return cached.fingerprint;
  }

  /** Every account the plugin knows (mapped, signed in with the CLI, or read with), with a local token check each. */
  private known(): Map<string, Mapped> {
    const accounts = new Map<string, Mapped>(this.mapped());
    for (const cli of this.cliAccounts()) {
      const key = githubBudgetKey(cli.host, cli.login);
      if (!accounts.has(key)) accounts.set(key, { host: cli.host, account: cli.login, covers: [] });
    }
    for (const [key, seen] of this.seen) if (!accounts.has(key)) accounts.set(key, { ...seen, covers: [] });
    return accounts;
  }

  private async describe(): Promise<unknown[]> {
    const accounts = this.known();
    return Promise.all([...accounts.entries()].slice(0, 100).map(async ([budgetKey, entry]) => {
      const token = await this.token(entry.host, entry.account);
      const key = `${entry.host}/${entry.account}`;
      const rejected = this.rejected.has(key) && this.rejected.get(key) === token;
      const command = ["gh", "auth", "login", "--hostname", entry.host];
      const signIn = `run "gh auth login --hostname ${entry.host}" as ${entry.account}`;
      return {
        account: entry.account,
        label: `${entry.host}/${entry.account}`,
        server: entry.host,
        budgetKey,
        ...(entry.covers.length ? { covers: [...entry.covers].sort().slice(0, 100) } : {}),
        state: token && !rejected ? "ready" : "signin_required",
        message: !token ? `No GitHub CLI token for ${entry.account} on ${entry.host}; ${signIn}.`
          : rejected ? `GitHub rejected the GitHub CLI token for ${entry.account} on ${entry.host}; ${signIn}.` : "GitHub CLI token present",
        signIn: { authorize: true, command, help: `Sign in with the GitHub CLI as ${entry.account}; the watcher never handles tokens.` },
      };
    }));
  }

  /**
   * Sign-in is the GitHub CLI's: show the command, then wait until the CLI has a token for the
   * account on one of its hosts, or on the connection's own host when the daemon names it.
   */
  private async authorize(account: string, server: string | undefined, requestId: string, deadline: number, context: InProcessContext): Promise<unknown> {
    const hosts = [...new Set([...this.known().values()].filter((entry) => entry.account === account).map((entry) => entry.host))]
      .filter((host) => server === undefined || host.toLowerCase() === server.toLowerCase());
    if (!hosts.length) throw new PluginError(PLUGIN_ERR.params, `Unknown GitHub account ${account}; map it in github-accounts.json or sign in with gh auth login`);
    for (const host of hosts) {
      context.notify("authorize.progress", { requestId, step: { kind: "command", argv: ["gh", "auth", "login", "--hostname", host],
        message: `Sign in as ${account} on ${host}; the watcher never handles tokens.` } });
    }
    context.notify("authorize.progress", { requestId, step: { kind: "waiting", message: "Waiting for the GitHub CLI sign-in" } });
    for (;;) {
      this.tokens.clear();
      const tokens = await Promise.all(hosts.map((host) => this.token(host, account)));
      if (tokens.some((token, index) => token && token !== this.rejected.get(`${hosts[index]}/${account}`))) {
        for (const host of hosts) this.rejected.delete(`${host}/${account}`);
        context.notify("authorize.progress", { requestId, step: { kind: "done" } });
        return { account, state: "ready" };
      }
      if (context.signal.aborted) throw new PluginError(PLUGIN_ERR.cancelled, "Cancelled");
      if (Date.now() + AUTHORIZE_POLL_MS >= deadline) return { account, state: "failed", message: "No GitHub CLI sign-in before the deadline" };
      await new Promise((resolve) => setTimeout(resolve, AUTHORIZE_POLL_MS).unref?.());
    }
  }
}

/** GitHub as the daemon's built-in source plugin. */
export function githubBuiltIn(options: GitHubPluginOptions = {}): BuiltInPlugin {
  return { plugin: new GitHubPlugin(options), label: "GitHub", signIn: "gh auth login --hostname <host>" };
}
