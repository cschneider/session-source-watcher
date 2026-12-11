#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
//
// Sample source plugin for the session source watcher. Its "provider" is records.json in the
// plugin state directory, so it runs anywhere without network access or credentials. It shows
// every part of the protocol a real plugin needs: sign-in with a credential generation and a
// cross-process lock, cancellation, cache shortcuts, cursor-based delta reads, partial results
// under a call budget, typed evidence with a provider extension and interactive commands. It also
// implements the optional features: accounts.describe, a daemon-driven authorize with a simulated
// device code, hints, sources.changed notifications and own-change marking.
// No dependencies; Node.js 22 or later.

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, watchFile, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const NAME = "sample";
const VERSION = "1.0.0";
const TYPE = "sample-record";
const URL_PATTERN = /^sample:\/\/records\/([A-Za-z0-9-]+)$/;
/** Notes per simulated provider call; a page budget ends a scan with a partial result. */
const PAGE_SIZE = 2;
/** A delta read is replaced by a full reconcile when the last full read is older than this. */
const FULL_EVERY_MS = 60 * 60_000;
const LOCK_STALE_MS = 30_000;
/** The simulated user approves a device code this long after it is shown. */
const APPROVE_AFTER_MS = 200;

const ERR = { params: -32602, method: -32601, signIn: -32010, notFound: -32011, cancelled: -32800 };

const stateDir = process.env.SSW_PLUGIN_STATE_DIR;
if (!stateDir) {
  console.error("SSW_PLUGIN_STATE_DIR is not set; run this plugin through the watcher (ssw plugin run sample <command>).");
  process.exit(2);
}
const recordsFile = join(stateDir, "records.json");
const accountFile = join(stateDir, "account.json");
const lockFile = join(stateDir, "account.lock");

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

// ---- local data and credentials -----------------------------------------

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

/** Write atomically with owner-only permissions. */
function writeJson(path, value) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

function readAccount() {
  const account = readJson(accountFile, undefined);
  return account && typeof account.account === "string" ? account : undefined;
}

/**
 * Change the credential under a cross-process lock, after checking that its generation is still
 * the one read, so the daemon-run and the interactive instance never overwrite each other.
 */
async function changeAccount(update) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // The holder creates the file before writing its content, so an empty or unreadable lock is
      // held, not stale: age comes from the file itself.
      let age = 0;
      try { age = Date.now() - statSync(lockFile).mtimeMs; } catch { continue; }
      if (age > LOCK_STALE_MS) rmSync(lockFile, { force: true });
      else if (Date.now() > deadline) throw new Error("The credential is locked by another instance of the plugin.");
      else await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  try {
    const current = readAccount();
    const generation = current?.generation ?? 0;
    const next = update(current);
    if ((readAccount()?.generation ?? 0) !== generation) throw new Error("The credential changed concurrently; try again.");
    if (next) writeJson(accountFile, { ...next, generation: generation + 1 });
    else rmSync(accountFile, { force: true });
    return next;
  } finally {
    rmSync(lockFile, { force: true });
  }
}

function records() {
  return readJson(recordsFile, {});
}

// ---- interactive commands ------------------------------------------------

const EXAMPLE = {
  one: {
    state: "open", status: "Open", title: "First sample record", assignees: ["ada"], labels: ["example"],
    priority: "normal", priorityScore: 3, dueDate: null, updated: Date.now(),
    notes: [{ id: "n1", author: "ada", text: "Created from the sample plugin.", updated: Date.now() }],
  },
};

async function interactive(args) {
  const [command, ...rest] = args;
  switch (command) {
    case "connect": {
      const index = rest.indexOf("--account");
      const name = index >= 0 ? rest[index + 1] : "local-user";
      if (!name || !/^[\w.@-]{1,100}$/.test(name)) throw new Error("Usage: connect [--account <name>]");
      await changeAccount(() => ({ account: name, connectedAt: Date.now() }));
      console.log(`Signed in as ${name}.`);
      return;
    }
    case "disconnect":
      await changeAccount(() => undefined);
      console.log("Signed out.");
      return;
    case "seed":
      if (Object.keys(records()).length) console.log(`${recordsFile} already has records.`);
      else {
        writeJson(recordsFile, EXAMPLE);
        console.log(`Wrote ${recordsFile}; watch sample://records/one.`);
      }
      return;
    case "note":
    case "close": {
      const [id, ...text] = rest;
      const all = records();
      const record = all[id];
      if (!record) throw new Error(`No record ${id} in ${recordsFile}`);
      const now = Date.now();
      if (command === "close") Object.assign(record, { state: "closed", status: "Done", resolution: "completed", closedBy: readAccount()?.account ?? "local-user" });
      else record.notes.push({ id: `n${now}`, author: readAccount()?.account ?? "local-user", text: text.join(" ") || "A note.", updated: now });
      record.updated = now;
      writeJson(recordsFile, all);
      console.log(`Updated ${id}.`);
      return;
    }
    default:
      throw new Error("Commands: connect [--account <name>], disconnect, seed, note <id> <text>, close <id>");
  }
}

