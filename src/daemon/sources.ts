// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../core/clock.js";
import { setEnabled } from "../plugin/install.js";
import type { PluginManager } from "../plugin/manager.js";
import type { ConnectionView, SourceView } from "../protocol/methods.js";
import type { Paths } from "../protocol/paths.js";
import type { Store } from "../store/store.js";
import type { App } from "./app.js";
import type { ConnectionAlerts } from "./connectionAlerts.js";
import type { CallBudgets } from "./budget.js";
import type { SourceRegistry } from "./registry.js";

export const GITHUB = "github";

/** A plugin's source ID; a plugin named like the built-in GitHub source is addressed as plugin:github. */
export function pluginSourceId(name: string): string {
  return name === GITHUB ? `plugin:${name}` : name;
}
const GITHUB_DISABLED = "source.github.disabled";
const PROBE_TTL_MS = 60_000;
const PROBE_TIMEOUT_MS = 5_000;
const MAX_PROBES = 32;
const PROBE_CONCURRENCY = 8;

/**
 * Whether the GitHub CLI has a token for a login on a host. Local only (no network); the token
 * itself is discarded, never logged or returned.
 */
export function ghTokenPresent(host: string, login: string): Promise<boolean> {
  if (process.env["SSW_GITHUB_TOKEN"]) return Promise.resolve(true);
  return new Promise((resolve) => {
    execFile("gh", ["auth", "token", "--hostname", host, "--user", login], { timeout: PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      (error, stdout) => resolve(!error && stdout.trim().length > 0));
  });
}

type Counts = ConnectionView["counts"]["byType"][string];

interface GroupStat {
  source_type: string;
  account: string;
  host: string | null;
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
 * Sources (GitHub, built in, and each plugin) and connections (one source with one account) as
 * the CLI and UIs show them. Read models over the store; enabling and disabling persist.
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

  /** The command that fixes a connection's sign-in problem, if known. */
  fixOf(connection: ConnectionView): string | null {
    if (connection.signIn?.command?.length) return connection.signIn.command.join(" ");
    if (connection.source === GITHUB && connection.auth.state === "denied") {
      const message = connection.auth.message ?? "";
      const sso = /authorize the token at (\S+)/.exec(message)?.[1];
      if (sso) return `Authorize the token for single sign-on at ${sso}`;
      if (/permitted IP addresses/.test(message)) return "Connect to a network the organization permits, such as the corporate VPN";
      return `Check that ${connection.account} has access, or map these owners to another account in github-accounts.json`;
    }
    if (connection.source === GITHUB) return `gh auth login --hostname ${connection.server ?? "github.com"}`;
    return this.plugins.status().find((plugin) => pluginSourceId(plugin.name) === connection.source)?.signIn ?? null;
  }

  /**
   * Re-evaluate connection states for the sign-in signal: cheap store reads, plus the local token
   * checks and plugins' `accounts.describe` at most every `probeEveryMs`.
   */
  async check(probeEveryMs = 5 * 60_000): Promise<void> {
    const now = this.clock.now();
    const probe = now - this.lastProbeAt >= probeEveryMs;
    if (probe) this.lastProbeAt = now;
    await this.connections(probe);
  }

  /** Local token check for a GitHub connection; replaceable in tests. */
  probe: (host: string, login: string) => Promise<boolean> = ghTokenPresent;
  private readonly probes = new Map<string, { at: number; present: Promise<boolean> }>();

  /** Probe results for GitHub connections, cached per host and login; at most MAX_PROBES, PROBE_CONCURRENCY at a time. */
  private async probeAll(targets: Array<{ host: string; login: string }>): Promise<Map<string, boolean>> {
    const now = this.clock.now();
    const result = new Map<string, boolean>();
    const queue = targets.slice(0, MAX_PROBES);
    const worker = async () => {
      for (let target = queue.shift(); target; target = queue.shift()) {
        const key = `${target.host}/${target.login}`;
        let cached = this.probes.get(key);
        if (!cached || now - cached.at >= PROBE_TTL_MS) {
          cached = { at: now, present: this.probe(target.host, target.login).catch(() => true) };
          this.probes.set(key, cached);
        }
        result.set(key, await cached.present);
      }
    };
    await Promise.all(Array.from({ length: PROBE_CONCURRENCY }, worker));
    return result;
  }

  /** Why GitHub is disabled, or undefined when it is enabled. */
  githubDisabled(): string | undefined {
    return this.store.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", GITHUB_DISABLED)?.value;
  }

  /** Why new watches and reads of a source type are refused, or undefined. */
  typeDisabled(type: string): string | undefined {
    if (!this.registry.has(type)) return undefined;
    if (this.registry.get(type).plugin) {
      const plugin = this.plugins.typeDisabled(type);
      return plugin ? `The ${plugin.plugin} source is disabled (${plugin.reason}); enable it with "ssw sources enable ${pluginSourceId(plugin.plugin)}".` : undefined;
    }
    const reason = this.githubDisabled();
    return reason === undefined ? undefined : `The GitHub source is disabled (${reason}); enable it with "ssw sources enable github".`;
  }

  private githubTypes(): string[] {
    return this.registry.builtIn().map((adapter) => adapter.type);
  }

  async list(): Promise<SourceView[]> {
    const connections = await this.connections(false);
    const count = (source: string) => connections.filter((connection) => connection.source === source).length;
    const disabled = this.githubDisabled();
    const github: SourceView = {
      id: GITHUB,
      kind: "builtin",
      label: "GitHub",
      version: null,
      state: disabled === undefined ? "running" : "disabled",
      enabled: disabled === undefined,
      types: this.githubTypes(),
      ...(disabled !== undefined ? { disabledReason: disabled } : {}),
      signIn: "gh auth login --hostname <host>",
      connections: count(GITHUB),
    };
    return [github, ...this.plugins.status().map((plugin): SourceView => ({
      id: pluginSourceId(plugin.name),
      kind: "plugin",
      label: plugin.name,
      version: plugin.version,
      state: plugin.state,
      enabled: plugin.enabled,
      types: plugin.types,
      ...(plugin.disabledReason ? { disabledReason: plugin.disabledReason } : {}),
      ...(plugin.error ? { error: plugin.error } : {}),
      ...(plugin.signIn ? { signIn: plugin.signIn } : {}),
      connections: count(pluginSourceId(plugin.name)),
    }))];
  }

  /** The plugin a source ID names, or undefined for the built-in GitHub source. */
  pluginName(id: string): string | undefined {
    if (id === GITHUB) return undefined;
    return this.plugin(id).name;
  }

  private plugin(id: string) {
    const plugin = this.plugins.status().find((candidate) => pluginSourceId(candidate.name) === id);
    if (!plugin) throw new Error(`No source named ${id}; see ssw sources.`);
    return plugin;
  }

  async setEnabled(id: string, enabled: boolean): Promise<SourceView> {
    const name = this.pluginName(id);
    if (name === undefined) {
      if (enabled) {
        const was = this.githubDisabled() !== undefined;
        this.store.run("DELETE FROM meta WHERE key = ?", GITHUB_DISABLED);
        if (was) for (const account of this.githubAccounts()) this.app.wakeAccount(this.githubTypes(), account);
      } else {
        this.store.run("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
          GITHUB_DISABLED, "disabled with ssw sources disable");
      }
    } else {
      setEnabled(this.paths, name, enabled, enabled ? undefined : "disabled with ssw sources disable");
      await this.plugins.reload();
    }
    this.app.emit("watches");
    return (await this.list()).find((source) => source.id === id)!;
  }

  private githubAccounts(): string[] {
    const marks = this.githubTypes().map(() => "?").join(", ");
    if (!marks) return [];
    return this.store.all<{ account: string }>(`SELECT DISTINCT account FROM collection_groups WHERE source_type IN (${marks})`, ...this.githubTypes())
      .map((row) => row.account);
  }

  /**
   * After a sign-in. GitHub reads `gh auth token` for every read, so this only brings reads
   * that failed with an auth error forward; a plugin reloads its credentials.
   */
  accountsReload(id: string): { notified: boolean; accounts: number } {
    const name = this.pluginName(id);
    if (name !== undefined) return this.plugins.accountsReload(name);
    const types = this.githubTypes();
    const marks = types.map(() => "?").join(", ");
    const blocked = marks ? this.store.all<{ account: string }>(
      `SELECT DISTINCT account FROM collection_groups WHERE source_type IN (${marks}) AND state <> 'completed' AND last_error LIKE 'auth:%'`, ...types,
    ) : [];
    for (const row of blocked) this.app.wakeAccount(types, row.account);
    return { notified: false, accounts: blocked.length };
  }

  /** GitHub accounts configured in github-accounts.json, by host, with the scopes they cover. */
  private mappedGitHub(): Map<string, { host: string; account: string; covers: string[] }> {
    const result = new Map<string, { host: string; account: string; covers: string[] }>();
    let map: Record<string, unknown> = {};
    try {
      map = (JSON.parse(readFileSync(join(this.paths.stateDir, "github-accounts.json"), "utf8")) as { accounts?: Record<string, unknown> }).accounts ?? {};
    } catch {
      return result;
    }
    for (const [scope, login] of Object.entries(map)) {
      if (typeof login !== "string") continue;
      const host = scope.split("/")[0]!.toLowerCase();
      const key = `${host}/${login}`.toLowerCase();
      const entry = result.get(key) ?? { host, account: login, covers: [] };
      entry.covers.push(scope);
      result.set(key, entry);
    }
    return result;
  }

  /** Connections; `probe` checks GitHub CLI tokens locally (cached). */
  async connections(probe = true): Promise<ConnectionView[]> {
    const now = this.clock.now();
    const stats = this.store.all<GroupStat>(
      `SELECT g.source_type, g.account, json_extract(g.locator_json, '$.host') AS host, g.budget_key, g.state, g.health, g.last_error,
              g.next_run_at, g.cadence_s, g.lease_until,
              EXISTS (SELECT 1 FROM subscriptions s WHERE s.group_id = g.id AND s.state = 'active') AS active,
              (SELECT count(*) FROM subscriptions s WHERE s.group_id = g.id AND s.state IN ('active', 'paused', 'suspended')) AS live,
              (SELECT max(s.active_until) FROM subscriptions s WHERE s.group_id = g.id AND s.state = 'active') AS polling_until,
              (SELECT max(c.complete_through) FROM checkpoints c WHERE c.group_id = g.id) AS last_ok
       FROM collection_groups g
       WHERE EXISTS (SELECT 1 FROM subscriptions s WHERE s.group_id = g.id AND s.state IN ('active', 'paused', 'suspended'))`,
    );
    const pluginOf = new Map<string, string>();
    const plugins = this.plugins.status();
    for (const plugin of plugins) for (const type of plugin.types) pluginOf.set(type, pluginSourceId(plugin.name));
    const githubTypes = new Set(this.githubTypes());

    const byId = new Map<string, ConnectionView & { budgetKeys: Set<string>; errors: string[]; denied: string[]; polled: number }>();
    const connection = (source: string, account: string, server: string | null, types: string[]) => {
      const id = server ? `${source}:${server}/${account}` : `${source}:${account}`;
      // GitHub logins are case-insensitive: one connection per account whatever its spelling.
      const lookup = source === GITHUB ? id.toLowerCase() : id;
      let entry = byId.get(lookup);
      if (!entry) {
        entry = {
          id, source, label: server ? `${server}/${account}` : account, server, account, covers: [], types: [...types].sort(),
          auth: { state: "unknown", message: null, lastOkAt: null }, budget: null,
          counts: { byType: {} }, watches: 0, budgetKeys: new Set(), errors: [], denied: [], polled: 0,
        };
        byId.set(lookup, entry);
      }
      return entry;
    };

    for (const row of stats) {
      const github = githubTypes.has(row.source_type);
      const source = github ? GITHUB : pluginOf.get(row.source_type);
      if (!source) continue;
      const entry = connection(source, row.account, github ? (row.host ?? "github.com").toLowerCase() : null,
        github ? [...githubTypes] : plugins.find((plugin) => pluginSourceId(plugin.name) === source)?.types ?? []);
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

    for (const mapped of this.mappedGitHub().values()) {
      connection(GITHUB, mapped.account, mapped.host, [...githubTypes]).covers.push(...mapped.covers);
    }
    for (const plugin of plugins) {
      for (const account of plugin.accounts) {
        const entry = connection(pluginSourceId(plugin.name), account.account, null, plugin.types);
        entry.auth.state = account.state === "sign-in-required" ? "signin_required" : account.state === "denied" ? "denied" : account.state === "ready" ? "ready" : "unknown";
        entry.auth.message = account.message;
      }
    }
    // Plugins that implement accounts.describe name their configured accounts, even unused ones,
    // and their credential state. A reported sign-in gap stays: reads are blocked until it clears.
    const described = probe
      ? await Promise.all(plugins.map(async (plugin) => [plugin, await this.plugins.describeAccounts(plugin.name)] as const))
      : [];
    for (const [plugin, accounts] of described) {
      for (const account of accounts ?? []) {
        const entry = connection(pluginSourceId(plugin.name), account.account, null, plugin.types);
        entry.label = account.label;
        if (account.server !== undefined) entry.server = account.server;
        if (account.covers) entry.covers.push(...account.covers);
        if (account.signIn) entry.signIn = account.signIn;
        if (entry.auth.state !== "signin_required" && entry.auth.state !== "denied") entry.auth = { ...entry.auth, state: account.state, message: account.message ?? null };
      }
    }

    const budgetRows = this.store.all<{ account: string; remaining: number | null; rate_limit: number | null; reset_at: number | null }>(
      "SELECT account, remaining, rate_limit, reset_at FROM budgets WHERE provider = 'github'");
    const calls = this.budgets.snapshot(now);
    const githubDisabled = this.githubDisabled();
    const tokens = probe && githubDisabled === undefined
      ? await this.probeAll([...byId.values()].filter((entry) => entry.source === GITHUB).map((entry) => ({ host: entry.server!, login: entry.account })))
      : new Map<string, boolean>();
    const list = [...byId.values()].map(({ budgetKeys, errors, denied, polled, ...entry }) => {
      if (entry.source === GITHUB) {
        const token = tokens.get(`${entry.server}/${entry.account}`);
        if (githubDisabled !== undefined) entry.auth = { ...entry.auth, state: "none", message: "The GitHub source is disabled" };
        else if (token === false) {
          entry.auth = { ...entry.auth, state: "signin_required", tokenPresent: false,
            message: `No GitHub CLI token for ${entry.account} on ${entry.server}; run "gh auth login --hostname ${entry.server}" as ${entry.account}.` };
        } else if (errors.length) entry.auth = { ...entry.auth, state: "signin_required", message: errors[0]! };
        else if (deniedEverywhere(denied.length, polled)) {
          entry.auth = { ...entry.auth, state: "denied", message: `${denied[0]!} (all ${polled} polled watches)` };
        }
        else if (entry.auth.lastOkAt) entry.auth = { ...entry.auth, state: "ready" };
        else if (token) entry.auth = { ...entry.auth, message: "GitHub CLI token present; not read yet" };
        if (token !== undefined) entry.auth.tokenPresent = token;
        // Rows without a host predate per-server budgets and are ignored.
        const budget = budgetRows.find((row) => row.account.toLowerCase() === `${entry.server}/${entry.account}`.toLowerCase());
        if (budget && budget.rate_limit !== null && budget.remaining !== null) {
          entry.budget = {
            used: budget.rate_limit - budget.remaining, remaining: budget.remaining, limit: budget.rate_limit,
            resetAt: budget.reset_at !== null ? new Date(budget.reset_at).toISOString() : null,
          };
        }
      } else {
        const plugin = plugins.find((candidate) => pluginSourceId(candidate.name) === entry.source);
        if (plugin && (!plugin.enabled || plugin.state === "disabled")) entry.auth = { ...entry.auth, state: "none", message: plugin.disabledReason ?? "The plugin is disabled" };
        else if (entry.auth.state === "unknown" && entry.auth.lastOkAt) entry.auth = { ...entry.auth, state: "ready" };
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
    if (!this.alerts) return list;
    this.alerts.update(list);
    return this.alerts.decorate(list);
  }
}

/**
 * A GitHub 403 refuses one resource; the connection itself counts as denied only when every
 * polled watch of the account is refused, and at least two are, so one inaccessible repository
 * never reads as an account problem.
 */
export function deniedEverywhere(denied: number, polled: number): boolean {
  return denied >= 2 && denied === polled;
}
