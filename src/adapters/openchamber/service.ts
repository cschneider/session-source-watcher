// SPDX-License-Identifier: Apache-2.0
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { z } from "zod";
import { connectDaemon } from "../../protocol/client.js";
import { ERR, RemoteError } from "../../protocol/connection.js";
import { watchRef, type PendingView, type WatchView } from "../../protocol/methods.js";
import { WatcherRoutes } from "./watcher-routes.js";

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

const watcher = new WatcherRoutes(async () => (await connectDaemon({ role: "ui", client: "session-source-watcher-openchamber" })).connection);

async function body(request: IncomingMessage, restore: boolean) {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 4096) throw new Error("Watch request is too large");
  }
  return (restore ? restoreInput : input).parse(JSON.parse(text));
}

createServer({ requestTimeout: 10_000 }, async (request, response) => {
  const json = (status: number, data: unknown) => response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(data));
  const supplied = Buffer.from(request.headers.authorization ?? "");
  if (supplied.length !== credential.length || !timingSafeEqual(supplied, credential)) return json(401, { error: "Unauthorized" });
  const url = new URL(request.url ?? "/", "http://localhost");
  if (request.method === "GET" && url.pathname === "/health") return json(200, { ok: true });
  if (WatcherRoutes.matches(url.pathname)) {
    let text = "";
    for await (const chunk of request) {
      text += chunk;
      if (text.length > 65_536) return json(413, { error: "Watcher request is too large" });
    }
    const result = await watcher.handle(request.method ?? "GET", url, text);
    return json(result.status, result.data);
  }
  const route = /^\/watches\/(ses[\w-]{1,160})(?:\/(pause|resume|remove|wake|restore|refresh|changed))?$/.exec(url.pathname);
  if (!route || (route[2] && route[2] !== "changed" ? request.method !== "POST" : request.method !== "GET")) return json(404, { error: "Unknown Watches action" });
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
      if (!bindings[0]) {
        if (action === "refresh") return json(200, { refreshed: 0, resumed: 0, suspended: 0 });
        if (action === "changed") return json(200, { revision: -1 });
        if (action) return json(404, { error: "This session has no watcher binding" });
        return json(200, { watches: [], removed: [], pending: { events: [], history: [] } });
      }
      const scope = { session: bindings[0].id };
      if (action === "changed") {
        const after = Number(url.searchParams.get("after") ?? -1);
        return json(200, await connection.request("watch.changed", { after: Number.isInteger(after) ? after : -1, timeoutMs: 20_000 }, 25_000));
      }
      if (action === "refresh") {
        return json(200, await connection.request("watch.refresh", scope, 5000));
      }
      if (action && ref) {
        return json(200, await connection.request(mutations[action as keyof typeof mutations], { ...ref, ...scope }, 5000));
      }
      const [list, pending] = await Promise.all([
        connection.request<WatchList>("watch.list", scope, 5000),
        connection.request<PendingView>("watch.pending", scope, 5000),
      ]);
      return json(200, { ...list, pending });
    } finally {
      connection.close();
    }
  } catch (error) {
    if (error instanceof RemoteError && error.code === ERR.conflict) return json(409, { error: "The watch changed. Refresh and retry." });
    if (error instanceof z.ZodError || error instanceof SyntaxError) return json(400, { error: "Invalid watch action" });
    return json(503, { error: "The watcher is unavailable or refused the action. Refresh or run ssw doctor on the server." });
  }
}).listen(port, "127.0.0.1");
