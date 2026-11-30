// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { MIGRATIONS } from "../src/store/schema.js";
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
