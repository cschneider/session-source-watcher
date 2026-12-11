// SPDX-License-Identifier: Apache-2.0
import { CompletionSignal, completionDatabase } from "./completion.js";
import { ERR, RemoteError } from "../protocol/connection.js";
import type { PluginSyncResult } from "../protocol/methods.js";
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { connect } from "node:net";
import { systemClock, type Clock } from "../core/clock.js";
import { ensureSecret } from "../protocol/auth.js";
import { ensureDirs, type Paths } from "../protocol/paths.js";
import { Store } from "../store/store.js";
import { App } from "./app.js";
import { Collector } from "./collector.js";
import { ConnectionAlerts } from "./connectionAlerts.js";
import { DELIVERY_INTERVAL_MS, Delivery } from "./delivery.js";
import { Hints } from "./hints.js";
import { fileLogger, type Logger } from "./log.js";
import { SourceRegistry } from "./registry.js";
import { runRetention } from "./retention.js";
import { readSettings } from "./settings.js";
import { IpcServer } from "./server.js";
import { PluginManager, type BuiltInPlugin } from "../plugin/manager.js";
import { describeOutcome, readPluginList, syncPlugins } from "../plugin/sync.js";
import type { HostTimings } from "../plugin/host.js";
import { Sources } from "./sources.js";
import { processSupervisor, type Supervisor } from "./supervisor.js";

/** How long a planned stop waits by default for reads and sends in progress. */
export const DRAIN_MS = 10_000;

/** How often connection states are re-evaluated for the sign-in signal. */
export const CONNECTION_CHECK_MS = 30_000;

/** A first read usually takes a second or two; past this, `watch.add` returns without it. */
export const FIRST_READ_WAIT_MS = 8_000;

export interface DaemonOptions {
  paths: Paths;
  sources: SourceRegistry;
  clock?: Clock;
  logger?: Logger;
  /** Exit after this long with no active watches and no clients. 0 disables. */
  idleExitMs?: number;
  /** Disable timers; tests drive ticks explicitly. */
  manual?: boolean;
  /** Load installed source plugins (default), with optional process timings for tests; false disables plugins. */
  plugins?: false | { timings?: Partial<HostTimings> };
  /** Plugins built into the daemon, such as GitHub; they run in its process. */
  builtIns?: BuiltInPlugin[];
  /** How long `watch.add` waits for a new watch's first read. Defaults to 0 in manual mode. */
  firstReadWaitMs?: number;
  /** How the daemon was started and restarts; detected from the process environment by default. */
  supervisor?: Supervisor;
  /** The Session Completion State database to read outcomes from; false disables the signal. */
  completionDatabase?: string | false;
}

