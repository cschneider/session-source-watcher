// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { activation } from "../../protocol/activation.js";
import { connectDaemon, stopOlderDaemon } from "../../protocol/client.js";
import { RELEASE } from "../../core/version.js";
import { ERR, RemoteError, type Connection } from "../../protocol/connection.js";
import { resolvePaths } from "../../protocol/paths.js";
import { pruneParams, watchAddParams, watchRef, watchUpdateParams } from "../../protocol/methods.js";
import { ENROLLMENT, WATCH_SCOPE } from "../watch-guide.js";
import { deliveryPacket, reconciliationPacket, SessionDelivery } from "./delivery.js";
import type { OpenCodeHost } from "./host.js";

const prefix = "session/";
const client = "session-source-watcher-opencode";
const guide = `Session source watcher is available. It watches external resources outside the model and messages this session when something it waits on changes. An update starts a turn when the session is idle and otherwise arrives after the current work.

${ENROLLMENT}
${WATCH_SCOPE}
- Once enrolled, use watch_list or watch_pending to inspect the watch. Continue independent work or state what is pending; do not repeatedly read the source just to wait. If OpenChamber is already waiting on a PR, do not also enroll a watch for it in the same session.`;
const sessionId = z.string().regex(/^ses[\w-]{1,160}$/);
const bindResult = z.object({ bindingId: z.string(), epoch: z.number().int().positive() });
const reconcileInput = reconciliationPacket.extend({ sentAt: z.number().optional() });
const addInput = watchAddParams.pick({ source: true, reason: true, changes: true, policy: true });
const updateInput = watchUpdateParams.pick({ watch: true, expectedRevision: true, reason: true, changes: true, policy: true })
  .required({ expectedRevision: true });
const refInput = watchRef.pick({ watch: true, expectedRevision: true }).required();
/** A session's turn finished without error. */
const SUCCEEDED = "session.execution.succeeded";
type Binding = { connection: Connection; epoch: number; archived: boolean };

function properties(required: string[], fields: Record<string, unknown> = {}) {
  return { type: "object", required, properties: fields, additionalProperties: false };
}

const refFields = { watch: { type: "string" }, expectedRevision: { type: "integer", minimum: 0 } };
const ref = properties(["watch", "expectedRevision"], refFields);
const watchFields = {
  reason: { type: "string", maxLength: 200 },
  changes: { type: "array", items: { type: "string", minLength: 1, maxLength: 50 }, maxItems: 20 },
  policy: properties([], {
    cadenceS: { type: "integer", minimum: 1 },
    until: { type: "array", items: { type: "string", minLength: 1, maxLength: 50 }, maxItems: 10,
      description: "Terminal states that stop the watch. Omit for source defaults on add; use [] to continue past terminal states." },
    urgency: { type: "object", additionalProperties: { type: "string", enum: ["immediate", "batched", "low", "passive"] } },
    expiresAt: { type: "string", description: "ISO timestamp with timezone; watch expiry limits still apply." },
    postMergeCI: { type: "boolean", description: "Follow post-merge CI on pull requests; defaults to true." },
  }),
};
const tools = [
  { name: "watch_add", method: "watch.add", description: "Watch a supported source in this session. Updates start a turn when the session is idle.",
    input: properties(["source"], { source: { type: "string", maxLength: 2000 }, ...watchFields }), schema: addInput },
  { name: "watch_update", method: "watch.update", description: "Change a watch's categories, reason or policy using its current revision. This does not resume paused or completed watches.",
    input: properties(["watch", "expectedRevision"], { ...refFields, ...watchFields }), schema: updateInput },
  { name: "watch_list", method: "watch.list", description: "List this session's watches, status and delivery gaps.", input: properties([]) },
  { name: "watch_pending", method: "watch.pending", description: "Inspect delivery state for this session's watches.", input: properties([]) },
  { name: "watch_pause", method: "watch.pause", description: "Pause a watch in this session.", input: ref, schema: refInput },
  { name: "watch_resume", method: "watch.resume", description: "Resume a paused watch in this session.", input: ref, schema: refInput },
  { name: "watch_remove", method: "watch.remove", description: "Remove a watch from this session.", input: ref, schema: refInput },
  { name: "watch_prune", method: "watch.prune",
    description: "List watches this session added that are no longer needed; pass dryRun false to remove them (undoable for a minute). User-added watches are never pruned.",
    input: properties([], { dryRun: { type: "boolean" }, olderThan: { type: "string", pattern: "^\\s*\\d+\\s*[smhdw]\\s*$" } }),
    schema: pruneParams.pick({ dryRun: true, olderThan: true }).strict() },
] as const;

