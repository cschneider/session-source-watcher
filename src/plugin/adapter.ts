// SPDX-License-Identifier: Apache-2.0
import { POST_MERGE_CI_ITEM } from "../core/model.js";
import { coreFields, unavailableSnapshot, validateSnapshot, type KindSnapshot } from "../core/evidenceKinds.js";
import { validateJson } from "../core/jsonSchema.js";
import type { Urgency } from "../core/model.js";
import { qualifiedAccount, type AccountRef, type Canonical, type HintGroup, type HintResult, type ObservedItem, type ReadInput, type ReadResult, type ReadUnit, type SourceAdapter, type UnitResult } from "../core/source.js";
import { RemoteError } from "../protocol/connection.js";
import { HostError, LIMITS, type SourceHost } from "./host.js";
import { boundItemContext, PLUGIN_ERR, type Manifest, type ManifestSource, type PluginReadResult, type PluginUnitResult } from "./protocol.js";

/** How long canonicalization and account resolution may take inside the plugin. */
const RESOLVE_MS = 25_000;
/** `recognize` only parses the URL. */
const RECOGNIZE_MS = 5_000;
/** How long a `hints` request may take; the daemon's hint loop aborts after 15 seconds. */
const HINTS_MS = 14_000;

/** `denied`: signed in, but the provider refuses access; reads wait like for a missing sign-in. */
export type AccountGapState = "sign-in-required" | "denied";

export interface AccountGap {
  state: AccountGapState;
  message?: string;
}

/** Account states reported by plugins, shared by their sources. */
export interface AccountStates {
  get(plugin: string, account: string): AccountGap | undefined;
  set(plugin: string, account: string, state: "ready" | AccountGapState, message?: string): void;
}

interface Scan {
  /** The pass being accumulated; undefined between passes. */
  generation: string | undefined;
  items: Map<string, ObservedItem>;
  /** Started after the daemon lost earlier chunks of the pass, so its union is not the whole unit. */
  tainted: boolean;
}

export class PluginError extends Error {}

/** A source type provided by an installed plugin; every call runs in the plugin's process. */
export class PluginSource implements SourceAdapter<unknown> {
  readonly type: string;
  readonly plugin: string;
  readonly categories: readonly string[];
  readonly units: readonly ReadUnit[];
  readonly defaults: { cadenceS: number; minCadenceS: number; until: readonly string[] };
  readonly readDeadlineS: number;
  readonly maxExpiryS?: number;
  readonly projectionVersion: number;
  readonly hosts: readonly string[];
  readonly budget?: { callsPerHour: number; callsPerRead?: number };
  readonly activePolling: boolean;
  readonly batchOwnChanges: boolean;
  readonly evidenceKind?: { kind: string; kindVersion: number };
  private readonly patterns: RegExp[];
  private readonly scans = new Map<string, Scan>();
  /** Set while an upgrade drains the previous process; requests wait for the new one. */
  switching: Promise<void> | undefined;

  constructor(
    public host: SourceHost,
    readonly manifest: Manifest,
    private readonly source: ManifestSource,
    private readonly extensionSchema: Record<string, unknown> | undefined,
    private readonly accounts: AccountStates,
    private readonly now: () => number = Date.now,
    /** A plugin built into the daemon: trusted, and tried for every URL like a built-in source. */
    readonly inProcess = false,
    /** The source ID the plugin is known by; its name unless a built-in source has that name. */
    id?: string,
  ) {
    this.type = source.type;
    this.plugin = id ?? manifest.name;
    this.categories = source.categories;
    this.units = source.units;
    this.defaults = source.defaults;
    this.activePolling = source.activePolling ?? false;
    this.batchOwnChanges = source.batchOwnChanges ?? true;
    this.readDeadlineS = source.readDeadlineS ?? 30;
    if (source.maxExpiryS !== undefined) this.maxExpiryS = source.maxExpiryS;
    this.projectionVersion = source.projectionVersion;
    this.hosts = source.hosts;
    if (manifest.budget) {
      this.budget = { callsPerHour: manifest.budget.callsPerHour, ...(manifest.budget.callsPerRead !== undefined ? { callsPerRead: manifest.budget.callsPerRead } : {}) };
    }
    if (source.evidence) this.evidenceKind = { kind: source.evidence.kind, kindVersion: source.evidence.kindVersion };
    this.patterns = source.urlPatterns.map((pattern) => new RegExp(pattern, "u"));
  }

