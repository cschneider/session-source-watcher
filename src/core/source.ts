// SPDX-License-Identifier: Apache-2.0
import type { Urgency } from "./model.js";
import type { PullRequestEvidence } from "./evidence.js";
import type { KindSnapshot } from "./evidenceKinds.js";

export interface ReadUnit {
  name: string;
  category: string;
  model: "snapshot" | "delta" | "query";
}

export interface KnownItem {
  key: string;
  unit: string;
  revision: number;
  fingerprint: string;
  /** Provider version of the last observation, if the source reported one. */
  version?: string | undefined;
  projection: Record<string, unknown>;
  missingCount: number;
}

export interface Checkpoint {
  unit: string;
  coverage: "complete" | "partial" | "failed";
  cursor?: string | undefined;
  lastFullAt?: number | undefined;
  nextDueAt: number;
}

export interface ObservedItem {
  key: string;
  category: string;
  /** Provider version used for echo matching, such as an ID, timestamp or SHA. */
  version?: string | undefined;
  /** Normalized state without volatile fields; its hash detects changes. */
  projection: Record<string, unknown>;
  /** A change of one of these projection fields is a state transition. */
  transitionFields?: readonly string[];
  actor?: string | undefined;
  /** The account the source is read with made the change, whatever `actor` says. */
  actorIsSelf?: boolean | undefined;
  /** An own change that keeps its urgency, per item; complements `SourceAdapter.keepsOwnUrgency`. */
  keepOwnUrgency?: boolean | undefined;
  /** Urgency of this change, overriding `SourceAdapter.urgency`; a watch's urgency policy still wins. */
  urgency?: Urgency | undefined;
  occurredAt?: number | undefined;
  /** Bounded fields used to render the change. */
  summary: Record<string, string | number>;
}

export type UnitResult =
  | { outcome: "unchanged" }
  | { outcome: "full"; items: ObservedItem[]; scope?: string; cursor?: string }
  | { outcome: "delta"; items: ObservedItem[]; cursor: string }
  /** `cursor` only sets a first watermark; a partial read never advances one. */
  | { outcome: "partial"; items: ObservedItem[]; cursor?: string }
  | { outcome: "failed"; error: string };

export interface ReadInput<L> {
  /** Canonical key of the source. */
  key?: string;
  /** The budget key the account was resolved with, when known. */
  budgetKey?: string;
  locator: L;
  account: string;
  dueUnits: readonly string[];
  categories: readonly string[];
  items: ReadonlyMap<string, KnownItem>;
  checkpoints: ReadonlyMap<string, Checkpoint>;
  cache: Record<string, string>;
  final: boolean;
  cadenceS: number;
  now: number;
  structured?: boolean;
  /** At least one active PR watch wants CI follow-through once the PR merges. */
  postMergeCI?: boolean;
  /** One-shot evidence read: do not modify an ongoing collection's normalization state. */
  direct?: boolean;
  /**
   * A structured subscription has no snapshot yet, such as a new watch joining a source that is
   * already read, or one resumed: every unit is due; return complete evidence and do not answer
   * from a cache shortcut.
   */
  snapshotRequired?: boolean;
  /** Earliest active subscription's creation time. */
  startedAt?: number;
  signal: AbortSignal;
  /** Absolute deadline of the read, epoch ms. */
  deadline?: number;
  /** Provider calls this read may make; reserved against the source's budget key. Absent without a call budget. */
  callAllowance?: number;
}

/**
 * `auth`: the account's credentials are missing or rejected; every read with them fails.
 * `denied`: the provider refuses this one resource to an otherwise working account, such as a
 * repository the account cannot see or an organization that allows only some networks.
 */
/**
 * The account as a source's connections and sign-in state know it: `<server>/<account>` when the
 * source's budget key qualifies the account by server (`<source>:<server>/<account>`, as GitHub's
 * does), so one login on two servers keeps two sign-in states; otherwise the account.
 */