// ---- protocol ------------------------------------------------------------

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const notify = (method, params) => send({ method, params });
const log = (level, message) => notify("log", { level, message });

const complete = (value) => ({ coverage: "complete", value });
const unknown = (reason) => ({ coverage: "unknown", reason });

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new RpcError(ERR.cancelled, "Request cancelled"));
    }, { once: true });
  });
}

/**
 * Own changes: the signed-in account's notes are batched by the daemon. The provider's author
 * names are the account names here, so actor alone would do; actorIsSelf shows the general form.
 */
function noteItem(note, self) {
  return {
    key: `note:${note.id}`,
    category: "comments",
    version: String(note.updated),
    actor: note.author,
    ...(self && note.author === self ? { actorIsSelf: true } : {}),
    occurredAt: note.updated,
    projection: { author: note.author, text: note.text },
    summary: { what: "note", actor: note.author, quote: String(note.text).slice(0, 2000) },
  };
}

function fieldItems(record, self) {
  const version = String(record.updated);
  // Closing a record keeps its urgency even when the session closed it, like a merge.
  const closer = record.state === "closed" && record.closedBy ? { actor: record.closedBy, keepOwnUrgency: true, ...(record.closedBy === self ? { actorIsSelf: true } : {}) } : {};
  return [
    { key: "state", category: "state", version, projection: { state: record.state, status: record.status ?? null },
      transitionFields: ["state"], ...closer, summary: { what: "state", detail: record.status ?? record.state } },
    { key: "title", category: "fields", version, projection: { title: record.title }, summary: { what: "title", detail: record.title } },
    { key: "assignees", category: "fields", version, projection: { assignees: [...(record.assignees ?? [])].sort() },
      summary: { what: "assignees", detail: (record.assignees ?? []).join(", ") || "none" } },
    { key: "labels", category: "fields", version, projection: { labels: [...(record.labels ?? [])].sort() },
      summary: { what: "labels", detail: (record.labels ?? []).join(", ") || "none" } },
    // Field changes are low urgency; raising a record to blocker is urgent.
    { key: "priority", category: "fields", version, projection: { priority: record.priority ?? null },
      ...(itemUrgency && record.priority === "blocker" ? { urgency: "immediate" } : {}),
      summary: { what: "priority", detail: record.priority ?? "none" } },
  ];
}

/**
 * Read notes one page (one simulated provider call) at a time. A delta read returns notes updated
 * after the cursor; a full read returns all of them. Without enough calls the result is partial,
 * which never advances an existing cursor.
 */
async function readNotes(record, checkpoint, allowance, now, signal, full, self) {
  const cursor = checkpoint?.cursor !== undefined ? Number(checkpoint.cursor) : undefined;
  const delta = !full && cursor !== undefined && checkpoint.lastFullAt !== undefined && now - checkpoint.lastFullAt < FULL_EVERY_MS;
  const notes = [...record.notes].sort((a, b) => a.updated - b.updated || String(a.id).localeCompare(String(b.id)))
    .filter((note) => !delta || note.updated > cursor);
  const items = [];
  let calls = 0;
  for (let offset = 0; offset < notes.length || calls === 0; offset += PAGE_SIZE) {
    if (signal.aborted) throw new RpcError(ERR.cancelled, "Request cancelled");
    if (calls >= allowance.left) {
      return { calls, result: { outcome: "partial", items, ...(cursor === undefined && items.length ? { cursor: items.at(-1).version } : {}) } };
    }
    calls++;
    allowance.left--;
    items.push(...notes.slice(offset, offset + PAGE_SIZE).map((note) => noteItem(note, self)));
    if (offset + PAGE_SIZE >= notes.length) break;
  }
  const newest = Math.max(cursor ?? 0, ...record.notes.map((note) => note.updated));
  const next = String(newest || now);
  return { calls, result: delta ? { outcome: "delta", items, cursor: next } : { outcome: "full", items, cursor: next } };
}

