// SPDX-License-Identifier: Apache-2.0
import type { Clock } from "../core/clock.js";
import { qualifiedAccount } from "../core/source.js";
import { setEnabled } from "../plugin/install.js";
import type { PluginManager, PluginStatus } from "../plugin/manager.js";
import type { ConnectionView, SourceView } from "../protocol/methods.js";
import type { Paths } from "../protocol/paths.js";
import type { Store } from "../store/store.js";
import type { App } from "./app.js";
import type { ConnectionAlerts } from "./connectionAlerts.js";
import type { CallBudgets } from "./budget.js";
import type { SourceRegistry } from "./registry.js";

/** Provider of rate-limit snapshots in the budgets table, keyed by budget key (see Collector). */
const BUDGET_PROVIDER = "budget-key";

interface GroupStat {
  source_type: string;
  account: string;
  budget_key: string | null;
  state: string;
  health: string;
  last_error: string | null;
  next_run_at: number;
  cadence_s: number;
  lease_until: number | null;
  active: number;
  live: number;
  polling_until: number | null;
  last_ok: number | null;
}

/**
 * The identity of a connection within its source. A source that returns its own budget key per
 * account (`<source>:<server>/<account>` for GitHub) has one connection per key, so one account
 * name on two servers stays two connections; otherwise one per account.
 */
export function connectionKey(source: string, type: string, account: string, budgetKey: string | null): string {
  // Only a key that qualifies the account, such as `<server>/<account>`, splits it; a key shared by
  // several accounts (one identity with an account per service) or the default per type does not.
  return budgetKey === `${type}:${account}` ? account : qualifiedAccount(source, account, budgetKey);
}

/**
 * Sources (each plugin, including those built into the daemon such as GitHub) and connections
 * (one source with one account) as the CLI and UIs show them. Read models over the store;
 * enabling and disabling persist.
 */
export class Sources {
  constructor(
    private readonly app: App,
    private readonly store: Store,
    private readonly registry: SourceRegistry,
    private readonly plugins: PluginManager,
    private readonly budgets: CallBudgets,
    private readonly paths: Paths,
    private readonly clock: Clock,
  ) {}

  /** Signals sign-in problems; every connections listing updates it. */
  alerts: ConnectionAlerts | undefined;
  private lastProbeAt = -Infinity;
  /** The latest `accounts.describe` answer per source, kept so listings without probing stay stable. */
  /** Connections denied because every polled watch was refused, as of the latest listing. */
  private readonly readDenials = new Set<string>();
  private readonly lastDescribed = new Map<string, Awaited<ReturnType<PluginManager["describeAccounts"]>>>();

  /** The command that fixes a connection's sign-in problem, if known. */
  fixOf(connection: ConnectionView): string | null {
    // A refusal every watch's reads hit is explained by the provider; signing in again would not fix it.
    if (connection.auth.state === "denied" && this.readDenials.has(connection.id)) return connection.auth.message;
    if (connection.signIn?.command?.length) return connection.signIn.command.join(" ");
    return this.plugins.status().find((plugin) => plugin.id === connection.source)?.signIn ?? null;
  }

  /**
   * Re-evaluate connection states for the sign-in signal: cheap store reads, plus plugins'
   * `accounts.describe` (local credential checks) at most every `probeEveryMs`.
   */
  async check(probeEveryMs = 5 * 60_000): Promise<void> {
    const now = this.clock.now();
    const probe = now - this.lastProbeAt >= probeEveryMs;
    if (probe) this.lastProbeAt = now;
    await this.connections(probe);
  }

  /** Why new watches and reads of a source type are refused, or undefined. */
  typeDisabled(type: string): string | undefined {
    if (!this.registry.has(type) || !this.registry.get(type).plugin) return undefined;
    const plugin = this.plugins.typeDisabled(type);
    if (!plugin) return undefined;
    const label = this.plugins.status().find((status) => status.id === plugin.plugin)?.builtIn?.label ?? plugin.plugin;
    return `The ${label} source is disabled (${plugin.reason}); enable it with "ssw sources enable ${plugin.plugin}".`;
  }