class Adapter {
  readonly hosts = new Set<OpenCodeHost>();
  private readonly paths = resolvePaths();
  private readonly bindings = new Map<string, Binding>();
  private replacedDaemon = false;
  private readonly enrolled = new Set<string>();
  /** Archived sessions whose archive the daemon has recorded; they hold no connection. */
  private readonly archived = new Set<string>();
  private readonly work = new Map<string, Promise<unknown>>();
  private readonly controller = new AbortController();
  private readonly identity: Promise<string>;
  private readonly ready: Promise<void>;
  private readonly timer: ReturnType<typeof setInterval>;
  private refreshing = false;

  get enabled(): boolean {
    return !this.controller.signal.aborted && activation(this.paths).active;
  }

  constructor(host: OpenCodeHost) {
    this.hosts.add(host);
    this.identity = this.loadIdentity(host);
    this.ready = this.restore(host);
    void this.ready.catch(() => {});
    this.timer = setInterval(() => void this.refresh(), 10_000);
    this.timer.unref?.();
  }

  private async loadIdentity(host: OpenCodeHost) {
    const stored = await host.storage.get("hostId");
    if (stored !== undefined) return z.string().uuid().parse(stored);
    const id = randomUUID();
    await host.storage.set("hostId", id);
    return id;
  }

  private get host(): OpenCodeHost {
    const host = this.hosts.values().next().value;
    if (!host) throw new Error("OpenCode watcher plugin has unloaded");
    return host;
  }

  private async restore(host: OpenCodeHost) {
    await this.identity;
    let after: string | undefined;
    do {
      const page = await host.storage.scan({ prefix, limit: 100, ...(after ? { after } : {}) });
      for (const { key } of page.entries) {
        const id = sessionId.safeParse(key.slice(prefix.length));
        if (key.startsWith(prefix) && id.success) this.enrolled.add(id.data);
      }
      after = page.next;
    } while (after && !this.controller.signal.aborted);
    queueMicrotask(() => void this.refresh());
  }