function evidence(record, notes, cache, now) {
  const latestOf = (items, base) => items.reduce((latest, item) => !latest || item.occurredAt > latest.updated
    ? { id: item.key.slice("note:".length), author: item.actor ?? null, updated: item.occurredAt } : latest, base);
  let latestComment;
  if (notes?.outcome === "full") latestComment = complete(latestOf(notes.items, null));
  else if (notes?.outcome === "delta" && cache["evidence.latestNote"] !== undefined) {
    latestComment = complete(latestOf(notes.items, JSON.parse(cache["evidence.latestNote"])));
  } else latestComment = unknown(notes ? "notes-incomplete" : "notes-not-read");
  if (latestComment.coverage === "complete") cache["evidence.latestNote"] = JSON.stringify(latestComment.value);
  else delete cache["evidence.latestNote"];
  const closed = record.state === "closed";
  return {
    kind: "issue",
    kindVersion: 1,
    observedAt: now,
    state: complete(closed ? "closed" : "open"),
    resolution: complete(closed ? (["completed", "not_planned", "duplicate"].includes(record.resolution) ? record.resolution : "other") : null),
    statusName: complete(String(record.status ?? record.state)),
    title: complete(String(record.title ?? "")),
    assignees: complete([...(record.assignees ?? [])].sort()),
    labels: complete([...(record.labels ?? [])].sort()),
    priority: complete(record.priority ?? null),
    dueDate: complete(typeof record.dueDate === "number" ? record.dueDate : null),
    updated: complete(record.updated),
    latestComment,
    extension: { type: "sample.record", version: 1, priorityScore: complete(Number.isInteger(record.priorityScore) ? record.priorityScore : null) },
  };
}

async function read(params, signal) {
  const account = readAccount();
  if (!account || account.account !== params.account) throw new RpcError(ERR.signIn, "Sign-in required");
  const record = records()[params.locator?.id];
  if (!record) throw new RpcError(ERR.notFound, "Record not found");
  // A test aid: records can simulate a slow provider.
  if (record.slowMs) await sleep(Math.min(record.slowMs, 300_000), signal);
  const allowance = { left: params.callAllowance ?? 20 };
  const cache = { ...params.cache };
  const units = {};
  let calls = 0;
  if (params.dueUnits.includes("fields")) {
    calls++;
    allowance.left--;
    // The cache shortcut cannot answer a read that must produce a complete snapshot.
    const fresh = cache["fields.updated"] === String(record.updated) && params.checkpoints.fields?.coverage === "complete"
      && !params.final && !params.snapshotRequired;
    units.fields = fresh ? { outcome: "unchanged" } : { outcome: "full", items: fieldItems(record, account.account) };
    cache["fields.updated"] = String(record.updated);
  }
  if (params.dueUnits.includes("notes") && params.categories.includes("comments")) {
    // A required snapshot without a verified latest note reads all notes to verify it.
    const full = params.snapshotRequired && cache["evidence.latestNote"] === undefined;
    const notes = await readNotes(record, params.checkpoints.notes, allowance, params.now, signal, full, account.account);
    calls += notes.calls;
    units.notes = notes.result;
  }
  // With itemContext, the status counts every known note, also those this delta read did not return.
  const known = new Set((params.itemContext ?? []).filter((item) => item.unit === "notes").map((item) => item.key));
  for (const item of units.notes?.items ?? []) known.add(item.key);
  const result = {
    units,
    cache,
    calls,
    status: {
      state: record.state === "closed" ? "closed" : "open",
      label: String(record.status ?? record.state).slice(0, 40),
      ...(params.itemContext ? { summary: `${known.size} note${known.size === 1 ? "" : "s"}` } : {}),
      turn: record.state === "closed" ? "none" : "others",
      tone: record.state === "closed" ? "done" : "active",
      icon: [],
    },
  };
  if (params.structured && units.fields?.outcome !== "unchanged") result.evidence = evidence(record, units.notes, cache, params.now);
  if (record.state === "closed") result.terminal = "closed";
  return result;
}

const controllers = new Map();
const pending = new Set();
let signedIn = readAccount()?.account;

/** The local "provider" has one account; describe it whether or not it is signed in. */
function describeAccounts() {
  const account = readAccount();
  const name = account?.account ?? "local-user";
  return {
    accounts: [{
      account: name,
      label: `${name} (sample records)`,
      server: "sample://records",
      covers: ["records"],
      // A stored `state` simulates a provider that revoked access ("denied") or a credential that expired.
      state: account ? account.state ?? "ready" : "signin_required",
      ...(account ? account.state ? { message: `credential ${account.state}` } : {} : { message: "not signed in" }),
      signIn: { authorize: true, command: ["ssw", "plugin", "run", NAME, "connect"], help: "Signs in to the local sample provider" },
    }],
  };
}

/**
 * A simulated device-code sign-in: shows a code, waits for the (simulated) approval and stores the
 * credential. The code goes to the daemon only in authorize.progress, never to the log.
 */
