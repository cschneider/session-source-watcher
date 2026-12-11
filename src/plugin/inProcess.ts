// SPDX-License-Identifier: Apache-2.0
import { PassThrough } from "node:stream";
import { RELEASE } from "../core/version.js";
import type { Logger } from "../daemon/log.js";
import { RemoteError } from "../protocol/connection.js";
import { DAEMON_CAPABILITIES, HostError, LIMITS, WITH_REQUEST_ID, type HostState, type SourceHost } from "./host.js";
import { check, method, PLUGIN_ERR, PLUGIN_PROTOCOL, runtimeReadResult, type Manifest, type PluginCapabilities } from "./protocol.js";

/** An error a plugin returns to the daemon, as a JSON-RPC error with this code. */
export class PluginError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

export interface InProcessContext {
  /** Aborted when the daemon cancels the request or its deadline passes. */
  signal: AbortSignal;
  /** Send a plugin-to-daemon notification, such as `authorize.progress` or `sources.changed`. */
  notify(method: string, params: Record<string, unknown>): void;
}

/**
 * A source plugin that runs inside the daemon. It answers the same protocol messages as a plugin
 * process; the host validates every request, reply and notification against the protocol schemas,
 * and passes them as JSON, so it sees exactly what a plugin process would.
 */
export interface InProcessPlugin {
  readonly manifest: Manifest;
  /** `initialize`: the reply a plugin process would send. */
  initialize(params: Record<string, unknown>, context: Omit<InProcessContext, "signal">): unknown;
  /** Any other request; throw PluginError for a protocol error. */
  handle(method: string, params: Record<string, unknown>, context: InProcessContext): Promise<unknown>;
  /** A daemon-to-plugin notification other than `cancel`, such as `accounts.reload`. */
  notify?(method: string, params: Record<string, unknown>): void;
  shutdown?(): Promise<void>;
}

/** Same transport as a process: JSON in, JSON out, nothing shared by reference. */
function wire<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}

/** A plugin in the daemon's process behind the plugin protocol: an in-memory transport. */
export class InProcessHost implements SourceHost {
  private generation = 0;
  private nextId = 1;
  private initialized: Promise<void> | undefined;
  private capabilitiesSeen: PluginCapabilities | undefined;
  private disabledReason: string | undefined;
  private stopped = false;
  private readonly outstanding = new Map<string, AbortController>();

  constructor(
    private readonly plugin: InProcessPlugin,
    private readonly options: {
      log: Logger;
      onNotification: (method: string, params: unknown) => void;
      disabled?: string;
      now?: () => number;
    },
  ) {
    this.disabledReason = options.disabled;
  }