  /** The command that signs in, for messages and doctor. */
  signInHint(): string {
    return this.manifest.signIn ? `run "ssw plugin run ${this.plugin} ${this.manifest.signIn}"` : `see the ${this.plugin} plugin's documentation`;
  }

  /** A URL on one of the declared hosts that a pattern accepts. */
  matches(url: string): boolean {
    return this.hosts.some((host) => url.startsWith(`${host}/`)) && this.patterns.some((pattern) => pattern.test(url));
  }

  urgency(category: string, _summary?: Record<string, string | number>, kind?: string): Urgency {
    if (kind === "removed") {
      const removed = this.source.removedUrgency?.[category];
      if (removed) return removed;
    }
    return this.source.urgency[category] ?? "batched";
  }

  /** Stored projections and summaries of every known item, within ITEM_CONTEXT_LIMITS. */
  private itemContext(items: ReadInput<unknown>["items"]): { itemContext: unknown[]; itemContextComplete: boolean } {
    const entries: unknown[] = [];
    // Large PRs can exhaust the context limit with reviews and comments. Preserve the
    // authoritative merge identity and the pinned build before filling that budget.
    const keys = this.type === "github.pull_request" ? new Set(["pr", POST_MERGE_CI_ITEM, ...items.keys()]) : items.keys();
    for (const key of keys) {
      const item = items.get(key);
      if (!item) continue;
      const stored = item as typeof item & { summary?: Record<string, string | number>; removed?: boolean };
      if (stored.removed) continue;
      // Summaries stored by older daemons or built-in sources can exceed the protocol's bounds.
      const summary: Record<string, string | number> = {};
      for (const [field, value] of Object.entries(stored.summary ?? {}).slice(0, 50)) {
        if (field.length > 50) continue;
        if (typeof value === "string") summary[field] = value.slice(0, 2000);
        else if (typeof value === "number" && Number.isFinite(value)) summary[field] = value;
      }
      entries.push({ key: item.key, unit: item.unit, projection: item.projection, summary });
    }
    return boundItemContext(entries);
  }

  private async call(name: string, params: Record<string, unknown>, deadline: number): Promise<unknown> {
    if (this.switching) await this.switching;
    return this.host.request(name, params, deadline);
  }

  /**
   * Hints through the plugin when it declared the capability. A plugin that has not started yet
   * is not started for hints; its first read reveals its capabilities.
   */
  async hints(groups: readonly HintGroup[], _signal: AbortSignal, now: number): Promise<HintResult> {
    const capabilities = this.host.capabilities;
    if (this.host.disabled !== undefined || !capabilities) return { due: [], nextAt: now + 60_000 };
    if (!capabilities.hints) return { due: [], nextAt: now + 3_600_000 };
    const ready = groups.filter((group) => !this.accounts.get(this.plugin, qualifiedAccount(this.plugin, group.account, group.budgetKey)));
    if (!ready.length) return { due: [], nextAt: now + 60_000 };
    const deadline = now + HINTS_MS;
    const reply = await this.call("hints", {
      type: this.type,
      groups: ready.map((group) => ({ key: group.key, locator: group.locator, account: group.account, lastReadAt: group.lastReadAt })),
      now,
      deadline,
    }, deadline) as HintResult;
    const keys = new Set(ready.map((group) => group.key));
    return { due: [...new Set(reply.due)].filter((key) => keys.has(key)), nextAt: reply.nextAt };
  }

  async recognize(url: string): Promise<string | null | undefined> {
    try {
      if (!this.host.capabilities) await this.host.start();
      if (!this.host.capabilities?.recognize) return undefined;
      const deadline = this.now() + RECOGNIZE_MS;
      return (await this.call("recognize", { url, deadline }, deadline) as { type: string }).type;
    } catch (error) {
      if (error instanceof RemoteError && error.code === PLUGIN_ERR.params) return null;
      throw new PluginError(this.describe(error));
    }
  }