  private serial<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const current = (this.work.get(id) ?? Promise.resolve()).catch(() => {}).then(operation);
    this.work.set(id, current);
    const done = () => { if (this.work.get(id) === current) this.work.delete(id); };
    void current.then(done, done);
    return current;
  }

  private async refresh() {
    if (this.refreshing) return;
    if (!activation(this.paths).active) {
      for (const { connection } of this.bindings.values()) connection.close();
      this.bindings.clear();
      return;
    }
    // Limit reconnect pressure; the daemon can serve multiple harnesses.
    this.refreshing = true;
    try {
      const ids = [...this.enrolled];
      for (let offset = 0; offset < ids.length && !this.controller.signal.aborted; offset += 4) {
        await Promise.allSettled(ids.slice(offset, offset + 4).map((id) => this.serial(id, async () => {
          if (this.enrolled.has(id)) await this.sync(id);
        })));
      }
    } finally {
      this.refreshing = false;
    }
  }

  /**
   * Bind a session, or keep its binding current. An archived session holds no connection: the
   * daemon keeps its archived state while it is disconnected, deliveries to it are not admitted
   * anyway, and unarchiving (or a watch tool call, `keep`) binds it again.
   */
  private async sync(id: string, keep = false): Promise<Binding | undefined> {
    if (this.controller.signal.aborted || !activation(this.paths).active) throw new Error("The watcher is disabled or unloaded");
    const session = await this.host.session.get({ sessionID: id }, { signal: AbortSignal.timeout(5000) });
    if (session.id !== id) throw new Error("OpenCode returned a different session");
    const archived = session.time.archived !== undefined;
    const existing = this.bindings.get(id);
    if (existing && !existing.connection.isClosed) {
      if (existing.archived !== archived) {
        await existing.connection.request("session.lifecycle", { state: archived ? "archived" : "resumed" });
        existing.archived = archived;
      }
      if (archived && !keep) {
        existing.connection.close();
        this.bindings.delete(id);
        this.archived.add(id);
        return undefined;
      }
      return existing;
    }
    // Bind an archived session once per load, to record the archive, then let it go.
    if (archived && !keep && this.archived.has(id)) return undefined;
    if (!archived) this.archived.delete(id);
    const hostId = await this.identity;
    const envCommand = process.env.SSW_DAEMON_COMMAND;
    const daemonCommand = envCommand ? z.array(z.string()).nonempty().parse(JSON.parse(envCommand)) :
      ["node", fileURLToPath(new URL("./ssw.mjs", import.meta.url)), "daemon"];
    let { connection, welcome } = await connectDaemon({ client, role: "adapter", paths: this.paths, daemonCommand });
    // Replace a daemon from an older release once per plugin load; a newer one is left alone.
    if (!this.replacedDaemon && await stopOlderDaemon(welcome.release, connection, this.paths, RELEASE)) {
      this.replacedDaemon = true;
      ({ connection, welcome } = await connectDaemon({ client, role: "adapter", paths: this.paths, daemonCommand }));
    }
    const delivery = new SessionDelivery(() => this.host, id, hostId);
    try {
      if (this.controller.signal.aborted) throw new Error("OpenCode watcher plugin has unloaded");
      let binding: Binding | undefined;
      connection.onRequest = (method, params) => this.serial(id, async () => {
        if (!binding || this.bindings.get(id) !== binding || connection.isClosed || this.controller.signal.aborted) return { status: "unknown" };
        if (method === "packet.deliver") {
          const packet = deliveryPacket.parse(params);
          if (packet.epoch !== binding.epoch) return { status: "unknown" };
          if (!activation(this.paths).active || binding.archived) return { status: "not-admitted" };
          return delivery.deliver(packet);
        }
        if (method === "packet.reconcile") {
          const packet = reconcileInput.parse(params);
          if (packet.epoch !== binding.epoch) return { status: "unknown" };
          return delivery.reconcile(packet.packet, packet.sentAt);
        }
        throw new RemoteError(ERR.method, "Unknown watcher adapter method");
      });
      const result = bindResult.parse(await connection.request("session.bind", {
        harness: "opencode", hostId, nativeSessionId: id, tier: "message",
      }));
      binding = { connection, epoch: result.epoch, archived };
      await connection.request("session.lifecycle", { state: archived ? "archived" : "resumed" });
      if (this.controller.signal.aborted) throw new Error("OpenCode watcher plugin has unloaded");
      if (archived && !keep) {
        connection.close();
        this.archived.add(id);
        return undefined;
      }
      this.bindings.set(id, binding);
      return binding;
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  private async bound(id: string): Promise<Binding> {
    const binding = await this.sync(id, true);
    if (!binding) throw new Error("The session could not be bound");
    return binding;
  }

  private async request(id: string, method: string, params: unknown) {
    const { connection } = await this.bound(id);
    if (!this.enrolled.has(id)) {
      await this.host.storage.set(`${prefix}${id}`, id);
      this.enrolled.add(id);
    }
    try {
      return await connection.request(method, params);
    } catch (error) {
      if (!(error instanceof RemoteError && error.code === ERR.unauthorized && error.message === "This adapter binding has been replaced.")) {
        throw error;
      }
      // The daemon rejected this call before running it. Discard the fenced
      // socket and retry once on a fresh binding to the same native session.
      connection.close();
      const current = await this.bound(id);
      return current.connection.request(method, params);
    }
  }

  /** Reports a turn: a user prompt starts one, so a session marked done continues. */
  turn(id: string, state: "busy" | "idle"): void {
    if (!this.enrolled.has(id)) return;
    void this.serial(id, async () => {
      const binding = this.bindings.get(id);
      if (binding && !binding.connection.isClosed) await binding.connection.request("session.lifecycle", { state });
    }).catch(() => { /* A missed turn only delays continuing a done session. */ });
  }

  async run(id: string, tool: typeof tools[number], input: unknown): Promise<unknown> {
    await this.ready;
    sessionId.parse(id);
    const params = "schema" in tool ? tool.schema.parse(input) : {};
    return this.serial(id, async () => {
      if (!this.enrolled.has(id) && tool.method !== "watch.add") {
        return { watches: [], hint: "Use watch_add to enroll the first source in this session." };
      }
      try {
        return await this.request(id, tool.method, params);
      } catch (error) {
        if (error instanceof RemoteError) return { error: error.message, code: error.code, current: error.data };
        throw error;
      }
    });
  }

  async events(host: OpenCodeHost, signal: AbortSignal) {
    try {
      await this.ready;
      const types = ["session.inbox.delivered", "session.inbox.cancelled", "session.archived", "session.unarchived", "session.deleted", SUCCEEDED];
      if (signal.aborted) return;
      for await (const event of host.event.subscribe({ types, signal })) {
        const id = event.data.sessionID;
        if (!id || !this.enrolled.has(id)) continue;
        void this.serial(id, async () => {
          if (signal.aborted || !this.enrolled.has(id)) return;
          const binding = this.bindings.get(id);
          if (event.type === "session.deleted") {
            if (binding && !binding.connection.isClosed) await binding.connection.request("session.lifecycle", { state: "archived" });
            binding?.connection.close();
            this.bindings.delete(id);
            this.enrolled.delete(id);
            await this.host.storage.remove(`${prefix}${id}`);
            await this.host.storage.remove(`receipt/${id}`);
            return;
          }
          if (event.type === SUCCEEDED) {
            if (binding && !binding.connection.isClosed) await binding.connection.request("session.lifecycle", { state: "idle" });
            return;
          }
          if (event.data.inboxID) {
            const delivery = new SessionDelivery(() => this.host, id, await this.identity);
            const state = event.type === "session.inbox.cancelled" ? "cancelled" : "consumed";
            const packet = await delivery.record(event.data.inboxID, state);
            if (packet && binding && !binding.connection.isClosed) {
              await binding.connection.request("packet.progress", { packet, epoch: binding.epoch, status: state, receipt: event.data.inboxID });
            }
            return;
          }
          await this.sync(id);
        }).catch(() => { /* Reconcile on the next daemon or session read. */ });
      }
    } catch { /* The periodic reconciliation still runs without the live stream. */ }
  }

  close() {
    this.controller.abort();
    clearInterval(this.timer);
    for (const { connection } of this.bindings.values()) connection.close();
    this.bindings.clear();
  }
}

// OpenCode loads the plugin in each location, each time as a separate module
// instance. One adapter per process owns the socket for a session, however
// many locations are loaded: separate adapters would each bind every enrolled
// session, fence each other's bindings and leave the fenced sockets open.
const shared = Symbol.for(`session-source-watcher.opencode.adapter@${RELEASE}`);
const registry = globalThis as { [shared]?: Adapter };

export default {
  id: "session-source-watcher",
  async setup(host: OpenCodeHost) {
    const current = registry[shared] ??= new Adapter(host);
    current.hosts.add(host);
    const events = new AbortController();
    const dispose = () => {
      events.abort();
      current.hosts.delete(host);
      if (!current.hosts.size) {
        current.close();
        if (registry[shared] === current) delete registry[shared];
      }
    };
    try {
      await host.session.hook("context", (event) => {
        if (current.enabled) event.system.push({ type: "text", text: guide });
      });
      await host.session.hook("prompt", (event) => current.turn(event.sessionID, "busy"));
      await host.tool.transform((editor) => {
        for (const tool of tools) {
          const { name, description, input } = tool;
          editor.add({ name, description, input, execute: async (args, context) => ({
            content: JSON.stringify(await current.run(context.sessionID, tool, args)),
          }) });
        }
      });
      void current.events(host, events.signal);
      return dispose;
    } catch (error) {
      dispose();
      throw error;
    }
  },
};
