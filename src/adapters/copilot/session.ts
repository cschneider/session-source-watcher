// SPDX-License-Identifier: Apache-2.0
import { createCanvas, joinSession, type Canvas, type JoinedSession, type ToolResultObject } from "@github/copilot-sdk/extension";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { accessError, connectDaemon } from "../../protocol/client.js";
import { RemoteError, type Connection } from "../../protocol/connection.js";
import type {
  DeliverParams, PendingView, ProgressReply, ProgressStatus, ReconcileParams, StructuredDelivery, StructuredDeliveryV2, StructuredReconcile, WatchView,
} from "../../protocol/methods.js";
import { resolvePaths } from "../../protocol/paths.js";
import { olderRelease, RELEASE } from "../../core/version.js";
import { CanvasServer } from "./canvas.js";
import { sessionContext } from "./guide.js";
import { LocalReceiver } from "./receiver.js";
import { TOOLS } from "./tools.js";
import { PacketTracker } from "./tracker.js";

const paths = resolvePaths();
const here = dirname(fileURLToPath(import.meta.url));
const tracker = new PacketTracker();

let session: JoinedSession | undefined;
let agent: Connection | undefined;
let epoch = 0;
let bindingId = "";
let connecting: Promise<Connection> | undefined;
let stopping = false;
let receiverRevision = 0;
let structured = false;
/** The structured packet version negotiated with the daemon for the registered receiver. */
let structuredVersion = 0;
const receiver = new LocalReceiver(() => {
  receiverRevision++;
  structured = false;
  agent?.close();
  scheduleReconnect();
}, (error) => void log(`structured receiver: ${error.message}`, "warning"));

function hostId(): string {
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  if (!existsSync(paths.hostId)) writeFileSync(paths.hostId, randomUUID(), { mode: 0o600, flag: "wx" });
  return readFileSync(paths.hostId, "utf8").trim();
}

function daemonCommand(): string[] {
  const configured = process.env["SSW_DAEMON_COMMAND"];
  if (configured) {
    try {
      const parsed = JSON.parse(configured) as unknown;
      if (Array.isArray(parsed) && parsed.every((part) => typeof part === "string")) return parsed;
    } catch {
      return configured.split(" ").filter(Boolean);
    }
  }
  const bundled = join(here, "ssw.mjs");
  // The extension may run under a runtime that is not a plain `node` binary.
  const node = /^node(\.exe)?$/i.test(basename(process.execPath)) ? process.execPath : "node";
  return existsSync(bundled) ? [node, bundled, "daemon"] : ["ssw", "daemon"];
}

/** Opt-in local trace for live verification; records hook payloads, so keep it off in normal use. */
function debug(kind: string, data: Record<string, unknown>): void {
  const file = process.env["SSW_DEBUG_LOG"];
  if (!file) return;
  try {
    appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), kind, ...data }) + "\n", { mode: 0o600 });
  } catch {
    // Tracing must never affect the session.
  }
}

async function log(message: string, level: "info" | "warning" | "error" = "info"): Promise<void> {
  try {
    await session?.log(`Watcher: ${message}`, { level, ephemeral: level === "info" });
  } catch {
    // The timeline is best effort.
  }
}

async function deliver(params: DeliverParams): Promise<ProgressReply> {
  if (!session) return { status: "not-admitted", reason: "session not joined" };
  if (params.epoch !== epoch) return { status: "unknown", reason: "stale epoch" };
  try {
    const messageId = await session.send({
      prompt: params.text,
      displayPrompt: params.title,
      mode: params.urgency === "immediate" ? "immediate" : "enqueue",
      source: "automation-session-source-watcher",
      clientTurnId: params.packet,
    });
    tracker.recordSend(params.packet, messageId || undefined, !messageId);
    debug("send", { packet: params.packet, urgency: params.urgency, messageId: messageId || null });
    return messageId ? { status: "admitted", receipt: messageId } : { status: "unknown", reason: "no message ID returned" };
  } catch (error) {
    tracker.recordSend(params.packet, undefined, true);
    debug("send", { packet: params.packet, urgency: params.urgency, error: error instanceof Error ? error.message : String(error) });
    return { status: "unknown", reason: error instanceof Error ? error.message : String(error) };
  }
}

