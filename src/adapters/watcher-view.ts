// SPDX-License-Identifier: Apache-2.0
// View model of the Watcher page: pure functions from IPC results to what the page draws.
import type { AuthorizeProgressStep, ConnectionView, DaemonInfo, SourceView } from "../protocol/methods.js";

/** What the service sends for `GET /watcher`: the daemon, its totals, sources and connections. */
export interface WatcherOverview {
  info: DaemonInfo;
  /** `watches` are live (active, paused or suspended), `active` the active ones; `sessions` have live watches. */
  totals: { sessions: number; watches: number; active: number; collectors: number; overdue: number; pending: number; problems: number };
  sources: SourceView[];
  connections: ConnectionView[];
}

export type Tone = "success" | "warning" | "error" | "info" | "muted";

export interface Badge {
  label: string;
  tone: Tone;
}

export function formatUptime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m`;
  return `${s}s`;
}

export function authBadge(auth: ConnectionView["auth"]["state"]): Badge {
  switch (auth) {
    case "ready": return { label: "ready", tone: "success" };
    case "signin_required": return { label: "needs sign-in", tone: "warning" };
    case "denied": return { label: "denied", tone: "error" };
    case "none": return { label: "source disabled", tone: "muted" };
    default: return { label: "unknown", tone: "muted" };
  }
}

/** The status dot of the header: green while the daemon answers; problems are counted separately. */
export function daemonTone(overview: WatcherOverview | undefined): Tone {
  return overview ? "success" : "error";
}

/** Header badges for what needs attention: sign-in problems and overdue collectors. */
export function attention(overview: WatcherOverview): Badge[] {
  const badges: Badge[] = [];
  const { problems, overdue } = overview.totals;
  if (problems) badges.push({ label: `${problems} need${problems === 1 ? "s" : ""} sign-in`, tone: "warning" });
  if (overdue) badges.push({ label: `${overdue} overdue`, tone: "warning" });
  return badges;
}

/** "58 watches · 43 active". */
export function watchTotals(totals: WatcherOverview["totals"]): string {
  return `${totals.watches} watch${totals.watches === 1 ? "" : "es"} · ${totals.active} active`;
}

/** Plugin sync outcomes as display lines. */
export function syncLines(outcomes: Array<{ repo: string; result: string; name?: string; version?: string; previous?: string; error?: string }>): Array<{ text: string; tone: Tone }> {
  return outcomes.map((o) => {
    const name = o.name ?? o.repo;
    switch (o.result) {
      case "installed": return { text: `${name}: installed ${o.version ?? ""}`.trim(), tone: "success" };
      case "upgraded": return { text: `${name}: ${o.previous ?? "?"} → ${o.version ?? "?"}`, tone: "success" };
      case "current": return { text: `${name}: up to date${o.version ? ` (${o.version})` : ""}`, tone: "muted" };
      default: return { text: `${name}: ${o.error ?? "failed"}`, tone: "error" };
    }
  });
}

/** How the daemon is supervised, as one line; names the login service when one is installed. */
export function supervisorLine(info: DaemonInfo): string {
  const sup = info.supervisor;
  const kinds: Record<string, string> = {
    launchd: "Login service (launchd), restarted by macOS",
    systemd: "Login service (systemd user unit)",
    detached: "Started on demand",
    foreground: "Running in a terminal",
  };
  const parts = [kinds[sup.kind] ?? sup.kind];
  if (sup.kind === "detached" && sup.startedBy) parts[0] += ` by ${sup.startedBy}`;
  if (sup.service && sup.kind !== "launchd" && sup.kind !== "systemd") {
    parts.push(sup.service.installed ? `login service installed (${sup.service.manager})` : "no login service");
  }
  return parts.join(" · ");
}

/** Whether `daemon.stop` would be refused; the page offers only Restart then. */
export function canStop(info: DaemonInfo): boolean {
  return !info.supervisor.restartsAfterStop;
}

export interface TypeCounts {
  type: string;
  active: number;
  sleeping: number;
  idle: number;
  done: number;
  disabled: number;
  blocked: number;
  degraded: number;
  overdue: number;
}

/** Per-type counts of a connection, sorted by type; types without collectors are left out. */
export function typeRows(connection: ConnectionView): TypeCounts[] {
  return Object.entries(connection.counts.byType)
    .map(([type, c]) => ({ type, ...c }))
    .filter((row) => row.active + row.sleeping + row.idle + row.done + row.disabled > 0)
    .sort((a, b) => a.type.localeCompare(b.type));
}

/** Short text of a per-type row: the non-zero counts. */
export function typeSummary(row: TypeCounts): string {
  const keys = ["active", "sleeping", "idle", "done", "disabled", "overdue", "degraded", "blocked"] as const;
  return keys.filter((k) => row[k]).map((k) => `${row[k]} ${k}`).join(" · ") || "none";
}

/** Budget use in percent (0..100) and its label; null before any read or without a limit. */
export function budgetBar(budget: ConnectionView["budget"]): { percent: number; label: string; tone: Tone } | null {
  if (!budget) return null;
  if (!budget.limit) return { percent: 0, label: `${budget.used} calls this hour`, tone: "muted" };
  const used = budget.remaining !== null ? budget.limit - budget.remaining : budget.used;
  const percent = Math.min(100, Math.max(0, Math.round((100 * used) / budget.limit)));
  const tone: Tone = percent >= 90 ? "error" : percent >= 70 ? "warning" : "info";
  return { percent, label: `${used} / ${budget.limit} calls`, tone };
}

export interface SourceRow {
  source: SourceView;
  kind: string;
  state: Badge;
  connections: ConnectionView[];
  watches: number;
  overdue: number;
  problems: number;
  summary: string;
}

function sourceOf(connection: ConnectionView): string {
  return connection.source;
}

/** Matches a connection to its source: `github` to the built-in, else the plugin name with or without `plugin:`. */
export function belongsTo(source: SourceView, connection: ConnectionView): boolean {
  const name = sourceOf(connection);
  return name === source.id || `plugin:${name}` === source.id || name === source.id.replace(/^plugin:/, "");
}

export function sourceRows(overview: Pick<WatcherOverview, "sources" | "connections">): SourceRow[] {
  return overview.sources.map((source) => {
    const connections = overview.connections.filter((c) => belongsTo(source, c));
    const watches = connections.reduce((n, c) => n + c.watches, 0);
    const overdue = connections.reduce((n, c) => n + Object.values(c.counts.byType).reduce((m, t) => m + t.overdue, 0), 0);
    const problems = connections.filter((c) => c.problem).length;
    const state: Badge = !source.enabled ? { label: "disabled", tone: "muted" }
      : source.error ? { label: source.state, tone: "error" }
      : source.state === "running" || source.state === "ready" ? { label: "running", tone: "success" }
      // An installed plugin starts on demand; stopped while enabled is not a fault.
      : source.state === "stopped" ? { label: "stopped", tone: "muted" }
      : { label: source.state, tone: "warning" };
    const parts = [`${watches} watch${watches === 1 ? "" : "es"}`];
    if (overdue) parts.push(`${overdue} overdue`);
    if (problems) parts.push(`${problems} need${problems === 1 ? "s" : ""} sign-in`);
    return { source, kind: source.kind === "builtin" ? "built-in" : "plugin", state, connections, watches, overdue, problems, summary: parts.join(" · ") };
  });
}

/** Display name of a connection: its label, with server and account when they add something. */
export function connectionTitle(connection: ConnectionView): { title: string; detail: string; full: string } {
  const title = readableLabel(connection.label);
  const account = readableLabel(connection.account);
  const detail = [connection.server, account !== title ? account : null].filter(Boolean).join(" · ");
  return { title, detail, full: connection.id };
}

/** A label without opaque hashes (32+ hex characters), which some plugins use as account keys. */
export function readableLabel(label: string): string {
  const parts = label.split(":");
  const kept = parts.filter((part) => !/^[0-9a-f]{32,}$/i.test(part));
  if (kept.length === parts.length) return label;
  if (!kept.length) return `${label.slice(0, 12)}…`;
  return kept.join(":");
}

/** Whether the page offers Authorize: the source can sign this account in from a UI and it is not ready. */
export function canAuthorize(connection: ConnectionView): boolean {
  if (connection.auth.state === "ready" || connection.auth.state === "none") return false;
  return connection.signIn?.authorize !== false;
}

/** What the page shows for a sign-in step. */
export type StepView =
  | { kind: "code"; url: string; code: string; expiresAt: number }
  | { kind: "link"; url: string }
  | { kind: "command"; command: string; label: string }
  | { kind: "waiting"; message: string }
  | { kind: "done" }
  | { kind: "failed"; message: string };

const SHELL_SAFE = /^[\w@%+=:,./-]+$/;

export function quoteArg(arg: string): string {
  return SHELL_SAFE.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

/** Only web links become clickable; anything else is shown as text. */
export function webUrl(url: string): string | null {
  try {
    return ["https:", "http:"].includes(new URL(url).protocol) ? url : null;
  } catch {
    return null;
  }
}

export function stepView(step: AuthorizeProgressStep): StepView {
  switch (step.kind) {
    case "device_code": return { kind: "code", url: step.verificationUri, code: step.userCode, expiresAt: step.expiresAt };
    case "browser": return { kind: "link", url: step.url };
    case "command": return { kind: "command", command: step.argv.map(quoteArg).join(" "), label: step.label ?? "Run this in a terminal" };
    case "waiting": return { kind: "waiting", message: step.message };
    case "done": return { kind: "done" };
    case "failed": return { kind: "failed", message: step.message };
  }
}

/** Effective settings as sorted label/value pairs for the read-only Settings view; objects become one row per key. */
export function settingsRows(settings: Record<string, unknown>): Array<{ key: string; value: string }> {
  const rows: Array<{ key: string; value: string }> = [];
  for (const key of Object.keys(settings).sort()) {
    const value = settings[key];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const inner of Object.keys(value).sort()) rows.push({ key: `${key}.${inner}`, value: show((value as Record<string, unknown>)[inner]) });
    } else rows.push({ key, value: show(value) });
  }
  return rows;
}

function show(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Prune preview: candidates by reason as counts, and the watch labels an applied prune is limited to. */
export function prunePreview(candidates: Record<string, Array<{ watch: string }>>): { total: number; groups: Array<{ reason: string; count: number }>; watches: string[] } {
  const groups = Object.entries(candidates).filter(([, list]) => list.length).map(([reason, list]) => ({ reason, count: list.length }));
  const watches = Object.values(candidates).flat().map((c) => c.watch);
  return { total: watches.length, groups, watches };
}
