// SPDX-License-Identifier: Apache-2.0
// The Watcher page's routes on the OpenChamber service. They are reached only through the page's
// `serviceRequest` (the host authenticates the frame), never through the agent's tools, so user-only
// daemon methods (restart, prune, enable/disable, sign-in) stay with the user.
import { z } from "zod";
import { ERR, RemoteError, type Connection } from "../../protocol/connection.js";
import type { PluginSyncResult, ConnectionAuthorizeProgress, ConnectionAuthorizeStarted, ConnectionView, DaemonInfo, PruneResult, SourceView } from "../../protocol/methods.js";
import { connectionRef, sourceRef } from "../../protocol/methods.js";
import type { WatcherOverview } from "../watcher-view.js";

export interface RouteResult {
  status: number;
  data: unknown;
}

const pruneInput = z.union([
  z.object({ dryRun: z.literal(true) }).strict(),
  z.object({ dryRun: z.literal(false), watches: z.array(z.string().min(1).max(200)).min(1).max(1000) }).strict(),
]);

interface SignIn {
  connection: Connection;
  id: string;
  steps: ConnectionAuthorizeProgress["step"][];
  ended: boolean;
  waiters: Set<() => void>;
}

const LONG_POLL_MS = 15_000;
const MAX_SIGN_INS = 8;

export class WatcherRoutes {
  private observer: Connection | undefined;
  private observing: Promise<void> | undefined;
  private revision = 0;
  private readonly changeWaiters = new Set<() => void>();
  private readonly signIns = new Map<string, SignIn>();
  /** The last plugin sync started from the page; it can outlast a page request, so the page polls it. */
  private sync: { running: boolean; result?: PluginSyncResult; error?: string } = { running: false };

  constructor(private readonly connect: () => Promise<Connection>, private readonly longPollMs = LONG_POLL_MS) {}

  /** Routes under `/watcher`; anything else is not this module's. */
  static matches(path: string): boolean {
    return path === "/watcher" || path.startsWith("/watcher/");
  }

