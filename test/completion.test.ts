import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import type { WatchView } from "../src/protocol/methods.js";
import { completionDatabase } from "../src/daemon/completion.js";
import { FakeAdapter, startHarness, user, type Harness } from "./helpers.js";

/** A completion store with the tables Session Completion State shares with consumers. */
function completionStore(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE records (session TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE sessions (session TEXT PRIMARY KEY, harness TEXT NOT NULL, state TEXT NOT NULL, at TEXT NOT NULL);`);
  return {
    outcome(session: string, outcome: { kind: string; at: string } | null) {
      db.prepare("INSERT INTO records VALUES (?, ?) ON CONFLICT(session) DO UPDATE SET body = excluded.body")
        .run(session, JSON.stringify({ revision: 1, outcome }));
    },
    harness(session: string, harness: string) {
      db.prepare("INSERT INTO sessions VALUES (?, ?, 'idle', '')").run(session, harness);
    },
    close: () => db.close(),
  };
}

describe("completion outcome signal", () => {
  let h: Harness;
  let adapter: FakeAdapter;
  let store: ReturnType<typeof completionStore> | undefined;
  let started = false;
  let path: string;

  async function start(withStore = true) {
    h = await startHarness();
    path = join(h.dir, "completion.sqlite");
    if (withStore) store = completionStore(path);
    adapter = await FakeAdapter.connect(h.paths);
    started = true;
  }

  afterEach(async () => {
    store?.close();
    store = undefined;
    if (!started) return;
    started = false;
    adapter.close();
    await h.cleanup();
  });

  const status = () => h.daemon.store.get<{ status: string }>("SELECT status FROM bindings WHERE id = ?", adapter.bindingId)?.status;
  const watchState = async () => {
    const cli = await user(h.paths);
    try {
      return (await cli.request<{ watches: WatchView[] }>("watch.list", { session: adapter.bindingId })).watches[0]?.state;
    } finally {
      cli.close();
    }
  };
  async function watch() {
    const cli = await user(h.paths);
    try {
      await cli.request("watch.add", { session: adapter.bindingId, source: "test://pr" });
    } finally {
      cli.close();
    }
  }

  it("marks a session done when its record gets an outcome and resumes it when the outcome is cleared", async () => {
    await start();
    await watch();
    await h.daemon.completion!.tick();
    store!.outcome("session-1", { kind: "completed", at: "2026-01-01T00:00:00Z" });
    await h.daemon.completion!.tick();
    assert.equal(status(), "done");
    assert.equal(await watchState(), "active", "a done session keeps watching");
    await h.daemon.completion!.tick();
    assert.equal(status(), "done", "an unchanged outcome is applied once");
    store!.outcome("session-1", null);
    await h.daemon.completion!.tick();
    assert.equal(status(), "connected");
    assert.equal(await watchState(), "active");
  });

  it("keeps a done session done when its adapter reconnects, and continues it on a new turn", async () => {
    await start();
    await watch();
    await h.daemon.completion!.tick();
    store!.outcome("session-1", { kind: "abandoned", at: "2026-01-01T00:00:00Z" });
    await h.daemon.completion!.tick();
    await adapter.request("session.lifecycle", { state: "resumed" });
    assert.equal(status(), "done", "an adapter's archive reconciliation does not end done");
    await adapter.request("session.lifecycle", { state: "busy" });
    assert.equal(status(), "connected");
    await h.daemon.completion!.tick();
    assert.equal(status(), "connected", "the outcome it already applied does not end the new turn");
    store!.outcome("session-1", { kind: "completed", at: "2027-01-04T09:00:01Z" });
    await h.daemon.completion!.tick();
    assert.equal(status(), "done", "a new outcome of the current turn marks it done again");
  });

  it("does not end a new turn with an outcome recorded before it started", async () => {
    await start();
    await watch();
    await h.daemon.completion!.tick();
    // The previous turn records an outcome; the user sends a follow-up before the next poll.
    store!.outcome("session-1", { kind: "completed", at: "2027-01-04T08:59:59Z" });
    await adapter.request("session.lifecycle", { state: "busy" });
    await h.daemon.completion!.tick();
    assert.equal(status(), "connected");
    assert.equal(await watchState(), "active");
    await adapter.request("session.lifecycle", { state: "idle" });
    h.clock.advance(60_000);
    store!.outcome("session-1", { kind: "completed", at: "2027-01-04T09:00:30Z" });
    await h.daemon.completion!.tick();
    assert.equal(status(), "done", "an outcome recorded during the turn still ends it");
  });

  it("applies an outcome of a turn whose busy arrived late, by the turn's observed start", async () => {
    await start();
    await watch();
    await h.daemon.completion!.tick();
    const turnStart = h.clock.now();
    // The adapter was reconnecting: the turn ran and recorded its outcome before busy reached the daemon.
    h.clock.advance(60_000);
    store!.outcome("session-1", { kind: "completed", at: new Date(turnStart + 30_000).toISOString() });
    await adapter.request("session.lifecycle", { state: "busy", at: turnStart });
    await h.daemon.completion!.tick();
    assert.equal(status(), "done");
  });

  it("never dates a turn after the daemon's clock", async () => {
    await start();
    await adapter.request("session.lifecycle", { state: "busy", at: h.clock.now() + 3_600_000 });
    assert.equal(h.daemon.store.get<{ turn_started_at: number }>("SELECT turn_started_at FROM bindings WHERE id = ?", adapter.bindingId)?.turn_started_at,
      h.clock.now());
  });

  it("skips a pass when neither the store nor the bound sessions changed", async () => {
    await start();
    await watch();
    await h.daemon.completion!.tick();
    store!.outcome("session-1", { kind: "completed", at: "2027-01-04T09:00:01Z" });
    h.daemon.store.run("UPDATE bindings SET completion_outcome = 'stale' WHERE id = ?", adapter.bindingId);
    await h.daemon.completion!.tick();
    assert.equal(status(), "done");
    h.daemon.store.run("UPDATE bindings SET completion_outcome = 'stale' WHERE id = ?", adapter.bindingId);
    await h.daemon.completion!.tick();
    assert.equal(h.daemon.store.get<{ completion_outcome: string }>("SELECT completion_outcome FROM bindings WHERE id = ?", adapter.bindingId)?.completion_outcome,
      "stale", "an unchanged store is not read again");
  });

  it("leaves an outcome recorded before the first read alone", async () => {
    await start();
    store!.outcome("session-1", { kind: "completed", at: "2026-01-01T00:00:00Z" });
    await watch();
    await h.daemon.completion!.tick();
    assert.equal(status(), "connected");
  });

  it("ignores a record another harness reported under the same identifier", async () => {
    await start();
    store!.harness("session-1", "other");
    await h.daemon.completion!.tick();
    store!.outcome("session-1", { kind: "completed", at: "2026-01-01T00:00:00Z" });
    await h.daemon.completion!.tick();
    assert.equal(status(), "connected");
  });

  it("does nothing without a completion store, and starts once one appears", async () => {
    await start(false);
    await h.daemon.completion!.tick();
    store = completionStore(path);
    await h.daemon.completion!.tick();
    store!.outcome("session-1", { kind: "not-ours", at: "2026-01-01T00:00:00Z" });
    await h.daemon.completion!.tick();
    assert.equal(status(), "done");
  });

  it("locates the store where Session Completion State keeps it", () => {
    assert.equal(completionDatabase({ COMPLETION_STATE_DIR: "/x" }, "linux", "/h"), "/x/completion.sqlite");
    assert.equal(completionDatabase({}, "darwin", "/h"), "/h/Library/Application Support/session-completion-state/completion.sqlite");
    assert.equal(completionDatabase({}, "linux", "/h"), "/h/.local/state/session-completion-state/completion.sqlite");
  });
});
