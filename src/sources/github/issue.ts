// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { stableStringify } from "../../core/diff.js";
import type { Urgency } from "../../core/model.js";
import type { AccountRef, HintGroup, HintResult, IconPart, ObservedItem, ReadInput, ReadResult, ReadUnit, SourceAdapter, SourceStatus, StatusItem, UnitResult } from "../../core/source.js";
import { GitHubApi, GitHubError, githubBudgetKey, type GitHubResponse } from "./api.js";
import { unavailableSnapshot, type FieldValue, type KindSnapshot } from "../../core/evidenceKinds.js";

/** Issue evidence of a read that could not verify the issue; GitHub never has priority or due date. */
function issueGap(observedAt: number, coverage: "unknown" | "unavailable", reason: string): KindSnapshot {
  const snapshot = unavailableSnapshot("issue", 1, observedAt, reason);
  for (const field of Object.keys(snapshot)) {
    if (field === "priority" || field === "dueDate") snapshot[field] = { coverage: "unavailable", reason: "unsupported" };
    else if (!["kind", "kindVersion", "observedAt"].includes(field)) snapshot[field] = { coverage, reason };
  }
  return snapshot;
}

export interface IssueLocator {
  host: string;
  owner: string;
  repo: string;
  number: number;
}

type Json = Record<string, unknown>;
const LIMIT = 2000;
const MAX_PAGES = 10;
const OVERLAP_MS = 60_000;
const FULL_RECONCILE_MS = 24 * 60 * 60_000;
const TIMELINE_TYPES: Record<string, string> = {
  AssignedEvent: "assigned", UnassignedEvent: "unassigned", LabeledEvent: "labeled",
  UnlabeledEvent: "unlabeled", MilestonedEvent: "milestoned", DemilestonedEvent: "demilestoned",
  ClosedEvent: "closed", ReopenedEvent: "reopened", RenamedTitleEvent: "renamed",
  CrossReferencedEvent: "cross-referenced",
  ReferencedEvent: "referenced", MentionedEvent: "mentioned", SubscribedEvent: "subscribed",
  UnsubscribedEvent: "unsubscribed", LockedEvent: "locked", UnlockedEvent: "unlocked",
  PinnedEvent: "pinned", UnpinnedEvent: "unpinned", TransferredEvent: "transferred",
  ConnectedEvent: "connected", DisconnectedEvent: "disconnected",
  MarkedAsDuplicateEvent: "marked_as_duplicate", UnmarkedAsDuplicateEvent: "unmarked_as_duplicate",
};
const TIMELINE_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $since: DateTime!, $after: String) {
  repository(owner: $owner, name: $repo) { issue(number: $number) {
    timelineItems(first: 100, since: $since, after: $after) {
      nodes {
        __typename
        ... on Node { id }
        ... on UniformResourceLocatable { url }
        ... on AssignedEvent { createdAt actor { login } assignee { ... on User { login } } }
        ... on UnassignedEvent { createdAt actor { login } assignee { ... on User { login } } }
        ... on LabeledEvent { createdAt actor { login } label { name } }
        ... on UnlabeledEvent { createdAt actor { login } label { name } }
        ... on MilestonedEvent { createdAt actor { login } milestoneTitle }
        ... on DemilestonedEvent { createdAt actor { login } milestoneTitle }
        ... on ClosedEvent { createdAt actor { login } }
        ... on ReopenedEvent { createdAt actor { login } }
        ... on RenamedTitleEvent { createdAt actor { login } previousTitle currentTitle }
        ... on CrossReferencedEvent { createdAt actor { login } source { ... on Issue { title url } ... on PullRequest { title url } } }
        ... on ReferencedEvent { createdAt actor { login } }
        ... on MentionedEvent { createdAt actor { login } }
        ... on SubscribedEvent { createdAt actor { login } }
        ... on UnsubscribedEvent { createdAt actor { login } }
        ... on LockedEvent { createdAt actor { login } }
        ... on UnlockedEvent { createdAt actor { login } }
        ... on PinnedEvent { createdAt actor { login } }
        ... on UnpinnedEvent { createdAt actor { login } }
        ... on TransferredEvent { createdAt actor { login } }
        ... on ConnectedEvent { createdAt actor { login } }
        ... on DisconnectedEvent { createdAt actor { login } }
        ... on MarkedAsDuplicateEvent { createdAt actor { login } }
        ... on UnmarkedAsDuplicateEvent { createdAt actor { login } }
      }
      pageInfo { endCursor hasNextPage }
    }
  } }
}`;
const UNITS: readonly ReadUnit[] = [
  { name: "state", category: "state", model: "snapshot" },
  { name: "comments", category: "comments", model: "snapshot" },
  { name: "activity", category: "activity", model: "snapshot" },
];
const ISSUE_ICONS: Record<"open" | "closed" | "completed" | "notPlanned", IconPart[]> = {
  open: [
    { shape: "circle", attrs: { cx: 8, cy: 8, r: 6 } },
    { shape: "line", attrs: { x1: 8, y1: 4.5, x2: 8, y2: 8.5 } },
    { shape: "line", attrs: { x1: 8, y1: 11.2, x2: 8.01, y2: 11.2 } },
  ],
  closed: [
    { shape: "circle", attrs: { cx: 8, cy: 8, r: 6 } },
  ],
  completed: [
    { shape: "circle", attrs: { cx: 8, cy: 8, r: 6 } },
    { shape: "path", attrs: { d: "M5 8l2 2 4-4" } },
  ],
  notPlanned: [
    { shape: "circle", attrs: { cx: 8, cy: 8, r: 6 } },
    { shape: "line", attrs: { x1: 4, y1: 12, x2: 12, y2: 4 } },
  ],
};
const object = (value: unknown): Json | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
const string = (value: unknown): string => typeof value === "string" ? value : "";
const timestamp = (value: unknown): number | undefined => {
  const parsed = Date.parse(string(value));
  return Number.isFinite(parsed) ? parsed : undefined;
};
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const bounded = (value: string) => ({ body: value.slice(0, LIMIT), bodyHash: hash(value) });
const login = (value: unknown): string => string(object(value)?.["login"]);
const id = (value: unknown): string => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? String(value) : "";

// Follow only the query of a matching endpoint, always through the configured API base.
function pagePath(next: string, endpoint: string): string | undefined {
  try {
    const url = new URL(next);
    const issueEndpoint = /^\/repos\/[^/]+\/[^/]+\/issues\/([1-9]\d*)\/(comments|timeline)$/.exec(endpoint);
    const repositoryEndpoint = /^(?:\/api\/v3)?\/repositories\/\d+\/issues\/([1-9]\d*)\/(comments|timeline)$/.exec(url.pathname);
    const matchesRepositoryEndpoint = issueEndpoint && repositoryEndpoint
      && issueEndpoint[1] === repositoryEndpoint[1] && issueEndpoint[2] === repositoryEndpoint[2];
    if ((!url.pathname.endsWith(endpoint) && !matchesRepositoryEndpoint) || !url.search || url.username || url.password) return undefined;
    return endpoint + url.search;
  } catch { return undefined; }
}

export function parseIssueUrl(input: string): IssueLocator {
  let url: URL;
  try { url = new URL(input.includes("://") ? input : `https://${input}`); }
  catch { throw new Error(`Not an issue URL: ${input}`); }
  const match = /^\/([\w.-]+)\/([\w.-]+)\/issues\/([1-9]\d*)\/?$/.exec(url.pathname);
  if (url.protocol !== "https:" || !match || url.username || url.password || !Number.isSafeInteger(Number(match[3]))) {
    throw new Error(`Not an issue URL: ${input}`);
  }
  return { host: url.host.toLowerCase(), owner: match[1]!, repo: match[2]!, number: Number(match[3]) };
}