  async handle(method: string, url: URL, body: string): Promise<RouteResult> {
    const path = url.pathname;
    const post = method === "POST";
    try {
      if (!post && path === "/watcher") return { status: 200, data: await this.overview() };
      if (!post && path === "/watcher/changed") return { status: 200, data: await this.changed(Number(url.searchParams.get("after") ?? -1)) };
      if (post && path === "/watcher/restart") return { status: 200, data: await this.once((c) => c.request("daemon.restart", {}, 5000)) };
      if (post && path === "/watcher/refresh") return { status: 200, data: await this.refreshAll() };
      if (post && path === "/watcher/plugins/sync") return { status: 200, data: this.startSync() };
      if (!post && path === "/watcher/plugins/sync") return { status: 200, data: this.sync };
      if (post && path === "/watcher/prune") return { status: 200, data: await this.prune(parseJson(body)) };
      const source = /^\/watcher\/sources\/(enable|disable)$/.exec(path);
      if (post && source) {
        const ref = sourceRef.parse(parseJson(body));
        return { status: 200, data: await this.once((c) => c.request<SourceView>(`sources.${source[1]}`, ref, 10_000)) };
      }
      if (post && path === "/watcher/authorize") return { status: 200, data: await this.authorize(connectionRef.parse(parseJson(body)).id) };
      const signIn = /^\/watcher\/authorize\/([\w-]{1,100})(\/cancel)?$/.exec(path);
      if (signIn && post && signIn[2]) return { status: 200, data: await this.cancel(signIn[1]!) };
      if (signIn && !post && !signIn[2]) return { status: 200, data: await this.steps(signIn[1]!, Number(url.searchParams.get("after") ?? 0)) };
      return { status: 404, data: { error: "Unknown watcher action" } };
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof SyntaxError) return { status: 400, data: { error: "Invalid watcher request" } };
      if (error instanceof RemoteError && (error.code === ERR.refused || error.code === ERR.notFound)) return { status: 409, data: { error: error.message } };
      if (error instanceof RemoteError && error.code === ERR.params) return { status: 400, data: { error: error.message } };
      if (error instanceof NotFound) return { status: 404, data: { error: error.message } };
      return { status: 503, data: { error: "The watcher is unavailable. Refresh or run ssw doctor on the server." } };
    }
  }

  /** Ends the observer and every sign-in in progress (which cancels them in the daemon). */
  close(): void {
    this.observer?.close();
    for (const signIn of this.signIns.values()) signIn.connection.close();
    this.signIns.clear();
  }

  private async once<T>(run: (connection: Connection) => Promise<T>): Promise<T> {
    const connection = await this.connect();
    try {
      return await run(connection);
    } finally {
      connection.close();
    }
  }

  private async overview(): Promise<WatcherOverview> {
    void this.observe();
    return this.once(async (c) => {
      const [info, status, sources, connections] = await Promise.all([
        c.request<DaemonInfo>("daemon.info", {}, 5000),
        c.request<{ watches: number; liveWatches: number; watchingSessions: number; collectors: unknown[]; overdueCollectors: number; openPackets: number; connectionProblems?: unknown[] }>("status", {}, 5000),
        c.request<SourceView[]>("sources.list", {}, 5000),
        c.request<ConnectionView[]>("connections.list", {}, 10_000),
      ]);
      return {
        info, sources, connections,
        totals: {
          sessions: status.watchingSessions, watches: status.liveWatches, active: status.watches, collectors: status.collectors.length,
          overdue: status.overdueCollectors, pending: status.openPackets, problems: status.connectionProblems?.length ?? 0,
        },
      };
    });
  }

  /** One observing connection for all pages; a `connection.changed` or a reconnect bumps the revision. */
  private observe(): Promise<void> {
    if (this.observer && !this.observer.isClosed) return Promise.resolve();
    this.observing ??= (async () => {
      try {
        const connection = await this.connect();
        connection.onNotification = (method) => {
          if (method === "connection.changed") this.bump();
        };
        connection.onClose(() => {
          if (this.observer === connection) this.observer = undefined;
          this.bump();
        });
        await connection.request("connections.observe", {}, 5000);
        this.observer = connection;
      } catch {
        // The next overview read tries again.
      } finally {
        this.observing = undefined;
      }
    })();
    return this.observing;
  }

  private bump(): void {
    this.revision++;
    for (const wake of [...this.changeWaiters]) wake();
  }

  private async changed(after: number): Promise<{ revision: number }> {
    await this.observe();
    if (!Number.isInteger(after) || after !== this.revision) return { revision: this.revision };
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.changeWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, this.longPollMs);
      this.changeWaiters.add(done);
    });
    return { revision: this.revision };
  }

  /** Brings every session's eligible collectors forward; the daemon throttles each session. */
  private refreshAll(): Promise<{ sessions: number; refreshed: number; resumed: number; suspended: number }> {
    return this.once(async (c) => {
      const sessions = (await c.request<Array<{ id: string; watches: number }>>("sessions.list", {}, 5000)).filter((s) => s.watches > 0).slice(0, 500);
      let refreshed = 0;
      let resumed = 0;
      let suspended = 0;
      for (const session of sessions) {
        try {
          const result = await c.request<{ refreshed: number; resumed?: number; suspended?: number }>("watch.refresh", { session: session.id }, 5000);
          refreshed += result.refreshed;
          resumed += result.resumed ?? 0;
          suspended += result.suspended ?? 0;
        } catch {
          // An ended or throttled session refreshes nothing.
        }
      }
      return { sessions: sessions.length, refreshed, resumed, suspended };
    });
  }

  private startSync(): { running: boolean } {
    if (this.sync.running) return { running: true };
    this.sync = { running: true };
    void this.once((c) => c.request<PluginSyncResult>("plugins.sync", {}, 300_000))
      .then((result) => { this.sync = { running: false, result }; })
      .catch((error: unknown) => {
        this.sync = { running: false, error: error instanceof RemoteError ? error.message : "The plugin sync did not finish" };
      });
    return { running: true };
  }

  private prune(input: unknown): Promise<PruneResult> {
    const params = pruneInput.parse(input);
    return this.once((c) => c.request<PruneResult>("watch.prune", params, 10_000));
  }

  private async authorize(id: string): Promise<{ id: string; authorization: string }> {
    if (this.signIns.size >= MAX_SIGN_INS) throw new RemoteError(ERR.refused, "Too many sign-ins are running");
    const connection = await this.connect();
    const pending: ConnectionAuthorizeProgress[] = [];
    let signIn: SignIn | undefined;
    connection.onNotification = (method, params) => {
      if (method !== "connection.authorize.progress") return;
      const progress = params as ConnectionAuthorizeProgress;
      if (signIn) this.record(signIn, progress.step);
      else pending.push(progress);
    };
    let started: ConnectionAuthorizeStarted;
    try {
      started = await connection.request<ConnectionAuthorizeStarted>("connections.authorize", { id }, 10_000);
    } catch (error) {
      connection.close();
      throw error;
    }
    const entry: SignIn = { connection, id: started.id, steps: [], ended: false, waiters: new Set() };
    signIn = entry;
    this.signIns.set(started.authorization, entry);
    connection.onClose(() => {
      if (!entry.ended) this.record(entry, { kind: "failed", message: "The watcher connection closed" });
    });
    for (const progress of pending) this.record(entry, progress.step);
    return started;
  }

  private record(signIn: SignIn, step: ConnectionAuthorizeProgress["step"]): void {
    if (signIn.ended) return;
    signIn.steps.push(step);
    if (step.kind === "done" || step.kind === "failed") {
      signIn.ended = true;
      signIn.connection.close();
    }
    for (const wake of [...signIn.waiters]) wake();
  }

  private async steps(authorization: string, after: number): Promise<{ id: string; steps: ConnectionAuthorizeProgress["step"][]; next: number; ended: boolean }> {
    const signIn = this.signIns.get(authorization);
    if (!signIn) throw new NotFound("This sign-in is no longer running");
    const from = Number.isInteger(after) && after >= 0 ? after : 0;
    if (signIn.steps.length <= from && !signIn.ended) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signIn.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, this.longPollMs);
        signIn.waiters.add(done);
      });
    }
    const result = { id: signIn.id, steps: signIn.steps.slice(from), next: signIn.steps.length, ended: signIn.ended };
    // Forget a finished sign-in once its last step was read.
    if (signIn.ended && result.next >= signIn.steps.length) this.signIns.delete(authorization);
    return result;
  }

  private async cancel(authorization: string): Promise<{ cancelled: boolean }> {
    const signIn = this.signIns.get(authorization);
    if (!signIn) throw new NotFound("This sign-in is no longer running");
    if (signIn.ended) return { cancelled: false };
    return signIn.connection.request<{ cancelled: boolean }>("connections.authorize.cancel", { id: signIn.id }, 5000);
  }
}

class NotFound extends Error {}

function parseJson(text: string): unknown {
  return JSON.parse(text || "{}");
}
