// SPDX-License-Identifier: Apache-2.0
import { qualifiedAccount } from "../core/source.js";
import type { Logger } from "../daemon/log.js";
import type { SourceRegistry } from "../daemon/registry.js";
import type { Paths } from "../protocol/paths.js";
import type { Store } from "../store/store.js";
import { PluginSource, type AccountGap, type AccountGapState, type AccountStates } from "./adapter.js";
import { PluginHost, type HostState, type HostTimings, type SourceHost } from "./host.js";
import { InProcessHost, type InProcessPlugin } from "./inProcess.js";
import { pluginLog, pluginStateDir, readInstalled, setEnabled, verifyFiles, type InstalledPlugin } from "./install.js";
import { loadManifest } from "./manifest.js";
import { PLUGIN_ERR, type AuthorizeStep, type DescribedAccount, type Manifest, type PluginCapabilities } from "./protocol.js";
import { RemoteError } from "../protocol/connection.js";

const CAPABILITIES_KEY = "plugin.capabilities:";

/** Deadline of `accounts.describe`; results are cached for DESCRIBE_TTL_MS. */
const DESCRIBE_MS = 5_000;
const DESCRIBE_TTL_MS = 60_000;
/** Longest interactive sign-in the daemon waits for. */
export const AUTHORIZE_MS = 15 * 60_000;

export interface AuthorizeResult {
  account: string;
  state: "ready" | "failed";
  message?: string;
}

export interface PluginStatus {
  /** The source ID: the plugin name, or plugin:<name> for an installed plugin named like a built-in one. */
  id: string;
  name: string;
  /** Set for plugins built into the daemon, which run in its process. */
  builtIn?: { label: string };
  version: string;
  enabled: boolean;
  state: HostState | "invalid";
  generation: number;
  pid?: number;
  types: string[];
  disabledReason?: string;
  error?: string;
  signIn?: string;
  accounts: Array<{ account: string; state: string; message: string | null }>;
}

/** A plugin built into the daemon: its in-process implementation and how it is shown. */
export interface BuiltInPlugin {
  plugin: InProcessPlugin;
  /** Display name, such as "GitHub". */
  label: string;
  /** The command a user runs to sign in, shown in sources.list. */
  signIn?: string;
}

/** Meta key that holds why a built-in plugin is disabled. */
export const builtInDisabledKey = (name: string) => `source.${name}.disabled`;

interface Entry {
  plugin: InstalledPlugin;
  builtIn?: BuiltInPlugin;
  host?: SourceHost;
  adapters: PluginSource[];
  error?: string;
}

/**
 * Installed plugins in the daemon: one host per plugin and one source adapter per type. The user
 * decides what is installed and enabled; this decides when processes run.
 */
export class PluginManager implements AccountStates {
  private readonly entries = new Map<string, Entry>();
  private reloading: Promise<void> = Promise.resolve();
  private readonly described = new Map<string, { at: number; accounts: Promise<DescribedAccount[] | undefined> }>();
  private readonly progress = new Map<string, (step: AuthorizeStep) => void>();
  /** A plugin pushed `sources.changed` for one of its own types; set by the daemon. */
  onSourcesChanged: ((type: string, keys: string[], account?: string) => void) | undefined;
  /** An account's sign-in state changed; set by the daemon. */
  onAccountState: (() => void) | undefined;

  constructor(
    private readonly paths: Paths,
    private readonly sources: SourceRegistry,
    private readonly store: Store,
    private readonly log: Logger,
    /** An account can be read again: bring its sources' reads forward. */
    private readonly onAccountReady: (types: string[], account: string) => void,
    /** Source types became available, such as after reinstalling a removed plugin. */
    private readonly onTypesInstalled: (types: string[]) => void,
    private readonly timings?: Partial<HostTimings>,
    private readonly now: () => number = Date.now,
  ) {}

  get(plugin: string, account: string): AccountGap | undefined {
    const row = this.store.get<{ state: string; message: string | null }>("SELECT state, message FROM plugin_accounts WHERE plugin = ? AND account = ?", plugin, account);
    return row?.state === "sign-in-required" || row?.state === "denied"
      ? { state: row.state, ...(row.message ? { message: row.message } : {}) } : undefined;
  }