/** How often the daemon reads completion outcomes of bound sessions. */
const COMPLETION_INTERVAL_MS = 5000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function socketInUse(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

export class AlreadyRunning extends Error {}

export class Daemon {
  readonly store: Store;
  readonly app: App;
  readonly collector: Collector;
  readonly delivery: Delivery;
  readonly hints: Hints;
  readonly server: IpcServer;
  readonly plugins: PluginManager;
  readonly sources: Sources;
  readonly alerts: ConnectionAlerts;
  /** Marks sessions done from their completion records; absent when disabled. */
  readonly completion: CompletionSignal | undefined;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly timers: NodeJS.Timeout[] = [];
  private lockFd: number | undefined;
  private idleSince: number;
  private stopping = false;
  private collecting = false;
  onStop: () => void = () => {};
  readonly supervisor: Supervisor;
  /** The planned stop in progress, from `daemon.stop` or `daemon.restart`. */
  private shutdown: Promise<void> | undefined;
  private restarting = false;
  /** The process exit code once stopped. */
  exitCode = 0;
  private readonly pluginsReady: Promise<void>;
  private readonly settings: ReturnType<typeof readSettings>;
  private syncing = false;

  constructor(private readonly options: DaemonOptions) {
    // Everything the daemon creates (database, socket, log) is private to the user.
    process.umask(0o077);
    ensureDirs(options.paths);
    this.clock = options.clock ?? systemClock;
    this.log = options.logger ?? fileLogger(options.paths.log);
    options.sources.warn = (message) => this.log.warn(message);
    const settings = readSettings(options.paths.stateDir);
    this.settings = settings;
    this.acquireLock();
    const secret = ensureSecret(options.paths.secret);
    this.store = new Store(options.paths.database);
    this.app = new App(this.store, options.sources, this.clock, settings);
    this.app.firstReadWaitMs = options.firstReadWaitMs ?? (options.manual ? 0 : FIRST_READ_WAIT_MS);
    this.plugins = new PluginManager(options.paths, options.sources, this.store, this.log,
      (types, account) => this.app.wakeAccount(types, account),
      (types) => this.app.wakeInstalled(types),
      options.plugins ? options.plugins.timings : undefined, () => this.clock.now());
    this.app.accountGap = (type, account, budgetKey) => this.plugins.accountGap(type, account, budgetKey);
    for (const builtIn of options.builtIns ?? []) this.plugins.addBuiltIn(builtIn);
    this.app.retryAccount = (type, account, budgetKey) => this.plugins.clearGap(type, account, budgetKey);
    this.pluginsReady = options.plugins === false ? Promise.resolve() : this.plugins.reload();
    for (const adapter of options.sources.all()) {
      for (const group of this.store.all<{ id: string }>("SELECT id FROM collection_groups WHERE source_type = ?", adapter.type)) {
        this.app.refreshCadence(group.id);
      }
    }
    this.collector = new Collector(this.app, this.store, this.clock, this.log);
    this.delivery = new Delivery(this.app, this.store, this.clock, this.log, settings);
    this.hints = new Hints(this.app, this.store, this.clock, this.log);
    this.plugins.onSourcesChanged = (type, keys, account) => this.hints.changed(type, keys, account);
    const completionPath = settings.completionSignal ? (options.completionDatabase ?? completionDatabase()) : false;
    this.completion = completionPath ? new CompletionSignal(this.app, this.store, completionPath, this.log) : undefined;
    this.server = new IpcServer(this.app, this.collector, this.delivery, secret, this.log);
    this.supervisor = options.supervisor ?? processSupervisor(options.paths.stateDir);
    this.server.supervisor = this.supervisor.info;
    this.server.onShutdown = (restart, drainMs) => this.plannedStop(restart, drainMs);
    this.server.syncPlugins = () => this.runPluginSync();
    this.server.plugins = this.plugins;
    this.sources = new Sources(this.app, this.store, options.sources, this.plugins, this.collector.budgets, options.paths, this.clock);
    this.app.sourceDisabled = (type) => this.sources.typeDisabled(type);
    this.server.sources = this.sources;
    this.alerts = new ConnectionAlerts(this.app, this.store, this.clock, this.log, (connection) => this.sources.fixOf(connection), (source) => this.sources.label(source));
    this.sources.alerts = this.alerts;
    this.server.observeConnections(this.alerts);
    this.plugins.onAccountState = () => {
      this.sources.forgetDescribed();
      if (!this.options.manual) setImmediate(() => void this.sources.connections(false).catch((error: unknown) => this.log.warn(`connections: ${String(error)}`)));
    };
    this.server.settings = this.effectiveSettings();
    this.server.extras = () => ({ plugins: this.plugins.status(), callBudgets: this.collector.budgets.snapshot(this.clock.now()),
      connectionProblems: this.alerts.list() });
    this.idleSince = this.clock.now();
    this.server.onActivity = () => (this.idleSince = this.clock.now());
    this.app.onChange((kind, bindingId) => {
      if (this.options.manual) return;
      if (kind === "watches") setImmediate(() => void this.collect());
      if (bindingId) setImmediate(() => void this.delivery.run(bindingId));
    });
  }

  private acquireLock(): void {
    const path = this.options.paths.lock;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        this.lockFd = openSync(path, "wx", 0o600);
        writeSync(this.lockFd, String(process.pid));
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const pid = Number(readFileSync(path, "utf8").trim());
        if (Number.isFinite(pid) && pid > 0 && pid !== process.pid && pidAlive(pid)) {
          throw new AlreadyRunning(`A watcher daemon is already running (pid ${pid}); socket ${this.options.paths.socket}`);
        }
        unlinkSync(path);
      }
    }
    throw new Error(`Could not acquire ${path}`);
  }

  /** Settings as daemon.info reports them: pollSeconds holds every source type's effective sleeping interval. */
  private effectiveSettings(): Record<string, unknown> {
    const configured = this.settings.pollSeconds;
    const pollSeconds: Record<string, number> = { ...configured };
    for (const adapter of this.options.sources.all()) pollSeconds[adapter.type] = configured[adapter.type] ?? adapter.defaults.cadenceS;
    return { ...this.settings, pollSeconds: Object.fromEntries(Object.entries(pollSeconds).sort(([a], [b]) => a.localeCompare(b))) };
  }

  async start(): Promise<void> {
    await this.pluginsReady;
    this.server.settings = this.effectiveSettings();
    const socket = this.options.paths.socket;
    if (process.platform !== "win32" && existsSync(socket)) {
      if (await socketInUse(socket)) throw new AlreadyRunning(`Another daemon is listening on ${socket}`);
      unlinkSync(socket);
    }
    await this.server.listen(socket);
    // Restart: packets that were being sent may have reached the harness.
    this.store.run("UPDATE packets SET state = 'unconfirmed' WHERE state = 'sending'");
    this.store.run(
      `UPDATE events SET state = 'superseded'
       WHERE state IN ('pending', 'queued', 'delivered', 'unacknowledged')
         AND observation_id IN (
           SELECT o.id FROM observations o
           JOIN collection_groups g ON g.id = o.group_id
           WHERE o.item_key = 'status' AND o.kind = 'transition'
             AND json_extract(o.summary_json, '$.what') = 'status'
             AND o.revision < json_extract(g.status_json, '$.revision')
         )`,
    );
    this.store.run("UPDATE collection_groups SET lease_owner = NULL, lease_until = NULL");
    this.store.run("UPDATE bindings SET status = 'disconnected', status_since = ?, busy = 0 WHERE status = 'connected'", this.clock.now());
    this.log.info(`daemon started pid ${process.pid}`);
    if (this.options.manual) return;
    // Collectors enrolled by an older daemon learn their source's own budget key, so connections group them correctly.
    setImmediate(() => void this.collector.refreshBudgetKeys().catch((error: unknown) => this.log.warn(`budget keys: ${String(error)}`)));
    this.every(1000, () => this.collect());
    this.every(DELIVERY_INTERVAL_MS, () => this.deliver());
    this.every(3_600_000, () => runRetention(this.store, this.clock.now(), this.settings.finishedWatchRetentionDays));
    this.every(60_000, () => this.checkIdle());
    if (this.completion) this.every(COMPLETION_INTERVAL_MS, () => this.completion?.tick());
    this.every(CONNECTION_CHECK_MS, () => this.sources.check());
    if (this.settings.pluginList && this.options.plugins !== false) {
      setImmediate(() => void this.syncPlugins());
      this.every(this.settings.pluginSyncHours * 3_600_000, () => this.syncPlugins());
    }
    runRetention(this.store, this.clock.now(), this.settings.finishedWatchRetentionDays);
  }

  /** Install or upgrade the plugins in the configured list; failures are logged, never fatal. */
  async syncPlugins(): Promise<void> {
    try {
      await this.runPluginSync();
    } catch (error) {
      this.log.warn(`plugin sync: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** `plugins.sync`, and the periodic sync: install or upgrade the listed plugins, then reload them if any changed. */
  async runPluginSync(): Promise<PluginSyncResult> {
    const list = this.settings.pluginList;
    if (!list) throw new RemoteError(ERR.refused, "No plugin list is configured: set pluginList in the watcher settings");
    if (this.syncing) throw new RemoteError(ERR.refused, "A plugin sync is already running");
    this.syncing = true;
    try {
      const outcomes = await syncPlugins(this.options.paths, readPluginList(list), {
        builtIn: this.options.sources.builtIn().map((adapter) => ({ type: adapter.type, ...(adapter.hosts ? { hosts: adapter.hosts } : {}) })),
      });
      for (const outcome of outcomes) (outcome.result === "failed" ? this.log.warn : this.log.info).call(this.log, `plugin sync: ${describeOutcome(outcome)}`);
      const reloaded = outcomes.some((outcome) => outcome.result === "installed" || outcome.result === "upgraded");
      if (reloaded) await this.plugins.reload();
      return { list, outcomes, reloaded };
    } finally {
      this.syncing = false;
    }
  }

  private every(ms: number, fn: () => unknown): void {
    const timer = setInterval(() => {
      try {
        const result = fn();
        if (result instanceof Promise) result.catch((error: unknown) => this.log.error(String(error)));
      } catch (error) {
        this.log.error(String(error));
      }
    }, ms);
    timer.unref?.();
    this.timers.push(timer);
  }

  async collect(): Promise<void> {
    if (this.collecting || this.shutdown) return;
    this.collecting = true;
    try {
      await this.hints.tick().catch((error: unknown) => this.log.warn(`hints: ${String(error)}`));
      await this.collector.tick();
    } finally {
      this.collecting = false;
    }
  }

  async deliver(): Promise<void> {
    await this.delivery.tick();
  }

  private checkIdle(): void {
    const idleExit = this.options.idleExitMs ?? 10 * 60_000;
    if (!idleExit) return;
    const active = this.store.get<{ n: number }>(
      "SELECT count(*) AS n FROM subscriptions WHERE state IN ('active', 'paused', 'suspended')",
    )!.n;
    const pending = this.store.get<{ n: number }>("SELECT count(*) AS n FROM packets WHERE state <> 'closed'")!.n;
    if (active || pending || this.server.peers.size) {
      this.idleSince = this.clock.now();
      return;
    }
    if (this.clock.now() - this.idleSince >= idleExit) {
      this.log.info("idle, exiting");
      void this.stop();
    }
  }

  /**
   * A planned stop: take no new leases and start no new sends, let reads and sends in progress
   * finish for up to `drainMs` (the rest are cancelled with their plugins), then stop. A restart
   * then leaves the next start to the supervisor, or spawns the next daemon itself.
   */
  plannedStop(restart: boolean, drainMs = DRAIN_MS): void {
    if (this.shutdown || this.stopping) return;
    this.restarting = restart;
    this.log.info(`daemon ${restart ? "restart" : "stop"} requested; draining for up to ${drainMs} ms`);
    this.shutdown = (async () => {
      for (const timer of this.timers) clearInterval(timer);
      const [reads, sends] = await Promise.all([this.collector.drain(drainMs), this.delivery.drain(drainMs)]);
      if (reads || sends) this.log.warn(`daemon ${restart ? "restart" : "stop"}: cancelling ${reads} reads and ${sends} sends still in progress`);
      await this.stop();
    })();
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    for (const timer of this.timers) clearInterval(timer);
    await this.server.close();
    await this.plugins.closeAll();
    this.completion?.close();
    this.store.close();
    if (this.lockFd !== undefined) {
      closeSync(this.lockFd);
      try {
        unlinkSync(this.options.paths.lock);
      } catch {
        // Already gone.
      }
    }
    if (process.platform !== "win32") {
      try {
        unlinkSync(this.options.paths.socket);
      } catch {
        // Already gone.
      }
    }
    this.exitCode = this.supervisor.exitCode(this.restarting);
    if (this.restarting) {
      try {
        this.supervisor.restart();
        this.log.info(`daemon restarting (${this.supervisor.info.restart === "supervisor" ? this.supervisor.info.kind : "respawned"})`);
      } catch (error) {
        this.log.error(`daemon restart: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.onStop();
  }
}