export function qualifiedAccount(source: string, account: string, budgetKey: string | null | undefined): string {
  if (!budgetKey?.startsWith(`${source}:`)) return account;
  const key = budgetKey.slice(source.length + 1);
  return key !== account && key.endsWith(`/${account}`) ? key : account;
}

export type ReadErrorKind = "auth" | "denied" | "not-found" | "rate-limit" | "network" | "server";

export interface ReadResult {
  units: Record<string, UnitResult>;
  cache: Record<string, string>;
  /** Typed snapshot for structured watches; GitHub pull requests keep their own v1 form. */
  evidence?: PullRequestEvidence | KindSnapshot;
  terminal?: string | undefined;
  /** The PR has merged, but watches that follow post-merge CI should keep collecting. */
  postMergeCIPending?: boolean;
  /** Optional chat transition to queue atomically when this read confirms termination. */
  terminalEvent?: { category: string; summary: Record<string, string | number> };
  /**
   * How to report the terminal state to a watch added after the source had finished, such as a
   * failed run with its failing jobs; a generic finish report without it.
   */
  finishedReport?: { category: string; summary: Record<string, string | number>; urgency?: Urgency };
  /** Seconds until each read unit is due again. */
  nextDueS?: Record<string, number>;
  rateLimit?: { remaining: number; limit: number; resetAt: number };
  error?: { kind: ReadErrorKind; message: string; retryAfterS?: number };
  /** Provider calls the read made, for call accounting. */
  calls?: number;
  /** Status reported by the source itself; used when the adapter has no `status` function. */
  status?: SourceStatus;
}

/** The identity a source is read with, and the key whose provider limits it shares. */
export interface AccountRef {
  account: string;
  budgetKey: string;
  /** In-memory identity of the credential used to resolve this account, when available. */
  credentialVersion?: string;
}

export interface Canonical<L = unknown> {
  key: string;
  locator: L;
  url: string;
}

export interface SourceAdapter<L = unknown> {
  type: string;
  activePolling?: boolean;
  batchOwnChanges?: boolean;
  categories: readonly string[];
  units: readonly ReadUnit[];
  defaults: { cadenceS: number; minCadenceS: number; until: readonly string[] };
  /** Read deadline in seconds; 30 when omitted. */
  readDeadlineS?: number;
  /** Projection format; when it changes, items reporting an unchanged provider version are re-baselined without events. */
  projectionVersion?: number;
  /** Provider-call budget shared by every source with the same budget key. */
  budget?: { callsPerHour: number; callsPerRead?: number };
  /** Schemes and hosts this type claims, such as `https://github.com`. */
  hosts?: readonly string[];
  /** The evidence kind and version the type produces for structured watches. */
  evidenceKind?: { kind: string; kindVersion: number };
  /** Set for source types provided by a plugin; built-in matchers are tried first. */
  plugin?: string;
  /** A plugin built into the daemon; tried for every URL like a built-in source. */
  inProcess?: boolean;
  /** Cheap check whether a URL belongs to this type, before a possibly remote `canonicalize`. */
  matches?(url: string): boolean;
  /**
   * The plugin's own choice of type for a URL its patterns match: a type name, null when the
   * plugin does not recognize the URL, or undefined when it does not answer `recognize`.
   */
  recognize?(url: string, signal?: AbortSignal): Promise<string | null | undefined>;
  canonicalize(input: unknown, signal?: AbortSignal): Canonical<L> | Promise<Canonical<L>>;
  /** The account a locator is read with; a plain string uses `<type>:<account>` as budget key. */
  resolveAccount(locator: L, signal?: AbortSignal): Promise<string | AccountRef>;
  read(input: ReadInput<L>): Promise<ReadResult>;
  /** Icon shown before the source has been read. */
  icon?: readonly IconPart[];
  /**
   * The source's status from its known items, such as a pull request that is ready to merge.
   * Return undefined when it cannot be determined; the daemon keeps the previous status.
   */
  status?: ((items: ReadonlyMap<string, StatusItem>) => SourceStatus | undefined) | undefined;
  /**
   * Changes by the watching account are usually the session's own and are batched as `low`;
   * return true for those that keep their urgency, such as a pull request's commits and merges.
   */
  keepsOwnUrgency?(observation: { category: string; kind?: string; summary: Record<string, string | number> }): boolean;
  /**
   * Item keys reported once when a watch is added with `baseline: "current"`, such as the result
   * of a run that had already finished. The other items stay a silent baseline.
   */
  baselineItems?(items: ReadonlyMap<string, StatusItem>): string[];
  /** Longest expiry, in seconds, of an agent-created watch of this type; the daemon's maximum when omitted. */
  maxExpiryS?: number;
  /** Default urgency of a change, before subscription policy. */
  urgency(category: string, summary: Record<string, string | number>, kind: string): Urgency;
  /**
   * Optional cheap signal that some watched sources changed, such as a provider's notification
   * feed. Returns the keys to read now and when to ask again. Hints only bring reads forward;
   * regular polling stays the source of truth, so a missed hint costs latency, not changes.
   */
  hints?(groups: readonly HintGroup<L>[], signal: AbortSignal, now: number): Promise<HintResult>;
}

