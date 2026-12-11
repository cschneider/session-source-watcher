// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { ADDITIVE, MIGRATIONS, MINIMUM_KEY, minimumSchema } from "../src/store/schema.js";
import { Store } from "../src/store/store.js";

it("preserves an existing chat packet and its events while allowing the separate structured lane", () => {
  const dir = mkdtempSync(join(tmpdir(), "ssw-migration-"));
  const path = join(dir, "state.db");
  try {
    const old = new DatabaseSync(path);
    try {
      for (const migration of MIGRATIONS.slice(0, 3)) old.exec(migration);
      old.exec(`
        PRAGMA user_version = 3;
        INSERT INTO bindings (id,harness,host_id,native_session_id,tier,status,last_seen_at,revision)
          VALUES ('b','copilot','h','s','message','disconnected',1,1);
        INSERT INTO collection_groups (id,source_type,source_key,source_url,locator_json,account,state,cadence_s,next_run_at,health)
          VALUES ('g','github.pull-request','key','url','{}','account','active',30,1,'fresh');
        INSERT INTO subscriptions (id,binding_id,group_id,changes_json,policy_json,origin,baseline,state,generation,revision,created_at)
          VALUES ('w','b','g','[]','{}','agent','current','active',1,1,1);
        INSERT INTO packets (id,binding_id,state,title,text,urgency,created_at)
          VALUES ('p','b','admitted','Title','Original text','immediate',1);
        INSERT INTO observations (id,group_id,item_key,revision,kind,category,observed_at,summary_json)
          VALUES ('o','g','item',1,'changed','state',1,'{}');
        INSERT INTO events (id,subscription_id,generation,observation_id,urgency,state,packet_id,created_at)
          VALUES ('e','w',1,'o','immediate','delivered','p',1);
      `);
    } finally {
      old.close();
    }
    const store = new Store(path);
    try {
      assert.equal(store.version, MIGRATIONS.length);
      const saved = store.get<{ delivery: string; text: string; event: string; watchDelivery: string }>(`
        SELECT p.delivery, p.text, e.id AS event, s.delivery AS watchDelivery FROM packets p
        JOIN events e ON p.id = e.packet_id JOIN subscriptions s ON s.id = e.subscription_id WHERE p.id = 'p'
      `);
      assert.deepEqual({ ...saved }, { delivery: "chat", text: "Original text", event: "e", watchDelivery: "chat" });
      store.run(`INSERT INTO packets (id,binding_id,state,title,text,urgency,created_at,delivery)
        VALUES ('p2','b','sending','','','immediate',2,'structured')`);
      assert.throws(() => store.run(`INSERT INTO packets (id,binding_id,state,title,text,urgency,created_at)
        VALUES ('p3','b','sending','','','immediate',3)`), /UNIQUE constraint/);
      assert.deepEqual(store.all("PRAGMA foreign_key_check"), []);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("upgrades a database of the previous release without changing its watches, items or packets", () => {
  const dir = mkdtempSync(join(tmpdir(), "ssw-migration-"));
  const path = join(dir, "state.db");
  try {
    const old = new DatabaseSync(path);
    try {
      // Schema 5 is the last schema released without source plugins and kind-based evidence.
      for (const migration of MIGRATIONS.slice(0, 5)) old.exec(migration);
      old.exec(`
        PRAGMA user_version = 5;
        INSERT INTO bindings (id,harness,host_id,native_session_id,tier,status,last_seen_at,revision)
          VALUES ('b','copilot','h','s','message','disconnected',1,1);
        INSERT INTO collection_groups (id,source_type,source_key,source_url,locator_json,account,state,cadence_s,next_run_at,health)
          VALUES ('g','github.pull_request','github.com/o/r#1','https://github.com/o/r/pull/1','{}','me','active',30,1,'fresh');
        INSERT INTO subscriptions (id,binding_id,group_id,changes_json,policy_json,origin,baseline,state,generation,revision,created_at,delivery,evidence_revision)
          VALUES ('chat','b','g','["state"]','{}','agent','current','active',1,1,1,'chat',0);
        INSERT INTO items (group_id,item_key,unit,revision,fingerprint,projection_json,summary_json,last_seen_at)
          VALUES ('g','pr','state',3,'f','{"state":"open"}','{}',1);
        INSERT INTO checkpoints (group_id,unit,coverage,next_due_at) VALUES ('g','state','complete',1);
      `);
      old.exec(`INSERT INTO bindings (id,harness,host_id,native_session_id,tier,status,last_seen_at,revision)
          VALUES ('b2','copilot','h','s2','message','disconnected',1,1);
        INSERT INTO subscriptions (id,binding_id,group_id,changes_json,policy_json,origin,baseline,state,generation,revision,created_at,delivery,evidence_revision)
          VALUES ('structured','b2','g','["state"]','{}','agent','current','active',1,1,1,'structured',2);`);
    } finally {
      old.close();
    }
    const store = new Store(path);
    try {
      assert.equal(store.version, MIGRATIONS.length);
      const rows = store.all<{ id: string; structured_version: number | null }>("SELECT id, structured_version FROM subscriptions ORDER BY id");
      assert.deepEqual(rows.map((row) => ({ ...row })), [{ id: "chat", structured_version: null }, { id: "structured", structured_version: 1 }]);
      const item = store.get<{ revision: number; version: string | null }>("SELECT revision, version FROM items");
      assert.deepEqual({ ...item }, { revision: 3, version: null });
      const group = store.get<{ budget_key: string | null }>("SELECT budget_key FROM collection_groups");
      assert.equal(group?.budget_key, null, "budget keys of existing sources fall back to type and account");
      assert.deepEqual(store.all("PRAGMA foreign_key_check"), []);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("starts the retention of a legacy finished watch at the upgrade, but keeps a removal's audited time", () => {
  const dir = mkdtempSync(join(tmpdir(), "ssw-migration-"));
  const path = join(dir, "state.db");
  const before = Date.now();
  try {
    const old = new DatabaseSync(path);
    try {
      const last = MIGRATIONS.findIndex((migration) => migration.includes("ADD COLUMN end_reason"));
      for (const migration of MIGRATIONS.slice(0, last)) old.exec(migration);
      old.exec(`
        PRAGMA user_version = ${last};
        INSERT INTO bindings (id,harness,host_id,native_session_id,tier,status,last_seen_at,revision)
          VALUES ('b','copilot','h','s','message','connected',1,1);
        INSERT INTO collection_groups (id,source_type,source_key,source_url,locator_json,account,state,cadence_s,next_run_at,health)
          VALUES ('g','github.pull_request','github.com/o/r#1','https://github.com/o/r/pull/1','{}','me','completed',30,1,'fresh');
        INSERT INTO subscriptions (id,binding_id,group_id,changes_json,policy_json,origin,baseline,state,generation,revision,created_at,delivery)
          VALUES ('done','b','g','[]','{}','user','current','completed',1,1,1000,'chat'),
                 ('gone','b','g','[]','{}','user','current','removed',1,1,1000,'chat');
        INSERT INTO audit (id,at,actor,action,subscription_id,detail_json) VALUES ('a1',2000,'user','watch.update','done','{}'),
          ('a2',3000,'user','watch.remove','gone','{}');
      `);
    } finally {
      old.close();
    }
    const store = new Store(path);
    try {
      const ended = new Map(store.all<{ id: string; ended_at: number }>("SELECT id, ended_at FROM subscriptions").map((row) => [row.id, row.ended_at]));
      assert.ok(ended.get("done")! >= Math.floor(before / 1000) * 1000, "a finished watch's end is unknown, so retention starts now");
      assert.equal(ended.get("gone"), 3000);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("reads collectors held by a legacy GitHub 403 sign-in failure again at once", () => {
  const dir = mkdtempSync(join(tmpdir(), "ssw-migration-"));
  const path = join(dir, "state.db");
  try {
    const old = new DatabaseSync(path);
    try {
      const last = MIGRATIONS.findIndex((migration) => migration.includes("auth: GitHub denied access (403)"));
      for (const migration of MIGRATIONS.slice(0, last)) old.exec(migration);
      old.exec(`
        PRAGMA user_version = ${last};
        INSERT INTO collection_groups (id,source_type,source_key,source_url,locator_json,account,state,cadence_s,next_run_at,health,failures,last_error)
          VALUES ('denied','github.pull_request','github.com/o/r#1','https://github.com/o/r/pull/1','{}','me','active',30,9999999999999,'blocked',3,'auth: GitHub denied access (403)'),
                 ('login','github.pull_request','github.com/o/r#2','https://github.com/o/r/pull/2','{}','me','active',30,9999999999999,'blocked',3,'auth: GitHub rejected the credentials (401)');
      `);
    } finally {
      old.close();
    }
    const store = new Store(path);
    try {
      const rows = new Map(store.all<{ id: string; health: string; next_run_at: number; last_error: string | null }>(
        "SELECT id, health, next_run_at, last_error FROM collection_groups").map((row) => [row.id, row]));
      assert.deepEqual({ ...rows.get("denied") }, { id: "denied", health: "stale", next_run_at: 0, last_error: null });
      assert.equal(rows.get("login")!.health, "blocked", "a rejected login keeps its sign-in backoff");
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("drops a sign-in alert raised by a legacy GitHub 403, but keeps a real one", () => {
  const dir = mkdtempSync(join(tmpdir(), "ssw-migration-"));
  const path = join(dir, "state.db");
  try {
    const old = new DatabaseSync(path);
    try {
      const last = MIGRATIONS.findIndex((migration) => migration.includes("connection.alerts"));
      for (const migration of MIGRATIONS.slice(0, last)) old.exec(migration);
      const alert = (message: string) => ({ state: "signin_required", message, fix: null, label: "x", since: 1, notifiedAt: 1 });
      old.prepare("INSERT INTO meta (key, value) VALUES ('connection.alerts', ?)").run(JSON.stringify({
        "github:github.com/denied": alert("GitHub denied access (403)"),
        "github:github.com/login": alert("GitHub rejected the credentials (401)"),
      }));
      old.exec(`PRAGMA user_version = ${last};`);
    } finally {
      old.close();
    }
    const store = new Store(path);
    try {
      const value = JSON.parse(store.get<{ value: string }>("SELECT value FROM meta WHERE key = 'connection.alerts'")!.value) as Record<string, unknown>;
      assert.deepEqual(Object.keys(value), ["github:github.com/login"]);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("records the minimum compatible schema and accepts a newer database whose migrations were additive", () => {
  const dir = mkdtempSync(join(tmpdir(), "ssw-migration-"));
  const path = join(dir, "state.db");
  try {
    const store = new Store(path);
    const recorded = store.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", MINIMUM_KEY)?.value;
    assert.equal(recorded, String(minimumSchema(MIGRATIONS.length)));
    store.close();

    // A future release adds a column and a table and keeps the recorded minimum.
    const future = new DatabaseSync(path);
    future.exec(`
      ALTER TABLE bindings ADD COLUMN future_note TEXT;
      CREATE TABLE future_things (id TEXT PRIMARY KEY);
      PRAGMA user_version = ${MIGRATIONS.length + 1};
    `);
    future.close();

    const reopened = new Store(path);
    try {
      assert.equal(reopened.version, MIGRATIONS.length + 1);
      reopened.run(`INSERT INTO bindings (id,harness,host_id,native_session_id,tier,status,last_seen_at,revision)
        VALUES ('b','copilot','h','s','message','connected',1,1)`);
      assert.equal(reopened.get<{ status: string }>("SELECT * FROM bindings WHERE id = 'b'")?.status, "connected");
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("refuses a newer database whose migration raised the minimum compatible schema", () => {
  const dir = mkdtempSync(join(tmpdir(), "ssw-migration-"));
  const path = join(dir, "state.db");
  try {
    new Store(path).close();
    const future = new DatabaseSync(path);
    future.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1};`);
    future.prepare("UPDATE meta SET value = ? WHERE key = ?").run(String(MIGRATIONS.length + 1), MINIMUM_KEY);
    future.close();
    assert.throws(() => new Store(path),
      new RegExp(`Database schema ${MIGRATIONS.length + 1} needs a watcher that supports schema ${MIGRATIONS.length + 1} or newer; this one supports ${MIGRATIONS.length}\\.`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("refuses a newer database without a recorded minimum", () => {
  const dir = mkdtempSync(join(tmpdir(), "ssw-migration-"));
  const path = join(dir, "state.db");
  try {
    new Store(path).close();
    const future = new DatabaseSync(path);
    future.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1};`);
    future.prepare("DELETE FROM meta WHERE key = ?").run(MINIMUM_KEY);
    future.close();
    assert.throws(() => new Store(path), /needs a watcher that supports schema/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("names its columns in every INSERT, so columns a newer release added are ignored", () => {
  const offending: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (path.endsWith(".ts") && /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+\w+\s+(?:VALUES|SELECT)/iu.test(readFileSync(path, "utf8"))) offending.push(path);
    }
  };
  walk(join(process.cwd(), "src"));
  assert.deepEqual(offending, []);
});

it("declares every additive migration as one that adds and does not drop, rename or tighten", () => {
  for (const version of ADDITIVE) {
    const sql = MIGRATIONS[version - 1]!;
    assert.doesNotMatch(sql, /\b(DROP|RENAME)\b|NOT NULL(?![^,;]*DEFAULT)/iu, `migration ${version}`);
  }
});
