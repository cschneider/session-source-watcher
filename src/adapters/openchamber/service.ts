// SPDX-License-Identifier: Apache-2.0
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { z } from "zod";
import { sourceLabel } from "../../core/source.js";
import { connectDaemon } from "../../protocol/client.js";
import { ERR, RemoteError } from "../../protocol/connection.js";
import { watchRef, type PendingView, type WatchView } from "../../protocol/methods.js";

const token = process.env.OPENCHAMBER_SERVICE_TOKEN;
const upstream = process.env.OPENCHAMBER_OPENCODE_URL;
const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
if (!token || !upstream || !Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("OpenChamber service configuration is unavailable");
const credential = Buffer.from(`Bearer ${token}`);
const input = watchRef.pick({ watch: true, expectedRevision: true }).required().strict();
const restoreInput = input.pick({ watch: true });
const mutations = { pause: "watch.pause", resume: "watch.resume", remove: "watch.remove", wake: "watch.wake", restore: "watch.restore" } as const;
type WatchList = {
  watches: WatchView[];
  removed: { watch?: string; source: string; url: string; undoable: boolean }[];
  latestUpdatesOmitted?: number;
  threadContextsOmitted?: number;
};

async function body(request: IncomingMessage, restore: boolean) {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 4096) throw new Error("Watch request is too large");
  }
  return (restore ? restoreInput : input).parse(JSON.parse(text));
}

function display(watch: WatchView, events: PendingView["events"]) {
  return {
    id: watch.id, url: watch.source.url, type: watch.source.type, label: sourceLabel(watch.source.key, watch.source.url, watch.source.type), state: watch.state, health: watch.health,
    revision: watch.revision, status: watch.status?.summary ?? watch.coverage, pending: watch.pending,
    statusLabel: watch.status?.label, statusTone: watch.status?.tone,
    checkedAt: watch.checkedAt, checking: watch.nextCheck?.state === "checking", sleeping: watch.polling?.state === "sleeping",
    coverage: watch.coverage, changes: watch.changes, reason: watch.reason, origin: watch.origin,
    gap: watch.deliveryGap ?? (watch.deliveryGaps ? `${watch.deliveryGaps} unconfirmed updates` : undefined),
    preview: watch.latestUpdate?.summary.quote ?? watch.latestUpdate?.summary.what,
    previewUrl: watch.latestUpdate?.url,
    previewAt: watch.latestUpdate?.observedAt,
    previewActor: watch.latestUpdate?.summary.actor,
    thread: watch.threadContext,
    signIn: watch.signIn?.hint,
    deliveries: events.filter((event) => event.watch === watch.label && event.urgency !== "passive").slice(0, 3).map((event) => ({
      label: String(event.summary.what ?? event.category).slice(0, 160), url: event.summary.url, state: event.state,
    })),
  };
}

createServer({ requestTimeout: 10_000 }, async (request, response) => {
  const json = (status: number, data: unknown) => response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(data));
  const supplied = Buffer.from(request.headers.authorization ?? "");
  if (supplied.length !== credential.length || !timingSafeEqual(supplied, credential)) return json(401, { error: "Unauthorized" });
  const url = new URL(request.url ?? "/", "http://localhost");
  if (request.method === "GET" && url.pathname === "/health") return json(200, { ok: true });
  const route = /^\/watches\/(ses[\w-]{1,160})(?:\/(pause|resume|remove|wake|restore|refresh|clear-finished))?$/.exec(url.pathname);
  if (!route || (route[2] ? request.method !== "POST" : request.method !== "GET")) return json(404, { error: "Unknown Watches action" });
  const [, session, action] = route;
  try {
    const ref = action && Object.hasOwn(mutations, action) ? await body(request, action === "restore") : undefined;
    // The panel names the current session; verify it on the OpenCode server
    // the host selected before resolving the same ID in the watcher daemon.
    const target = await fetch(new URL(`/api/session/${session}`, upstream), {
      headers: { authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(5000),
    });
    if (target.status === 404) return json(404, { error: "This session is not available on the connected OpenCode server" });
    if (!target.ok || (await target.json()).data?.id !== session) return json(502, { error: "Could not verify the OpenCode session" });
    const { connection } = await connectDaemon({ role: "ui", client: "session-source-watcher-openchamber" });
    try {
      const bindings = (await connection.request<Array<{ id: string; harness: string; session: string }>>("sessions.list", {}, 5000))
        .filter((entry) => entry.harness === "opencode" && entry.session === session);
      if (bindings.length > 1) return json(409, { error: "More than one OpenCode installation has this session ID" });
      if (!bindings[0]) return action && action !== "refresh" ? json(404, { error: "This session has no watcher binding" }) : json(200, { watches: [] });
      const scope = { session: bindings[0].id };
      const readList = () => connection.request<WatchList>("watch.list", scope, 5000);
      let refreshed: number | undefined;
      let warning: string | undefined;
      if (action === "refresh") {
        ({ refreshed } = await connection.request<{ refreshed: number }>("watch.refresh", scope, 5000));
      } else if (action === "clear-finished") {
        const { watches } = await readList();
        const done = watches.filter((watch) => watch.state === "completed" || watch.state === "expired");
        const outcomes = await Promise.allSettled(done.map((watch) => connection.request("watch.remove", {
          ...scope, watch: watch.id, expectedRevision: watch.revision,
        }, 5000)));
        if (outcomes.some((outcome) => outcome.status === "rejected")) warning = "Some finished watches changed or could not be removed.";
      } else if (action && ref) {
        await connection.request(mutations[action as keyof typeof mutations], { ...ref, ...scope }, 5000);
      }
      const result = await readList();
      let events: PendingView["events"] = [];
      if (result.watches.some((watch) => watch.pending || watch.deliveryGaps || watch.deliveryGap)) {
        try {
          ({ events } = await connection.request<PendingView>("watch.pending", scope, 5000));
        } catch {
          warning ??= "Delivery details are temporarily unavailable.";
        }
      }
      return json(200, {
        watches: result.watches.map((watch) => display(watch, events)), removed: result.removed,
        previewsOmitted: (result.latestUpdatesOmitted ?? 0) + (result.threadContextsOmitted ?? 0), refreshed, warning,
      });
    } finally {
      connection.close();
    }
  } catch (error) {
    if (error instanceof RemoteError && error.code === ERR.conflict) return json(409, { error: "The watch changed. Refresh and retry." });
    if (error instanceof z.ZodError || error instanceof SyntaxError) return json(400, { error: "Invalid watch action" });
    return json(503, { error: "The watcher is unavailable or refused the action. Refresh or run ssw doctor on the server." });
  }
}).listen(port, "127.0.0.1");
