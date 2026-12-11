// SPDX-License-Identifier: Apache-2.0
import type { Clock } from "../core/clock.js";
import { ulid } from "../core/ids.js";
import type { ConnectionProblem, ConnectionView, ConnectionChange } from "../protocol/methods.js";
import type { Store } from "../store/store.js";
import type { App } from "./app.js";
import type { Logger } from "./log.js";
import { connectionKey } from "./sources.js";

const STATE_KEY = "connection.alerts";
/** While a problem lasts, affected sessions are reminded at most this often. */
export const REMINDER_MS = 24 * 3_600_000;

type ProblemState = ConnectionProblem["state"];

interface Stored {
  state: ProblemState;
  message: string | null;
  fix: string | null;
  label: string;
  since: number;
  notifiedAt: number;
}

/** What a connection needs from its user, or undefined when nothing does. */
function problemOf(connection: ConnectionView): ProblemState | undefined {
  return connection.auth.state === "signin_required" || connection.auth.state === "denied" ? connection.auth.state : undefined;
}

/**
 * Turns connection auth states into one signal per transition: a problem starts (sign-in required
 * or access denied), is still there a day later, or is fixed. Each transition reaches every session
 * with affected watches as one message and every observing client as one `connection.changed`.
 * Deduplicated per connection, not per collector or read, and kept across restarts.
 */
export class ConnectionAlerts {
  private problems: Map<string, Stored>;
  /** Observers of connection changes, such as IPC clients. */
  readonly listeners = new Set<(change: ConnectionChange) => void>();

  constructor(
    private readonly app: App,
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly log: Logger,
    /** The command or step that fixes a connection's problem, if known. */
    private readonly fixOf: (connection: ConnectionView) => string | null,
    /** How people name a source, such as GitHub. */
    private readonly sourceLabel: (source: string) => string = (source) => source,
  ) {
    this.problems = this.load();
  }

  private load(): Map<string, Stored> {
    const row = this.store.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", STATE_KEY);
    try {
      return new Map(Object.entries(row ? JSON.parse(row.value) as Record<string, Stored> : {}));
    } catch {
      return new Map();
    }
  }

