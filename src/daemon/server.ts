// SPDX-License-Identifier: Apache-2.0
import { createServer, type Server, type Socket } from "node:net";
import type { ZodType } from "zod";
import { ulid } from "../core/ids.js";
import { RELEASE } from "../core/version.js";
import { newNonce, PROTOCOL_VERSION, verifyProof, type Role } from "../protocol/auth.js";
import { Connection, ERR, MAX_FRAME_BYTES, RemoteError } from "../protocol/connection.js";
import {
  ackParams,
  bindParams,
  helloParams,
  lifecycleParams,
  progressParams,
  sessionScope,
  sourceObservationParams,
  sourceReadParams,
  watchAddParams,
  watchRef,
  watchUpdateParams,
  type DeliverParams,
  type ProgressReply,
  type ReconcileParams,
  type SourceEvidence,
  type StructuredDelivery,
  type StructuredDeliveryV2,
  type StructuredReconcile,
  type StructuredSupport,
} from "../protocol/methods.js";
import { SUPPORTED_KINDS } from "../core/evidenceKinds.js";
import { connectionRef, pluginRef, pruneParams, shutdownParams, sourceRef, type AuthorizeProgressStep, type ConnectionAuthorizeProgress,
  type ConnectionAuthorizeStarted, type DaemonInfo, type DaemonShutdown, type PluginSyncResult } from "../protocol/methods.js";
import type { AuthorizeStep } from "../plugin/protocol.js";
import { stopRefusal, type SupervisorInfo } from "./supervisor.js";
import { z } from "zod";

const changedParams = z.object({ after: z.number().int().min(-1), timeoutMs: z.number().int().min(0).max(25_000).optional() }).strict();
import type { PluginManager } from "../plugin/manager.js";
import type { ConnectionAlerts } from "./connectionAlerts.js";
import type { Sources } from "./sources.js";
import type { Actor, App } from "./app.js";
import { evidenceView, type Collector } from "./collector.js";
import type { AdapterLink, Delivery } from "./delivery.js";
import type { Logger } from "./log.js";

interface Peer {
  id: string;
  connection: Connection;
  role?: Role;
  client?: string;
  bindingId?: string;
  epoch?: number;
  link?: AdapterLink;
  observedSources: Set<string>;
  observesConnections?: boolean;
}

/** A running `connections.authorize`: its steps go to the peer that started it only. */
interface Authorization {
  id: string;
  authorization: string;
  peer: Peer;
  controller: AbortController;
}

function parse<T>(schema: ZodType<T>, params: unknown): T {
  const result = schema.safeParse(params ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new RemoteError(ERR.params, `Invalid parameters: ${issue ? `${issue.path.join(".") || "params"} ${issue.message}` : "invalid"}`);
  }
  return result.data;
}

/** How long a stopping daemon waits for a client to close its end before destroying the socket. */
const CLOSE_GRACE_MS = 2000;

export class IpcServer {
  private server: Server | undefined;
  readonly peers = new Set<Peer>();
  private readonly sockets = new Set<Socket>();
  onActivity: () => void = () => {};
  plugins: PluginManager | undefined;
  sources: Sources | undefined;
  extras: () => Record<string, unknown> = () => ({});
  /** Effective settings reported by daemon.info. */
  settings: Record<string, unknown> = {};
  private readonly startedAt = Date.now();
  /** Running sign-ins by lower-case connection ID: one per connection. */
  private readonly authorizations = new Map<string, Authorization>();
  supervisor: SupervisorInfo = { kind: "detached", restart: "respawn", restartsAfterStop: false };
  /** Starts a planned stop; called after the reply is sent. */
  onShutdown: (restart: boolean, drainMs: number) => void = () => {};
  /** `plugins.sync`: set by the daemon. */
  syncPlugins: (() => Promise<PluginSyncResult>) | undefined;
  private shutdownRequested: DaemonShutdown | undefined;

  constructor(
    private readonly app: App,
    private readonly collector: Collector,
    private readonly delivery: Delivery,
    private readonly secret: Buffer,
    private readonly log: Logger,
  ) {
    this.app.structuredAvailable = (bindingId) => this.delivery.supportsStructured(bindingId);
    this.app.structuredSupport = (bindingId) => this.delivery.structuredSupport(bindingId);
    this.collector.onEvidence = (source, result) => {
      const key = observationKey(source);
      let evidence: SourceEvidence | undefined;
      for (const peer of this.peers) {
        if (!peer.observedSources.has(key)) continue;
        if (peer.connection.socket.writableLength > MAX_FRAME_BYTES) {
          // No unbounded queue or undetectable gaps for a client that stops reading.
          peer.connection.socket.destroy();
          continue;
        }
        peer.connection.notify("source.evidence", evidence ??= evidenceView(source, result));
      }
    };
  }