export interface HintGroup<L = unknown> {
  key: string;
  locator: L;
  account: string;
  /** The group's budget key, when known. */
  budgetKey?: string;
  /** When the source's state was last read completely, epoch ms; 0 if never. */
  lastReadAt: number;
}

export interface HintResult {
  /** Source keys with changes newer than their last read. */
  due: string[];
  /** Epoch ms of the next hint request. */
  nextAt: number;
}

/** Meaning of a status; user interfaces choose the colors. */
export type StatusTone = "active" | "draft" | "done" | "closed" | "attention";

/** One shape of a 16x16 icon. Icons are data, never markup. */
export interface IconPart {
  shape: "path" | "circle" | "rect" | "line";
  attrs: Record<string, number | string>;
}

/** Who has to act next: the watching session, someone else, or nobody because the source is finished. */
export type StatusTurn = "session" | "others" | "none";

export interface StatusItem {
  projection: Record<string, unknown>;
  summary: Record<string, string | number>;
}

export interface SourceStatus {
  /** Stable machine value, such as "ready". A change of state is a status change. */
  state: string;
  /** Short text for people, such as "Ready to merge". */
  label: string;
  /** One line explaining the state, such as "2 approvals · 2/2 checks passed". Changes of it alone are not reported. */
  summary?: string;
  /** Readable name for the watched resource, such as "eventing-proxy @ cluster-a"; shown instead of the URL. */
  title?: string;
  /** A second line naming what is watched, such as "namespace · :1.4.4 · generation ≥26". */
  detail?: string;
  /** Progress toward the terminal state, such as pods or fleet targets. Changes of it alone are not reported. */
  progress?: StatusProgress;
  turn: StatusTurn;
  /** Urgency of a change into this status; defaults to batched when it is the session's turn, otherwise passive. */
  urgency?: Urgency;
  tone: StatusTone;
  icon: readonly IconPart[];
}

export interface StatusProgress {
  done: number;
  total: number;
  /** Optional breakdown of total, such as verified/rolling/waiting/blocked, in display order. */
  segments?: readonly { label: string; count: number; tone: StatusTone }[];
}

const ICON_ATTRS: Record<IconPart["shape"], readonly string[]> = {
  path: ["d"],
  circle: ["cx", "cy", "r"],
  rect: ["x", "y", "width", "height", "rx"],
  line: ["x1", "y1", "x2", "y2"],
};
const TONES: readonly StatusTone[] = ["active", "draft", "done", "closed", "attention"];

