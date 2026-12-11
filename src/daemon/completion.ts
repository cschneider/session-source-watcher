// SPDX-License-Identifier: Apache-2.0
// Optional signal from Session Completion State: a session whose completion record gets an outcome
// is done, and it continues when that outcome is cleared. The watcher only reads the completion
// store; without it installed, nothing happens.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { App } from "./app.js";
import type { Logger } from "./log.js";
import type { BindingRow } from "./rows.js";
import type { Store } from "../store/store.js";

/** The completion database Session Completion State shares between harnesses, as it locates it. */
export function completionDatabase(env = process.env, platform = process.platform, home = homedir()): string {
  let directory = env["COMPLETION_STATE_DIR"];
  if (!directory) {
    if (platform === "darwin") directory = join(home, "Library", "Application Support", "session-completion-state");
    else if (platform === "win32") directory = join(env["LOCALAPPDATA"] || join(home, "AppData", "Local"), "session-completion-state");
    else directory = join(env["XDG_STATE_HOME"] || join(home, ".local", "state"), "session-completion-state");
  }
  return join(directory, "completion.sqlite");
}

/** Bindings read from the completion store per query. */
const BATCH = 500;

interface Outcome {
  /** An outcome key, '' without one, undefined when unreadable. */
  key: string | undefined;
  /** When the outcome was recorded, epoch ms, when the record says. */
  at?: number;
}

/** What a session's completion record says. */
function outcomeOf(body: string | undefined): Outcome {
  if (!body) return { key: "" };
  try {
    const outcome = (JSON.parse(body) as { outcome?: { kind?: unknown; at?: unknown } | null }).outcome;
    if (!outcome) return { key: "" };
    const at = typeof outcome.at === "number" ? outcome.at : Date.parse(String(outcome.at));
    return { key: `${String(outcome.kind)}@${String(outcome.at)}`, ...(Number.isFinite(at) ? { at } : {}) };
  } catch {
    return { key: undefined };
  }
}

export class CompletionSignal {
  private db: DatabaseSync | undefined;
  private warned = false;
  /** The completion store's data version and the bound sessions at the last complete pass. */
  private seen: string | undefined;
  private running = false;

  constructor(
    private readonly app: App,
    private readonly store: Store,
    private readonly path: string,
    private readonly log: Logger,
  ) {}

  /**
   * Applies outcome changes to the sessions bound to the watcher. The first read of a binding only
   * records the current outcome, so a session that already had one when it started watching, or
   * when this release first ran, stays as it is until its outcome changes.
   */
  async tick(): Promise<void> {
    if (this.running || !this.open()) return;
    this.running = true;
    try {
      await this.pass();
    } finally {
      this.running = false;
    }
  }

  private async pass(): Promise<void> {
    let seen: string;
    try {
      const version = (this.db!.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
      const bound = this.store.get<{ n: number; last: string | null }>("SELECT count(*) AS n, max(id) AS last FROM bindings WHERE status <> 'ended'");
      // A pass only matters when the store changed or a session was bound since the last one.
      seen = `${version}:${bound?.n ?? 0}:${bound?.last ?? ""}`;
    } catch (error) {
      this.fail(error);
      return;
    }
    if (seen === this.seen) return;
    let after = "";
    for (;;) {
      const batch = this.store.all<BindingRow>("SELECT * FROM bindings WHERE status <> 'ended' AND id > ? ORDER BY id LIMIT ?", after, BATCH);
      if (!batch.length) break;
      let records: Map<string, string>;
      let harnesses: Map<string, string>;
      try {
        if (!this.db) return;
        ({ records, harnesses } = this.read(batch.map((binding) => binding.native_session_id)));
      } catch (error) {
        this.fail(error);
        return;
      }
      for (const binding of batch) this.apply(binding, records, harnesses);
      after = batch.at(-1)!.id;
      // Let IPC, collection and delivery run between batches.
      await new Promise((resolve) => setImmediate(resolve));
    }
    this.seen = seen;
  }

  private read(sessions: string[]): { records: Map<string, string>; harnesses: Map<string, string> } {
    const marks = sessions.map(() => "?").join(", ");
    const records = new Map((this.db!.prepare(`SELECT session, body FROM records WHERE session IN (${marks})`).all(...sessions) as Array<{ session: string; body: string }>)
      .map((row) => [row.session, row.body]));
    const harnesses = new Map((this.db!.prepare(`SELECT session, harness FROM sessions WHERE session IN (${marks})`).all(...sessions) as Array<{ session: string; harness: string }>)
      .map((row) => [row.session, row.harness]));
    return { records, harnesses };
  }

  private apply(binding: BindingRow, records: Map<string, string>, harnesses: Map<string, string>): void {
    const harness = harnesses.get(binding.native_session_id);
    // A record another harness reported under the same identifier is not this session's.
    if (harness && harness !== binding.harness) return;
    const { key, at } = outcomeOf(records.get(binding.native_session_id));
    const previous = binding.completion_outcome ?? null;
    if (key === undefined || key === previous) return;
    this.store.run("UPDATE bindings SET completion_outcome = ? WHERE id = ?", key, binding.id);
    if (previous === null) return;
    if (key && !["archived", "done"].includes(binding.status)) {
      // An outcome recorded before the current turn started was meant for an earlier turn.
      if (at !== undefined && binding.turn_started_at && at < binding.turn_started_at) {
        this.log.info(`session ${binding.id} continues: its completion outcome predates the current turn`);
        return;
      }
      this.log.info(`session ${binding.id} is done: its completion record has an outcome`);
      this.app.lifecycle(binding.id, "done", "completion");
    } else if (!key && binding.status === "done") {
      this.log.info(`session ${binding.id} resumed: its completion record was reopened`);
      this.app.lifecycle(binding.id, "resumed", "completion");
    }
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
    this.seen = undefined;
  }

  private open(): boolean {
    if (this.db) return true;
    if (!existsSync(this.path)) return false;
    try {
      this.db = new DatabaseSync(this.path, { readOnly: true });
      this.db.exec("PRAGMA busy_timeout=1000");
      this.db.prepare("SELECT session, body FROM records LIMIT 0").all();
      this.db.prepare("SELECT session, harness FROM sessions LIMIT 0").all();
      this.warned = false;
      return true;
    } catch (error) {
      this.fail(error);
      return false;
    }
  }

  private fail(error: unknown): void {
    this.close();
    if (!this.warned) this.log.warn(`completion state not readable at ${this.path}: ${String(error)}`);
    this.warned = true;
  }
}