function stateItems(value: unknown): ObservedItem[] | undefined {
  const issue = object(value);
  if (!issue || Object.hasOwn(issue, "pull_request") || !["open", "closed"].includes(string(issue["state"]))
    || typeof issue["title"] !== "string" || !(issue["body"] === null || typeof issue["body"] === "string")
    || !timestamp(issue["updated_at"]) || typeof issue["html_url"] !== "string"
    || !Array.isArray(issue["labels"]) || !Array.isArray(issue["assignees"])
    || !(issue["milestone"] === null || object(issue["milestone"]))) return undefined;
  const labels = issue["labels"].map((item) => string(object(item)?.["name"]));
  const assignees = issue["assignees"].map(login);
  const milestone = object(issue["milestone"]);
  if (labels.some((v) => !v) || assignees.some((v) => !v)
    || (milestone && (typeof milestone["title"] !== "string" || !id(milestone["number"])))
    || !(issue["state_reason"] === null || typeof issue["state_reason"] === "string")) return undefined;
  const reason = string(issue["state_reason"]);
  const url = string(issue["html_url"]);
  const version = string(issue["updated_at"]);
  const occurredAt = timestamp(issue["updated_at"]);
  const title = string(issue["title"]);
  const body = string(issue["body"]);
  labels.sort();
  assignees.sort();
  const common = { category: "state", version, occurredAt };
  return [{
    key: "issue", category: "state", version: string(issue["updated_at"]),
    projection: { state: issue["state"], reason },
    transitionFields: ["state", "reason"],
    occurredAt,
    summary: { what: "issue", detail: `${issue["state"]}${reason ? ` (${reason})` : ""}`, title: title.slice(0, 200), url },
  }, {
    ...common, key: "issue:title", projection: { title: title.slice(0, LIMIT), titleHash: hash(title) },
    summary: { what: "issue title", detail: title.slice(0, LIMIT), url },
  }, {
    ...common, key: "issue:body", projection: bounded(body),
    summary: { what: "issue description", quote: body.slice(0, LIMIT), url },
  }, {
    ...common, key: "issue:labels", projection: { labels },
    summary: { what: "issue labels", detail: (labels.join(", ") || "none").slice(0, LIMIT), url },
  }, {
    ...common, key: "issue:assignees", projection: { assignees },
    summary: { what: "issue assignees", detail: (assignees.map((name) => `@${name}`).join(", ") || "none").slice(0, LIMIT), url },
  }, {
    ...common, key: "issue:milestone", projection: { milestone: milestone ? { number: milestone["number"], title: milestone["title"] } : null },
    summary: { what: "issue milestone", detail: milestone ? string(milestone["title"]).slice(0, LIMIT) : "none", url },
  }];
}

