// SPDX-License-Identifier: Apache-2.0
import type { Logger } from "../daemon/log.js";
import type { SourceRegistry } from "../daemon/registry.js";
import type { Paths } from "../protocol/paths.js";
import type { Store } from "../store/store.js";
import { PluginSource, type AccountGap, type AccountStates } from "./adapter.js";
import { PluginHost, type HostState, type HostTimings } from "./host.js";
import { pluginLog, pluginStateDir, readInstalled, setEnabled, verifyFiles, type InstalledPlugin } from "./install.js";
import { loadManifest } from "./manifest.js";

export interface PluginStatus {
  name: string;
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

interface Entry {
  plugin: InstalledPlugin;
  host?: PluginHost;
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
    return row?.state === "sign-in-required" ? { state: "sign-in-required", ...(row.message ? { message: row.message } : {}) } : undefined;
  }

  set(plugin: string, account: string, state: "ready" | "sign-in-required", message?: string): void {
    const before = this.get(plugin, account);
    this.store.run(
      `INSERT INTO plugin_accounts (plugin, account, state, message, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (plugin, account) DO UPDATE SET state = excluded.state, message = excluded.message, updated_at = excluded.updated_at`,
      plugin, account, state, message?.slice(0, 500) ?? null, this.now(),
    );
    if (before && state === "ready") {
      this.log.info(`plugin ${plugin}: account ${account} ready`);
      this.onAccountReady(this.types(plugin), account);
    } else if (!before && state === "sign-in-required") {
      this.log.warn(`plugin ${plugin}: account ${account} needs sign-in`);
    }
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
      onNotification: (method, params) => {
        if (method === "account.state") {
          const state = params as { account: string; state: "ready" | "sign-in-required"; message?: string };
          this.set(plugin.name, state.account, state.state, state.message);
        }
      },
      ...(!plugin.enabled ? { disabled: plugin.disabledReason ?? "disabled with ssw plugin disable" } : {}),
      ...(this.timings ? { timings: this.timings } : {}),
      now: this.now,
    });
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
      new PluginSource(host, loaded.manifest, source, loaded.extensionSchemas.get(source.type), this, this.now));
    if (previous?.host) {
      // Upgrade: in-flight reads finish within their deadlines on the old process; new requests
      // wait until it has stopped. Checkpoints, items and pending events stay in the store.
      const old = previous.host;
      const switching = old.drain().then(() => old.close(), () => old.close());
      for (const adapter of adapters) adapter.switching = switching.finally(() => (adapter.switching = undefined));
    }
    for (const adapter of adapters) {
      const holder = this.sources.has(adapter.type) ? this.sources.get(adapter.type) : undefined;
      if (holder && holder.plugin !== plugin.name) {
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
    for (const [name, entry] of [...this.entries]) {
      if (installed[name]) continue;
      for (const adapter of entry.adapters) if (this.sources.has(adapter.type) && this.sources.get(adapter.type) === adapter) this.sources.unregister(adapter.type);
      this.entries.delete(name);
      await entry.host?.close();
      this.log.info(`plugin ${name} removed`);
    }
    for (const plugin of Object.values(installed)) {
      const entry = this.entries.get(plugin.name);
      if (!entry) {
        this.entries.set(plugin.name, this.create(plugin));
        continue;
      }
      if (entry.plugin.dir !== plugin.dir) {
        const next = this.create(plugin, entry);
        for (const adapter of entry.adapters) {
          if (!next.adapters.some((candidate) => candidate.type === adapter.type) && this.sources.get(adapter.type) === adapter) this.sources.unregister(adapter.type);
        }
        this.entries.set(plugin.name, next);
        this.log.info(`plugin ${plugin.name} upgraded ${entry.plugin.version} -> ${plugin.version}`);
        continue;
      }
      if (!plugin.enabled && entry.host && entry.host.disabled === undefined) {
        entry.host.disable(plugin.disabledReason ?? "disabled with ssw plugin disable");
      } else if (plugin.enabled && entry.host?.disabled !== undefined) {
        // Enabled again: a fresh host with a new crash history.
        const next = this.create(plugin);
        await entry.host.close();
        this.entries.set(plugin.name, next);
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
    const blocked = this.store.all<{ account: string }>("SELECT account FROM plugin_accounts WHERE plugin = ? AND state = 'sign-in-required'", name);
    this.store.run("DELETE FROM plugin_accounts WHERE plugin = ? AND state = 'sign-in-required'", name);
    for (const row of blocked) this.onAccountReady(this.types(name), row.account);
    return { notified: entry.host?.state === "running", accounts: blocked.length };
  }

  status(): PluginStatus[] {
    return [...this.entries.values()].map((entry) => ({
      name: entry.plugin.name,
      version: entry.plugin.version,
      enabled: entry.plugin.enabled,
      state: entry.error ? "invalid" : entry.host?.state ?? "stopped",
      generation: entry.host?.currentGeneration ?? 0,
      ...(entry.host?.pid ? { pid: entry.host.pid } : {}),
      types: entry.adapters.map((adapter) => adapter.type),
      ...(entry.host?.disabled ?? entry.plugin.disabledReason ? { disabledReason: entry.host?.disabled ?? entry.plugin.disabledReason } : {}),
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.adapters[0]?.manifest.signIn ? { signIn: `ssw plugin run ${entry.plugin.name} ${entry.adapters[0].manifest.signIn}` } : {}),
      accounts: this.store.all<{ account: string; state: string; message: string | null }>(
        "SELECT account, state, message FROM plugin_accounts WHERE plugin = ? ORDER BY account", entry.plugin.name),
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
  accountGap(type: string, account: string): { plugin: string; hint: string; message?: string } | undefined {
    for (const [name, entry] of this.entries) {
      const adapter = entry.adapters.find((candidate) => candidate.type === type);
      if (!adapter) continue;
      const gap = this.get(name, account);
      return gap ? { plugin: name, hint: adapter.signInHint(), ...(gap.message ? { message: gap.message } : {}) } : undefined;
    }
    return undefined;
  }

  /** Daemon exit: shut every plugin down; none outlives the daemon. */
  async closeAll(): Promise<void> {
    await Promise.all([...this.entries.values()].map((entry) => entry.host?.close()));
  }
}
