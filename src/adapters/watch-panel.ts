// SPDX-License-Identifier: Apache-2.0
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Watches</title>
<style>
body{font:13px -apple-system,system-ui,sans-serif;margin:12px 12px 56px;color:#1f2328;background:#fff}
@media(prefers-color-scheme:dark){body{color:#e6edf3;background:#0d1117}.row{border-color:#30363d}button{color:#e6edf3;background:#21262d;border-color:#30363d}}
h1{font-size:15px;margin:0 0 8px}.row{border:1px solid #d0d7de;border-radius:6px;padding:8px;margin:6px 0}
.meta{opacity:.75;font-size:12px;margin-top:2px}.state{font-weight:600}button{margin:4px 4px 0 0;font-size:12px;border:1px solid #d0d7de;border-radius:6px;padding:2px 8px;background:#f6f8fa;cursor:pointer}
a{color:#0969da}@media(prefers-color-scheme:dark){a{color:#4493f8}}
summary{cursor:pointer}.tone-active{color:#1a7f37}.tone-draft{color:#59636e}.tone-done{color:#8250df}.tone-closed{color:#cf222e}.tone-attention{color:#9a6700}.done>summary{opacity:.7}.inline{display:inline;margin:0}
@media(prefers-color-scheme:dark){.tone-active{color:#3fb950}.tone-draft{color:#9198a1}.tone-done{color:#ab7df8}.tone-closed{color:#f85149}.tone-attention{color:#d29922}}
.icon{width:14px;height:14px;vertical-align:-2px;margin:0 6px 0 2px;fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round;opacity:1}.change{border-top:1px solid #d0d7de;margin-top:6px;padding-top:6px}
.badge{font-size:11px;border-radius:10px;padding:0 6px;background:#ddf4ff;color:#0969da}.badge.attn{background:#fff8c5;color:#9a6700}
@media(prefers-color-scheme:dark){.change{border-color:#30363d}.badge{background:#121d2f;color:#4493f8}.badge.attn{background:#272115;color:#d29922}}
h2.group{font-size:12px;text-transform:uppercase;letter-spacing:.04em;opacity:.8;margin:14px 0 4px}h2.group-blocked{color:#9a6700;opacity:1}
@media(prefers-color-scheme:dark){h2.group-blocked{color:#d29922}}
.label{font-size:12px;font-weight:600;margin-left:4px}.row summary{overflow-wrap:anywhere}.summary{clear:right;margin:2px 0 0 24px}.progress{display:flex;align-items:center;gap:6px}.bar{display:inline-flex;width:120px;height:6px;border-radius:3px;background:rgba(127,127,127,.25);overflow:hidden;flex:none}.seg{height:100%}.tone-bg-active{background:#1a7f37}.tone-bg-draft{background:#8c959f}.tone-bg-done{background:#8250df}.tone-bg-closed{background:#cf222e}.tone-bg-attention{background:#bf8700}
.latest{display:flex;gap:.3em;white-space:nowrap;overflow:hidden}.latest>:nth-child(2){min-width:0;overflow:hidden;text-overflow:ellipsis}
.thread-context{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:anywhere}
.actions{float:right}.ibtn{margin:0 0 0 2px;padding:1px 4px;border:1px solid transparent;background:none;opacity:.6}.ibtn:hover{opacity:1;border-color:#d0d7de}.ibtn .icon{margin:0}
.checking{display:inline-block;margin-left:2px;padding:1px 4px;opacity:.6}.checking .icon{margin:0}
.ibtn.pause{opacity:0}.row:hover .ibtn.pause,.row:focus-within .ibtn.pause{opacity:.6}.ibtn.pause:hover,.ibtn.pause:focus-visible{opacity:1}
@media(hover:none){.ibtn.pause{opacity:.6}}
.ibtn.remove{opacity:0}.row:hover .ibtn.remove,.row:focus-within .ibtn.remove{opacity:.6}.ibtn.remove:hover,.ibtn.remove:focus-visible{opacity:1}
.chevron .icon{transition:transform .15s}.chevron.open .icon{transform:rotate(180deg)}.removed{margin:2px 0;font-size:12px}
button.link{border:none;background:none;color:#0969da;padding:0 0 0 8px;margin:0;font-weight:600}
#toast{position:fixed;left:12px;right:12px;bottom:12px;padding:8px 12px;border-radius:6px;background:#1f2328;color:#fff;box-shadow:0 4px 12px rgba(0,0,0,.2)}
#toast button.link{color:#4493f8}#toast[hidden]{display:none}
@media(prefers-color-scheme:dark){button.link{color:#4493f8}#toast{background:#e6edf3;color:#1f2328}#toast button.link{color:#0969da}}
h1 .ibtn{float:right;font-weight:400}.ibtn.busy .icon,.checking .icon{animation:spin 1s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}
h2 .ibtn{font-size:11px;text-transform:none;letter-spacing:0;margin-left:6px;opacity:.7}
.err{color:#cf222e}</style></head>
<body><h1>Watches<span id="refresh"></span></h1><div id="error" class="err"></div><div id="watches"></div><div id="toast" role="status" hidden></div>
</body></html>`;

export const WATCH_SCRIPT = `
const token = new URLSearchParams(location.search).get("t");
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = String(text); if (cls) e.className = cls; return e; };
const currentContext = () => globalThis.watcherHost?.context();
async function call(path, body) {
  if (globalThis.watcherHost) return globalThis.watcherHost.call(path, body);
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
  if (globalThis.watcherHost) a.onclick = (event) => {
    event.preventDefault();
    void globalThis.watcherHost.openUrl(href).catch((error) => { document.getElementById("error").textContent = error.message; });
  };
  return a;
}
// Progress toward the terminal state: a bar split into the plugin's segments, then "done/total".
function progressBar(progress) {
  const wrap = el("div", undefined, "meta summary progress");
  const bar = el("span", undefined, "bar");
  const parts = progress.segments?.length ? progress.segments : [{ label: "done", count: progress.done, tone: "done" }];
  for (const part of parts) {
    if (!part.count) continue;
    const seg = el("span", undefined, "seg tone-bg-" + part.tone);
    seg.style.width = (100 * part.count / progress.total) + "%";
    seg.title = part.count + " " + part.label;
    bar.append(seg);
  }
  wrap.append(bar, el("span", " " + progress.done + "/" + progress.total + (progress.segments?.length ? " · " + progress.segments.filter((s) => s.count).map((s) => s.count + " " + s.label).join(" · ") : "")));
  return wrap;
}
function sourceLabel(key, url, type) {
  if (type && !type.includes(".")) {
    try {
      const u = new URL(url);
      const text = u.host + u.pathname.replace(/\\/$/, "") + u.search + u.hash;
      try { return decodeURIComponent(text); } catch { return text; }
    } catch { return url; }
  }
  try { if (/\\/issues\\/\\d+\\/?$/.test(new URL(url).pathname)) return url; } catch {}
  return key;
}
// Small icon buttons in a row header; clicks never fold or unfold the row.
const ACTION_ICONS = {
  pause: [["path", "M5.5 3.5v9M10.5 3.5v9"]],
  resume: [["path", "M5 3.5l7 4.5-7 4.5z"]],
  remove: [["path", "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 8.5h5.6l.7-8.5"]],
  refresh: [["path", "M13 8a5 5 0 1 1-1.46-3.54M13 2.5v3h-3"]],
  wake: [["path", "M10.5 2.5a5 5 0 1 0 3 8.5 5 5 0 0 1-3-8.5z"]],
  chevron: [["path", "M5 6.5l3 3 3-3"]],
};
function svgIcon(action) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16"); svg.setAttribute("class", "icon"); svg.setAttribute("aria-hidden", "true");
  for (const [tag, d] of ACTION_ICONS[action]) { const p = document.createElementNS(ns, tag); p.setAttribute("d", d); svg.append(p); }
  return svg;
}
// Reads every watch now; the list reloads while the reads finish.
function refreshButton() {
  const b = el("button", undefined, "ibtn");
  b.title = "Read all watches now"; b.setAttribute("aria-label", b.title);
  b.append(svgIcon("refresh"));
  b.onclick = async () => {
    b.classList.add("busy");
    try { showRefreshResult(await call("/api/action", { action: "refresh", target: "" })); } catch (e) { document.getElementById("error").textContent = e.message; }
    for (const ms of [1500, 3500, 6000]) setTimeout(() => void load(true), ms);
    setTimeout(() => b.classList.remove("busy"), 6000);
  };
  return b;
}
// Says what a refresh did, including watches it resumed or could not read.
function refreshSummary(r) {
  if (!r || typeof r.refreshed !== "number") return "";
  const parts = [r.refreshed + " refreshed"];
  if (r.resumed) parts.push(r.resumed + " resumed");
  if (r.suspended) parts.push(r.suspended + " suspended (session archived)");
  return parts.join(" · ");
}
function showRefreshResult(r) {
  const text = refreshSummary(r);
  if (!text) return;
  const bar = document.getElementById("toast"); bar.replaceChildren(el("span", text)); bar.hidden = false;
  clearTimeout(undoTimer); undoTimer = setTimeout(() => { bar.hidden = true; }, 5000);
}
// Removes every finished watch; Undo brings them back.
function removeDoneButton(ids) {
  const b = el("button", "Remove all", "ibtn");
  b.title = "Remove all finished watches";
  b.onclick = (event) => { event.preventDefault(); event.stopPropagation(); void removeWatches(ids); };
  return b;
}
function iconButton(action, target, title) {
  const b = el("button", undefined, "ibtn " + action);
  b.title = title; b.setAttribute("aria-label", title);
  b.append(svgIcon(action));
  b.onclick = async (event) => {
    event.preventDefault(); event.stopPropagation();
    if (action === "remove") return removeWatches([target]);
    try { await call("/api/action", { action, target }); await load(); } catch (e) { document.getElementById("error").textContent = e.message; }
  };
  return b;
}
// Removal takes effect at once; the bar at the bottom offers Undo for a few seconds.
let undoTimer;
// Shows an error after the list reloads, which otherwise clears it.
async function loadShowing(error) {
  await load();
  if (error) document.getElementById("error").textContent = error;
}
async function removeWatches(ids) {
  const context = currentContext();
  const done = [];
  let error = "";
  try { for (const id of ids) { if (context !== currentContext()) return; await call("/api/action", { action: "remove", target: id }); done.push(id); } }
  catch (e) { error = e.message; }
  if (context !== currentContext()) return;
  await loadShowing(error);
  if (!done.length || context !== currentContext()) return;
  const bar = document.getElementById("toast"); bar.replaceChildren();
  bar.append(el("span", done.length === 1 ? "Watch removed." : done.length + " watches removed."));
  const undo = el("button", "Undo", "link");
  undo.onclick = async () => {
    clearTimeout(undoTimer); bar.hidden = true;
    let error = "";
    try { for (const id of done) { if (context !== currentContext()) return; await call("/api/action", { action: "restore", target: id }); } } catch (e) { error = e.message; }
    if (context === currentContext()) await loadShowing(error);
  };
  bar.append(undo); bar.hidden = false;
  clearTimeout(undoTimer); undoTimer = setTimeout(() => { bar.hidden = true; }, 8000);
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
  const tone = type === "github.issue" && status?.tone === "done" ? "active" : status?.tone;
  const wrap = el("span", undefined, tone ? "tone-" + tone : "");
  wrap.title = type.replace(".", " ").replace("_", " ") + (status ? " · " + status.label : "");
  wrap.append(svg);
  return wrap;
}
// Expansion chosen by the user, by watch label; kept across refreshes.
const expanded = new Map();
const historyExpanded = new Map();
function statusHistory(history, label) {
  const section = el("details", undefined, "meta");
  section.open = historyExpanded.get(label) ?? false;
  section.ontoggle = () => historyExpanded.set(label, section.open);
  section.append(el("summary", "Superseded status history (" + history.length + ")"));
  for (const ev of history) section.append(el("div", String(ev.summary.detail ?? ev.summary.what ?? "Status")));
  return section;
}
function changeRow(ev) {
  const row = el("div", undefined, "change");
  const s = ev.summary;
  const what = el("div");
  what.append(s.url ? link(s.what || "change", s.url) : el("span", s.what || "change"));
  const rest = [s.detail, s.actor ? "@" + s.actor : ""].filter(Boolean).join(" · ");
  if (rest) what.append(el("span", " · " + rest));
  row.append(what);
  const delivery = { admitted: "Queued by session", reconciling: "Checking delivery", unconfirmed: "Delivery not confirmed", undeliverable: "Delivery failed" };
  row.append(el("div", delivery[ev.state] ?? "Waiting to send", "meta"));
  return row;
}
const deliveryGap = (ev) => ev.state === "unconfirmed" || ev.state === "undeliverable";
function ago(iso) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (!Number.isFinite(s)) return "";
  if (s < 60) return "just now";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  if (s < 86400) return Math.round(s / 3600) + " h ago";
  return Math.round(s / 86400) + " d ago";
}
function latestUpdateRow(watch, mayBeOmitted) {
  const row = el("div", undefined, "meta summary latest");
  const update = watch.latestUpdate;
  if (!update) {
    row.textContent = mayBeOmitted ? "No update shown." : "No updates observed yet.";
    return row;
  }
  const s = update.summary;
  const kind = ["removed", "updated"].includes(update.kind) ? update.kind + " " : "";
  const text = kind + [s.what || update.category, s.detail, s.actor ? "@" + s.actor : "", s.quote].filter(Boolean).join(" · ");
  const age = el("time", "· " + ago(update.observedAt));
  age.dateTime = update.observedAt;
  row.append(el("span", "Latest:"), link(text, update.url), age);
  row.title = text + " · observed " + update.observedAt;
  return row;
}
function removedRow(r) {
  const row = el("div", undefined, "removed");
  row.append(link(sourceLabel(r.source, r.url), r.url));
  const who = r.removedBy === "user" ? "removed by you" : "removed by the agent";
  row.append(el("span", " · " + who + (r.removedAt ? " " + ago(r.removedAt) : "") + (r.removedBy === "user" ? " · the agent won't add it again" : ""), "meta inline"));
  if (r.undoable && r.watch) {
    const undo = el("button", "Undo", "link");
    undo.onclick = async () => { let error = ""; try { await call("/api/action", { action: "restore", target: r.watch }); } catch (e) { error = e.message; } await loadShowing(error); };
    row.append(undo);
  }
  return row;
}
// The latest removal is shown; the rest unfold with the chevron.
let showAllRemoved = false;
function removedSection(list) {
  const box = el("div", undefined, "removed-list");
  const head = el("h2", "Removed (" + list.length + ")", "group");
  if (list.length > 1) {
    const toggle = el("button", undefined, "ibtn chevron" + (showAllRemoved ? " open" : ""));
    toggle.title = showAllRemoved ? "Show only the latest" : "Show all " + list.length;
    toggle.setAttribute("aria-label", toggle.title); toggle.setAttribute("aria-expanded", String(showAllRemoved));
    toggle.append(svgIcon("chevron"));
    toggle.onclick = () => { showAllRemoved = !showAllRemoved; void load(); };
    head.append(toggle);
  }
  box.append(head);
  for (const r of showAllRemoved ? list : list.slice(0, 1)) box.append(removedRow(r));
  return box;
}
document.getElementById("refresh").append(refreshButton());
let lastPayload;
let lastRequest = 0;
/** A background refresh waits only while a control is being edited; open rows survive a re-render. */
function editing(w) {
  const active = document.activeElement;
  return Boolean(active && w.contains(active) && (active.matches("input, select, textarea") || active.isContentEditable));
}
async function load(background = false) {
  const w = document.getElementById("watches");
  if (background && editing(w)) return;
  const request = ++lastRequest;
  const context = currentContext();
  try {
    const data = await call("/api/state");
    if (request !== lastRequest || context !== currentContext()) return;
    if (background && editing(w)) return;
    document.getElementById("error").textContent = "";
    const payload = JSON.stringify(data);
    if (background && payload === lastPayload) {
      for (const age of w.querySelectorAll("time[datetime]")) age.textContent = "· " + ago(age.dateTime);
      return;
    }
    lastPayload = payload;
    w.replaceChildren();
    if (!data.watches.length) w.append(el("div", data.noSession ? "Open a chat to see its watches." : "No watches.", "meta"));
    if (data.latestUpdatesOmitted) w.append(el("div", "Some latest updates are omitted because this watch list is large.", "meta"));
    if (data.threadContextsOmitted) w.append(el("div", "Some thread previews are omitted because this watch list is large.", "meta"));
    const byWatch = new Map();
    for (const ev of data.pending.events) byWatch.set(ev.watch, [...(byWatch.get(ev.watch) ?? []), ev]);
    const groups = { blocked: [], watching: [], done: [] };
    const doneIds = [];
    const groupOf = (watch) => ["completed", "expired"].includes(watch.state)
      ? "done" : watch.health === "blocked" ? "blocked" : "watching";
    for (const watch of data.watches) {
      const events = byWatch.get(watch.label) ?? [];
      const active = events.filter((ev) => ev.urgency !== "passive");
      const gaps = watch.deliveryGaps ?? active.filter(deliveryGap).length;
      byWatch.delete(watch.label);
      const row = el("details", undefined, watch.state === "completed" ? "row done" : "row");
      row.open = expanded.has(watch.label) ? expanded.get(watch.label) : gaps > 0;
      row.ontoggle = () => expanded.set(watch.label, row.open);
      const head = el("summary");
      head.append(icon(watch.icon, watch.status, watch.source.type), link(watch.status?.title || sourceLabel(watch.source.key, watch.source.url, watch.source.type), watch.source.url));
      if (watch.status) head.append(el("span", " " + watch.status.label, "label tone-" + watch.status.tone));
      if (watch.commitCount !== undefined) head.append(el("span", " · " + watch.commitCount + (watch.commitCount === 1 ? " commit" : " commits"), "meta"));
      // Passive changes, such as passing checks, never wake the session; the status summarizes them.
      if (watch.pending) head.append(el("span", " " + watch.pending + " awaiting delivery", "badge"));
      if (gaps) head.append(el("span", gaps === 1 ? " Delivery gap" : " " + gaps + " delivery gaps", "badge attn"));
      // A plugin account that needs sign-in: nothing is read until the user signs in.
      if (watch.signIn) head.append(el("span", " Sign-in required", "badge attn"));
      // The session was archived; nothing is read until the user resumes the watch or refreshes.
      if (watch.state === "suspended") head.append(el("span", " Suspended: session archived", "badge attn"));
      else if (watch.state === "paused") head.append(el("span", " Paused", "badge"));
      // The provider refuses this one resource; the connection itself works.
      // A failed read keeps failing until the source or the link changes; its message says what to do.
      if (watch.problem) {
        const badge = el("span", watch.problem.kind === "failed" ? " Read failed" : " No access", "badge attn");
        badge.title = watch.problem.message;
        head.append(badge);
      }
      const actions = el("span", undefined, "actions");
      if (watch.nextCheck?.state === "checking") {
        const checking = el("span", undefined, "checking");
        checking.title = "Checking for updates";
        checking.setAttribute("role", "status"); checking.setAttribute("aria-label", checking.title);
        checking.append(svgIcon("refresh"));
        actions.append(checking);
      }
      if (watch.state === "active" && watch.health === "blocked" && watch.source.type.startsWith("github.")) actions.append(iconButton("wake", watch.id, "Retry with current credentials"));
      else if (watch.polling?.state === "sleeping") actions.append(iconButton("wake", watch.id, "Wake for faster checks"));
      if (watch.state === "active") actions.append(iconButton("pause", watch.id, "Pause watching"));
      if (watch.state === "paused") actions.append(iconButton("resume", watch.id, "Resume watching"));
      if (watch.state === "suspended") actions.append(iconButton("resume", watch.id, "Resume watching (session archived)"));
      actions.append(iconButton("remove", watch.id, "Remove this watch"));
      head.append(actions);
      if (watch.status?.detail) head.append(el("div", watch.status.detail, "meta summary"));
      if (watch.status?.summary) head.append(el("div", watch.status.summary, "meta summary"));
      if (watch.postMergeCI) {
        const ci = watch.postMergeCI;
        const line = el("div", "Post-merge CI: ", "meta summary");
        line.append(ci.url ? link(ci.label, ci.url) : el("span", ci.label));
        if (ci.sha && ci.branch) line.title = ci.branch + " · " + ci.sha;
        head.append(line);
      }
      if (watch.status?.progress) head.append(progressBar(watch.status.progress));
      if (watch.threadContext) {
        const context = el("div", undefined, "meta summary thread-context");
        const text = [watch.threadContext.actor ? "@" + watch.threadContext.actor : "", watch.threadContext.quote].filter(Boolean).join(" · ");
        context.append(el("span", "Thread: "), link(text, watch.source.url));
        context.title = text;
        head.append(context);
      }
      if (watch.problem?.kind === "failed") head.append(el("div", watch.problem.message, "meta summary problem"));
      head.append(latestUpdateRow(watch, data.latestUpdatesOmitted));
      row.append(head);
      if (watch.status?.title) row.append(el("div", watch.source.url, "meta"));
      row.append(el("div", watch.label + " · " + watch.state + " · " + watch.health + " · " + watch.changes.join(", "), "meta"));
      row.append(el("div", (watch.origin === "agent" ? "added by agent" + (watch.reason ? ": " + watch.reason : "") : "added by you") + " · coverage " + watch.coverage, "meta"));
      if (watch.signIn) row.append(el("div", "Sign in to " + watch.signIn.plugin + " as " + watch.signIn.account + ": " + watch.signIn.hint, "meta"));
      if (watch.delivery === "structured") {
        row.append(el("div", "Structured baseline: " + watch.structuredBaseline + (watch.deliveryGap ? " · " + watch.deliveryGap : ""), "meta"));
      }
      for (const ev of active) row.append(changeRow(ev));
      const total = watch.pending + gaps;
      if (active.length < total) row.append(el("div", "Showing " + active.length + " of " + total + " outstanding deliveries.", "meta"));
      else if (!active.length) row.append(el("div", "No outstanding deliveries.", "meta"));
      const history = (data.pending.history ?? []).filter((ev) => ev.watch === watch.label);
      if (history.length) row.append(statusHistory(history, watch.label));
      const group = groupOf(watch);
      groups[group].push(row);
      if (group === "done") doneIds.push(watch.id);
    }
    for (const [key, title] of [["blocked", "Monitoring blocked"], ["watching", "Watching"], ["done", "Done"]]) {
      if (!groups[key].length) continue;
      const heading = el("h2", title + " (" + groups[key].length + ")", "group group-" + key);
      if (key === "done") heading.append(removeDoneButton(doneIds));
      w.append(heading);
      w.append(...groups[key]);
    }
    // Changes of watches no longer listed, such as removed ones, stay visible.
    const orphans = [...byWatch.values()].flat().filter((ev) => ev.urgency !== "passive");
    if (orphans.length) {
      const row = el("details", undefined, "row");
      row.open = expanded.get("") ?? true;
      row.ontoggle = () => expanded.set("", row.open);
      row.append(el("summary", "Other pending changes (" + orphans.length + ")"));
      for (const ev of orphans) row.append(changeRow(ev));
      w.append(row);
    }
    if (data.removed.length) w.append(removedSection(data.removed));
  } catch (e) { if (request === lastRequest && context === currentContext()) document.getElementById("error").textContent = e.message; }
}
if (globalThis.watcherHost) globalThis.watcherHost.onSession(() => {
  lastPayload = undefined;
  expanded.clear(); historyExpanded.clear(); showAllRemoved = false;
  clearTimeout(undoTimer); document.getElementById("toast").hidden = true;
  document.getElementById("watches").replaceChildren(); document.getElementById("error").textContent = "";
  void load();
});
else void load();
// The daemon answers /api/changed once something a watch list shows changed, so the list updates
// as soon as a read is committed. Polling every 5 seconds remains the fallback when that fails.
let viewRevision = -1;
let following = false;
async function follow() {
  if (following) return;
  following = true;
  for (;;) {
    try {
      const reply = await call("/api/changed?after=" + viewRevision);
      const changed = reply.revision !== viewRevision;
      viewRevision = reply.revision;
      if (changed && !document.hidden) await load(true);
    } catch {
      following = false;
      return;
    }
  }
}
setInterval(() => { if (!document.hidden) void load(true); if (!following) void follow(); }, 5000);
void follow();
`;

/** Host wiring is the only difference between the two panel packages. */
export function watchPage(scripts: string): string {
  return PAGE.replace("</body>", scripts + "</body>");
}
