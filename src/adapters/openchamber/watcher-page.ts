// SPDX-License-Identifier: Apache-2.0
// The Watcher page: the whole watcher at a glance, like OpenChamber's MCP list. Built as an IIFE into
// page/main.js; it talks only to this extension's service (`serviceRequest`), which reaches the daemon.
import { connectHost } from "@openchamber/sdk";
import { applyHostReady, mountBadge, mountButton, mountProgress, mountSwitch, type Tone as UiTone } from "@openchamber/sdk/ui";
import type { ConnectionView } from "../../protocol/methods.js";
import {
  attention, authBadge, budgetBar, syncLines, watchTotals, canAuthorize, connectionTitle, daemonTone, formatUptime, prunePreview, settingsRows, sourceRows, stepView,
  supervisorLine, typeRows, typeSummary, webUrl, type StepView, type Tone, type WatcherOverview,
} from "../watcher-view.js";

const host = connectHost();
host.onReady((ready) => applyHostReady(ready, document.documentElement));

const CSS = `
:root{color-scheme:light dark}
body{margin:0;font:var(--oc-font-size,14px)/1.45 var(--font-sans,system-ui,sans-serif);color:var(--surface-foreground,inherit);background:var(--surface-background,transparent)}
main{max-width:880px;margin:0 auto;padding:24px 20px 48px}
h1{font-size:1.25em;margin:0;display:flex;align-items:center;gap:8px}
h2{font-size:.8em;text-transform:uppercase;letter-spacing:.05em;color:var(--surface-muted-foreground,gray);margin:24px 0 8px;font-weight:600}
.muted{color:var(--surface-muted-foreground,gray)}.small{font-size:.85em}.mono{font-family:var(--font-mono,monospace)}
.dot{width:9px;height:9px;border-radius:50%;display:inline-block;flex:none}
.tone-success{background:var(--status-success,#2da44e)}.tone-warning{background:var(--status-warning,#bf8700)}.tone-error{background:var(--status-error,#cf222e)}.tone-info{background:var(--status-info,#0969da)}.tone-muted{background:var(--surface-muted-foreground,gray)}
.card{border:1px solid var(--interactive-border,#d0d7de);border-radius:var(--radius,8px);background:var(--surface-elevated,transparent)}
.head{padding:16px}.head .sub{margin-top:4px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px;margin-top:14px}
.stat{padding:8px 10px;border-radius:var(--radius,8px);background:var(--surface-muted,rgba(127,127,127,.08))}
.stat b{display:block;font-size:1.25em;font-variant-numeric:tabular-nums}.stat span{font-size:.8em;color:var(--surface-muted-foreground,gray)}
.stat.warn b{color:var(--warning-text,#9a6700)}.stat.bad b{color:var(--error-text,#cf222e)}
.actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:14px}
.list{border:1px solid var(--interactive-border,#d0d7de);border-radius:var(--radius,8px);overflow:hidden;background:var(--surface-elevated,transparent)}
.src+.src{border-top:1px solid var(--interactive-border,#d0d7de)}
.src-row{display:flex;align-items:center;gap:10px;padding:10px 12px;cursor:pointer}
.src-row:hover{background:var(--interactive-hover,rgba(127,127,127,.08))}
.chev{width:14px;transition:transform .15s;color:var(--surface-muted-foreground,gray);flex:none}.open .chev{transform:rotate(90deg)}
.src-main{flex:1;min-width:0}.src-title{font-weight:600;display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.src-body{padding:0 12px 12px 36px}
.conn{border-radius:var(--radius,8px);background:var(--surface-muted,rgba(127,127,127,.06));padding:10px 12px;margin-top:8px}
.conn-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.conn-top .grow{flex:1;min-width:120px}.wrap{overflow-wrap:anywhere}
.problem{margin-top:6px;color:var(--warning-text,#9a6700)}.problem.denied{color:var(--error-text,#cf222e)}
.types{margin-top:8px;display:grid;grid-template-columns:max-content 1fr;gap:2px 12px;font-size:.85em}
.budget{margin-top:8px;max-width:320px}
.signin{margin-top:8px;padding:10px;border-radius:var(--radius,8px);border:1px dashed var(--interactive-border,#d0d7de)}
.code{font-family:var(--font-mono,monospace);font-size:1.2em;letter-spacing:.1em;font-weight:600}
pre{margin:6px 0 0;padding:6px 8px;border-radius:6px;background:var(--surface-background,rgba(127,127,127,.1));overflow-x:auto;font-family:var(--font-mono,monospace)}
a{color:var(--primary-text,#0969da)}
.err{color:var(--error-text,#cf222e);margin:8px 0}
.panel{margin-top:12px;padding:12px;border-radius:var(--radius,8px);background:var(--surface-muted,rgba(127,127,127,.06))}
.kv{display:grid;grid-template-columns:max-content 1fr;gap:2px 16px;font-size:.85em}
.empty{padding:16px;text-align:center}
`;