function commentItem(value: unknown): ObservedItem | undefined {
  const item = object(value);
  if (!item || !id(item["id"]) || typeof item["body"] !== "string" || !timestamp(item["created_at"])
    || !timestamp(item["updated_at"]) || typeof item["html_url"] !== "string"
    || !(item["user"] === null || login(item["user"]))) return undefined;
  // The comment author is not necessarily the editor.
  const actor = item["created_at"] === item["updated_at"] ? login(item["user"]) : "";
  return {
    key: `comment:${id(item["id"])}`, category: "comments", version: string(item["updated_at"]),
    projection: bounded(item["body"]), ...(actor ? { actor } : {}), occurredAt: timestamp(item["updated_at"]),
    summary: {
      what: "comment", quote: item["body"].slice(0, LIMIT), url: string(item["html_url"]), ...(actor ? { actor } : {}),
      ...(login(item["user"]) ? { author: login(item["user"]) } : {}),
    },
  };
}

type LatestComment = { id: string; author: string | null; updated: number } | null;

/** The most recently updated of the comments, or `base` when none is newer. */
function latestOf(items: readonly ObservedItem[], base: LatestComment): LatestComment {
  let latest = base;
  for (const item of items) {
    const updated = timestamp(item.version);
    if (updated === undefined || !item.key.startsWith("comment:")) continue;
    if (!latest || updated > latest.updated || (updated === latest.updated && item.key.slice(8) > latest.id)) {
      latest = { id: item.key.slice("comment:".length), author: typeof item.summary["author"] === "string" ? item.summary["author"] : null, updated };
    }
  }
  return latest;
}

const RESOLUTIONS: Record<string, "completed" | "not_planned" | "duplicate"> = { completed: "completed", not_planned: "not_planned", duplicate: "duplicate" };

/** `issue` v1 evidence of a GitHub issue; GitHub has no priority or due date. */
function issueEvidence(issue: Json, latestComment: FieldValue, observedAt: number): KindSnapshot {
  const complete = (value: unknown) => ({ coverage: "complete" as const, value });
  const unsupported = { coverage: "unavailable" as const, reason: "unsupported" };
  const state = string(issue["state"]);
  const reason = string(issue["state_reason"]);
  return {
    kind: "issue",
    kindVersion: 1,
    observedAt,
    state: complete(state),
    resolution: complete(state === "open" ? null : RESOLUTIONS[reason] ?? "other"),
    statusName: complete(state),
    title: complete(string(issue["title"]).slice(0, LIMIT)),
    assignees: complete((issue["assignees"] as unknown[]).map(login).sort()),
    labels: complete((issue["labels"] as unknown[]).map((label) => string(object(label)?.["name"])).sort()),
    priority: unsupported,
    dueDate: unsupported,
    updated: complete(timestamp(issue["updated_at"])),
    latestComment,
  };
}