  async canonicalize(input: unknown): Promise<Canonical> {
    const url = typeof input === "string" ? input : String((input as { url?: unknown } | null)?.url ?? "");
    if (!this.inProcess && !this.matches(url)) throw new PluginError(`Not a ${this.type} URL: ${url}`);
    try {
      const deadline = this.now() + RESOLVE_MS;
      return await this.call("canonicalize", { type: this.type, url, deadline }, deadline) as Canonical;
    } catch (error) {
      throw new PluginError(this.describe(error));
    }
  }

  async resolveAccount(locator: unknown): Promise<AccountRef> {
    try {
      return await this.call("resolveAccount", { type: this.type, locator }, this.now() + RESOLVE_MS) as AccountRef;
    } catch (error) {
      if (error instanceof RemoteError && error.code === PLUGIN_ERR.signIn) throw new PluginError(`Sign-in required for ${this.plugin}: ${this.signInHint()}`);
      throw new PluginError(this.describe(error));
    }
  }

  private describe(error: unknown): string {
    if (error instanceof RemoteError) return `${this.plugin}: ${error.message}`;
    return error instanceof Error ? error.message : String(error);
  }

  /**
   * A read that did not reach the plugin or got no usable reply: every due unit failed, no
   * observations. `calls` is 0 when the plugin was never asked, so the reservation is released.
   */
  private failed(input: ReadInput<unknown>, error: NonNullable<ReadResult["error"]>, evidenceReason?: string, calls?: number): ReadResult {
    const units = Object.fromEntries(input.dueUnits.map((unit) => [unit, { outcome: "failed", error: error.message } as UnitResult]));
    const result: ReadResult = { units, cache: input.cache, error, ...(calls !== undefined ? { calls } : {}) };
    if (evidenceReason && input.structured && this.evidenceKind) {
      result.evidence = unavailableSnapshot(this.evidenceKind.kind, this.evidenceKind.kindVersion, input.now, evidenceReason);
    }
    return result;
  }

  async read(input: ReadInput<unknown>): Promise<ReadResult> {
    const gapAccount = qualifiedAccount(this.plugin, input.account, input.budgetKey);
    const gap = this.accounts.get(this.plugin, gapAccount);
    if (gap) {
      // Watches of an account that needs sign-in show the gap and record no observations.
      const what = gap.state === "denied" ? "access denied" : "sign-in required";
      return this.failed(input, { kind: "auth", message: `${what}: ${this.signInHint()}${gap.message ? ` (${gap.message})` : ""}` }, "sign-in-required", 0);
    }
    if (this.host.disabled !== undefined) {
      return this.failed(input, { kind: "server", message: `plugin ${this.plugin} is disabled: ${this.host.disabled}` }, "plugin-disabled", 0);
    }
    const due = new Set(input.dueUnits);
    const deadline = input.deadline ?? input.now + this.readDeadlineS * 1000;
    const checkpoints = Object.fromEntries([...input.checkpoints].map(([unit, checkpoint]) => [unit, {
      coverage: checkpoint.coverage,
      ...(checkpoint.cursor !== undefined ? { cursor: checkpoint.cursor } : {}),
      ...(checkpoint.lastFullAt !== undefined ? { lastFullAt: checkpoint.lastFullAt } : {}),
    }]));
    const items = [...input.items.values()].filter((item) => due.has(item.unit)).map((item) => ({
      key: item.key, unit: item.unit, fingerprint: item.fingerprint, ...(item.version !== undefined ? { version: item.version } : {}),
    }));
    let reply: PluginReadResult;
    try {
      // itemContext depends on the plugin's capabilities, known once it has started.
      if (this.host.capabilities === undefined && typeof this.host.start === "function") {
        if (this.switching) await this.switching;
        await this.host.start().catch(() => undefined);
      }
      reply = await this.call("read", {
        type: this.type,
        key: input.key ?? JSON.stringify(input.locator).slice(0, 500),
        locator: input.locator,
        account: input.account,
        dueUnits: input.dueUnits,
        categories: input.categories,
        items,
        ...(this.host.capabilities?.itemContext ? this.itemContext(input.items) : {}),
        checkpoints,
        cache: input.cache,
        final: input.final,
        structured: input.structured ?? false,
        ...(input.postMergeCI !== undefined ? { postMergeCI: input.postMergeCI } : {}),
        snapshotRequired: input.snapshotRequired ?? false,
        startedAt: input.startedAt ?? input.now,
        cadenceS: Math.max(1, Math.round(input.cadenceS)),
        now: input.now,
        deadline,
        ...(input.callAllowance !== undefined ? { callAllowance: input.callAllowance } : {}),
      }, deadline) as PluginReadResult;
    } catch (error) {
      return this.thrown(input, error);
    }
    const problem = this.invalid(reply, due) ?? (input.final && input.dueUnits.some((unit) => !reply.units[unit])
      ? "final read did not return every due unit" : undefined);
    if (problem) {
      this.host.log("error", `invalid read result: ${problem}`);
      return this.failed(input, { kind: "server", message: `invalid result from ${this.plugin}: ${problem}` });
    }
    const result: ReadResult = { units: {}, cache: reply.cache };
    const key = input.key ?? JSON.stringify(input.locator);
    for (const [unit, outcome] of Object.entries(reply.units)) {
      // One-shot evidence must not reset or append to an ongoing scan. A partial reply
      // also cannot prove a fresh final sweep, even if it completes the accumulated scan.
      const normalized = input.direct ? outcome as UnitResult : this.unitResult(`${key}\0${input.account}`, unit, outcome, input.checkpoints.has(unit));
      result.units[unit] = input.final && outcome.outcome === "partial" ? outcome as UnitResult : normalized;
    }
    if (reply.nextDueS) result.nextDueS = reply.nextDueS;
    if (reply.status) result.status = reply.status as ReadResult["status"] & object;
    if (reply.calls !== undefined) result.calls = reply.calls;
    if (reply.rateLimit) result.rateLimit = reply.rateLimit;
    if (reply.error) {
      result.error = { kind: reply.error.kind, message: reply.error.message, ...(reply.error.retryAfterS ? { retryAfterS: reply.error.retryAfterS } : {}) };
      if (reply.error.kind === "auth") this.accounts.set(this.plugin, gapAccount, "sign-in-required", reply.error.message);
    }
    if (reply.terminal !== undefined) {
      if (this.defaults.until.includes(reply.terminal)) result.terminal = reply.terminal;
      else this.host.log("warn", `terminal state ${reply.terminal} is not declared in defaults.until; ignored`);
    }
    if (this.type === "github.pull_request" && reply.postMergeCIPending) result.postMergeCIPending = true;
    if (reply.terminalEvent) result.terminalEvent = reply.terminalEvent;
    if (reply.finishedReport) result.finishedReport = reply.finishedReport as NonNullable<ReadResult["finishedReport"]>;
    if (reply.evidence !== undefined) {
      const evidence = this.evidence(reply.evidence);
      if (evidence) result.evidence = evidence;
    }
    return result;
  }

