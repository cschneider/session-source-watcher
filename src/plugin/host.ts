// SPDX-License-Identifier: Apache-2.0
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, statSync, truncateSync } from "node:fs";
import { dirname } from "node:path";
import { RELEASE } from "../core/version.js";
import type { Logger } from "../daemon/log.js";
import { RemoteError } from "../protocol/connection.js";
import { inside } from "./manifest.js";
import { check, method, PLUGIN_ERR, PLUGIN_PROTOCOL, runtimeReadResult, type Manifest, type PluginCapabilities } from "./protocol.js";

export const MAX_LINE_BYTES = 1024 * 1024;
export const LIMITS = { maxMessageBytes: MAX_LINE_BYTES, maxItems: 5000, maxProjectionBytes: 64 * 1024 };
/** Optional features this daemon supports, sent in `initialize`. */
export const DAEMON_CAPABILITIES = { accountsDescribe: true, authorize: true, hints: true, changeNotifications: true, ownChanges: true, itemUrgency: true, itemContext: true, removedUrgency: true, recognize: true, localMethods: true };
/** Requests whose `requestId` parameter is their JSON-RPC id, so `cancel` and progress can name them. */
export const WITH_REQUEST_ID = new Set(["read", "authorize"]);
/** Requests that wait behind the others and leave one slot for them; see `PluginHost.mayStart`. */
const BACKGROUND = new Set(["read"]);

export interface HostTimings {
  /** Deadline of `initialize`. */
  initializeMs: number;
  /** How long a cancelled request may stay unanswered before the process is restarted. */
  cancelGraceMs: number;
  /** How long `shutdown` and the exit after closing stdin may take before the process group is killed. */
  stopGraceMs: number;
  /** Stop after this long without requests. */
  idleMs: number;
  /** First restart delay after a crash; it doubles per recent crash. */
  backoffMs: number;
  maxBackoffMs: number;
  /** This many crashes within `crashWindowMs` disable the plugin. */
  maxCrashes: number;
  crashWindowMs: number;
}

export const DEFAULT_TIMINGS: HostTimings = {
  initializeMs: 10_000,
  cancelGraceMs: 5_000,
  stopGraceMs: 3_000,
  idleMs: 5 * 60_000,
  backoffMs: 1_000,
  maxBackoffMs: 60_000,
  maxCrashes: 5,
  crashWindowMs: 10 * 60_000,
};

export type HostState = "stopped" | "starting" | "running" | "stopping" | "backoff" | "disabled";

/**
 * What the daemon needs from a running plugin: a child process (PluginHost) or a plugin that
 * runs in the daemon's own process (InProcessHost). Both speak the same protocol messages.
 */
export interface SourceHost {
  readonly name: string;
  readonly state: HostState;
  readonly currentGeneration: number;
  readonly pid: number | undefined;
  readonly capabilities: PluginCapabilities | undefined;
  readonly disabled: string | undefined;
  disable(reason: string): void;
  request(name: string, params: Record<string, unknown>, deadline: number, onId?: (id: string) => void): Promise<unknown>;
  notify(name: string, params: Record<string, unknown>): void;
  start(): Promise<void>;
  drain(): Promise<void>;
  close(): Promise<void>;
  log(level: string, message: string): void;
}

/** Why a request failed without a plugin reply. */
export class HostError extends Error {
  constructor(readonly reason: "timeout" | "crashed" | "stopped" | "disabled" | "backoff" | "protocol" | "too-large", message: string) {
    super(message);
  }
}

interface Outstanding {
  id: string;
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  /** Cancelled after its deadline: the caller has its answer; a late reply only frees the slot. */
  fenced: boolean;
}

interface Running {
  child: ChildProcess;
  generation: number;
  outstanding: Map<string, Outstanding>;
  concurrency: number;
  exited: Promise<void>;
  expectedExit: boolean;
}

export interface HostOptions {
  name: string;
  dir: string;
  manifest: Manifest;
  stateDir: string;
  logFile: string;
  log: Logger;
  /** Verified before every start; returns problems, empty if the files are intact. */
  verify: () => string[];
  /** The plugin must no longer run; persists the reason. */
  disable: (reason: string) => void;
  onNotification: (method: string, params: unknown) => void;
  timings?: Partial<HostTimings>;
  now?: () => number;
  /** Start disabled, as for a plugin the user disabled; not persisted again. */
  disabled?: string;
  /** Capabilities this plugin version reported before, such as in an earlier daemon. */
  capabilities?: PluginCapabilities;
  /** Called with the capabilities of each successful `initialize`. */
  onCapabilities?: (capabilities: PluginCapabilities) => void;
}