type Overview = WatcherOverview;
interface SignInState { authorization: string; id: string; steps: StepView[]; ended: boolean; next: number }

let overview: Overview | undefined;
let error = "";
let notice = "";
let panel: "settings" | "prune" | "restart" | "sync" | null = null;
interface SyncState { running: boolean; result?: { list: string; outcomes: Parameters<typeof syncLines>[0]; reloaded: boolean }; error?: string }
let sync: SyncState = { running: false };
let prune: { total: number; groups: Array<{ reason: string; count: number }>; watches: string[] } | null = null;
const busy = new Set<string>();
const expanded = new Set<string>();
const signIns = new Map<string, SignInState>();

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const response = await host.serviceRequest({ method, path, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  let data: unknown;
  try {
    data = JSON.parse(response.body);
  } catch {
    throw new Error("The watcher service answered with something unreadable.");
  }
  if (response.status !== 200) throw new Error((data as { error?: string }).error ?? `Watcher service error ${response.status}`);
  return data as T;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};
const dot = (tone: Tone) => el("span", `dot tone-${tone}`);
const uiTone = (tone: Tone): UiTone => (tone === "muted" ? "neutral" : tone);
const badge = (parent: Element, label: string, tone: Tone) => mountBadge(parent, { label, tone: uiTone(tone) });
function button(parent: Element, label: string, onClick: () => void, variant: "default" | "secondary" | "outline" | "ghost" | "destructive" = "outline", key?: string) {
  return mountButton(parent, { label, variant, size: "sm", loading: key ? busy.has(key) : false, onClick });
}
function link(text: string, href: string): HTMLElement {
  const url = webUrl(href);
  if (!url) return el("span", "mono", text);
  const a = el("a", undefined, text);
  a.href = url;
  a.onclick = (event) => {
    event.preventDefault();
    void host.openUrl(url);
  };
  return a;
}

async function act(key: string, run: () => Promise<void>) {
  busy.add(key);
  render();
  try {
    error = "";
    await run();
  } catch (e) {
    error = (e as Error).message;
  } finally {
    busy.delete(key);
    render();
  }
}

async function load() {
  try {
    overview = await call<Overview>("GET", "/watcher");
    error = "";
  } catch (e) {
    error = (e as Error).message;
  }
  render();
}

function stat(parent: Element, label: string, value: number | string, cls = "") {
  const box = el("div", `stat ${cls}`);
  box.append(el("b", undefined, String(value)), el("span", undefined, label));
  parent.append(box);
}

function renderHeader(root: Element, data: Overview) {
  const card = el("section", "card head");
  const title = el("h1");
  title.append(dot(daemonTone(data)), el("span", undefined, "Session Source Watcher"));
  badge(title, data.info.release, "muted");
  for (const item of attention(data)) badge(title, item.label, item.tone);
  card.append(title);
  card.append(el("div", "sub muted small", `Up ${formatUptime(data.info.uptimeS)} · ${data.info.clients} IPC client${data.info.clients === 1 ? "" : "s"} connected (adapters, UIs, CLI) · pid ${data.info.pid}`));
  card.append(el("div", "sub muted small", supervisorLine(data.info)));
  const stats = el("div", "stats");
  stat(stats, watchTotals(data.totals).replace(/^\d+ /, ""), data.totals.watches);
  stat(stats, "agent sessions with watches", data.totals.sessions);
  stat(stats, "collectors", data.totals.collectors);
  stat(stats, "overdue", data.totals.overdue, data.totals.overdue ? "warn" : "");
  stat(stats, "pending deliveries", data.totals.pending);
  stat(stats, "sign-in problems", data.totals.problems, data.totals.problems ? "warn" : "");
  card.append(stats);
  const actions = el("div", "actions");
  button(actions, "Check all now", () => void act("refresh", async () => {
    const result = await call<{ sessions: number; refreshed: number; resumed?: number; suspended?: number }>("POST", "/watcher/refresh");
    notice = `Brought ${result.refreshed} collector${result.refreshed === 1 ? "" : "s"} forward in ${result.sessions} session${result.sessions === 1 ? "" : "s"}` +
      (result.resumed ? ` · resumed ${result.resumed} suspended watch${result.resumed === 1 ? "" : "es"}` : "") +
      (result.suspended ? ` · ${result.suspended} still suspended (session archived)` : "") + ".";
    setTimeout(() => void load(), 2000);
  }), "outline", "refresh");
  button(actions, "Update plugins", () => void act("sync", async () => {
    await call("POST", "/watcher/plugins/sync");
    panel = "sync";
    sync = { running: true };
    render();
    while (sync.running) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      sync = await call<SyncState>("GET", "/watcher/plugins/sync");
      render();
    }
    if (sync.result?.reloaded) await load();
  }), "outline", "sync");
  button(actions, "Prune finished…", () => void act("prune", async () => {
    const result = await call<{ candidates: Record<string, Array<{ watch: string }>> }>("POST", "/watcher/prune", { dryRun: true });
    prune = prunePreview(result.candidates);
    panel = "prune";
  }), "outline", "prune");
  button(actions, "Restart…", () => { panel = panel === "restart" ? null : "restart"; render(); });
  button(actions, "Settings", () => { panel = panel === "settings" ? null : "settings"; render(); }, panel === "settings" ? "secondary" : "ghost");
  card.append(actions);
  if (panel) card.append(renderPanel(data));
  root.append(card);
}