  /** Map a request failure; a thrown read error is a failed read of every due unit. */
  private thrown(input: ReadInput<unknown>, error: unknown): ReadResult {
    if (error instanceof RemoteError) {
      const message = error.message.slice(0, 300);
      if (error.code === PLUGIN_ERR.signIn) {
        this.accounts.set(this.plugin, qualifiedAccount(this.plugin, input.account, input.budgetKey), "sign-in-required", message);
        return this.failed(input, { kind: "auth", message: `sign-in required: ${this.signInHint()}` }, "sign-in-required");
      }
      if (error.code === PLUGIN_ERR.notFound) return this.failed(input, { kind: "not-found", message }, "not-found");
      if (error.code === PLUGIN_ERR.rateLimited) {
        const retry = Number((error.data as { retryAfterS?: unknown } | undefined)?.retryAfterS);
        return this.failed(input, { kind: "rate-limit", message, ...(Number.isInteger(retry) && retry > 0 ? { retryAfterS: retry } : {}) });
      }
      if (error.code === PLUGIN_ERR.cancelled) return this.failed(input, { kind: "network", message: "timeout" });
      return this.failed(input, { kind: "server", message });
    }
    if (error instanceof HostError) {
      // Only a timed-out or crashed request may have spent provider calls.
      const reached = error.reason === "timeout" || error.reason === "crashed" || error.reason === "protocol";
      return this.failed(input, { kind: error.reason === "timeout" ? "network" : "server", message: error.reason === "timeout" ? "timeout" : error.message },
        undefined, reached ? undefined : 0);
    }
    return this.failed(input, { kind: "server", message: error instanceof Error ? error.message : String(error) });
  }