/** Minimal environment of a plugin process; nothing else from the daemon's environment is inherited. */
export function pluginEnv(stateDir: string, mode: "daemon" | "interactive"): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { SSW_PLUGIN_STATE_DIR: stateDir, SSW_PLUGIN_MODE: mode };
  const keep = ["PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "SystemRoot", "TMPDIR", "TEMP", "TMP", ...(mode === "interactive" ? ["TERM"] : [])];
  for (const key of keep) if (process.env[key] !== undefined) env[key] = process.env[key];
  return env;
}

/** The program and arguments of a manifest command; `node` is the daemon's own Node.js. */
export function resolveCommand(dir: string, command: readonly string[]): { program: string; args: string[] } {
  const [program, ...args] = command;
  if (program === "node") return { program: process.execPath, args };
  const path = program ? inside(dir, program) : undefined;
  if (!path) throw new HostError("protocol", `Command ${program ?? ""} is outside the plugin directory`);
  return { program: path, args };
}

/**
 * One plugin's process, owned by the daemon: started on demand, every request bounded by a
 * deadline, cancelled requests fenced, restarted after crashes with backoff and stopped when idle.
 */
export class PluginHost implements SourceHost {
  private readonly timings: HostTimings;
  private readonly now: () => number;
  private running: Running | undefined;
  private starting: Promise<Running> | undefined;
  private generation = 0;
  private nextId = 1;
  private crashes: number[] = [];
  private backoffUntil = 0;
  private waiting: Array<{ background: boolean; wake: () => void }> = [];
  private idleTimer: NodeJS.Timeout | undefined;
  private draining = false;
  private disabledReason: string | undefined;
  private capabilitiesSeen: PluginCapabilities | undefined;
  stopped = false;

  constructor(private readonly options: HostOptions) {
    this.timings = { ...DEFAULT_TIMINGS, ...options.timings };
    this.now = options.now ?? Date.now;
    this.disabledReason = options.disabled;
    this.capabilitiesSeen = options.capabilities;
  }

  get name(): string {
    return this.options.name;
  }