async function authorize({ requestId, account }, signal) {
  if (!/^[\w.@-]{1,100}$/.test(account)) throw new RpcError(ERR.params, "Unknown account");
  if (account.startsWith("ssw-conformance-")) throw new RpcError(ERR.params, "Unknown account");
  const userCode = `${randomBytes(2).toString("hex").toUpperCase()}-${randomBytes(2).toString("hex").toUpperCase()}`;
  notify("authorize.progress", { requestId, step: { kind: "device_code", verificationUri: "sample://records/device", userCode, expiresAt: Date.now() + 600_000 } });
  try {
    await sleep(APPROVE_AFTER_MS, signal);
  } catch (error) {
    notify("authorize.progress", { requestId, step: { kind: "failed", message: "cancelled" } });
    throw error;
  }
  await changeAccount(() => ({ account, connectedAt: Date.now() }));
  signedIn = account;
  notify("authorize.progress", { requestId, step: { kind: "done" } });
  notify("account.state", { account, state: "ready" });
  return { account, state: "ready" };
}

/** Hints: records updated after the source's last complete read. One cheap "call" for all groups. */
function hints({ groups, now }) {
  const all = records();
  const due = groups.filter((group) => (all[group.locator?.id]?.updated ?? 0) > group.lastReadAt).map((group) => group.key);
  return { due, nextAt: now + 30_000 };
}

/** Push: when records.json changes, name the records whose update time moved. */
function watchRecords() {
  let known = Object.fromEntries(Object.entries(records()).map(([id, record]) => [id, record.updated]));
  watchFile(recordsFile, { interval: 1000, persistent: false }, () => {
    const now = Object.fromEntries(Object.entries(records()).map(([id, record]) => [id, record.updated]));
    const keys = Object.keys(now).filter((id) => now[id] !== known[id]).slice(0, 100).map((id) => `${TYPE}:${id}`);
    known = now;
    if (keys.length) notify("sources.changed", { type: TYPE, keys });
  });
}

/** Whether the daemon honors ObservedItem.urgency; older daemons reject the field. */
let itemUrgency = false;

const handlers = {
  initialize: ({ capabilities }) => (itemUrgency = capabilities?.itemUrgency === true, {
    name: NAME, version: VERSION, sources: [TYPE],
    capabilities: { accountsDescribe: true, authorize: true, hints: true, changeNotifications: true, itemContext: true },
  }),
  "accounts.describe": describeAccounts,
  authorize,
  hints,
  canonicalize: ({ url }) => {
    const id = URL_PATTERN.exec(url)?.[1];
    if (!id) throw new RpcError(ERR.params, "Unsupported URL");
    return { key: `${TYPE}:${id}`, locator: { id }, url: `sample://records/${id}` };
  },
  resolveAccount: () => {
    const account = readAccount();
    if (!account) throw new RpcError(ERR.signIn, "Sign-in required");
    return { account: account.account, budgetKey: `sample:${account.account}` };
  },
  read,
  shutdown: () => {
    setImmediate(async () => {
      await Promise.allSettled([...pending]);
      process.exit(0);
    });
    return {};
  },
};

function daemon() {
  log("info", `sample plugin ${VERSION} started`);
  watchRecords();
  createInterface({ input: process.stdin }).on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id === undefined) {
      if (message.method === "cancel") controllers.get(message.params?.requestId)?.abort();
      if (message.method === "accounts.reload") {
        const now = readAccount()?.account;
        if (signedIn && signedIn !== now) notify("account.state", { account: signedIn, state: "sign-in-required", message: "signed out" });
        if (now) notify("account.state", { account: now, state: "ready" });
        signedIn = now;
      }
      return;
    }
    const controller = new AbortController();
    controllers.set(message.id, controller);
    const work = (async () => {
      try {
        const handler = handlers[message.method];
        if (!handler) throw new RpcError(ERR.method, "Method not found");
        const result = await handler(message.params ?? {}, controller.signal);
        send({ id: message.id, result });
      } catch (error) {
        if (error instanceof RpcError && error.code === ERR.signIn && message.params?.account) {
          notify("account.state", { account: message.params.account, state: "sign-in-required", message: "not signed in" });
        }
        send({ id: message.id, error: { code: error.code ?? -32000, message: error.message, ...(error.data ? { data: error.data } : {}) } });
      } finally {
        controllers.delete(message.id);
      }
    })();
    pending.add(work);
    work.finally(() => pending.delete(work));
  }).on("close", async () => {
    // The daemon closed stdin: finish in-flight replies, then exit, so the plugin never outlives it.
    for (const controller of controllers.values()) controller.abort();
    await Promise.allSettled([...pending]);
    process.exit(0);
  });
}

if (process.env.SSW_PLUGIN_MODE === "interactive") {
  interactive(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
} else {
  daemon();
}