  async list(): Promise<SourceView[]> {
    const connections = await this.connections(false);
    const count = (source: string) => connections.filter((connection) => connection.source === source).length;
    const view = (plugin: PluginStatus): SourceView => ({
      id: plugin.id,
      kind: plugin.builtIn ? "builtin" : "plugin",
      label: plugin.builtIn?.label ?? plugin.name,
      version: plugin.builtIn ? null : plugin.version,
      state: plugin.builtIn ? (plugin.enabled ? "running" : "disabled") : plugin.state,
      enabled: plugin.enabled,
      types: plugin.types,
      ...(plugin.disabledReason ? { disabledReason: plugin.disabledReason } : {}),
      ...(plugin.error ? { error: plugin.error } : {}),
      ...(plugin.signIn ? { signIn: plugin.signIn } : {}),
      connections: count(plugin.id),
    });
    const all = this.plugins.status();
    return [...all.filter((plugin) => plugin.builtIn), ...all.filter((plugin) => !plugin.builtIn)].map(view);
  }

  private plugin(id: string): PluginStatus {
    const plugin = this.plugins.status().find((candidate) => candidate.id === id);
    if (!plugin) throw new Error(`No source named ${id}; see ssw sources.`);
    return plugin;
  }

  /** An account's state changed: the next listing does not reuse an older accounts.describe answer. */
  forgetDescribed(): void {
    this.lastDescribed.clear();
  }

  /** How people name a source: a built-in source's label, otherwise its ID. */
  label(id: string): string {
    return this.plugins.status().find((plugin) => plugin.id === id)?.builtIn?.label ?? id;
  }

  /** The plugin name of a source ID. */
  pluginName(id: string): string {
    return this.plugin(id).name;
  }

  async setEnabled(id: string, enabled: boolean): Promise<SourceView> {
    const plugin = this.plugin(id);
    if (plugin.builtIn) await this.plugins.setBuiltInEnabled(id, enabled);
    else {
      setEnabled(this.paths, plugin.name, enabled, enabled ? undefined : "disabled with ssw sources disable");
      await this.plugins.reload();
    }
    this.lastDescribed.delete(id);
    this.app.emit("watches");
    return (await this.list()).find((source) => source.id === id)!;
  }

  /** After a sign-in: the plugin reloads its credentials and reads waiting for sign-in are retried. */
  accountsReload(id: string): { notified: boolean; accounts: number } {
    this.plugin(id);
    this.lastDescribed.delete(id);
    const result = this.plugins.accountsReload(id);
    // Reads that failed with an auth error before a sign-in gap was recorded are retried too.
    const types = this.plugin(id).types;
    const marks = types.map(() => "?").join(", ");
    const failed = marks ? this.store.all<{ account: string }>(
      `SELECT DISTINCT account FROM collection_groups WHERE source_type IN (${marks}) AND state <> 'completed' AND last_error LIKE 'auth:%'`, ...types,
    ) : [];
    for (const row of failed) this.app.wakeAccount(types, row.account);
    return { notified: result.notified, accounts: Math.max(result.accounts, failed.length) };
  }