const KNOWN_EVENTS = new Set([
  "assigned", "unassigned", "labeled", "unlabeled", "milestoned", "demilestoned",
  "closed", "reopened", "renamed", "cross-referenced", "referenced", "mentioned",
  "subscribed", "unsubscribed", "locked", "unlocked", "pinned", "unpinned",
  "transferred", "connected", "disconnected", "marked_as_duplicate", "unmarked_as_duplicate",
]);

function activityItem(value: unknown, fallbackUrl: string): { item?: ObservedItem; partial: boolean } {
  const event = object(value);
  if (!event) return { partial: true };
  const kind = string(event["event"]);
  if (kind === "commented") return { partial: false };
  if (!kind || !timestamp(event["created_at"])) return { partial: true };
  const actor = login(event["actor"]);
  const source = object(object(event["source"])?.["issue"]);
  const sourceUrl = string(source?.["html_url"]);
  const eventId = kind === "cross-referenced" && sourceUrl
    ? `cross:${hash(stableStringify([sourceUrl, string(event["created_at"])]))}`
    : string(event["node_id"]) ? `graphql:${string(event["node_id"])}` : id(event["id"]);
  if (!eventId) return { partial: true };
  const label = string(object(event["label"])?.["name"]);
  const assignee = login(event["assignee"]);
  const milestone = string(object(event["milestone"])?.["title"]);
  const rename = object(event["rename"]);
  const projection: Json = { event: kind, label, assignee, milestone, from: string(rename?.["from"]), to: string(rename?.["to"]),
    sourceUrl: string(source?.["html_url"]), sourceTitle: string(source?.["title"]).slice(0, 200) };
  // Retain unfamiliar event shapes as generic activity.
  if (!KNOWN_EVENTS.has(kind)) {
    const raw = stableStringify(event);
    projection["unknown"] = raw.slice(0, LIMIT);
    projection["unknownHash"] = hash(raw);
  }
  const detail = [kind, label || assignee || milestone || string(source?.["title"])].filter(Boolean).join(": ");
  const missingDetail = (["labeled", "unlabeled"].includes(kind) && !label)
    || (["assigned", "unassigned"].includes(kind) && !assignee)
    || (["milestoned", "demilestoned"].includes(kind) && !milestone)
    || (kind === "renamed" && (!rename || typeof rename["from"] !== "string" || typeof rename["to"] !== "string"))
    || (kind === "cross-referenced" && (!source || !string(source["html_url"])));
  return { partial: missingDetail, item: {
    key: `activity:${eventId}`, category: "activity", version: string(event["created_at"]),
    projection, ...(actor ? { actor } : {}), occurredAt: timestamp(event["created_at"]),
    summary: { what: "issue activity", detail: detail.slice(0, LIMIT), url: string(source?.["html_url"]) || fallbackUrl, ...(actor ? { actor } : {}) },
  } };
}

function graphActivity(value: unknown, fallbackUrl: string): { item?: ObservedItem; partial: boolean } {
  const node = object(value);
  if (!node) return { partial: true };
  const type = string(node["__typename"]);
  if (type === "IssueComment") return { partial: false };
  const kind = TIMELINE_TYPES[type];
  if (!type || !string(node["id"])) return { partial: true };
  if (!kind) {
    const generic = type.replace(/Event$/, "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    return { partial: false, item: {
      key: `activity:graphql:${string(node["id"])}`, category: "activity",
      projection: { event: generic }, summary: { what: "issue activity", detail: generic, url: fallbackUrl },
    } };
  }
  if (!timestamp(node["createdAt"])) return { partial: true };
  const actor = login(node["actor"]);
  const label = string(object(node["label"])?.["name"]);
  const assignee = login(node["assignee"]);
  const milestone = string(node["milestoneTitle"]);
  const source = object(node["source"]);
  const sourceUrl = string(source?.["url"]);
  const projection = {
    event: kind, label, assignee, milestone, from: string(node["previousTitle"]), to: string(node["currentTitle"]),
    sourceUrl, sourceTitle: string(source?.["title"]).slice(0, 200),
  };
  const missingDetail = (["labeled", "unlabeled"].includes(kind) && !label)
    || (["assigned", "unassigned"].includes(kind) && !assignee)
    || (["milestoned", "demilestoned"].includes(kind) && !milestone)
    || (kind === "renamed" && (typeof node["previousTitle"] !== "string" || typeof node["currentTitle"] !== "string"))
    || (kind === "cross-referenced" && !sourceUrl);
  const detail = [kind, label || assignee || milestone || string(source?.["title"])].filter(Boolean).join(": ");
  const eventId = kind === "cross-referenced" && sourceUrl
    ? `cross:${hash(stableStringify([sourceUrl, string(node["createdAt"])]))}`
    : `graphql:${string(node["id"])}`;
  return { partial: missingDetail, item: {
    key: `activity:${eventId}`, category: "activity", version: string(node["createdAt"]),
    projection, ...(actor ? { actor } : {}), occurredAt: timestamp(node["createdAt"]),
    summary: { what: "issue activity", detail: detail.slice(0, LIMIT), url: string(node["url"]) || sourceUrl || fallbackUrl, ...(actor ? { actor } : {}) },
  } };
}