  get name(): string {
    return this.plugin.manifest.name;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  get state(): HostState {
    if (this.disabledReason !== undefined) return "disabled";
    if (this.stopped) return "stopped";
    return this.capabilitiesSeen ? "running" : "stopped";
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get pid(): number | undefined {
    return undefined;
  }

  get capabilities(): PluginCapabilities | undefined {
    return this.capabilitiesSeen;
  }

  get disabled(): string | undefined {
    return this.disabledReason;
  }

  disable(reason: string): void {
    if (this.disabledReason !== undefined) return;
    this.disabledReason = reason;
    this.options.log.warn(`plugin ${this.name} disabled: ${reason}`);
  }

  log(level: string, message: string): void {
    const text = `plugin ${this.name}: ${message}`;
    if (level === "error") this.options.log.error(text);
    else if (level === "warn") this.options.log.warn(text);
    else if (level === "info") this.options.log.info(text);
  }

  private context(): Omit<InProcessContext, "signal"> {
    return {
      notify: (name, params) => {
        const definition = method(name);
        if (!definition || definition.direction !== "plugin-to-daemon") return this.log("warn", `unknown notification ${name.slice(0, 50)}`);
        const valid = check(definition.params, wire(params), `${name}.params`);
        if (!valid.ok) return this.log("warn", `invalid notification: ${valid.error}`);
        if (name === "log") {
          const { level, message } = valid.value as { level: string; message: string };
          return this.log(level, message);
        }
        this.options.onNotification(name, valid.value);
      },
    };
  }

  private ensure(name?: string): Promise<void> {
    // Canonicalization is local and lets the daemon name the disabled source a URL belongs to.
    if (this.disabledReason !== undefined && name !== "canonicalize") return Promise.reject(new HostError("disabled", `Plugin ${this.name} is disabled: ${this.disabledReason}`));
    if (this.stopped) return Promise.reject(new HostError("stopped", `Plugin ${this.name} is stopped`));
    this.initialized ??= (async () => {
      this.generation++;
      const params = { protocol: PLUGIN_PROTOCOL, daemonVersion: RELEASE, limits: LIMITS, capabilities: DAEMON_CAPABILITIES };
      const definition = method("initialize")!;
      const reply = check(definition.result!, wire(await this.plugin.initialize(wire(params), this.context())), "initialize.result");
      if (!reply.ok) {
        this.disable(`initialize: ${reply.error}`);
        throw new HostError("protocol", `Invalid initialize reply from ${this.name}: ${reply.error}`);
      }
      const init = reply.value as { name: string; version: string; sources: string[]; capabilities?: PluginCapabilities };
      const declared = this.plugin.manifest.sources.map((source) => source.type).sort();
      if (init.name !== this.plugin.manifest.name || init.version !== this.plugin.manifest.version || JSON.stringify([...init.sources].sort()) !== JSON.stringify(declared)) {
        this.disable("initialize does not match the manifest");
        throw new HostError("disabled", `Plugin ${this.name} is disabled: initialize does not match the manifest`);
      }
      this.capabilitiesSeen = init.capabilities ?? {};
    })().catch((error: unknown) => {
      this.initialized = undefined;
      throw error;
    });
    return this.initialized;
  }

  async start(): Promise<void> {
    await this.ensure();
  }

  async request(name: string, params: Record<string, unknown>, deadline: number, onId?: (id: string) => void): Promise<unknown> {
    await this.ensure(name);
    const id = `${this.generation}-${this.nextId++}`;
    const body = WITH_REQUEST_ID.has(name) ? { ...params, requestId: id } : params;
    const definition = method(name);
    if (definition) {
      const valid = check(definition.params, wire(body), `${name}.params`);
      if (!valid.ok) throw new HostError("protocol", `Daemon request is invalid: ${valid.error}`);
    }
    onId?.(id);
    const controller = new AbortController();
    this.outstanding.set(id, controller);
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new HostError("timeout", `${name} timed out`));
      }, Math.max(0, deadline - this.now()));
      timer.unref?.();
    });
    try {
      const raw = await Promise.race([this.plugin.handle(name, wire(body), { ...this.context(), signal: controller.signal }), expired]);
      if (!definition?.result) return wire(raw);
      const result = check(name === "read" ? runtimeReadResult : definition.result, wire(raw), `${name}.result`);
      if (!result.ok) {
        this.log("error", `invalid reply: ${result.error}`);
        throw new HostError("protocol", `Invalid ${name} reply from ${this.name}: ${result.error}`);
      }
      return result.value;
    } catch (error) {
      if (error instanceof HostError || error instanceof RemoteError) throw error;
      if (error instanceof PluginError) throw new RemoteError(error.code, error.message.slice(0, 500), error.data);
      if (controller.signal.aborted) throw new RemoteError(PLUGIN_ERR.cancelled, "Cancelled");
      throw new RemoteError(-32000, (error instanceof Error ? error.message : String(error)).slice(0, 500));
    } finally {
      clearTimeout(timer);
      this.outstanding.delete(id);
    }
  }

  notify(name: string, params: Record<string, unknown>): void {
    if (name === "cancel") {
      this.outstanding.get(String(params["requestId"]))?.abort();
      return;
    }
    if (this.capabilitiesSeen) this.plugin.notify?.(name, wire(params));
  }

  /** Nothing runs between requests; in-flight requests finish on their own. */
  async drain(): Promise<void> {}

  async close(): Promise<void> {
    this.stopped = true;
    for (const controller of this.outstanding.values()) controller.abort();
    await this.plugin.shutdown?.().catch(() => undefined);
  }
}

/**
 * An in-process plugin behind newline-delimited JSON-RPC on in-memory streams, shaped like a
 * plugin process, so tools that talk to plugin processes (the conformance check) can test it.
 */
export function stdioTransport(plugin: InProcessPlugin): {
  stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; pid: undefined;
  kill(): boolean; once(event: "exit", listener: (code: number | null) => void): void;
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exits: Array<(code: number | null) => void> = [];
  let exited = false;
  const exit = (code: number | null) => {
    if (exited) return;
    exited = true;
    stdout.end();
    for (const listener of exits.splice(0)) listener(code);
  };
  const controllers = new Map<string, AbortController>();
  const write = (message: unknown) => {
    if (!exited) stdout.write(`${JSON.stringify(message)}\n`);
  };
  const context = { notify: (method: string, params: Record<string, unknown>) => write({ jsonrpc: "2.0", method, params }) };
  let buffer = "";
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message: { id?: string; method?: string; params?: Record<string, unknown> };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        continue;
      }
      const params = message.params ?? {};
      if (message.id === undefined) {
        if (message.method === "cancel") controllers.get(String(params["requestId"]))?.abort();
        else if (message.method) plugin.notify?.(message.method, params);
        continue;
      }
      const id = message.id;
      const controller = new AbortController();
      controllers.set(String(params["requestId"] ?? id), controller);
      void (async () => {
        try {
          const result = message.method === "initialize"
            ? await plugin.initialize(params, context)
            : await plugin.handle(String(message.method), params, { ...context, signal: controller.signal });
          write({ jsonrpc: "2.0", id, result: result ?? {} });
          if (message.method === "shutdown") setImmediate(() => exit(0));
        } catch (error) {
          const code = error instanceof PluginError ? error.code : controller.signal.aborted ? PLUGIN_ERR.cancelled : -32000;
          write({ jsonrpc: "2.0", id, error: { code, message: (error instanceof Error ? error.message : String(error)).slice(0, 500) } });
        } finally {
          controllers.delete(String(params["requestId"] ?? id));
        }
      })();
    }
  });
  stdin.on("end", () => exit(0));
  return {
    stdin, stdout, stderr, pid: undefined,
    kill: () => {
      exit(null);
      return true;
    },
    once: (_event, listener) => {
      if (exited) listener(0);
      else exits.push(listener);
    },
  };
}