  /** Forward connection sign-in changes to clients that called `connections.observe`. */
  observeConnections(alerts: ConnectionAlerts): void {
    alerts.listeners.add((change) => {
      for (const peer of this.peers) {
        if (!peer.observesConnections) continue;
        if (peer.connection.socket.writableLength > MAX_FRAME_BYTES) {
          peer.connection.socket.destroy();
          continue;
        }
        peer.connection.notify("connection.changed", change);
      }
    });
  }

  listen(path: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = createServer((socket) => this.accept(socket));
      this.server.once("error", reject);
      this.server.listen(path, () => resolve());
    });
  }

  /**
   * Close every client and stop listening. A client that does not close its end within `graceMs`
   * (a suspended process, say) has its socket destroyed, so a stop never waits on a client.
   */
  close(graceMs = CLOSE_GRACE_MS): Promise<void> {
    for (const running of this.authorizations.values()) running.controller.abort();
    for (const peer of this.peers) peer.connection.close();
    if (!this.server) return Promise.resolve();
    const server = this.server;
    return new Promise((resolve) => {
      const force = setTimeout(() => {
        for (const socket of this.sockets) socket.destroy();
      }, graceMs);
      force.unref?.();
      server.close(() => {
        clearTimeout(force);
        resolve();
      });
      if (!this.sockets.size) clearTimeout(force);
    });
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    const peer: Peer = { id: ulid(), connection: new Connection(socket), observedSources: new Set() };
    this.peers.add(peer);
    const nonce = newNonce();
    const helloTimer = setTimeout(() => {
      if (!peer.role) peer.connection.close();
    }, 10_000);
    helloTimer.unref?.();
    peer.connection.onRequest = (method, params) => {
      this.onActivity();
      if (!peer.role) {
        if (method !== "hello") throw new RemoteError(ERR.unauthorized, "Send hello first");
        const hello = parse(helloParams, params);
        if (hello.protocol !== PROTOCOL_VERSION) {
          setTimeout(() => peer.connection.close(), 10);
          throw new RemoteError(ERR.refused, `Unsupported protocol ${hello.protocol}; this daemon speaks ${PROTOCOL_VERSION}`);
        }
        if (!verifyProof(this.secret, nonce, hello.role, hello.client, hello.proof)) {
          setTimeout(() => peer.connection.close(), 10);
          throw new RemoteError(ERR.unauthorized, "Authentication failed");
        }
        clearTimeout(helloTimer);
        peer.role = hello.role;
        peer.client = hello.client;
        return { protocol: PROTOCOL_VERSION, connectionId: peer.id, release: RELEASE };
      }
      return this.route(peer, method, params);
    };
    peer.connection.onClose(() => {
      clearTimeout(helloTimer);
      this.peers.delete(peer);
      // Nobody is left to show the steps to.
      for (const running of this.authorizations.values()) if (running.peer === peer) running.controller.abort();
      if (peer.link && this.delivery.detach(peer.link) && peer.bindingId) {
        this.app.lifecycle(peer.bindingId, "disconnected");
      }
      this.onActivity();
    });
    peer.connection.notify("challenge", { nonce });
  }

  private actor(peer: Peer): Actor {
    if (peer.role === "adapter") {
      if (!peer.bindingId) throw new RemoteError(ERR.unauthorized, "Bind a session first");
      return { role: "agent", bindingId: peer.bindingId };
    }
    return { role: "user" };
  }

  private agent(peer: Peer): Actor & { role: "agent" } {
    const actor = this.actor(peer);
    if (actor.role !== "agent") throw new RemoteError(ERR.unauthorized, "Only a session adapter can do this");
    return actor;
  }

  private currentAgent(peer: Peer): Actor & { role: "agent" } {
    const actor = this.agent(peer);
    if (!peer.link || !this.delivery.current(peer.link)) {
      throw new RemoteError(ERR.unauthorized, "This adapter binding has been replaced.");
    }
    return actor;
  }

  private user(peer: Peer): Actor {
    if (peer.role === "adapter") throw new RemoteError(ERR.unauthorized, "This needs user authority");
    return { role: "user" };
  }

  /**
   * Start signing a connection in through its source's `authorize`. Steps go to this peer only, as
   * `connection.authorize.progress`, and are never logged: a device code is the user's alone.
   * Commands are shown, not run: they are interactive.
   */
  private async startAuthorize(peer: Peer, requested: string): Promise<ConnectionAuthorizeStarted> {
    this.user(peer);
    if (!this.sources || !this.plugins) throw new RemoteError(ERR.notFound, "Sources are not loaded");
    const sources = this.sources;
    const plugins = this.plugins;
    const connection = (await sources.connections()).find((candidate) => candidate.id.toLowerCase() === requested.toLowerCase());
    // The requester left while the connections were listed: nobody would see the steps.
    if (!this.peers.has(peer)) throw new RemoteError(ERR.refused, "The requesting client disconnected");
    if (!connection) throw new RemoteError(ERR.notFound, `No connection ${requested}; see ssw connections.`);
    const key = connection.id.toLowerCase();
    if (this.authorizations.has(key)) throw new RemoteError(ERR.refused, `A sign-in of ${connection.id} is already running.`);
    // The source ID, not the plugin's manifest name: an installed plugin named like a built-in is plugin:<name>.
    const name = connection.source;
    if (connection.auth.state === "none") throw new RemoteError(ERR.refused, connection.auth.message ?? `The ${sources.label(connection.source)} source is disabled.`);
    if (connection.signIn?.authorize === false || plugins.canAuthorize(name) === false) {
      const fix = sources.fixOf(connection);
      throw new RemoteError(ERR.refused, `${sources.label(connection.source)} cannot sign ${connection.id} in here${fix ? `; run: ${fix}` : ""}.`);
    }
    const running: Authorization = { id: connection.id, authorization: ulid(), peer, controller: new AbortController() };
    this.authorizations.set(key, running);
    const send = (step: AuthorizeProgressStep) => {
      if (!this.peers.has(peer)) return;
      const progress: ConnectionAuthorizeProgress = { id: running.id, authorization: running.authorization, step };
      peer.connection.notify("connection.authorize.progress", progress);
    };
    this.log.info(`connections.authorize ${connection.id} started`);
    // After the reply, so the client knows the authorization before its first step.
    setImmediate(() => void (async () => {
      let outcome = "failed";
      try {
        const result = await plugins.authorize(name, connection.account, (step) => {
          const view = progressStep(step);
          if (view) send(view);
        }, { signal: running.controller.signal, ...(connection.server ? { server: connection.server } : {}) });
        if (result.state !== "ready") {
          send({ kind: "failed", message: result.message ?? "Sign-in did not complete" });
          return;
        }
        outcome = "ready";
        // Fresh credentials: held reads run now, and observers see the connection recover.
        sources.accountsReload(connection.source);
        this.collector.clearEvidenceRoutes(connection.source);
        sources.forgetDescribed();
        await sources.connections(true).catch((error: unknown) => this.log.warn(`connections after sign-in: ${String(error)}`));
        this.app.emit("watches");
        send({ kind: "done" });
      } catch (error) {
        const cancelled = running.controller.signal.aborted || (error instanceof RemoteError && error.code === -32800);
        if (cancelled) outcome = "cancelled";
        send({ kind: "failed", message: cancelled ? "Cancelled" : error instanceof Error ? error.message : String(error) });
      } finally {
        this.authorizations.delete(key);
        this.log.info(`connections.authorize ${connection.id} ${outcome}`);
      }
    })());
    return { id: connection.id, authorization: running.authorization };
  }

  private async route(peer: Peer, method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "session.bind": {
        if (peer.role !== "adapter") throw new RemoteError(ERR.unauthorized, "Only adapters bind sessions");
        const bind = parse(bindParams, params);
        const support = negotiate(bind.capabilities);
        const result = this.app.bind(bind);
        if (peer.link && this.delivery.detach(peer.link) && peer.bindingId !== result.bindingId && peer.bindingId) {
          this.app.lifecycle(peer.bindingId, "disconnected");
        }
        peer.bindingId = result.bindingId;
        peer.epoch = result.epoch;
        const connection = peer.connection;
        peer.link = {
          bindingId: result.bindingId,
          epoch: result.epoch,
          structured: support !== undefined,
          ...(support ? { support } : {}),
          deliver: (deliver: DeliverParams | StructuredDelivery | StructuredDeliveryV2) => connection.request<ProgressReply>("packet.deliver", deliver, 30_000),
          reconcile: (reconcile: ReconcileParams | StructuredReconcile) => connection.request<ProgressReply>("packet.reconcile", reconcile, 30_000),
        };
        this.delivery.attach(peer.link);
        this.log.info(`bound ${bind.harness} session ${result.bindingId} epoch ${result.epoch}`);
        this.app.emit("binding", result.bindingId);
        if (!support) return result;
        return { ...result, capabilities: support.version === 1 ? { structuredPackets: 1 } : { structuredPackets: 2, accepts: support.accepts } };
      }
      case "session.lifecycle": {
        const actor = this.currentAgent(peer);
        const { state, at } = parse(lifecycleParams, params);
        this.app.lifecycle(actor.bindingId, state, "adapter", at);
        return { ok: true };
      }
      case "sessions.list":
        this.user(peer);
        return this.app.sessions();
      case "source.read":
        this.user(peer);
        return this.collector.readEvidence(parse(sourceReadParams, params).source);
      case "source.observe": {
        this.user(peer);
        const key = observationKey(parse(sourceObservationParams, params));
        if (!peer.observedSources.has(key) && peer.observedSources.size >= 200) {
          throw new RemoteError(ERR.refused, "This connection already observes 200 sources");
        }
        peer.observedSources.add(key);
        return { ok: true };
      }
      case "source.unobserve":
        this.user(peer);
        return { removed: peer.observedSources.delete(observationKey(parse(sourceObservationParams, params))) };
      case "watch.add":
        return this.app.add(peer.role === "adapter" ? this.currentAgent(peer) : this.actor(peer), parse(watchAddParams, params));
      case "watch.update":
        return this.app.update(this.actor(peer), parse(watchUpdateParams, params));
      case "watch.pause":
        return this.app.setPaused(this.actor(peer), parse(watchRef, params), true);
      case "watch.resume":
        return this.app.setPaused(this.actor(peer), parse(watchRef, params), false);
      case "watch.wake":
        return this.app.wake(this.user(peer), parse(watchRef, params));
      case "watch.remove":
        return this.app.remove(this.actor(peer), parse(watchRef, params));
      case "watch.prune":
        // Adapters may list their own session's candidates; removing them needs user authority.
        return this.app.prune(this.actor(peer), parse(pruneParams, params));
      case "watch.restore":
        return this.app.restore(this.actor(peer), parse(watchRef, params));
      case "watch.refresh":
        return this.app.refresh(this.actor(peer), parse(sessionScope, params).session);
      case "watch.list":
        return this.app.list(this.actor(peer), parse(sessionScope, params).session);
      case "watch.changed": {
        this.actor(peer);
        const { after, timeoutMs } = parse(changedParams, params);
        return { revision: await this.app.waitForViewChange(after, Math.min(timeoutMs ?? 25_000, 25_000)) };
      }
      case "watch.pending":
        return this.app.pending(this.actor(peer), parse(sessionScope, params).session);
      case "watch.ack":
        return this.app.ack(this.currentAgent(peer), parse(ackParams, params));
      case "packet.progress": {
        const actor = this.currentAgent(peer);
        const progress = parse(progressParams, params);
        if (progress.epoch === peer.epoch) this.delivery.progress(actor.bindingId, progress.epoch, progress.packet, progress.status, progress.receipt);
        return { ok: true };
      }
      case "status":
        return { release: RELEASE, ...this.app.status(), ...this.extras(), clients: this.peers.size };
      case "daemon.info": {
        const info: DaemonInfo = {
          release: RELEASE, protocol: PROTOCOL_VERSION, pid: process.pid, node: process.version,
          startedAt: new Date(this.startedAt).toISOString(), uptimeS: Math.round((Date.now() - this.startedAt) / 1000),
          clients: this.peers.size, settings: this.settings, supervisor: this.supervisor,
        };
        return info;
      }
      case "daemon.stop":
      case "daemon.restart": {
        this.user(peer);
        const { drainMs } = parse(shutdownParams, params);
        if (this.shutdownRequested) return { ...this.shutdownRequested, started: false };
        const restart = method === "daemon.restart";
        const refusal = restart ? undefined : stopRefusal(this.supervisor);
        if (refusal) throw new RemoteError(ERR.refused, refusal);
        const result: DaemonShutdown = { action: restart ? "restart" : "stop", started: true, pid: process.pid, drainMs: drainMs ?? 10_000, supervisor: this.supervisor };
        this.shutdownRequested = result;
        // After the reply has been written.
        setImmediate(() => this.onShutdown(restart, result.drainMs));
        return result;
      }
      case "sources.list":
        // Read-only: bound adapters may show it, as the CLI and UIs do.
        this.actor(peer);
        return this.sources?.list() ?? [];
      case "connections.list":
        this.actor(peer);
        return this.sources?.connections() ?? [];
      case "connections.observe":
        this.actor(peer);
        peer.observesConnections = true;
        return { ok: true };
      case "connections.unobserve": {
        this.actor(peer);
        const removed = peer.observesConnections === true;
        peer.observesConnections = false;
        return { removed };
      }
      case "connections.authorize":
        return this.startAuthorize(peer, parse(connectionRef, params).id);
      case "connections.authorize.cancel": {
        this.user(peer);
        const running = this.authorizations.get(parse(connectionRef, params).id.toLowerCase());
        running?.controller.abort();
        return { cancelled: running !== undefined };
      }
      case "plugins.sync": {
        this.user(peer);
        if (!this.syncPlugins) throw new RemoteError(ERR.refused, "Plugin sync is not available");
        return this.syncPlugins();
      }
      case "sources.enable":
      case "sources.disable": {
        this.user(peer);
        const { id } = parse(sourceRef, params);
        if (!this.sources) throw new RemoteError(ERR.notFound, "Sources are not loaded");
        try {
          return await this.sources.setEnabled(id, method === "sources.enable");
        } catch (error) {
          throw new RemoteError(ERR.notFound, error instanceof Error ? error.message : String(error));
        }
      }
      case "sources.accountsReload": {
        this.user(peer);
        const { id } = parse(sourceRef, params);
        if (!this.sources) throw new RemoteError(ERR.notFound, "Sources are not loaded");
        try {
          const result = this.sources.accountsReload(id);
          this.collector.clearEvidenceRoutes(id);
          return result;
        } catch (error) {
          throw new RemoteError(ERR.notFound, error instanceof Error ? error.message : String(error));
        }
      }
      // Deprecated aliases of sources.list, sources.enable/disable plus plugins.reload, and sources.accountsReload.
      case "plugins.list":
        this.user(peer);
        return this.plugins?.status().filter((plugin) => !plugin.builtIn) ?? [];
      case "plugins.reload":
        this.user(peer);
        await this.plugins?.reload();
        this.app.emit("watches");
        return { plugins: this.plugins?.status().filter((plugin) => !plugin.builtIn) ?? [] };
      case "plugins.accountsReload": {
        this.user(peer);
        const { name } = parse(pluginRef, params);
        if (!this.plugins) throw new RemoteError(ERR.notFound, "Plugins are not loaded");
        try {
          const result = this.plugins.accountsReload(name);
          this.collector.clearEvidenceRoutes(name);
          return result;
        } catch (error) {
          throw new RemoteError(ERR.notFound, error instanceof Error ? error.message : String(error));
        }
      }
      default:
        throw new RemoteError(ERR.method, `Unknown method ${method}`);
    }
  }
}