  get state(): HostState {
    if (this.disabledReason !== undefined) return "disabled";
    if (this.running) return this.draining ? "stopping" : "running";
    if (this.starting) return "starting";
    if (this.backoffUntil > this.now()) return "backoff";
    return "stopped";
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get pid(): number | undefined {
    return this.running?.child.pid;
  }

  /**
   * Capabilities from the last `initialize`, kept while the process is stopped; undefined until this
   * plugin version has started once (the owner can pass capabilities cached from an earlier daemon).
   */
  get capabilities(): PluginCapabilities | undefined {
    return this.capabilitiesSeen;
  }

  get disabled(): string | undefined {
    return this.disabledReason;
  }

  /** Stop and refuse further work; the reason is persisted by the owner. */
  disable(reason: string): void {
    if (this.disabledReason !== undefined) return;
    this.disabledReason = reason;
    this.options.log.warn(`plugin ${this.name} disabled: ${reason}`);
    this.options.disable(reason);
    void this.stop();
  }

  private writeLog(level: string, message: string): void {
    try {
      mkdirSync(dirname(this.options.logFile), { recursive: true, mode: 0o700 });
      try {
        if (statSync(this.options.logFile).size > 5 * MAX_LINE_BYTES) truncateSync(this.options.logFile, 0);
      } catch {
        // No log yet.
      }
      appendFileSync(this.options.logFile, `${new Date().toISOString()} ${level} ${message.replace(/\s+$/g, "")}\n`, { mode: 0o600 });
    } catch {
      // The plugin log must never take the daemon down.
    }
  }

  log(level: string, message: string): void {
    this.writeLog(level, message);
  }

  private async ensure(): Promise<Running> {
    if (this.disabledReason !== undefined) throw new HostError("disabled", `Plugin ${this.name} is disabled: ${this.disabledReason}`);
    if (this.stopped || this.draining) throw new HostError("stopped", `Plugin ${this.name} is stopped`);
    if (this.starting) return this.starting;
    if (this.running) return this.running;
    if (this.backoffUntil > this.now()) {
      throw new HostError("backoff", `Plugin ${this.name} is restarting after a crash; retry after ${new Date(this.backoffUntil).toISOString()}`);
    }
    this.starting = this.spawn().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async spawn(): Promise<Running> {
    const problems = this.options.verify();
    if (problems.length) {
      this.disable(`files changed since installation: ${problems.slice(0, 5).join(", ")}`);
      throw new HostError("disabled", `Plugin ${this.name} is disabled: files changed since installation`);
    }
    const { program, args } = resolveCommand(this.options.dir, this.options.manifest.command);
    mkdirSync(this.options.stateDir, { recursive: true, mode: 0o700 });
    const generation = ++this.generation;
    const child = spawn(program, args, {
      cwd: this.options.dir,
      env: pluginEnv(this.options.stateDir, "daemon"),
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    let exitResolve: () => void = () => {};
    const running: Running = {
      child,
      generation,
      outstanding: new Map(),
      concurrency: this.options.manifest.concurrency,
      exited: new Promise<void>((resolve) => (exitResolve = resolve)),
      expectedExit: false,
    };
    this.running = running;
    child.stdin!.on("error", () => {});
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => this.writeLog("stderr", chunk.slice(0, 8000)));
    let buffer = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim()) this.receive(running, line);
      }
      if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) {
        this.violation(running, "a message exceeds 1 MiB");
        buffer = "";
      }
    });
    let ended = false;
    const end = (code: number | null, signal: NodeJS.Signals | null) => {
      if (ended) return;
      ended = true;
      exitResolve();
      this.exited(running, code, signal);
    };
    // A program that cannot be started reports an error and may never emit exit.
    child.once("error", (error) => {
      this.writeLog("error", `process error: ${error.message}`);
      if (child.exitCode === null && child.pid === undefined) end(null, null);
    });
    child.once("exit", end);
    this.writeLog("info", `started generation ${generation} pid ${child.pid ?? "?"}`);
    try {
      const reply = await this.send(running, "initialize", { protocol: PLUGIN_PROTOCOL, daemonVersion: RELEASE, limits: LIMITS, capabilities: DAEMON_CAPABILITIES }, this.timings.initializeMs);
      const init = reply as { name: string; version: string; sources: string[]; concurrency?: number; capabilities?: PluginCapabilities };
      const declared = this.options.manifest.sources.map((source) => source.type).sort();
      if (init.name !== this.options.manifest.name || init.version !== this.options.manifest.version ||
          JSON.stringify([...init.sources].sort()) !== JSON.stringify(declared)) {
        this.disable(`initialize does not match plugin.json (${init.name} ${init.version}: ${init.sources.join(", ")})`);
        throw new HostError("disabled", `Plugin ${this.name} is disabled: initialize does not match plugin.json`);
      }
      running.concurrency = Math.min(this.options.manifest.concurrency, init.concurrency ?? this.options.manifest.concurrency);
      this.capabilitiesSeen = init.capabilities ?? {};
      this.options.onCapabilities?.(this.capabilitiesSeen);
    } catch (error) {
      if (error instanceof RemoteError) this.disable(`initialize failed: ${error.message}`);
      else if (error instanceof HostError && error.reason === "protocol") this.disable(`initialize: ${error.message}`);
      // An exit before the reply was already counted as a crash; a silent plugin was not.
      else if (error instanceof HostError && error.reason === "timeout" && !running.expectedExit) this.recordCrash("initialize did not answer");
      if (this.running === running) void this.terminate(running);
      throw error;
    }
    this.touch();
    return running;
  }

  private exited(running: Running, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.running === running) this.running = undefined;
    const failure = running.expectedExit ? new HostError("stopped", `Plugin ${this.name} stopped`)
      : new HostError("crashed", `Plugin ${this.name} exited unexpectedly (${signal ?? `code ${code}`})`);
    for (const request of running.outstanding.values()) {
      clearTimeout(request.timer);
      if (!request.fenced) request.reject(failure);
    }
    running.outstanding.clear();
    for (const entry of this.waiting.splice(0)) entry.wake();
    this.writeLog("info", `generation ${running.generation} exited (${signal ?? `code ${code}`})`);
    if (running.expectedExit || this.stopped) return;
    this.recordCrash(`exit ${signal ?? `code ${code}`}`);
  }

  /** Count a crash: restart with exponential backoff, and disable after repeated crashes. */
  private recordCrash(reason: string): void {
    const now = this.now();
    this.crashes = [...this.crashes.filter((at) => at > now - this.timings.crashWindowMs), now];
    if (this.crashes.length >= this.timings.maxCrashes) {
      this.disable(`crashed ${this.crashes.length} times within ${Math.round(this.timings.crashWindowMs / 60_000)} minutes; last: ${reason}`);
      return;
    }
    this.backoffUntil = now + Math.min(this.timings.maxBackoffMs, this.timings.backoffMs * 2 ** (this.crashes.length - 1));
    this.options.log.warn(`plugin ${this.name} crashed (${reason}); restarting after ${new Date(this.backoffUntil).toISOString()}`);
  }

  /** A protocol violation that cannot be attributed to one request: restart the process. */
  private violation(running: Running, reason: string): void {
    this.writeLog("error", `protocol violation: ${reason}`);
    for (const request of running.outstanding.values()) {
      clearTimeout(request.timer);
      if (!request.fenced) request.reject(new HostError("protocol", `Plugin ${this.name} violated the protocol: ${reason}`));
    }
    running.outstanding.clear();
    void this.terminate(running);
  }

  private receive(running: Running, line: string): void {
    let message: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown; data?: unknown } };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return this.violation(running, "a line is not JSON");
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return this.violation(running, "a message must be an object");
    }
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        // The plugin cannot call the daemon: watch operations are not reachable from plugins.
        this.write(running, { jsonrpc: "2.0", id: message.id, error: { code: PLUGIN_ERR.method, message: "Plugins cannot call daemon methods" } });
        return;
      }
      const definition = method(message.method);
      if (!definition || definition.direction !== "plugin-to-daemon") {
        this.writeLog("warn", `unknown notification ${message.method.slice(0, 50)}`);
        return;
      }
      const params = check(definition.params, message.params ?? {}, `${message.method}.params`);
      if (!params.ok) {
        this.writeLog("warn", `invalid notification: ${params.error}`);
        return;
      }
      if (message.method === "log") {
        const { level, message: text } = params.value as { level: string; message: string };
        this.writeLog(level, text);
        return;
      }
      this.options.onNotification(message.method, params.value);
      return;
    }
    if (typeof message.id !== "string") return this.writeLog("warn", "reply without a known id");
    const request = running.outstanding.get(message.id);
    if (!request) return; // Replies of another generation or unknown requests are discarded.
    running.outstanding.delete(message.id);
    clearTimeout(request.timer);
    this.release();
    this.touch();
    if (request.fenced) return;
    if (message.error) {
      const code = typeof message.error.code === "number" ? message.error.code : -32000;
      const text = typeof message.error.message === "string" ? message.error.message.slice(0, 500) : "Plugin error";
      request.reject(new RemoteError(code, text, message.error.data));
      return;
    }
    const definition = method(request.method);
    if (definition?.result) {
      const schema = request.method === "read" ? runtimeReadResult : definition.result;
      const result = check(schema, message.result, `${request.method}.result`);
      if (!result.ok) {
        this.writeLog("error", `invalid reply: ${result.error}`);
        request.reject(new HostError("protocol", `Invalid ${request.method} reply from ${this.name}: ${result.error}`));
        return;
      }
      request.resolve(result.value);
    } else {
      request.resolve(message.result);
    }
  }

  private write(running: Running, message: unknown): boolean {
    const line = JSON.stringify(message);
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) return false;
    try {
      running.child.stdin!.write(`${line}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private send(running: Running, name: string, params: unknown, timeoutMs: number, id = `${running.generation}-${this.nextId++}`): Promise<unknown> {
    const definition = method(name);
    if (definition) {
      const valid = check(definition.params, params, `${name}.params`);
      if (!valid.ok) return Promise.reject(new HostError("protocol", `Daemon request is invalid: ${valid.error}`));
    }
    return new Promise((resolve, reject) => {
      const request: Outstanding = { id, method: name, resolve, reject, fenced: false };
      running.outstanding.set(id, request);
      if (!this.write(running, { jsonrpc: "2.0", id, method: name, params })) {
        running.outstanding.delete(id);
        reject(new HostError("too-large", `${name} request exceeds the 1 MiB message limit`));
        return;
      }
      request.timer = setTimeout(() => this.expire(running, request), Math.max(0, timeoutMs));
      request.timer.unref?.();
    });
  }

  /** Deadline passed: answer the caller now, ask the plugin to cancel and fence the request ID. */
  private expire(running: Running, request: Outstanding): void {
    if (request.fenced || !running.outstanding.has(request.id)) return;
    request.fenced = true;
    request.reject(new HostError("timeout", `${request.method} timed out`));
    this.write(running, { jsonrpc: "2.0", method: "cancel", params: { requestId: request.id } });
    this.writeLog("warn", `${request.method} ${request.id} timed out; cancel sent`);
    request.timer = setTimeout(() => {
      if (!running.outstanding.has(request.id) || this.running !== running) return;
      this.writeLog("error", `${request.method} ${request.id} unanswered after cancel; restarting`);
      for (const other of running.outstanding.values()) {
        clearTimeout(other.timer);
        if (!other.fenced) other.reject(new HostError("timeout", `Plugin ${this.name} restarted after an unanswered cancellation`));
      }
      running.outstanding.clear();
      void this.terminate(running);
    }, this.timings.cancelGraceMs);
    request.timer.unref?.();
  }

  /** Requests holding a concurrency slot: every outstanding request except declared local ones. */
  private inFlight(running: Running): number {
    let count = 0;
    for (const request of running.outstanding.values()) if (!this.isLocal(request.method)) count++;
    return count;
  }

  /** A method the plugin declared it answers without provider calls; it needs no slot. */
  private isLocal(name: string): boolean {
    return (this.capabilitiesSeen?.localMethods as readonly string[] | undefined)?.includes(name) ?? false;
  }

  /**
   * Whether a request may take a slot now. Reads are background work: they leave one slot free for
   * canonicalize, recognize and account requests when the plugin has more than one, and queue
   * behind every waiting request. Other requests queue only behind each other.
   */
  private mayStart(running: Running, background: boolean): boolean {
    if (this.inFlight(running) >= running.concurrency) return false;
    if (!background) return !this.waiting.some((entry) => !entry.background);
    if (this.waiting.length) return false;
    let reads = 0;
    for (const request of running.outstanding.values()) if (BACKGROUND.has(request.method)) reads++;
    return reads < Math.max(1, running.concurrency - 1);
  }

  /** Wake the next waiter, foreground requests first. */
  private release(): void {
    const index = this.waiting.findIndex((entry) => !entry.background);
    const [next] = this.waiting.splice(index < 0 ? 0 : index, 1);
    next?.wake();
  }

  private touch(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      const running = this.running;
      if (running && !this.inFlight(running) && !this.waiting.length) {
        this.writeLog("info", "idle, stopping");
        void this.terminate(running);
      }
    }, this.timings.idleMs);
    this.idleTimer.unref?.();
  }

  /**
   * Send a request, starting the process when needed. `deadline` is absolute (epoch ms). The
   * request waits for a concurrency slot; it keeps the slot until the plugin answers it or the
   * process ends, even after its deadline.
   */
  async request(name: string, params: Record<string, unknown>, deadline: number, onId?: (id: string) => void): Promise<unknown> {
    const background = BACKGROUND.has(name);
    for (;;) {
      const running = await this.ensure();
      if (this.isLocal(name) || this.mayStart(running, background)) {
        const id = `${running.generation}-${this.nextId++}`;
        const body = WITH_REQUEST_ID.has(name) ? { ...params, requestId: id } : params;
        onId?.(id);
        return this.send(running, name, body, deadline - this.now(), id);
      }
      if (deadline <= this.now()) throw new HostError("timeout", `${name} timed out waiting for a free plugin slot`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.waiting = this.waiting.filter((other) => other !== entry);
          resolve();
        }, Math.max(0, deadline - this.now()));
        timer.unref?.();
        const entry = {
          background,
          wake: () => {
            clearTimeout(timer);
            resolve();
          },
        };
        this.waiting.push(entry);
      });
    }
  }

  /** Start the process if needed, so `capabilities` is known. */
  async start(): Promise<void> {
    await this.ensure();
    this.touch();
  }

  notify(name: string, params: Record<string, unknown>): void {
    if (this.running && !this.draining) this.write(this.running, { jsonrpc: "2.0", method: name, params });
  }

  /** Let in-flight requests finish within their deadlines, then stop; new requests wait for the next process. */
  async drain(): Promise<void> {
    const running = this.running;
    if (!running) return;
    this.draining = true;
    while (running.outstanding.size && this.running === running) await new Promise((resolve) => setTimeout(resolve, 50));
    await this.terminate(running);
    this.draining = false;
  }

  /** Send shutdown, close stdin and kill the process group after the grace period. */
  private async terminate(running: Running): Promise<void> {
    if (running.expectedExit) return running.exited;
    running.expectedExit = true;
    clearTimeout(this.idleTimer);
    const grace = this.timings.stopGraceMs;
    try {
      await Promise.race([
        this.send(running, "shutdown", {}, grace).catch(() => undefined),
        running.exited,
      ]);
    } finally {
      running.child.stdin?.end();
    }
    const killed = await Promise.race([running.exited.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), grace).unref?.())]);
    if (!killed) {
      try {
        if (process.platform !== "win32" && running.child.pid) process.kill(-running.child.pid, "SIGKILL");
        else running.child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      await running.exited;
    }
  }

  async stop(): Promise<void> {
    const running = this.running;
    if (running) await this.terminate(running);
    for (const entry of this.waiting.splice(0)) entry.wake();
  }

  /** Stop for good, as on daemon exit. */
  async close(): Promise<void> {
    this.stopped = true;
    await this.stop();
  }
}