  private save(): void {
    this.store.run("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      STATE_KEY, JSON.stringify(Object.fromEntries(this.problems)));
  }

  /** The current problem of a connection, for `connections.list`. */
  problem(id: string): ConnectionProblem | undefined {
    const stored = this.problems.get(id);
    return stored ? { state: stored.state, message: stored.message, since: new Date(stored.since).toISOString(), fix: stored.fix } : undefined;
  }

  /** Every current problem, for `status`. */
  list(): Array<ConnectionProblem & { id: string; label: string }> {
    return [...this.problems.keys()].sort().map((id) => ({ id, label: this.problems.get(id)!.label, ...this.problem(id)! }));
  }

  /** Add each connection's current problem to its view. */
  decorate(connections: ConnectionView[]): ConnectionView[] {
    for (const connection of connections) {
      const problem = this.problem(connection.id);
      if (problem) connection.problem = problem;
    }
    return connections;
  }

  /**
   * Compare the current connections with the known problems. Returns the changes signalled.
   * A connection that disappears or whose source is disabled ends its problem silently.
   */
  update(connections: ConnectionView[]): ConnectionChange[] {
    const now = this.clock.now();
    const changes: ConnectionChange[] = [];
    const seen = new Set<string>();
    for (const connection of connections) {
      seen.add(connection.id);
      const state = problemOf(connection);
      const stored = this.problems.get(connection.id);
      if (state) {
        if (stored?.state === state) {
          if (now - stored.notifiedAt >= REMINDER_MS) {
            stored.notifiedAt = now;
            changes.push(this.signal(connection, "reminder", stored));
          }
          continue;
        }
        const next: Stored = {
          state, message: connection.auth.message, fix: this.fixOf(connection), label: connection.label,
          since: now, notifiedAt: now,
        };
        this.problems.set(connection.id, next);
        changes.push(this.signal(connection, "problem", next));
      } else if (stored && (connection.auth.state === "ready" || connection.auth.state === "none")) {
        this.problems.delete(connection.id);
        if (connection.auth.state === "ready") changes.push(this.signal(connection, "recovered", stored));
      }
    }
    for (const id of [...this.problems.keys()]) if (!seen.has(id)) this.problems.delete(id);
    this.save();
    return changes;
  }

  private signal(connection: ConnectionView, kind: ConnectionChange["kind"], stored: Stored): ConnectionChange {
    const affected = this.affected(connection);
    const change: ConnectionChange = {
      kind, id: connection.id, source: connection.source, label: connection.label, state: connection.auth.state,
      message: stored.message, fix: stored.fix, since: new Date(stored.since).toISOString(), watches: affected.length,
    };
    const verb = kind === "recovered" ? "recovered" : stored.state === "denied" ? "is denied access" : "needs sign-in";
    this.log[kind === "recovered" ? "info" : "warn"](`connection ${connection.id} ${verb}${kind === "reminder" ? " (reminder)" : ""}; ${affected.length} watches`);
    this.notifySessions(connection, kind, stored, affected);
    for (const listener of this.listeners) listener(change);
    return change;
  }

  /** Live watches read through a connection. */
  private affected(connection: ConnectionView): Array<{ id: string; binding_id: string; group_id: string; generation: number; delivery: string; state: string }> {
    if (!connection.types.length) return [];
    const marks = connection.types.map(() => "?").join(", ");
    const key = connection.id.slice(connection.source.length + 1).toLowerCase();
    return this.store.all<{ id: string; binding_id: string; group_id: string; generation: number; delivery: string; state: string; source_type: string; account: string; budget_key: string | null }>(
      `SELECT s.id, s.binding_id, s.group_id, s.generation, s.delivery, s.state, g.source_type, g.account, g.budget_key
       FROM subscriptions s JOIN collection_groups g ON g.id = s.group_id
       WHERE g.source_type IN (${marks}) AND lower(g.account) = lower(?) AND g.state <> 'completed' AND s.state IN ('active', 'paused', 'suspended')
       ORDER BY s.created_at, s.id`,
      ...connection.types, connection.account,
    ).filter((row) => connectionKey(connection.source, row.source_type, row.account, row.budget_key).toLowerCase() === key);
  }

  /** One message per session with affected watches, carried by one of its active chat watches. */
  private notifySessions(connection: ConnectionView, kind: ConnectionChange["kind"], stored: Stored,
    affected: ReturnType<ConnectionAlerts["affected"]>): void {
    const now = this.clock.now();
    const sessions = new Map<string, typeof affected>();
    for (const watch of affected) sessions.set(watch.binding_id, [...sessions.get(watch.binding_id) ?? [], watch]);
    const label = `${this.sourceLabel(connection.source)} ${connection.label}`;
    for (const [bindingId, watches] of sessions) {
      const carrier = watches.find((watch) => watch.state === "active" && watch.delivery === "chat");
      if (!carrier) continue;
      const count = `${watches.length} watch${watches.length === 1 ? "" : "es"}`;
      const summary = kind === "recovered"
        ? { what: `${label} signed in again`, detail: `${count} reading again` }
        : {
          what: `${label} ${stored.state === "denied" ? "access denied" : "needs sign-in"}`,
          detail: `${count} paused${kind === "reminder" ? " (still)" : ""}`,
          quote: stored.fix ? `Run: ${stored.fix}` : stored.message ?? "Sign in again",
        };
      // Still undelivered when the next transition comes (a sign-in fixed within minutes), only the latest is sent.
      const itemKey = `connection:${connection.id}:${bindingId}`;
      const revision = (this.store.get<{ n: number | null }>("SELECT max(revision) AS n FROM observations WHERE group_id = ? AND item_key = ?", carrier.group_id, itemKey)?.n ?? 0) + 1;
      const observation = ulid(now);
      this.store.run(
        `INSERT INTO observations (id, group_id, item_key, revision, kind, category, observed_at, summary_json, subscription_id)
         VALUES (?, ?, ?, ?, 'transition', 'connection', ?, ?, ?)`,
        observation, carrier.group_id, itemKey, revision, now, JSON.stringify({ ...summary, intermediate: 1 }), carrier.id,
      );
      this.store.run(
        `INSERT INTO events (id, subscription_id, generation, observation_id, urgency, state, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
        ulid(now), carrier.id, carrier.generation, observation, kind === "recovered" ? "low" : "batched", now,
      );
      this.app.emit("events", bindingId);
    }
  }
}