/** Keep only well-formed icon shapes: known shapes, their geometry attributes, numbers or path data. */
export function safeIcon(parts: unknown): IconPart[] {
  if (!Array.isArray(parts)) return [];
  const safe: IconPart[] = [];
  for (const part of parts.slice(0, 12)) {
    const shape = (part as IconPart)?.shape;
    if (!shape || !Object.hasOwn(ICON_ATTRS, shape)) continue;
    const attrs: Record<string, number | string> = {};
    for (const name of ICON_ATTRS[shape]) {
      const value = (part as IconPart).attrs?.[name];
      if (typeof value === "number" && Number.isFinite(value)) attrs[name] = value;
      else if (name === "d" && typeof value === "string" && value.length <= 500 && /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s-]+$/.test(value)) attrs[name] = value;
    }
    if (Object.keys(attrs).length) safe.push({ shape, attrs });
  }
  return safe;
}

const TURNS: readonly StatusTurn[] = ["session", "others", "none"];
const URGENCIES: readonly Urgency[] = ["immediate", "batched", "low", "passive"];

function line(value: unknown, max: number): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max) : "";
}

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000 ? value : undefined;

export function safeProgress(progress: unknown): StatusProgress | undefined {
  if (!progress || typeof progress !== "object") return undefined;
  const { done, total, segments } = progress as StatusProgress;
  const d = count(done), t = count(total);
  if (d === undefined || t === undefined || t === 0 || d > t) return undefined;
  const safe = Array.isArray(segments)
    ? segments.slice(0, 6).flatMap((segment) => {
        const label = line(segment?.label, 20), n = count(segment?.count);
        return label && n !== undefined ? [{ label, count: n, tone: TONES.includes(segment.tone) ? segment.tone : "active" as StatusTone }] : [];
      })
    : [];
  return { done: d, total: t, ...(safe.length ? { segments: safe } : {}) };
}

export function safeStatus(status: SourceStatus | undefined): SourceStatus | undefined {
  if (!status || typeof status.state !== "string" || !status.state || typeof status.label !== "string") return undefined;
  const turn = TURNS.includes(status.turn) ? status.turn : "others";
  const summary = line(status.summary, 120);
  const title = line(status.title, 100);
  const detail = line(status.detail, 200);
  const progress = safeProgress(status.progress);
  return {
    state: status.state.slice(0, 40),
    label: status.label.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 40),
    ...(summary ? { summary } : {}),
    ...(title ? { title } : {}),
    ...(detail ? { detail } : {}),
    ...(progress ? { progress } : {}),
    turn,
    urgency: status.urgency && URGENCIES.includes(status.urgency) ? status.urgency : turn === "session" ? "batched" : "passive",
    tone: TONES.includes(status.tone) ? status.tone : "active",
    icon: safeIcon(status.icon),
  };
}

/**
 * How to name a source to people: dotted types (`<source>.<name>`, such as `github.issue`) have
 * readable keys (`github.com/owner/repo#1`); other plugin keys can be opaque provider IDs, so
 * those sources are named by their URL.
 */
export function sourceName(source: { type: string; key: string; url: string }): string {
  return source.type.includes(".") ? source.key : readableUrl(source.url);
}

/**
 * The GitHub host a collector needs credentials for, or undefined for plugin sources. Collectors
 * from daemons that do not report a type are named by their key, which only has a host when built in.
 */
export function githubHost(collector: { source: string; type?: string }): string | undefined {
  if (collector.type !== undefined && !collector.type.startsWith("github.")) return undefined;
  return /^([\w.-]+\.[a-z]{2,})\//i.exec(collector.source)?.[1];
}

/** A URL as people read it: host, path, query and fragment, decoded, without the scheme. */
export function readableUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const text = `${parsed.host}${parsed.pathname.replace(/\/$/, "")}${parsed.search}${parsed.hash}`;
    try { return decodeURIComponent(text); } catch { return text; }
  } catch {
    return url;
  }
}