async function reconcile(params: ReconcileParams): Promise<ProgressReply> {
  if (!session) return { status: "unknown", reason: "session not joined" };
  try {
    const history = await session.getEvents();
    const reply = tracker.reconcile(params.packet, history as never, params.sentAt);
    debug("reconcile", { packet: params.packet, reply });
    return reply;
  } catch (error) {
    return { status: "unknown", reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * A daemon from an older release lacks what this extension relies on (new methods, fixes), and
 * updating the bundled files does not restart it. Stop it once per extension process; the
 * reconnect then starts this release's daemon. Newer and development daemons are left alone.
 */
let replacedDaemon = false;
async function replaceOlderDaemon(release: string | undefined, connection: Connection): Promise<boolean> {
  if (replacedDaemon || !olderRelease(release, RELEASE)) return false;
  replacedDaemon = true;
  let pid = 0;
  try {
    pid = Number(readFileSync(paths.lock, "utf8").trim());
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  connection.close();
  void log(`replacing watcher daemon ${release ?? "before 0.1.10"} with ${RELEASE}`, "info");
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return true;
  }
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

// Reconnects with bounded backoff until connected or stopping, so a daemon outage longer than
// one start attempt does not leave the session without notifications.
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let reconnectDelay = 2000;
function scheduleReconnect(): void {
  if (stopping || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connect().then(
      () => (reconnectDelay = 2000),
      () => {
        reconnectDelay = Math.min(reconnectDelay * 2, 60_000);
        scheduleReconnect();
      },
    );
  }, reconnectDelay);
  reconnectTimer.unref?.();
}

async function connect(): Promise<Connection> {
  if (agent && !agent.isClosed) return agent;
  connecting ??= (async () => {
    try {
      let { connection, welcome } = await connectDaemon({ role: "adapter", client: "copilot", daemonCommand: daemonCommand() });
      if (await replaceOlderDaemon(welcome.release, connection)) {
        ({ connection, welcome } = await connectDaemon({ role: "adapter", client: "copilot", daemonCommand: daemonCommand() }));
      }
      const revision = receiverRevision;
      const requestedSupport = receiver.support;
      const requested = requestedSupport !== undefined;
      connection.onRequest = (method, params) => {
        if ((params as { delivery?: string } | null)?.delivery === "structured" &&
            (method === "packet.deliver" || method === "packet.reconcile")) {
          const packet = params as StructuredDelivery | StructuredDeliveryV2 | StructuredReconcile;
          if (packet.schemaVersion !== structuredVersion || packet.epoch !== epoch || connection !== agent || !structured) {
            return { status: "unknown", reason: "Structured receiver or epoch unavailable" };
          }
          return receiver.forward(method, packet, (ids) => {
            if (connection !== agent || packet.epoch !== epoch || !structured) throw new Error("Binding changed before acknowledgment");
            return connection.request("watch.ack", { packet: packet.packet, events: ids, outcome: "handled" });
          });
        }
        if (method === "packet.deliver") return deliver(params as DeliverParams);
        if (method === "packet.reconcile") return reconcile(params as ReconcileParams);
        throw new RemoteError(-32601, `Unknown method ${method}`);
      };
      try {
        const bound = await connection.request<{ bindingId: string; epoch: number; capabilities?: { structuredPackets?: 1 | 2 } }>("session.bind", {
          harness: "copilot",
          hostId: hostId(),
          nativeSessionId: session!.sessionId,
          tier: "message",
          ...(requestedSupport
            ? { capabilities: requestedSupport.version === 2 ? { structuredPackets: 2, accepts: requestedSupport.accepts } : { structuredPackets: 1 } }
            : {}),
        });
        if (stopping || revision !== receiverRevision || connection.isClosed) throw new Error("Binding changed while connecting");
        bindingId = bound.bindingId;
        epoch = bound.epoch;
        structured = requested && bound.capabilities?.structuredPackets === requestedSupport.version;
        structuredVersion = structured ? requestedSupport!.version : 0;
        agent = connection;
        connection.onClose(() => {
          agent = undefined;
          structured = false;
          scheduleReconnect();
        });
        return connection;
      } catch (error) {
        connection.close();
        throw error;
      }
    } catch (error) {
      throw accessError(error, paths) ?? error;
    } finally {
      connecting = undefined;
    }
  })();
  return connecting;
}

tracker.report = (packet: string, status: ProgressStatus, receipt?: string) => {
  debug("report", { packet, status });
  void connect()
    .then((connection) => connection.request("packet.progress", { packet, epoch, status, ...(receipt ? { receipt } : {}) }))
    .catch(() => {
      // Reconciliation after reconnecting covers lost reports.
    });
};

function failure(message: string): ToolResultObject {
  return { textResultForLlm: message, resultType: "failure" };
}

const tools = TOOLS.map((spec) => ({
  name: spec.name,
  description: spec.description,
  parameters: spec.parameters,
  // Watch tools only start read-only polling and manage this session's own list.
  skipPermission: true,
  handler: async (args: unknown, invocation: { sessionId: string }): Promise<ToolResultObject> => {
    if (session && invocation.sessionId !== session.sessionId) return failure("This tool belongs to a different session.");
    try {
      const connection = await connect();
      if (spec.name === "watch_add" && (args as { delivery?: string } | null)?.delivery === "structured" && !structured) {
        return failure("Structured delivery requires a registered receiver and a daemon that negotiated structured packets.");
      }
      const result = await connection.request(spec.method, args ?? {});
      let text = spec.format(result);
      if (spec.name === "watch_add" && (result as { created?: boolean }).created && canvases.length && !panelSuggested) {
        panelSuggested = true;
        text += `\n${PANEL_HINT}`;
      }
      return { textResultForLlm: text, resultType: "success" };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return failure(`Watcher: ${message}`);
    }
  },
}));

// The watch list for the user, served locally; actions here carry user authority.
let ui: Connection | undefined;
let uiConnecting: Promise<Connection> | undefined;
async function uiConnection(): Promise<Connection> {
  if (ui && !ui.isClosed) return ui;
  // One connection attempt at a time; overlapping panel polls share it.
  uiConnecting ??= (async () => {
    try {
      await connect();
      const { connection } = await connectDaemon({ role: "ui", client: "copilot-canvas", daemonCommand: daemonCommand() });
      if (stopping) {
        connection.close();
        throw new Error("The extension is stopping.");
      }
      ui?.close();
      ui = connection;
      return connection;
    } finally {
      uiConnecting = undefined;
    }
  })();
  return uiConnecting;
}
const canvasServer = new CanvasServer({
  async state() {
    const connection = await uiConnection();
    const list = await connection.request<{ watches: WatchView[]; removed: unknown[] }>("watch.list", { session: bindingId });
    const pending = await connection.request<PendingView>("watch.pending", { session: bindingId });
    return { ...list, pending };
  },
  async action(action, target) {
    const connection = await uiConnection();
    return action === "refresh"
      ? connection.request("watch.refresh", { session: bindingId })
      : connection.request(`watch.${action}`, { session: bindingId, watch: target });
  },
});

// The panel is suggested once, on the session's first new watch, and never
// after it was opened or closed.
let panelSuggested = false;
const PANEL_HINT =
  'This is the first watch of this session: open the Watches panel with open_canvas (canvasId "watch-list") so the user sees what you watch. Do not reopen it if the user closes it.';

let canvases: Canvas[] = [];
try {
  canvases = [
    createCanvas({
      id: "watch-list",
      displayName: "Watches",
      description: "Watches of this session: what the watcher follows, why, coverage and pending changes.",
      open: async () => {
        panelSuggested = true;
        return { url: await canvasServer.start(), title: "Watches" };
      },
      // Several panels can share the page server; closing one must not break the others, so the
      // server (loopback only, token-protected) runs until the extension stops.
      onClose: () => {
        panelSuggested = true;
      },
      actions: [
        {
          name: "get_state",
          description: "Read this session's watches and pending changes.",
          handler: async () => (await connect()).request("watch.list", {}),
        },
      ],
    }),
  ];
} catch {
  canvases = [];
}

// Current SDKs read `.definitions`; protocol-3 SDKs iterate the list directly.
session = await joinSession({
  tools: Object.assign([...tools], { definitions: tools }),
  ...(canvases.length ? { canvases: Object.assign([...canvases], { definitions: canvases }) } : {}),
  hooks: {
    onSessionStart: async (input) => {
      debug("onSessionStart", { source: input.source });
      try {
        const connection = await Promise.race([
          connect(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000).unref?.()),
        ]);
        if (input.source === "resume") await connection.request("session.lifecycle", { state: "resumed" });
        const { watches } = await connection.request<{ watches: WatchView[] }>("watch.list", {});
        return { additionalContext: sessionContext(watches) };
      } catch (error) {
        void log(`not available (${error instanceof Error ? error.message : String(error)}). Run "ssw doctor".`, "warning");
        return { additionalContext: sessionContext([]) };
      }
    },
    onAgentStop: (input) => {
      debug("onAgentStop", { input });
    },
  },
});

session.on((event) => {
  tracker.observe(event as never);
  if (event.type === "session.idle") void agent?.request("session.lifecycle", { state: "idle" }).catch(() => {});
  const traced = event as { type: string; agentId?: string; data?: Record<string, unknown> };
  if (/^(session\.idle|assistant\.idle|user\.message|abort|session\.mode_changed|session\.resume)$/.test(traced.type)) {
    debug("event", { type: traced.type, agentId: traced.agentId, source: traced.data?.["source"], clientTurnId: traced.data?.["clientTurnId"] });
  }
});
void connect().catch((error: unknown) => {
  void log(`could not reach the daemon: ${error instanceof Error ? error.message : String(error)}`, "warning");
  scheduleReconnect();
});
if (session.workspacePath) void receiver.listen(session.workspacePath).catch((error: unknown) => {
  void log(`structured receiver unavailable: ${error instanceof Error ? error.message : String(error)}`, "warning");
});

const shutdown = () => {
  stopping = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  canvasServer.stop();
  receiver.stop();
  agent?.close();
  ui?.close();
};
process.once("SIGTERM", () => {
  shutdown();
  process.exit(0);
});
process.once("beforeExit", shutdown);