function renderPanel(data: Overview): HTMLElement {
  const box = el("div", "panel");
  if (panel === "settings") {
    box.append(el("div", "small muted", "Effective settings (settings.json after defaults). Change them with ssw settings."));
    const kv = el("div", "kv");
    for (const row of settingsRows(data.info.settings)) kv.append(el("span", "muted", row.key), el("span", "mono", row.value));
    box.append(kv);
  } else if (panel === "sync") {
    if (sync.running) box.append(el("div", "muted", "Checking the plugin list for new releases…"));
    else if (sync.error) box.append(el("div", "err", sync.error));
    else if (sync.result) {
      box.append(el("div", "small muted", `From ${sync.result.list}${sync.result.reloaded ? " · plugins reloaded" : ""}`));
      if (!sync.result.outcomes.length) box.append(el("div", "muted", "The plugin list is empty."));
      for (const line of syncLines(sync.result.outcomes)) {
        const row = el("div", "small");
        row.append(dot(line.tone), el("span", undefined, ` ${line.text}`));
        box.append(row);
      }
    }
    const actions = el("div", "actions");
    if (!sync.running) button(actions, "Close", () => { panel = null; render(); }, "ghost");
    box.append(actions);
  } else if (panel === "restart") {
    box.append(el("div", undefined, "Restart the watcher daemon? Reads and deliveries in progress get 10 seconds to finish; watches and pending updates are kept."));
    const actions = el("div", "actions");
    button(actions, "Restart", () => void act("restart", async () => {
      await call("POST", "/watcher/restart");
      panel = null;
      notice = "The daemon is restarting.";
      for (const ms of [3000, 6000, 12_000]) setTimeout(() => void load(), ms);
    }), "destructive", "restart");
    button(actions, "Cancel", () => { panel = null; render(); }, "ghost");
    box.append(actions);
  } else if (panel === "prune" && prune) {
    if (!prune.total) {
      box.append(el("div", undefined, "Nothing to prune: no finished watches or watches of ended sessions."));
      const actions = el("div", "actions");
      button(actions, "Close", () => { panel = null; render(); }, "ghost");
      box.append(actions);
    } else {
      box.append(el("div", undefined, `Remove ${prune.total} watch${prune.total === 1 ? "" : "es"}? Removals can be undone for a minute with ssw.`));
      const kv = el("div", "kv");
      for (const group of prune.groups) kv.append(el("span", "muted", group.reason), el("span", undefined, String(group.count)));
      box.append(kv);
      const actions = el("div", "actions");
      const watches = prune.watches;
      button(actions, `Remove ${prune.total}`, () => void act("prune-apply", async () => {
        const result = await call<{ removed: number }>("POST", "/watcher/prune", { dryRun: false, watches });
        notice = `Removed ${result.removed} watch${result.removed === 1 ? "" : "es"}.`;
        panel = null;
        prune = null;
        await load();
      }), "destructive", "prune-apply");
      button(actions, "Cancel", () => { panel = null; prune = null; render(); }, "ghost");
      box.append(actions);
    }
  }
  return box;
}

