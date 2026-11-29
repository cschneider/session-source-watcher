// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface CanvasBackend {
  state(): Promise<unknown>;
  action(action: "pause" | "resume" | "remove" | "resolve", target: string): Promise<unknown>;
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Watches</title>
<style>
body{font:13px -apple-system,system-ui,sans-serif;margin:12px;color:#1f2328;background:#fff}
@media(prefers-color-scheme:dark){body{color:#e6edf3;background:#0d1117}.row{border-color:#30363d}button{color:#e6edf3;background:#21262d;border-color:#30363d}}
h1{font-size:15px;margin:0 0 8px}.row{border:1px solid #d0d7de;border-radius:6px;padding:8px;margin:6px 0}
.meta{opacity:.75;font-size:12px;margin-top:2px}.state{font-weight:600}button{margin:4px 4px 0 0;font-size:12px;border:1px solid #d0d7de;border-radius:6px;padding:2px 8px;background:#f6f8fa;cursor:pointer}
a{color:#0969da}@media(prefers-color-scheme:dark){a{color:#4493f8}}
summary{cursor:pointer}.tone-active{color:#1a7f37}.tone-draft{color:#59636e}.tone-done{color:#8250df}.tone-closed{color:#cf222e}.tone-attention{color:#9a6700}.done>summary{opacity:.7}.inline{display:inline;margin:0}
@media(prefers-color-scheme:dark){.tone-active{color:#3fb950}.tone-draft{color:#9198a1}.tone-done{color:#ab7df8}.tone-closed{color:#f85149}.tone-attention{color:#d29922}}
.icon{width:14px;height:14px;vertical-align:-2px;margin:0 6px 0 2px;fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round;opacity:1}.change{border-top:1px solid #d0d7de;margin-top:6px;padding-top:6px}
.badge{font-size:11px;border-radius:10px;padding:0 6px;background:#ddf4ff;color:#0969da}.badge.attn{background:#fff8c5;color:#9a6700}
@media(prefers-color-scheme:dark){.change{border-color:#30363d}.badge{background:#121d2f;color:#4493f8}.badge.attn{background:#272115;color:#d29922}}
h2.group{font-size:12px;text-transform:uppercase;letter-spacing:.04em;opacity:.8;margin:14px 0 4px}h2.group-you{color:#9a6700;opacity:1}
@media(prefers-color-scheme:dark){h2.group-you{color:#d29922}}
.fyi{margin-top:6px}.fyi .change{opacity:.75}
.label{font-size:12px;font-weight:600;margin-left:4px}.summary{margin:2px 0 0 24px}
.err{color:#cf222e}</style></head>
<body><h1>Watches</h1><div id="error" class="err"></div><div id="watches"></div>
<script>
const token = new URLSearchParams(location.search).get("t");
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = String(text); if (cls) e.className = cls; return e; };
async function call(path, body) {
  const res = await fetch(path, { method: body ? "POST" : "GET", headers: { "x-token": token, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
// Links open the source in a new window; only web URLs become links.
function link(text, href) {
  let ok = false;
  try { ok = ["https:", "http:"].includes(new URL(href).protocol); } catch {}
  if (!ok) return el("span", text);
  const a = el("a", text);
  a.href = href; a.target = "_blank"; a.rel = "noopener noreferrer";
  return a;
}
function button(label, action, target) {
  const b = el("button", label);
  b.onclick = async () => { try { await call("/api/action", { action, target }); await load(); } catch (e) { document.getElementById("error").textContent = e.message; } };
  return b;
}
// Icons come from the source as data; only known shapes and geometry attributes are drawn.
const ICON_ATTRS = { path: ["d"], circle: ["cx", "cy", "r"], rect: ["x", "y", "width", "height", "rx"], line: ["x1", "y1", "x2", "y2"] };
function icon(parts, status, type) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16"); svg.setAttribute("class", "icon"); svg.setAttribute("aria-hidden", "true");
  const shapes = Array.isArray(parts) && parts.length ? parts : [{ shape: "circle", attrs: { cx: 8, cy: 8, r: 3 } }];
  for (const { shape, attrs } of shapes) {
    if (!Object.hasOwn(ICON_ATTRS, shape)) continue;
    const node = document.createElementNS(ns, shape);
    for (const name of ICON_ATTRS[shape]) if (attrs && attrs[name] !== undefined) node.setAttribute(name, String(attrs[name]));
    svg.append(node);
  }
  const wrap = el("span", undefined, status ? "tone-" + status.tone : "");
  wrap.title = type.replace(".", " ").replace("_", " ") + (status ? " · " + status.label : "");
  wrap.append(svg);
  return wrap;
}
// Expansion chosen by the user, by watch label; kept across refreshes.
const expanded = new Map();
function changeRow(ev) {
  const row = el("div", undefined, "change");
  const s = ev.summary;
  const what = el("div");
  what.append(s.url ? link(s.what || "change", s.url) : el("span", s.what || "change"));
  const rest = [s.detail, s.actor ? "@" + s.actor : ""].filter(Boolean).join(" · ");
  if (rest) what.append(el("span", " · " + rest));
  row.append(what);
  row.append(el("div", ev.state + " · " + ev.urgency, "meta"));
  if (ev.state === "escalated" || ev.state === "unacknowledged") row.append(button("Resolve", "resolve", ev.id));
  return row;
}
const needsYou = (ev) => ev.state === "escalated" || ev.state === "unacknowledged";
async function load() {
  try {
    const data = await call("/api/state");
    document.getElementById("error").textContent = "";
    const w = document.getElementById("watches"); w.replaceChildren();
    if (!data.watches.length) w.append(el("div", "No watches.", "meta"));
    const byWatch = new Map();
    for (const ev of data.pending.events) byWatch.set(ev.watch, [...(byWatch.get(ev.watch) ?? []), ev]);
    // Groups: what needs the user, what is being waited on, and what is finished.
    const groups = { you: [], waiting: [], done: [] };
    // The source's status says whose turn it is; changes that need the user and blocked sources come first.
    const groupOf = (watch, events) =>
      events.some(needsYou) || watch.health === "blocked" || watch.status?.turn === "session"
        ? "you"
        : ["completed", "expired"].includes(watch.state) || watch.status?.turn === "none" ? "done" : "waiting";
    for (const watch of data.watches) {
      const events = byWatch.get(watch.label) ?? [];
      byWatch.delete(watch.label);
      const row = el("details", undefined, watch.state === "completed" ? "row done" : "row");
      row.open = expanded.has(watch.label) ? expanded.get(watch.label) : events.some(needsYou);
      row.ontoggle = () => expanded.set(watch.label, row.open);
      const head = el("summary");
      head.append(icon(watch.icon, watch.status, watch.source.type), link(watch.source.key, watch.source.url));
      if (watch.status) head.append(el("span", " " + watch.status.label, "label tone-" + watch.status.tone));
      // Passive changes, such as passing checks, never wake the session; they are not counted.
      const active = events.filter((ev) => ev.urgency !== "passive");
      const passive = events.filter((ev) => ev.urgency === "passive");
      if (active.length) head.append(el("span", " " + active.length + " pending", active.some(needsYou) ? "badge attn" : "badge"));
      if (watch.status?.summary) head.append(el("div", watch.status.summary, "meta summary"));
      row.append(head);
      row.append(el("div", watch.label + " · " + watch.state + " · " + watch.health + " · " + watch.changes.join(", "), "meta"));
      row.append(el("div", (watch.origin === "agent" ? "added by agent" + (watch.reason ? ": " + watch.reason : "") : "added by you") + " · coverage " + watch.coverage, "meta"));
      if (watch.state === "active") row.append(button("Pause", "pause", watch.id));
      if (watch.state === "paused") row.append(button("Resume", "resume", watch.id));
      row.append(button("Remove", "remove", watch.id));
      for (const ev of active) row.append(changeRow(ev));
      if (!active.length) row.append(el("div", "Nothing pending.", "meta"));
      if (passive.length) {
        const fyi = el("details", undefined, "fyi");
        fyi.append(el("summary", passive.length + " informational, not sent to the session", "meta"));
        for (const ev of passive) fyi.append(changeRow(ev));
        row.append(fyi);
      }
      groups[groupOf(watch, events)].push(row);
    }
    for (const [key, title] of [["you", "Needs action"], ["waiting", "Waiting on others"], ["done", "Done"]]) {
      if (!groups[key].length) continue;
      w.append(el("h2", title + " (" + groups[key].length + ")", "group group-" + key));
      w.append(...groups[key]);
    }
    // Changes of watches no longer listed, such as removed ones, stay visible.
    const orphans = [...byWatch.values()].flat();
    if (orphans.length) {
      const row = el("details", undefined, "row");
      row.open = expanded.get("") ?? true;
      row.ontoggle = () => expanded.set("", row.open);
      row.append(el("summary", "Other pending changes (" + orphans.length + ")"));
      for (const ev of orphans) row.append(changeRow(ev));
      w.append(row);
    }
    for (const r of data.removed) w.append(el("div", "removed by " + r.removedBy + ": " + r.source, "meta"));
  } catch (e) { document.getElementById("error").textContent = e.message; }
}
load(); setInterval(load, 5000);
</script></body></html>`;

/** A local page for the watch list. User actions here act with user authority. */
export class CanvasServer {
  private server: Server | undefined;
  private readonly token = randomBytes(24).toString("hex");
  private origin = "";

  constructor(private readonly backend: CanvasBackend) {}

  async start(): Promise<string> {
    if (this.server) return `${this.origin}/?t=${this.token}`;
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    this.origin = `http://127.0.0.1:${port}`;
    return `${this.origin}/?t=${this.token}`;
  }

  stop(): void {
    this.server?.close();
    this.server = undefined;
  }

  private send(res: ServerResponse, status: number, body: unknown, type = "application/json"): void {
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
    });
    res.end(type === "application/json" ? JSON.stringify(body) : String(body));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.origin);
    try {
      if (req.method === "GET" && url.pathname === "/") {
        if (url.searchParams.get("t") !== this.token) return this.send(res, 403, "Forbidden", "text/plain");
        return this.send(res, 200, PAGE, "text/html; charset=utf-8");
      }
      if (req.headers["x-token"] !== this.token) return this.send(res, 403, { error: "forbidden" });
      if (req.method === "GET" && url.pathname === "/api/state") return this.send(res, 200, await this.backend.state());
      if (req.method === "POST" && url.pathname === "/api/action") {
        if (req.headers.origin !== this.origin) return this.send(res, 403, { error: "bad origin" });
        const body = await readBody(req);
        const action = body["action"];
        const target = body["target"];
        if (!["pause", "resume", "remove", "resolve"].includes(String(action)) || typeof target !== "string") {
          return this.send(res, 400, { error: "bad request" });
        }
        return this.send(res, 200, await this.backend.action(action as "pause", target));
      }
      return this.send(res, 404, { error: "not found" });
    } catch (error) {
      return this.send(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  }
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      data += chunk;
      if (data.length > 10_000) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(data || "{}") as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}