  set(plugin: string, account: string, state: "ready" | AccountGapState, message?: string): void {
    const before = this.get(plugin, account);
    this.store.run(
      `INSERT INTO plugin_accounts (plugin, account, state, message, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (plugin, account) DO UPDATE SET state = excluded.state, message = excluded.message, updated_at = excluded.updated_at`,
      plugin, account, state, message?.slice(0, 500) ?? null, this.now(),
    );
    if (before && state === "ready") {
      this.log.info(`plugin ${plugin}: account ${account} ready`);
      this.onAccountReady(this.types(plugin), account);
    } else if (state !== "ready" && before?.state !== state) {
      this.log.warn(`plugin ${plugin}: account ${account} ${state === "denied" ? "is denied access" : "needs sign-in"}`);
    }
    if (state !== "ready" || before) this.onAccountState?.();
  }

  private types(plugin: string): string[] {
    return this.entries.get(plugin)?.adapters.map((adapter) => adapter.type) ?? [];
  }

  /** Re-read installed plugins: add, remove, enable, disable and upgrade. Serialized. */
  reload(): Promise<void> {
    this.reloading = this.reloading.then(() => this.apply(), () => this.apply());
    return this.reloading;
  }

  private host(plugin: InstalledPlugin, manifest: ReturnType<typeof loadManifest>["manifest"]): PluginHost {
    return new PluginHost({
      name: plugin.name,
      dir: plugin.dir,
      manifest,
      stateDir: pluginStateDir(this.paths, plugin.name),
      logFile: pluginLog(this.paths, plugin.name),
      log: this.log,
      verify: () => verifyFiles(plugin),
      disable: (reason) => {
        const current = readInstalled(this.paths)[plugin.name];
        if (current?.enabled && current.dir === plugin.dir) setEnabled(this.paths, plugin.name, false, reason);
      },
      onNotification: (method, params) => this.notification(this.idOf(plugin.name), manifest, method, params),
      ...(!plugin.enabled ? { disabled: plugin.disabledReason ?? "disabled with ssw plugin disable" } : {}),
      ...(this.cachedCapabilities(plugin) ? { capabilities: this.cachedCapabilities(plugin)! } : {}),
      onCapabilities: (capabilities) => this.store.run(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        CAPABILITIES_KEY + plugin.name, JSON.stringify({ version: plugin.version, dir: plugin.dir, capabilities })),
      ...(this.timings ? { timings: this.timings } : {}),
      now: this.now,
    });
  }

  private notification(name: string, manifest: Manifest, method: string, params: unknown): void {
    if (method === "account.state") {
      const state = params as { account: string; state: "ready" | "sign-in-required"; message?: string };
      this.set(name, state.account, state.state, state.message);
      this.described.delete(name);
    } else if (method === "sources.changed") {
      const changed = params as { type: string; keys: string[]; account?: string };
      if (!manifest.sources.some((source) => source.type === changed.type)) {
        this.log.warn(`plugin ${name}: sources.changed for ${changed.type}, which it does not provide; ignored`);
        return;
      }
      this.onSourcesChanged?.(changed.type, changed.keys, changed.account);
    } else if (method === "authorize.progress") {
      // Steps can carry a short-lived user code: hand them to the caller, never to a log.
      const { requestId, step } = params as { requestId: string; step: AuthorizeStep };
      this.progress.get(requestId)?.(step);
    }
  }

  /**
   * Add a plugin built into the daemon. It runs in the daemon's process, is always present and
   * is enabled unless the user disabled it (persisted in the store, not in installed.json).
   */
  addBuiltIn(builtIn: BuiltInPlugin): void {
    const { manifest } = builtIn.plugin;
    if (this.entries.has(manifest.name)) throw new Error(`plugin ${manifest.name} is already loaded`);
    this.entries.set(manifest.name, this.createBuiltIn(builtIn));
  }

  private createBuiltIn(builtIn: BuiltInPlugin): Entry {
    const { manifest } = builtIn.plugin;
    const disabledReason = this.store.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", builtInDisabledKey(manifest.name))?.value;
    const plugin: InstalledPlugin = {
      name: manifest.name, version: manifest.version, dir: "", enabled: disabledReason === undefined, hashes: {}, installedAt: 0,
      ...(disabledReason !== undefined ? { disabledReason } : {}),
    };
    const host = new InProcessHost(builtIn.plugin, {
      log: this.log,
      onNotification: (method, params) => this.notification(manifest.name, manifest, method, params),
      ...(disabledReason !== undefined ? { disabled: disabledReason } : {}),
      now: this.now,
    });
    const adapters = manifest.sources.map((source) => new PluginSource(host, manifest, source, undefined, this, this.now, true));
    for (const adapter of adapters) this.sources.register(adapter);
    this.onTypesInstalled(adapters.map((adapter) => adapter.type));
    return { plugin, builtIn, host, adapters };
  }