function renderSignIn(parent: Element, state: SignInState) {
  const box = el("div", "signin");
  const last = state.steps.at(-1);
  const shown = state.steps.filter((s) => s.kind === "code" || s.kind === "link" || s.kind === "command");
  for (const step of shown) {
    if (step.kind === "code") {
      const line = el("div");
      line.append(el("span", undefined, "Open "), link(step.url, step.url), el("span", undefined, " and enter "));
      box.append(line, el("div", "code", step.code));
    } else if (step.kind === "link") {
      const line = el("div");
      line.append(el("span", undefined, "Continue in the browser: "), link(step.url, step.url));
      box.append(line);
    } else if (step.kind === "command") {
      box.append(el("div", undefined, step.label), el("pre", undefined, step.command));
    }
  }
  if (!last) box.append(el("div", "muted", "Starting sign-in…"));
  else if (last.kind === "waiting") box.append(el("div", "muted small", last.message));
  else if (last.kind === "done") box.append(el("div", undefined, "Signed in."));
  else if (last.kind === "failed") box.append(el("div", "err", last.message));
  const actions = el("div", "actions");
  if (!state.ended) button(actions, "Cancel", () => void act(`cancel:${state.id}`, async () => { await call("POST", `/watcher/authorize/${state.authorization}/cancel`); }), "ghost");
  else button(actions, "Close", () => { signIns.delete(state.id); render(); }, "ghost");
  box.append(actions);
  parent.append(box);
}

async function followSignIn(state: SignInState) {
  while (!state.ended) {
    try {
      const result = await call<{ steps: Parameters<typeof stepView>[0][]; next: number; ended: boolean }>("GET", `/watcher/authorize/${state.authorization}?after=${state.next}`);
      state.steps.push(...result.steps.map(stepView));
      state.next = result.next;
      state.ended = result.ended;
    } catch (e) {
      state.steps.push({ kind: "failed", message: (e as Error).message });
      state.ended = true;
    }
    render();
  }
  if (state.steps.at(-1)?.kind === "done") {
    await load();
    setTimeout(() => { if (signIns.get(state.id) === state) { signIns.delete(state.id); render(); } }, 4000);
  }
}

function authorize(connection: ConnectionView) {
  void act(`auth:${connection.id}`, async () => {
    const started = await call<{ id: string; authorization: string }>("POST", "/watcher/authorize", { id: connection.id });
    const state: SignInState = { authorization: started.authorization, id: connection.id, steps: [], ended: false, next: 0 };
    signIns.set(connection.id, state);
    void followSignIn(state);
  });
}

function renderConnection(parent: Element, connection: ConnectionView) {
  const box = el("div", "conn");
  const top = el("div", "conn-top");
  const { title, detail, full } = connectionTitle(connection);
  const name = el("div", "grow");
  name.title = full;
  name.append(el("div", "wrap", title));
  if (detail) name.append(el("div", "muted small", detail));
  top.append(name);
  const auth = authBadge(connection.auth.state);
  badge(top, auth.label, auth.tone);
  top.append(el("span", "muted small", `${connection.watches} watch${connection.watches === 1 ? "" : "es"}`));
  const running = signIns.get(connection.id);
  if (canAuthorize(connection) && (!running || running.ended)) {
    button(top, "Authorize", () => authorize(connection), "default", `auth:${connection.id}`);
  }
  box.append(top);
  const signIn = signIns.get(connection.id);
  if (connection.problem && !signIn) {
    const problem = el("div", `problem small ${connection.problem.state}`);
    problem.textContent = connection.problem.message ?? (connection.problem.state === "denied" ? "Access denied" : "Needs sign-in");
    if (connection.problem.fix) problem.append(el("pre", undefined, connection.problem.fix));
    box.append(problem);
  } else if (connection.auth.message && connection.auth.state !== "ready" && !signIn) {
    box.append(el("div", "problem small", connection.auth.message));
  }
  if (signIn) renderSignIn(box, signIn);
  const budget = budgetBar(connection.budget);
  if (budget) {
    const wrap = el("div", "budget");
    mountProgress(wrap, { value: budget.percent, tone: uiTone(budget.tone), label: budget.label });
    box.append(wrap);
  }
  const rows = typeRows(connection);
  if (rows.length) {
    const types = el("div", "types");
    for (const row of rows) types.append(el("span", "mono", row.type), el("span", row.overdue || row.blocked ? "" : "muted", typeSummary(row)));
    box.append(types);
  }
  parent.append(box);
}