export class GitHubIssueSource implements SourceAdapter<IssueLocator> {
  readonly type = "github.issue";
  readonly categories = ["state", "comments", "activity"] as const;
  readonly units = UNITS;
  readonly defaults = { cadenceS: 120, minCadenceS: 30, until: ["closed"] } as const;
  readonly evidenceKind = { kind: "issue", kindVersion: 1 };
  readonly hosts = ["https://github.com"];
  readonly icon = ISSUE_ICONS.open;
  private readonly hintsOff = new Map<string, number>();

  constructor(private readonly api: GitHubApi = new GitHubApi()) {}

  canonicalize(input: unknown): { key: string; locator: IssueLocator; url: string } {
    const locator = parseIssueUrl(typeof input === "string" ? input : string(object(input)?.["url"]));
    return { key: `${locator.host}/${locator.owner}/${locator.repo}#${locator.number}`.toLowerCase(), locator,
      url: `https://${locator.host}/${locator.owner}/${locator.repo}/issues/${locator.number}` };
  }
  async resolveAccount(locator: IssueLocator): Promise<string | AccountRef> {
    const identity = await this.api.credentialAccount(locator.host, `${locator.owner}/${locator.repo}`);
    return { ...identity, budgetKey: githubBudgetKey(locator.host, identity.account) };
  }

  status(items: ReadonlyMap<string, StatusItem>): SourceStatus | undefined {
    const issue = items.get("issue")?.projection;
    if (!issue || (issue["state"] !== "open" && issue["state"] !== "closed")) return undefined;
    const closed = issue["state"] === "closed";
    const reason = string(issue["reason"]);
    const presentation = !closed ? { label: "Open", tone: "active", icon: ISSUE_ICONS.open } as const
      : reason === "completed" ? { label: "Done", tone: "done", icon: ISSUE_ICONS.completed } as const
      : reason === "not_planned" ? { label: "Not planned", tone: "closed", icon: ISSUE_ICONS.notPlanned } as const
      : { label: "Closed", tone: "closed", icon: ISSUE_ICONS.closed } as const;
    return { state: closed ? "closed" : "open",
      ...(!closed ? { summary: "open" } : reason !== "completed" && reason !== "not_planned" && reason
        ? { summary: `closed (${reason})` } : {}),
      turn: closed ? "none" : "others", ...presentation };
  }

  urgency(category: string, summary: Record<string, string | number>, kind: string): Urgency {
    if (kind === "removed") return "passive";
    if (category === "state" && kind === "transition") return "immediate";
    if (category === "activity") {
      const detail = string(summary["detail"]);
      if (detail === "mentioned") return "immediate";
      if (detail.startsWith("cross-referenced")) return "batched";
      return "passive";
    }
    return "batched";
  }

