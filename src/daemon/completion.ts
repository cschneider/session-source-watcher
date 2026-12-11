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

/** What a binding's completion record says: an outcome key, '' without one, undefined when unreadable. */
function outcomeKey(db: DatabaseSync, binding: BindingRow): string | undefined {
  const session = db.prepare("SELECT harness FROM sessions WHERE session = ?").get(binding.native_session_id) as { harness?: string } | undefined;
  // A record another harness reported under the same identifier is not this session's.
  if (session?.harness && session.harness !== binding.harness) return undefined;
  const row = db.prepare("SELECT body FROM records WHERE session = ?").get(binding.native_session_id) as { body?: string } | undefined;
  if (!row?.body) return "";
  try {
    const outcome = (JSON.parse(row.body) as { outcome?: { kind?: unknown; at?: unknown } | null }).outcome;
    return outcome ? `${String(outcome.kind)}@${String(outcome.at)}` : "";
  } catch {
    return undefined;
  }
}

export class CompletionSignal {
  private db: DatabaseSync | undefined;
  private warned = false;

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
  tick(): void {
    if (!this.open()) return;
    const bindings = this.store.all<BindingRow>("SELECT * FROM bindings WHERE status <> 'ended'");
    for (const binding of bindings) {
      let key: string | undefined;
      try {
        key = outcomeKey(this.db!, binding);
      } catch (error) {
        this.fail(error);
        return;
      }
      const previous = binding.completion_outcome ?? null;
      if (key === undefined || key === previous) continue;
      this.store.run("UPDATE bindings SET completion_outcome = ? WHERE id = ?", key, binding.id);
      if (previous === null) continue;
      if (key && !["archived", "done"].includes(binding.status)) {
        this.log.info(`session ${binding.id} is done: its completion record has an outcome`);
        this.app.lifecycle(binding.id, "done", "completion");
      } else if (!key && binding.status === "done") {
        this.log.info(`session ${binding.id} resumed: its completion record was reopened`);
        this.app.lifecycle(binding.id, "resumed", "completion");
      }
    }
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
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