function renderSources(root: Element, data: Overview) {
  root.append(el("h2", undefined, "Sources"));
  const list = el("div", "list");
  const rows = sourceRows(data);
  if (!rows.length) list.append(el("div", "empty muted", "No sources."));
  for (const row of rows) {
    const id = row.source.id;
    const item = el("div", `src${expanded.has(id) ? " open" : ""}`);
    const head = el("div", "src-row");
    head.setAttribute("role", "button");
    head.tabIndex = 0;
    const chev = el("span", "chev", "▸");
    const main = el("div", "src-main");
    const titleLine = el("div", "src-title");
    titleLine.append(el("span", undefined, row.source.label));
    badge(titleLine, row.kind, "muted");
    if (row.source.version) titleLine.append(el("span", "muted small", `v${row.source.version}`));
    badge(titleLine, row.state.label, row.state.tone);
    main.append(titleLine);
    main.append(el("div", "muted small", `${row.connections.length} connection${row.connections.length === 1 ? "" : "s"} · ${row.summary}`));
    if (row.source.error) main.append(el("div", "err small", row.source.error));
    else if (!row.source.enabled && row.source.disabledReason) main.append(el("div", "muted small", row.source.disabledReason));
    const toggle = el("div");
    toggle.onclick = (event) => event.stopPropagation();
    mountSwitch(toggle, {
      label: "", checked: row.source.enabled, disabled: busy.has(`src:${id}`),
      onChange: (on) => void act(`src:${id}`, async () => {
        await call("POST", `/watcher/sources/${on ? "enable" : "disable"}`, { id });
        await load();
      }),
    });
    head.append(chev, main, toggle);
    const flip = () => {
      if (expanded.has(id)) expanded.delete(id); else expanded.add(id);
      render();
    };
    head.onclick = flip;
    head.onkeydown = (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); flip(); } };
    item.append(head);
    if (expanded.has(id)) {
      const body = el("div", "src-body");
      if (!row.connections.length) body.append(el("div", "muted small", row.source.signIn ? `No accounts yet. Sign in with ${row.source.signIn}` : "No accounts yet."));
      for (const connection of row.connections) renderConnection(body, connection);
      if (row.source.types.length) body.append(el("div", "muted small", `Types: ${row.source.types.join(", ")}`));
      item.append(body);
    }
    list.append(item);
  }
  root.append(list);
}

function render() {
  const root = document.getElementById("app")!;
  const scroll = window.scrollY;
  root.replaceChildren();
  const main = el("main");
  if (!overview) {
    main.append(el("div", error ? "err" : "muted", error || "Loading the watcher…"));
    if (error) {
      const actions = el("div", "actions");
      button(actions, "Retry", () => void load());
      main.append(actions);
    }
  } else {
    renderHeader(main, overview);
    if (error) main.append(el("div", "err", error));
    if (notice) main.append(el("div", "muted small", notice));
    renderSources(main, overview);
  }
  root.append(main);
  window.scrollTo(0, scroll);
}

/** Reloads on each `connection.changed` the service observed; a slow poll keeps the totals current. */
async function watchChanges() {
  let revision = -1;
  for (;;) {
    try {
      const result = await call<{ revision: number }>("GET", `/watcher/changed?after=${revision}`);
      if (revision !== -1 && result.revision !== revision) await load();
      revision = result.revision;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

const style = document.createElement("style");
style.textContent = CSS;
document.head.append(style);
void load();
void watchChanges();
setInterval(() => { if (!document.hidden && !busy.size) void load(); }, 15_000);
window.addEventListener("pagehide", () => host.dispose(), { once: true });