/** A plugin step as clients see it; terminal steps come from the daemon once the result is applied. */
function progressStep(step: AuthorizeStep): AuthorizeProgressStep | undefined {
  switch (step.kind) {
    case "command":
      return { kind: "command", argv: step.argv, ...(step.message ? { label: step.message } : {}) };
    case "done":
    case "failed":
      return undefined;
    default:
      return step;
  }
}

function observationKey(source: Pick<SourceEvidence["source"], "type" | "key">): string {
  return JSON.stringify([source.type, source.key]);
}

/**
 * The structured capability both sides support. Version 2 needs the receiver's accepted kinds;
 * the daemon answers with the kinds and versions it can produce among them.
 */
function negotiate(capabilities: { structuredPackets?: 1 | 2 | undefined; accepts?: Record<string, number[]> | undefined } | undefined): StructuredSupport | undefined {
  if (capabilities?.structuredPackets === 1) return { version: 1, accepts: {} };
  if (capabilities?.structuredPackets !== 2) return undefined;
  if (!capabilities.accepts) throw new RemoteError(ERR.params, "structuredPackets 2 requires accepts: the evidence kinds and versions the receiver accepts");
  const accepts: Record<string, number[]> = {};
  for (const [kind, versions] of Object.entries(capabilities.accepts)) {
    const common = versions.filter((version) => SUPPORTED_KINDS[kind]?.includes(version));
    if (common.length) accepts[kind] = [...new Set(common)].sort((a, b) => a - b);
  }
  return { version: 2, accepts };
}