  /** Rules the schema cannot express; a violation fails the whole read. */
  private invalid(reply: PluginReadResult, due: ReadonlySet<string>): string | undefined {
    if (reply.finishedReport && !this.categories.includes(reply.finishedReport.category)) {
      return `finishedReport.category: ${reply.finishedReport.category} is not declared`;
    }
    if (reply.terminalEvent && !this.categories.includes(reply.terminalEvent.category)) {
      return `terminalEvent.category: ${reply.terminalEvent.category} is not declared`;
    }
    let count = 0;
    const keys = new Set<string>();
    for (const [unit, outcome] of Object.entries(reply.units)) {
      if (!due.has(unit)) return `units.${unit}: not a due unit`;
      if (!("items" in outcome)) continue;
      count += outcome.items.length;
      for (const item of outcome.items) {
        if (keys.has(item.key)) return `units.${unit}.items: duplicate key ${item.key}`;
        keys.add(item.key);
        if (!this.categories.includes(item.category)) return `units.${unit}.items.${item.key}: category ${item.category} is not declared`;
        if (Buffer.byteLength(JSON.stringify(item.projection)) > LIMITS.maxProjectionBytes) return `units.${unit}.items.${item.key}: projection exceeds ${LIMITS.maxProjectionBytes} bytes`;
      }
    }
    if (count > LIMITS.maxItems) return `more than ${LIMITS.maxItems} items`;
    return undefined;
  }

  /**
   * Scan chunks: partial results of one pass over a snapshot unit, accumulated until the chunk
   * that completes it, whose union then counts as one full read.
   */
  private unitResult(key: string, unit: string, outcome: PluginUnitResult, hadCheckpoint: boolean): UnitResult {
    const scanKey = `${key}\0${unit}`;
    let scan = this.scans.get(scanKey);
    if (outcome.outcome !== "partial" || !outcome.scan) {
      // The daemon has followed this unit continuously since now; the next pass starts clean.
      this.scans.set(scanKey, { generation: undefined, items: new Map(), tainted: false });
      return outcome as UnitResult;
    }
    const items = outcome.items as ObservedItem[];
    const chunk = { outcome: "partial" as const, items, ...(outcome.cursor ? { cursor: outcome.cursor } : {}) };
    if (!scan || scan.generation !== outcome.scan.generation) {
      // A new generation discards an unfinished one. Without a record of this unit, earlier chunks
      // of the pass may have been lost with a daemon restart, so its union cannot prove completeness.
      scan = { generation: outcome.scan.generation, items: new Map(), tainted: !scan && hadCheckpoint };
      this.scans.set(scanKey, scan);
    }
    for (const item of items) scan.items.set(item.key, item);
    if (!outcome.scan.complete) return chunk;
    this.scans.set(scanKey, { generation: undefined, items: new Map(), tainted: false });
    if (scan.tainted) return chunk;
    return { outcome: "full", items: [...scan.items.values()], ...(outcome.cursor ? { cursor: outcome.cursor } : {}) };
  }

  /** Validate evidence against the declared kind and extension; on mismatch only the evidence is rejected. */
  private evidence(value: unknown): KindSnapshot | undefined {
    const validated = validateSnapshot(value);
    const reject = (reason: string) => {
      this.host.log("error", `evidence rejected: ${reason}`);
      return undefined;
    };
    if (!validated.ok) return reject(validated.error);
    const snapshot = validated.snapshot;
    if (!this.evidenceKind || snapshot.kind !== this.evidenceKind.kind || snapshot.kindVersion !== this.evidenceKind.kindVersion) {
      return reject(`evidence: ${snapshot.kind} v${snapshot.kindVersion} is not declared for ${this.type}`);
    }
    const declared = this.source.evidence?.extension;
    if (snapshot.extension) {
      if (!declared || snapshot.extension.type !== declared.type || snapshot.extension.version !== declared.version) {
        return reject(`evidence.extension: ${snapshot.extension.type} v${snapshot.extension.version} is not declared`);
      }
      const failure = this.extensionSchema ? validateJson(this.extensionSchema, snapshot.extension) : undefined;
      if (failure) return reject(`evidence.extension${failure}`);
    }
    for (const field of coreFields(snapshot.kind, snapshot.kindVersion)) {
      if (!(field in snapshot)) return reject(`evidence.${field}: required`);
    }
    return snapshot;
  }
}