  /** Connections; `probe` asks plugins for `accounts.describe` (local credential checks, cached briefly). */
  async connections(probe = true): Promise<ConnectionView[]> {
    const now = this.clock.now();
    const stats = this.store.all<GroupStat>(
      `SELECT g.source_type, g.account, g.budget_key, g.state, g.health, g.last_error,
              g.next_run_at, g.cadence_s, g.lease_until,
              EXISTS (SELECT 1 FROM subscriptions s WHERE s.group_id = g.id AND s.state = 'active') AS active,
              (SELECT count(*) FROM subscriptions s WHERE s.group_id = g.id AND s.state IN ('active', 'paused', 'suspended')) AS live,
              (SELECT max(s.active_until) FROM subscriptions s WHERE s.group_id = g.id AND s.state = 'active') AS polling_until,
              (SELECT max(c.complete_through) FROM checkpoints c WHERE c.group_id = g.id) AS last_ok
       FROM collection_groups g
       WHERE EXISTS (SELECT 1 FROM subscriptions s WHERE s.group_id = g.id AND s.state IN ('active', 'paused', 'suspended'))`,
    );
    const plugins = this.plugins.status();
    const pluginOf = new Map<string, PluginStatus>();
    for (const plugin of plugins) for (const type of plugin.types) pluginOf.set(type, plugin);

    if (probe) {
      await Promise.all(plugins.map(async (plugin) => {
        const accounts = await this.plugins.describeAccounts(plugin.id);
        if (accounts) this.lastDescribed.set(plugin.id, accounts);
      }));
    }

    type Entry = ConnectionView & { budgetKeys: Set<string>; errors: string[]; denied: string[]; polled: number };
    const byId = new Map<string, Entry>();
    const connection = (plugin: PluginStatus, key: string, account: string) => {
      const id = `${plugin.id}:${key}`;
      // Account names are matched case-insensitively within a source, as GitHub logins are.
      const lookup = id.toLowerCase();
      let entry = byId.get(lookup);
      if (!entry) {
        const server = key !== account && key.endsWith(`/${account}`) ? key.slice(0, -account.length - 1) : null;
        entry = {
          id, source: plugin.id, label: key, server, account, covers: [], types: [...plugin.types].sort(),
          auth: { state: "unknown", message: null, lastOkAt: null }, budget: null,
          counts: { byType: {} }, watches: 0, budgetKeys: new Set(), errors: [], denied: [], polled: 0,
        };
        byId.set(lookup, entry);
      }
      return entry;
    };

    for (const row of stats) {
      const plugin = pluginOf.get(row.source_type);
      if (!plugin) continue;
      const entry = connection(plugin, connectionKey(plugin.id, row.source_type, row.account, row.budget_key), row.account);
      const counts = entry.counts.byType[row.source_type] ??= { active: 0, sleeping: 0, idle: 0, done: 0, disabled: 0, blocked: 0, degraded: 0, overdue: 0 };
      entry.watches += row.live;
      entry.budgetKeys.add(row.budget_key ?? `${row.source_type}:${row.account}`);
      if (row.last_ok !== null && (entry.auth.lastOkAt === null || row.last_ok > Date.parse(entry.auth.lastOkAt))) entry.auth.lastOkAt = new Date(row.last_ok).toISOString();
      if (row.state === "completed") {
        counts.done++;
        continue;
      }
      if (this.typeDisabled(row.source_type)) {
        // Not polled on purpose: neither active nor overdue.
        counts.disabled++;
        continue;
      }
      if (!row.active) counts.idle++;
      else if (this.app.usesActivePolling(row.source_type) && !(row.polling_until !== null && row.polling_until > now)) counts.sleeping++;
      else counts.active++;
      if (row.health === "blocked") counts.blocked++;
      if (row.health === "degraded") counts.degraded++;
      if (row.active && row.next_run_at < now - Math.max(row.cadence_s * 1000, 60_000) && !(row.lease_until !== null && row.lease_until >= now)) counts.overdue++;
      if (row.last_error?.startsWith("auth:")) entry.errors.push(row.last_error.slice(5).trim());
      if (row.active) {
        entry.polled++;
        if (row.last_error?.startsWith("denied:")) entry.denied.push(row.last_error.slice(7).trim());
      }
    }

    // Plugins that implement accounts.describe name their configured accounts, even unused ones,
    // and their credential state; budgetKey ties an account to its connection.
    const reported = new Set<string>();
    for (const plugin of plugins) {
      for (const account of this.lastDescribed.get(plugin.id) ?? []) {
        const key = account.budgetKey ? connectionKey(plugin.id, "", account.account, account.budgetKey) : account.account;
        const entry = connection(plugin, key, account.account);
        entry.label = account.label;
        if (account.server !== undefined) entry.server = account.server;
        if (account.covers) entry.covers.push(...account.covers);
        if (account.signIn) entry.signIn = account.signIn;
        entry.auth = { ...entry.auth, state: account.state, message: account.message ?? null };
        reported.add(entry.id);
      }
    }
    // A sign-in gap the plugin reported (or a read hit) holds the account's reads until it clears.
    for (const plugin of plugins) {
      for (const account of plugin.accounts) {
        const gap = account.state === "sign-in-required" ? "signin_required" : account.state === "denied" ? "denied" : undefined;
        // A state per server (`<server>/<account>`) belongs to that connection; a plain account's to all of its connections.
        const name = account.account.toLowerCase();
        const matching = [...byId.values()].filter((entry) => entry.source === plugin.id &&
          (entry.id.slice(plugin.id.length + 1).toLowerCase() === name || entry.account.toLowerCase() === name));
        const plain = name.includes("/") ? account.account.slice(account.account.lastIndexOf("/") + 1) : account.account;
        const entries = matching.length ? matching : [connection(plugin, account.account, plain)];
        for (const entry of entries) {
          if (gap) entry.auth = { ...entry.auth, state: gap, message: account.message };
          else if (!reported.has(entry.id) && account.state === "ready") entry.auth = { ...entry.auth, state: "ready", message: account.message };
        }
      }
    }

    const budgetRows = this.store.all<{ account: string; remaining: number | null; rate_limit: number | null; reset_at: number | null }>(
      "SELECT account, remaining, rate_limit, reset_at FROM budgets WHERE provider = ?", BUDGET_PROVIDER);
    const calls = this.budgets.snapshot(now);
    const denials = new Set<string>();
    const list = [...byId.values()].map(({ budgetKeys, errors, denied, polled, ...entry }) => {
      const plugin = plugins.find((candidate) => candidate.id === entry.source);
      if (plugin && (!plugin.enabled || plugin.state === "disabled")) {
        entry.auth = { ...entry.auth, state: "none", message: plugin.disabledReason ?? `The ${plugin.builtIn?.label ?? plugin.name} source is disabled` };
      } else if (entry.auth.state !== "signin_required" && entry.auth.state !== "denied") {
        if (errors.length) entry.auth = { ...entry.auth, state: "signin_required", message: errors[0]! };
        else if (deniedEverywhere(denied.length, polled)) {
          entry.auth = { ...entry.auth, state: "denied", message: `${denied[0]!} (all ${polled} polled watches)` };
          denials.add(entry.id);
        }
        else if (entry.auth.lastOkAt && entry.auth.state === "unknown") entry.auth = { ...entry.auth, state: "ready" };
      }
      // A provider's rate-limit snapshot, else the calls the source used this hour against its budget.
      const snapshot = budgetRows.find((row) => budgetKeys.has(row.account) && row.rate_limit !== null && row.remaining !== null);
      if (snapshot) {
        entry.budget = {
          used: snapshot.rate_limit! - snapshot.remaining!, remaining: snapshot.remaining, limit: snapshot.rate_limit,
          resetAt: snapshot.reset_at !== null ? new Date(snapshot.reset_at).toISOString() : null,
        };
      } else {
        // A window past its reset no longer limits reads: the next read starts a fresh one.
        const windows = calls.filter((window) => budgetKeys.has(window.budgetKey) && window.resetAt > now);
        const limit = entry.types.map((type) => this.registry.has(type) ? this.registry.get(type).budget?.callsPerHour : undefined).find((value) => value !== undefined);
        if (windows.length) {
          const used = windows.reduce((sum, window) => sum + window.used + window.reserved, 0);
          entry.budget = {
            used, remaining: limit !== undefined ? Math.max(0, limit - used) : null, limit: limit ?? null,
            resetAt: new Date(Math.min(...windows.map((window) => window.resetAt))).toISOString(),
          };
        }
      }
      entry.covers = [...new Set(entry.covers)].sort();
      return entry;
    }).sort((a, b) => a.id.localeCompare(b.id));
    this.readDenials.clear();
    for (const id of denials) this.readDenials.add(id);
    if (!this.alerts) return list;
    this.alerts.update(list);
    return this.alerts.decorate(list);
  }
}

/**
 * A 403 refuses one resource; the connection itself counts as denied only when every polled
 * watch of the account is refused, and at least two are, so one inaccessible repository never
 * reads as an account problem.
 */
export function deniedEverywhere(denied: number, polled: number): boolean {
  return denied >= 2 && denied === polled;
}