  /** Enable or disable a built-in plugin; persists. Enabling brings its accounts' reads forward. */
  async setBuiltInEnabled(name: string, enabled: boolean, reason = "disabled with ssw sources disable"): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry?.builtIn) throw new Error(`No built-in source named ${name}`);
    if (enabled === entry.plugin.enabled) return;
    if (enabled) this.store.run("DELETE FROM meta WHERE key = ?", builtInDisabledKey(name));
    else this.store.run("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", builtInDisabledKey(name), reason);
    await entry.host?.close();
    const next = this.createBuiltIn(entry.builtIn);
    this.entries.set(name, next);
    this.described.delete(name);
    if (enabled) {
      for (const type of next.adapters.map((adapter) => adapter.type)) {
        for (const row of this.store.all<{ account: string }>("SELECT DISTINCT account FROM collection_groups WHERE source_type = ?", type)) {
          this.onAccountReady([type], row.account);
        }
      }
    }
  }

  /** The source ID of a plugin: its name, or plugin:<name> when a built-in source has that name. */
  idOf(name: string): string {
    const holder = this.entries.get(name);
    return holder?.builtIn ? `plugin:${name}` : name;
  }

  /** A user retries an account's reads: forget its sign-in gap once; a read hitting it again records it again. */
  clearGap(type: string, account: string, budgetKey?: string | null): void {
    for (const [id, entry] of this.entries) {
      if (!entry.adapters.some((adapter) => adapter.type === type)) continue;
      this.store.run("DELETE FROM plugin_accounts WHERE plugin = ? AND account = ? AND state IN ('sign-in-required', 'denied')", id, qualifiedAccount(id, account, budgetKey));
    }
  }

  /** Whether a source is a plugin built into the daemon. */
  isBuiltIn(name: string): boolean {
    return !!this.entries.get(name)?.builtIn;
  }

  /** Capabilities of this exact installed version from an earlier start; an upgrade or reinstall forgets them. */
  private cachedCapabilities(plugin: InstalledPlugin): PluginCapabilities | undefined {
    const row = this.store.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", CAPABILITIES_KEY + plugin.name);
    if (!row) return undefined;
    try {
      const cached = JSON.parse(row.value) as { version: string; dir: string; capabilities: PluginCapabilities };
      return cached.version === plugin.version && cached.dir === plugin.dir ? cached.capabilities : undefined;
    } catch {
      return undefined;
    }
  }

  private create(plugin: InstalledPlugin, previous?: Entry): Entry {
    let loaded: ReturnType<typeof loadManifest>;
    try {
      loaded = loadManifest(plugin.dir);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.error(`plugin ${plugin.name}: ${message}`);
      return { plugin, adapters: [], error: message };
    }
    const host = this.host(plugin, loaded.manifest);
    const adapters = loaded.manifest.sources.map((source) =>
      new PluginSource(host, loaded.manifest, source, loaded.extensionSchemas.get(source.type), this, this.now, false, this.idOf(plugin.name)));
    if (previous?.host) {
      // Upgrade: in-flight reads finish within their deadlines on the old process; new requests
      // wait until it has stopped. Checkpoints, items and pending events stay in the store.
      const old = previous.host;
      const switching = old.drain().then(() => old.close(), () => old.close());
      for (const adapter of adapters) adapter.switching = switching.finally(() => (adapter.switching = undefined));
    }
    for (const adapter of adapters) {
      const holder = this.sources.has(adapter.type) ? this.sources.get(adapter.type) : undefined;
      if (holder && holder.plugin !== this.idOf(plugin.name)) {
        this.log.error(`plugin ${plugin.name}: source type ${adapter.type} is already provided; skipped`);
        continue;
      }
      this.sources.register(adapter);
    }
    this.onTypesInstalled(adapters.map((adapter) => adapter.type));
    return { plugin, host, adapters };
  }

  private async apply(): Promise<void> {
    const installed = readInstalled(this.paths);
    const installedIds = new Set(Object.keys(installed).map((name) => this.idOf(name)));
    for (const [name, entry] of [...this.entries]) {
      if (entry.builtIn || installedIds.has(name)) continue;
      for (const adapter of entry.adapters) if (this.sources.has(adapter.type) && this.sources.get(adapter.type) === adapter) this.sources.unregister(adapter.type);
      this.entries.delete(name);
      this.store.run("DELETE FROM meta WHERE key = ?", CAPABILITIES_KEY + entry.plugin.name);
      await entry.host?.close();
      this.log.info(`plugin ${name} removed`);
    }
    for (const plugin of Object.values(installed)) {
      const id = this.idOf(plugin.name);
      const entry = this.entries.get(id);
      if (!entry) {
        this.entries.set(id, this.create(plugin));
        continue;
      }
      if (entry.plugin.dir !== plugin.dir) {
        const next = this.create(plugin, entry);
        for (const adapter of entry.adapters) {
          if (!next.adapters.some((candidate) => candidate.type === adapter.type) && this.sources.get(adapter.type) === adapter) this.sources.unregister(adapter.type);
        }
        this.entries.set(id, next);
        this.log.info(`plugin ${plugin.name} upgraded ${entry.plugin.version} -> ${plugin.version}`);
        continue;
      }
      if (!plugin.enabled && entry.host && entry.host.disabled === undefined) {
        entry.host.disable(plugin.disabledReason ?? "disabled with ssw plugin disable");
      } else if (plugin.enabled && entry.host?.disabled !== undefined) {
        // Enabled again: a fresh host with a new crash history.
        const next = this.create(plugin);
        await entry.host.close();
        this.entries.set(id, next);
        for (const type of next.adapters.map((adapter) => adapter.type)) {
          for (const row of this.store.all<{ account: string }>("SELECT DISTINCT account FROM collection_groups WHERE source_type = ?", type)) {
            this.onAccountReady([type], row.account);
          }
        }
      }
      entry.plugin = plugin;
    }
  }

  /** After an interactive sign-in: the running plugin reloads its credentials and blocked reads are retried. */
  accountsReload(name: string): { notified: boolean; accounts: number } {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`No plugin named ${name}`);
    entry.host?.notify("accounts.reload", {});
    const blocked = this.store.all<{ account: string }>("SELECT account FROM plugin_accounts WHERE plugin = ? AND state IN ('sign-in-required', 'denied')", name);
    this.store.run("DELETE FROM plugin_accounts WHERE plugin = ? AND state IN ('sign-in-required', 'denied')", name);
    this.described.delete(name);
    for (const row of blocked) this.onAccountReady(this.types(name), row.account);
    if (blocked.length) this.onAccountState?.();
    return { notified: entry.host?.state === "running", accounts: blocked.length };
  }

  /**
   * The plugin's own description of its accounts, when it implements `accounts.describe`; undefined
   * otherwise or when it fails, and callers fall back to the reported account states. Starts the
   * plugin once if its capabilities are not known yet. Cached briefly.
   */
  describeAccounts(name: string): Promise<DescribedAccount[] | undefined> {
    const entry = this.entries.get(name);
    if (!entry?.host || entry.host.disabled !== undefined || !entry.plugin.enabled) return Promise.resolve(undefined);
    const now = this.now();
    const cached = this.described.get(name);
    if (cached && now - cached.at < DESCRIBE_TTL_MS) return cached.accounts;
    const host = entry.host;
    const accounts = (async () => {
      try {
        if (!host.capabilities) await host.start();
        if (!host.capabilities?.accountsDescribe) return undefined;
        const deadline = this.now() + DESCRIBE_MS;
        const described = (await host.request("accounts.describe", { deadline }, deadline) as { accounts: DescribedAccount[] }).accounts;
        this.applyDescribed(name, described);
        return described;
      } catch (error) {
        this.log.warn(`plugin ${name}: accounts.describe failed: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    })();
    this.described.set(name, { at: now, accounts });
    return accounts;
  }

  /**
   * A described account that needs sign-in or is denied blocks its reads, as an auth error would;
   * one described ready again lets its held reads run at once.
   */
  private applyDescribed(name: string, accounts: DescribedAccount[]): void {
    for (const account of accounts) {
      const key = qualifiedAccount(name, account.account, account.budgetKey);
      const gap = this.get(name, key);
      if (account.state === "signin_required" || account.state === "denied") {
        const state = account.state === "denied" ? "denied" : "sign-in-required";
        if (gap?.state !== state) this.set(name, key, state, account.message);
      } else if (account.state === "ready" && gap) {
        this.set(name, key, "ready");
      }
    }
  }

  /** Whether a plugin implements `authorize`, as far as known without starting it. */
  canAuthorize(name: string): boolean | undefined {
    const capabilities = this.entries.get(name)?.host?.capabilities;
    return capabilities ? capabilities.authorize === true : undefined;
  }

  /**
   * Sign one account in through the plugin's `authorize`. Steps for the user (device code, URL,
   * command) go to `onStep` only; they are never logged. On success the account is ready and its
   * blocked reads run again. The daemon's `connections.authorize` IPC method calls it.
   */
  async authorize(name: string, account: string, onStep: (step: AuthorizeStep) => void,
    options: { signal?: AbortSignal; timeoutMs?: number; server?: string } = {}): Promise<AuthorizeResult> {
    const entry = this.entries.get(name);
    if (!entry?.host) throw new Error(`No plugin named ${name}`);
    const host = entry.host;
    const cancelled = () => new RemoteError(PLUGIN_ERR.cancelled, "Cancelled");
    if (options.signal?.aborted) throw cancelled();
    if (!host.capabilities) await host.start();
    if (options.signal?.aborted) throw cancelled();
    if (!host.capabilities?.authorize) throw new Error(`Plugin ${name} does not support authorize; ${entry.adapters[0]?.signInHint() ?? "see its documentation"}`);
    let requestId: string | undefined;
    const abort = () => {
      if (requestId) host.notify("cancel", { requestId });
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    const deadline = this.now() + (options.timeoutMs ?? AUTHORIZE_MS);
    this.log.info(`plugin ${name}: authorize ${account} started`);
    try {
      const params = { account, ...(options.server ? { server: options.server } : {}), deadline };
      const result = await host.request("authorize", params, deadline, (id) => {
        requestId = id;
        this.progress.set(id, onStep);
        // Cancelled while waiting for a slot: cancel once the request itself has been sent.
        if (options.signal?.aborted) queueMicrotask(abort);
      }) as AuthorizeResult;
      this.log.info(`plugin ${name}: authorize ${account} ${result.state}`);
      if (result.state === "ready") {
        this.described.delete(name);
        this.set(name, result.account, "ready");
        // The account's sign-in state on each of its servers.
        for (const row of this.store.all<{ account: string }>("SELECT account FROM plugin_accounts WHERE plugin = ? AND account LIKE ?", name, `%/${result.account}`)) {
          if (!row.account.endsWith(`/${result.account}`)) continue;
          // Signed in on the connection's server only, when the daemon named one.
          if (options.server && row.account.toLowerCase() !== `${options.server}/${result.account}`.toLowerCase()) continue;
          this.set(name, row.account, "ready");
        }
      }
      return result;
    } finally {
      options.signal?.removeEventListener("abort", abort);
      if (requestId) this.progress.delete(requestId);
    }
  }

  status(): PluginStatus[] {
    return [...this.entries].map(([id, entry]) => ({
      id,
      name: entry.plugin.name,
      ...(entry.builtIn ? { builtIn: { label: entry.builtIn.label } } : {}),
      version: entry.plugin.version,
      enabled: entry.plugin.enabled,
      state: entry.error ? "invalid" : entry.host?.state ?? "stopped",
      generation: entry.host?.currentGeneration ?? 0,
      ...(entry.host?.pid ? { pid: entry.host.pid } : {}),
      types: entry.adapters.map((adapter) => adapter.type),
      ...(entry.host?.disabled ?? entry.plugin.disabledReason ? { disabledReason: entry.host?.disabled ?? entry.plugin.disabledReason } : {}),
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.builtIn?.signIn ? { signIn: entry.builtIn.signIn }
        : entry.adapters[0]?.manifest.signIn ? { signIn: `ssw plugin run ${entry.plugin.name} ${entry.adapters[0].manifest.signIn}` } : {}),
      accounts: this.store.all<{ account: string; state: string; message: string | null }>(
        "SELECT account, state, message FROM plugin_accounts WHERE plugin = ? ORDER BY account", id),
    }));
  }

  /** Why the plugin providing a source type is disabled, or undefined when it is enabled or unknown. */
  typeDisabled(type: string): { plugin: string; reason: string } | undefined {
    for (const [name, entry] of this.entries) {
      if (!entry.adapters.some((adapter) => adapter.type === type)) continue;
      const reason = !entry.plugin.enabled ? entry.plugin.disabledReason ?? "disabled" : entry.host?.disabled;
      return reason === undefined ? undefined : { plugin: name, reason };
    }
    return undefined;
  }

  /** The sign-in gap of an account read by a plugin source type. */
  accountGap(type: string, account: string, budgetKey?: string | null): { plugin: string; hint: string; message?: string } | undefined {
    for (const [name, entry] of this.entries) {
      const adapter = entry.adapters.find((candidate) => candidate.type === type);
      if (!adapter) continue;
      const gap = this.get(name, qualifiedAccount(name, account, budgetKey));
      return gap ? { plugin: name, hint: adapter.signInHint(), ...(gap.message ? { message: gap.message } : {}) } : undefined;
    }
    return undefined;
  }

  /** Daemon exit: shut every plugin down; none outlives the daemon. */
  async closeAll(): Promise<void> {
    await Promise.all([...this.entries.values()].map((entry) => entry.host?.close()));
  }
}