  async read(input: ReadInput<IssueLocator>): Promise<ReadResult> {
    const { locator } = input;
    const base = `/repos/${locator.owner}/${locator.repo}/issues/${locator.number}`;
    const scope = `${locator.owner}/${locator.repo}`;
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(30_000)]);
    const result: ReadResult = { units: {}, cache: { ...input.cache }, nextDueS: {} };
    const recordError = (unit: string, error: unknown) => {
      const gh = error instanceof GitHubError ? error : new GitHubError("server", error instanceof Error ? error.message : String(error));
      result.units[unit] = { outcome: "failed", error: gh.message };
      result.error = { kind: gh.kind, message: gh.message, ...(gh.retryAfterS ? { retryAfterS: gh.retryAfterS } : {}) };
    };
    let updated = false;
    let initializing = false;
    let terminal: string | undefined;
    let issueJson: Json | undefined;
    try {
      // A structured watch without a snapshot needs the issue itself, not "not modified".
      const response = await this.api.get<unknown>(locator.host, base, { etag: input.snapshotRequired ? undefined : input.cache["state"], signal, scope });
      if (response.status === 304) result.units["state"] = { outcome: "unchanged" };
      else {
        const value = object(response.body);
        if (value && Object.hasOwn(value, "pull_request")) throw new GitHubError("not-found", "The URL identifies a pull request, not an issue");
        const items = stateItems(value);
        if (!items) {
          result.units["state"] = { outcome: "partial", items: [] };
          if (input.structured) result.evidence = issueGap(input.now, "unknown", "unexpected-response");
        } else {
          const item = items[0]!;
          issueJson = value;
          result.units["state"] = { outcome: "full", items };
          updated = input.cache["state.updatedAt"] !== item.version;
          if (response.etag) result.cache["state"] = response.etag;
          else delete result.cache["state"];
          result.cache["state.updatedAt"] = item.version!;
          if (item.projection["state"] === "closed") terminal = "closed";
        }
      }
      if (response.status === 304 && input.items.get("issue")?.projection["state"] === "closed") terminal = "closed";
    } catch (error) {
      recordError("state", error);
      if (input.structured) result.evidence = issueGap(input.now, "unavailable", "state-read-failed");
      return result;
    }
    result.nextDueS!["state"] = input.cadenceS;
    for (const unit of ["comments", "activity"] as const) {
      // Structured evidence names the latest comment, so a refreshed issue reads its comments too.
      const forEvidence = !!input.structured && unit === "comments" && issueJson !== undefined;
      if (!(input.categories.includes(unit) || forEvidence) || !(updated || input.final || input.dueUnits.includes(unit) || forEvidence)) continue;
      try {
        const mode = `issue.${unit}.from-start`;
        const checkpoint = input.checkpoints.get(unit);
        const oversized = input.cache[`issue.${unit}.oversized`];
        // A required snapshot without a verified latest comment lists the comments in full.
        const reconcile = !oversized && !input.cache[`issue.${unit}.scan.next`]
          && ((checkpoint?.lastFullAt !== undefined && input.now - checkpoint.lastFullAt >= FULL_RECONCILE_MS)
            || (forEvidence && !!input.snapshotRequired && input.cache["evidence.latestComment"] === undefined));
        if (input.cache[mode] && !reconcile) {
          result.units[unit] = await this.recent(input, base, unit, signal, result.cache);
        } else {
          const listed = await this.list(input, `${base}/${unit === "activity" ? "timeline" : "comments"}?per_page=100`, unit, signal);
          if (listed.overflow) {
            result.cache[mode] = "1";
            result.cache[`issue.${unit}.oversized`] = "1";
            initializing = true;
            const startAt = input.startedAt ?? input.now;
            const start = checkpoint?.cursor ?? new Date(checkpoint?.lastFullAt
              ? checkpoint.lastFullAt - OVERLAP_MS : Math.floor(startAt / 1000) * 1000 - 1).toISOString();
            result.units[unit] = { outcome: "delta", items: [], cursor: start };
          } else if (listed.result.outcome === "full") {
            result.cache[mode] = "1";
            const start = new Date(Math.max(checkpoint?.cursor ? Date.parse(checkpoint.cursor) : 0, input.now - OVERLAP_MS)).toISOString();
            result.units[unit] = { ...listed.result, cursor: start };
          } else result.units[unit] = listed.result;
        }
      } catch (error) {
        recordError(unit, error);
        if (result.error?.kind === "auth" || result.error?.kind === "rate-limit") break;
      }
      result.nextDueS![unit] = input.cadenceS;
    }
    const complete = (unit: string) => {
      const outcome = result.units[unit]?.outcome;
      return outcome === "full" || outcome === "unchanged" || outcome === "delta";
    };
    if (terminal && (!input.final || !initializing && complete("state") && UNITS.every((unit) =>
      unit.name === "state" || !input.categories.includes(unit.category) || complete(unit.name)))) {
      result.terminal = terminal;
    }
    if (input.structured && issueJson) result.evidence = issueEvidence(issueJson, this.latestComment(result), input.now);
    if (this.api.rateLimit) result.rateLimit = this.api.rateLimit;
    return result;
  }

  /**
   * The latest comment, verified by this read: a full comment read, or a delta read on top of a
   * previously verified value (GitHub's `since` covers new and edited comments). Anything else is
   * unknown rather than an old value.
   */
  private latestComment(result: ReadResult): FieldValue {
    const comments = result.units["comments"];
    const key = "evidence.latestComment";
    const cached = result.cache[key];
    let latest: LatestComment;
    if (comments?.outcome === "full") latest = latestOf(comments.items, null);
    else if (comments?.outcome === "delta" && cached !== undefined) latest = latestOf(comments.items, JSON.parse(cached) as LatestComment);
    else {
      delete result.cache[key];
      return { coverage: "unknown", reason: comments?.outcome === "failed" ? "comments-read-failed" : comments ? "comments-incomplete" : "comments-not-read" };
    }
    result.cache[key] = JSON.stringify(latest);
    return { coverage: "complete", value: latest };
  }

  private async list(input: ReadInput<IssueLocator>, path: string, unit: "comments" | "activity", signal: AbortSignal): Promise<{ result: UnitResult; overflow: boolean; resume?: string }> {
    let next: string | undefined = path;
    const items: ObservedItem[] = [];
    let partial = false;
    const seen = new Set<string>();
    const fallbackUrl = `https://${input.locator.host}/${input.locator.owner}/${input.locator.repo}/issues/${input.locator.number}`;
    const scope = `${input.locator.owner}/${input.locator.repo}`;
    // Validate provider links before sending the account token to a subsequent page.
    const endpoint = path.split("?")[0]!;
    let pages = 0;
    for (; next && pages < MAX_PAGES; pages++) {
      if (seen.has(next)) { partial = true; break; }
      seen.add(next);
      const response: GitHubResponse<unknown> = await this.api.get<unknown>(input.locator.host, next, { signal, scope });
      if (response.status !== 200 || !Array.isArray(response.body)) { partial = true; break; }
      for (const value of response.body) {
        const comment = unit === "comments" ? commentItem(value) : undefined;
        const parsed = unit === "comments" ? { item: comment, partial: !comment } : activityItem(value, fallbackUrl);
        if (parsed.partial) partial = true;
        if (parsed.item) {
          // A previously seen item's later edit is not necessarily by its original actor.
          if (input.items.has(parsed.item.key)) {
            delete parsed.item.actor;
            delete parsed.item.summary["actor"];
          }
          if (items.some((item) => item.key === parsed.item!.key)) partial = true;
          else items.push(parsed.item);
        }
      }
      next = response.next ? pagePath(response.next, endpoint) : undefined;
      if (response.next && !next) partial = true;
    }
    const overflow = !!next && pages === MAX_PAGES;
    const resume = overflow && !partial ? next : undefined;
    if (next) partial = true;
    return { result: { outcome: partial ? "partial" : "full", items }, overflow, ...(resume ? { resume } : {}) };
  }

  private async recent(input: ReadInput<IssueLocator>, base: string, unit: "comments" | "activity", signal: AbortSignal, cache: Record<string, string>): Promise<UnitResult> {
    const since = input.checkpoints.get(unit)?.cursor;
    if (!since || !timestamp(since)) throw new GitHubError("server", `Missing ${unit} starting point`);
    const prefix = `issue.${unit}.scan`;
    const resume = input.cache[`${prefix}.since`] === since ? input.cache[`${prefix}.next`] : undefined;
    const through = resume ? input.cache[`${prefix}.through`] : new Date(Math.max(Date.parse(since), input.now - OVERLAP_MS)).toISOString();
    if (!through || !timestamp(through)) throw new GitHubError("server", `Invalid ${unit} scan watermark`);
    const scope = `${input.locator.owner}/${input.locator.repo}`;
    const items: ObservedItem[] = [];
    let partial = false;
    let nextPage: string | undefined;
    if (unit === "comments") {
      const path = resume ?? `${base}/comments?per_page=100&since=${encodeURIComponent(since)}`;
      const listed = await this.list(input, path, unit, signal);
      if ("items" in listed.result) items.push(...listed.result.items);
      partial = listed.result.outcome !== "full";
      nextPage = listed.resume;
    } else {
      let after: string | null = resume ?? null;
      const seen = new Set<string>();
      const fallbackUrl = `https://${input.locator.host}/${input.locator.owner}/${input.locator.repo}/issues/${input.locator.number}`;
      let more = true;
      for (let page = 0; more && page < MAX_PAGES; page++) {
        const data = await this.api.graphql<Json>(input.locator.host, TIMELINE_QUERY, {
          owner: input.locator.owner, repo: input.locator.repo, number: input.locator.number, since, after,
        }, { signal, scope });
        const connection = object(object(object(data["repository"])?.["issue"])?.["timelineItems"]);
        const pageInfo = object(connection?.["pageInfo"]);
        if (!Array.isArray(connection?.["nodes"]) || typeof pageInfo?.["hasNextPage"] !== "boolean") {
          throw new GitHubError("server", "GitHub returned an invalid issue timeline");
        }
        for (const node of connection["nodes"]) {
          const parsed = graphActivity(node, fallbackUrl);
          if (parsed.partial) partial = true;
          if (parsed.item) {
            if (seen.has(parsed.item.key)) partial = true;
            else {
              seen.add(parsed.item.key);
              if (input.items.has(parsed.item.key)) {
                delete parsed.item.actor;
                delete parsed.item.summary["actor"];
              }
              items.push(parsed.item);
            }
          }
        }
        more = pageInfo["hasNextPage"];
        if (more) {
          const cursor = string(pageInfo["endCursor"]);
          if (!cursor || cursor === after) throw new GitHubError("server", "GitHub returned an invalid timeline cursor");
          after = cursor;
        }
      }
      if (more) {
        if (!partial && after) nextPage = after;
        partial = true;
      }
    }
    if (nextPage) {
      cache[`${prefix}.since`] = since;
      cache[`${prefix}.through`] = through;
      cache[`${prefix}.next`] = nextPage;
    } else if (!partial) {
      delete cache[`${prefix}.since`];
      delete cache[`${prefix}.through`];
      delete cache[`${prefix}.next`];
    }
    if (partial) return { outcome: "partial", items };
    return { outcome: "delta", items, cursor: through };
  }

  async hints(groups: readonly HintGroup<IssueLocator>[], signal: AbortSignal, now: number): Promise<HintResult> {
    signal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const byAccount = new Map<string, HintGroup<IssueLocator>[]>();
    for (const group of groups) {
      const key = `${group.locator.host}|${group.account}`;
      byAccount.set(key, [...(byAccount.get(key) ?? []), group]);
    }
    const due = new Set<string>();
    let wait = 60;
    for (const [key, members] of byAccount) {
      if ((this.hintsOff.get(key) ?? 0) > now) continue;
      const first = members[0]!.locator;
      const since = new Date(Math.max(now - 3_600_000, Math.min(...members.map((m) => m.lastReadAt || now - 3_600_000)) - 60_000)).toISOString();
      let next: string | undefined = `/notifications?all=true&per_page=100&since=${encodeURIComponent(since)}`;
      const seen = new Set<string>();
      try {
        for (let page = 0; next && page < 5; page++) {
          if (seen.has(next)) break;
          seen.add(next);
          const response: GitHubResponse<unknown> = await this.api.get<unknown>(first.host, next, { signal, scope: `${first.owner}/${first.repo}` });
          if (response.pollInterval) wait = Math.max(wait, response.pollInterval);
          if (!Array.isArray(response.body)) break;
          for (const value of response.body) {
            const thread = object(value);
            const subject = object(thread?.["subject"]);
            if (subject?.["type"] !== "Issue") continue;
            const match = /\/repos\/([^/]+)\/([^/]+)\/issues\/([1-9]\d*)$/.exec(string(subject["url"]));
            const at = timestamp(thread?.["updated_at"]);
            if (!match || at === undefined) continue;
            const issueKey = `${first.host}/${match[1]}/${match[2]}#${match[3]}`.toLowerCase();
            for (const member of members) if (member.key.toLowerCase() === issueKey && at > member.lastReadAt) due.add(member.key);
          }
          next = response.next ? pagePath(response.next, "/notifications") : undefined;
        }
      } catch (error) {
        if (error instanceof GitHubError && (error.kind === "auth" || error.kind === "denied" || error.kind === "not-found")) this.hintsOff.set(key, now + 3_600_000);
        else if (error instanceof GitHubError && error.kind === "rate-limit") this.hintsOff.set(key, now + (error.retryAfterS ?? 600) * 1000);
        else throw error;
      }
    }
    return { due: [...due], nextAt: now + wait * 1000 };
  }
}
