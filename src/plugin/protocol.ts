// SPDX-License-Identifier: Apache-2.0
/**
 * The source-plugin protocol, version 1: the single definition behind runtime validation in both
 * directions, the generated JSON Schemas and the OpenRPC document under `schemas/plugin/v1/`.
 * Prose in docs/plugin-api.md explains semantics; field rules live here.
 */
import { z } from "zod/v4";
import { KINDS } from "../core/evidenceKinds.js";

export const PLUGIN_PROTOCOL = 1;
export const SUPPORTED_PLUGIN_PROTOCOLS: readonly number[] = [1];

/** Error codes of the plugin protocol, in addition to JSON-RPC's own. */
export const PLUGIN_ERR = {
  params: -32602,
  method: -32601,
  signIn: -32010,
  notFound: -32011,
  rateLimited: -32012,
  cancelled: -32800,
} as const;

const text = (max: number) => z.string().max(max);
const id = (max = 200) => z.string().min(1).max(max);
const epochMs = z.number().int().nonnegative();
export const name = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).describe("Lowercase plugin name");
export const sourceType = z.string().regex(/^[a-z][a-z0-9-]{0,63}(\.[a-z][a-z0-9_-]{0,63})?$/)
  .describe("Lowercase source type; a dotted type <source>.<name> must start with the plugin's own name");
export const category = z.string().regex(/^[a-z][a-z0-9_-]{0,49}$/);
export const unitName = z.string().regex(/^[a-z][a-z0-9_.-]{0,49}$/);
const urgency = z.enum(["immediate", "batched", "low", "passive"]);
const semver = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/).max(50);
const host = z.string().regex(/^[a-z][a-z0-9+.-]*:\/\/[^/?#\s@]+$/).max(200).describe("Scheme and host, such as https://tracker.example");
const relativePath = z.string().regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0\\]+$/).max(200);

const registry = z.registry<{ id: string; description?: string }>();
function def<T extends z.ZodType>(defId: string, schema: T, description?: string): T {
  registry.add(schema, { id: defId, ...(description ? { description } : {}) });
  return schema;
}

// ---- manifest ------------------------------------------------------------

export const readUnit = def("ReadUnit", z.object({
  name: unitName,
  category,
  model: z.enum(["snapshot", "delta", "query"]),
}).strict(), "A separately scheduled part of a source");

const manifestSource = def("ManifestSource", z.object({
  type: sourceType,
  hosts: z.array(host).min(1).max(10),
  urlPatterns: z.array(z.string().min(2).max(500)).min(1).max(10)
    .describe("Regular expressions, each anchored with ^ to a scheme and host listed in hosts"),
  units: z.array(readUnit).min(1).max(20),
  categories: z.array(category).min(1).max(20),
  defaults: z.object({
    cadenceS: z.number().int().min(10).max(86_400),
    minCadenceS: z.number().int().min(10).max(86_400),
    until: z.array(z.string().min(1).max(50)).max(10),
  }).strict(),
  activePolling: z.boolean().optional(),
  batchOwnChanges: z.boolean().optional(),
  readDeadlineS: z.number().int().min(10).max(120).optional(),
  maxExpiryS: z.number().int().min(60).max(30 * 86_400).optional()
    .describe("Longest expiry of an agent-created watch of this type, in seconds; the daemon's maximum still applies"),
  projectionVersion: z.number().int().positive(),
  urgency: z.record(category, urgency),
  removedUrgency: z.record(category, urgency).optional()
    .describe("Urgency of an item's removal per category, instead of urgency; such as passive for deleted comments"),
  evidence: z.object({
    kind: z.enum(Object.keys(KINDS) as [string, ...string[]]),
    kindVersion: z.number().int().positive(),
    extension: z.object({
      type: z.string().regex(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9_-]*)+$/).max(100),
      version: z.number().int().positive(),
      schema: relativePath.describe("JSON Schema file in the plugin directory"),
    }).strict().optional(),
  }).strict().optional(),
}).strict(), "One source type a plugin provides");

export const manifest = z.object({
  protocol: z.number().int().positive(),
  name,
  version: semver,
  command: z.array(z.string().min(1).max(500)).min(1).max(20)
    .describe("Program and arguments relative to the plugin directory; node means the daemon's Node.js. No shell."),
  concurrency: z.number().int().min(1).max(8),
  budget: z.object({
    callsPerHour: z.number().int().min(1).max(1_000_000),
    callsPerRead: z.number().int().min(1).max(10_000).optional(),
  }).strict().optional(),
  signIn: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).optional()
    .describe("Interactive command that signs in, run as ssw plugin run <name> <signIn>"),
  sources: z.array(manifestSource).min(1).max(10),
}).strict();
registry.add(manifest, { id: "manifest" });

export type Manifest = z.infer<typeof manifest>;
export type ManifestSource = z.infer<typeof manifestSource>;

// ---- shared definitions --------------------------------------------------

const json = z.unknown();
const summary = z.record(z.string().max(50), z.union([text(2000), z.number()]));

export const observedItem = def("ObservedItem", z.object({
  key: id(500).describe("Stable provider ID within the source, never a list position"),
  category,
  version: id().optional().describe("Provider version: update time, revision or SHA"),
  projection: z.record(z.string(), json).describe("Normalized state compared across reads, without volatile fields"),
  transitionFields: z.array(z.string().max(100)).max(20).optional(),
  actor: id().optional().describe("Who caused the change, from provider-attributed data only"),
  actorIsSelf: z.boolean().optional()
    .describe("The account the source is read with made this change; batched like the watching account's own changes even when actor differs from the account name"),
  keepOwnUrgency: z.boolean().optional()
    .describe("An own change that keeps its urgency instead of being batched, such as the session's own commit or merge"),
  occurredAt: epochMs.optional(),
  urgency: urgency.optional()
    .describe("Urgency of this change, overriding the manifest's urgency for its category; capability itemUrgency. A watch's own urgency policy still wins"),
  summary,
}).strict(), "An item read from a source");

const items = z.array(observedItem).max(5000);
const cursor = z.string().min(1).max(500);
export const unitResult = def("UnitResult", z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("unchanged") }).strict(),
  z.object({ outcome: z.literal("full"), items, scope: z.string().max(200).optional(), cursor: cursor.optional() }).strict(),
  z.object({ outcome: z.literal("delta"), items, cursor }).strict(),
  z.object({
    outcome: z.literal("partial"),
    items,
    cursor: cursor.optional(),
    scan: z.object({ generation: id(100), complete: z.boolean().optional() }).strict().optional()
      .describe("Scan chunk of a snapshot unit; the complete chunk ends the pass"),
  }).strict(),
  z.object({ outcome: z.literal("failed"), error: z.string().min(1).max(500) }).strict(),
]), "The outcome of one read unit");

const iconPart = def("IconPart", z.object({
  shape: z.enum(["path", "circle", "rect", "line"]),
  attrs: z.record(z.string().max(20), z.union([z.number(), text(500)])),
}).strict(), "One shape of a 16x16 icon");

export const sourceStatus = def("SourceStatus", z.object({
  state: id(40),
  label: text(40),
  summary: text(120).optional(),
  title: text(100).optional(),
  detail: text(200).optional(),
  progress: z.object({
    done: z.number().int().min(0).max(1_000_000),
    total: z.number().int().min(1).max(1_000_000),
    segments: z.array(z.object({
      label: text(20),
      count: z.number().int().min(0).max(1_000_000),
      tone: z.enum(["active", "draft", "done", "closed", "attention"]),
    }).strict()).max(6).optional(),
  }).strict().optional(),
  turn: z.enum(["session", "others", "none"]),
  urgency: urgency.optional(),
  tone: z.enum(["active", "draft", "done", "closed", "attention"]),
  icon: z.array(iconPart).max(12),
}).strict(), "Display status of a source");

const evidenceSchemas = Object.entries(KINDS).flatMap(([kind, versions]) =>
  Object.entries(versions).map(([version, entry]) => {
    registry.add(entry.schema, { id: `evidence/${kind}/v${version}` });
    return entry.schema as z.ZodType;
  }));
const evidence = z.union(evidenceSchemas as [z.ZodType, z.ZodType, ...z.ZodType[]]);

const checkpoint = def("Checkpoint", z.object({
  coverage: z.enum(["complete", "partial", "failed"]),
  cursor: cursor.optional(),
  lastFullAt: epochMs.optional(),
}).strict(), "The previous read of a unit");

const knownItem = def("KnownItem", z.object({
  key: id(500),
  unit: unitName,
  version: id().optional(),
  fingerprint: z.string().max(100),
}).strict(), "An item the daemon already knows; projections are not sent");

/** Bounds of `read.params.itemContext`: per item and in total, as serialized JSON. */
export const ITEM_CONTEXT_LIMITS = { itemBytes: 16 * 1024, totalBytes: 512 * 1024 };

/** Keeps item context entries within ITEM_CONTEXT_LIMITS; incomplete when any entry was left out. */
export function boundItemContext<T>(entries: Iterable<T>): { itemContext: T[]; itemContextComplete: boolean } {
  const itemContext: T[] = [];
  let total = 0;
  let itemContextComplete = true;
  for (const entry of entries) {
    const bytes = Buffer.byteLength(JSON.stringify(entry));
    if (bytes > ITEM_CONTEXT_LIMITS.itemBytes || total + bytes > ITEM_CONTEXT_LIMITS.totalBytes) {
      itemContextComplete = false;
      continue;
    }
    total += bytes;
    itemContext.push(entry);
  }
  return { itemContext, itemContextComplete };
}

const itemContext = def("ItemContext", z.object({
  key: id(500),
  unit: unitName,
  projection: z.record(z.string(), z.unknown()),
  summary: z.record(z.string().max(50), z.union([text(2000), z.number()])),
}).strict(), "The stored projection and summary of a known item, for plugins that derive status from all items");

export const readResult = def("ReadResult", z.object({
  units: z.record(unitName, unitResult),
  cache: z.record(z.string().max(200), text(4000)),
  nextDueS: z.record(unitName, z.number().int().min(0).max(86_400)).optional(),
  status: sourceStatus.optional(),
  evidence: evidence.optional(),
  terminal: z.string().min(1).max(50).optional(),
  postMergeCIPending: z.boolean().optional().describe("Built-in GitHub PR source: hold merge completion for subscriptions following CI"),
  terminalEvent: z.object({ category, summary }).strict().optional(),
  finishedReport: z.object({ category, summary, urgency: urgency.optional() }).strict().optional()
    .describe("With terminal: how to report the finish to a watch added after the source had finished, such as a failed run with its failing jobs"),
  calls: z.number().int().nonnegative().max(10_000).optional(),
  rateLimit: z.object({ remaining: z.number().int().nonnegative(), limit: z.number().int().positive(), resetAt: epochMs }).strict().optional(),
  error: z.object({
    kind: z.enum(["auth", "denied", "not-found", "rate-limit", "network", "server"]),
    message: text(500),
    retryAfterS: z.number().int().positive().max(86_400).optional(),
  }).strict().optional(),
}).strict(), "The result of a read");

export type PluginReadResult = z.infer<typeof readResult>;

// The adapter validates optional evidence independently of the read's observations.
export const runtimeReadResult = readResult.extend({ evidence: z.unknown().optional() });
export type PluginUnitResult = z.infer<typeof unitResult>;

// ---- capabilities and accounts --------------------------------------------

/** Methods a plugin may declare as answered without provider calls. */
export const LOCAL_METHODS = ["recognize", "canonicalize", "resolveAccount", "accounts.describe"] as const;

export const pluginCapabilities = def("PluginCapabilities", z.object({
  accountsDescribe: z.boolean().optional().describe("Answers accounts.describe"),
  authorize: z.boolean().optional().describe("Answers authorize: an interactive sign-in the daemon drives"),
  hints: z.boolean().optional().describe("Answers hints: a cheap check which watched sources changed"),
  changeNotifications: z.boolean().optional().describe("Sends sources.changed notifications"),
  itemContext: z.boolean().optional().describe("Receives read.params.itemContext: stored projections and summaries of every known item"),
  recognize: z.boolean().optional().describe("Answers recognize: which of its types a URL its patterns match belongs to"),
  localMethods: z.array(z.enum(LOCAL_METHODS)).max(LOCAL_METHODS.length).optional()
    .describe("Methods the plugin answers from the request and local state, without provider calls; the daemon sends them outside the concurrency slots and the plugin does not count them against its concurrency"),
}).strict(), "Optional protocol features a plugin implements; absent means not implemented");
export type PluginCapabilities = z.infer<typeof pluginCapabilities>;

export const daemonCapabilities = def("DaemonCapabilities", z.object({
  accountsDescribe: z.boolean().optional(),
  authorize: z.boolean().optional(),
  hints: z.boolean().optional(),
  changeNotifications: z.boolean().optional(),
  ownChanges: z.boolean().optional().describe("Honors ObservedItem.actorIsSelf and keepOwnUrgency"),
  itemUrgency: z.boolean().optional().describe("Honors ObservedItem.urgency"),
  itemContext: z.boolean().optional().describe("Sends read.params.itemContext to plugins that declare the capability"),
  removedUrgency: z.boolean().optional().describe("Honors the manifest's removedUrgency"),
  recognize: z.boolean().optional().describe("Asks plugins with the capability recognize to choose among their types matching a URL, and lets types of one plugin share a host"),
  localMethods: z.boolean().optional().describe("Sends a plugin's declared localMethods outside its concurrency slots"),
}).strict(), "Optional protocol features the daemon supports");

const accountState = z.enum(["ready", "signin_required", "denied", "unknown"]);

export const signInDescriptor = def("SignInDescriptor", z.object({
  authorize: z.boolean().describe("The daemon can sign this account in with authorize"),
  command: z.array(z.string().min(1).max(500)).min(1).max(20).optional()
    .describe("Command the user runs instead, such as [\"ssw\", \"plugin\", \"run\", \"jira\", \"connect\"]"),
  help: text(500).optional().describe("One line for people, such as where to create a token"),
}).strict(), "How an account signs in");
export type SignInDescriptor = z.infer<typeof signInDescriptor>;

export const describedAccount = def("DescribedAccount", z.object({
  account: id().describe("The account name resolveAccount returns"),
  label: text(200).describe("Display name, such as the user's name and the server"),
  server: text(200).optional().describe("Provider server, such as jira.example.com"),
  budgetKey: id().optional().describe("The budgetKey resolveAccount returns for this account; distinguishes the same account name on different servers"),
  covers: z.array(text(200)).max(100).optional().describe("Scopes this account is used for, such as projects or workspaces"),
  state: accountState,
  message: text(500).optional(),
  signIn: signInDescriptor.optional(),
}).strict(), "One configured account and its credential state");
export type DescribedAccount = z.infer<typeof describedAccount>;

export const authorizeStep = def("AuthorizeStep", z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("device_code"), verificationUri: id(2000), userCode: id(100), expiresAt: epochMs }).strict(),
  z.object({ kind: z.literal("browser"), url: id(2000) }).strict(),
  z.object({ kind: z.literal("command"), argv: z.array(z.string().min(1).max(500)).min(1).max(20), message: text(500).optional() }).strict(),
  z.object({ kind: z.literal("waiting"), message: text(500) }).strict(),
  z.object({ kind: z.literal("done") }).strict(),
  z.object({ kind: z.literal("failed"), message: text(500) }).strict(),
]), "A step of an interactive sign-in for the user to act on; never carries a token");
export type AuthorizeStep = z.infer<typeof authorizeStep>;

export const hintGroup = def("HintGroup", z.object({
  key: id(500),
  locator: json,
  account: id(),
  lastReadAt: epochMs.describe("When the source's state was last read completely; 0 if never"),
}).strict(), "A watched source the daemon asks hints about");

// ---- messages ------------------------------------------------------------

export interface MethodDefinition {
  name: string;
  direction: "daemon-to-plugin" | "plugin-to-daemon";
  notification: boolean;
  summary: string;
  params: z.ZodType;
  result?: z.ZodType;
  errors?: Array<{ code: number; message: string }>;
  examples?: Array<{ name: string; params: Record<string, unknown>; result?: unknown }>;
}

const empty = () => z.object({}).strict();

export const METHODS: readonly MethodDefinition[] = [
  {
    name: "initialize",
    direction: "daemon-to-plugin",
    notification: false,
    summary: "Sent once after start. The reply must match the manifest.",
    params: z.object({
      protocol: z.number().int().positive(),
      daemonVersion: text(50),
      limits: z.object({
        maxMessageBytes: z.number().int().positive(),
        maxItems: z.number().int().positive(),
        maxProjectionBytes: z.number().int().positive(),
      }).strict(),
      capabilities: daemonCapabilities.optional(),
    }).strict(),
    result: z.object({
      name,
      version: semver,
      sources: z.array(sourceType).min(1).max(10),
      concurrency: z.number().int().min(1).max(8).optional(),
      capabilities: pluginCapabilities.optional(),
    }).strict(),
    examples: [{
      name: "sample",
      params: {
        protocol: 1, daemonVersion: "0.4.0", limits: { maxMessageBytes: 1048576, maxItems: 5000, maxProjectionBytes: 65536 },
        capabilities: { accountsDescribe: true, authorize: true, hints: true, changeNotifications: true, ownChanges: true, itemUrgency: true, itemContext: true, removedUrgency: true },
      },
      result: { name: "sample", version: "1.0.0", sources: ["sample-record"], capabilities: { accountsDescribe: true, authorize: true, hints: true, changeNotifications: true } },
    }],
  },
  {
    name: "canonicalize",
    direction: "daemon-to-plugin",
    notification: false,
    summary: "A URL to its canonical key, locator and browser URL.",
    params: z.object({ type: sourceType, url: id(2000), deadline: epochMs }).strict(),
    result: z.object({ key: id(500), locator: json, url: id(2000) }).strict(),
    errors: [{ code: PLUGIN_ERR.params, message: "Unsupported URL" }],
    examples: [{
      name: "record",
      params: { type: "sample-record", url: "sample://records/one", deadline: 1764496722000 },
      result: { key: "sample-record:one", locator: { id: "one" }, url: "sample://records/one" },
    }],
  },
  {
    name: "resolveAccount",
    direction: "daemon-to-plugin",
    notification: false,
    summary: "The account a locator is read with, and the budget key its provider limits are shared under.",
    params: z.object({ type: sourceType, locator: json }).strict(),
    result: z.object({ account: id(), budgetKey: id() }).strict(),
    errors: [{ code: PLUGIN_ERR.signIn, message: "Sign-in required" }],
    examples: [{ name: "local", params: { type: "sample-record", locator: { id: "one" } }, result: { account: "local", budgetKey: "local" } }],
  },
  {
    name: "read",
    direction: "daemon-to-plugin",
    notification: false,
    summary: "Read the due units of one source.",
    params: z.object({
      requestId: id(100),
      type: sourceType,
      key: id(500),
      locator: json,
      account: id(),
      dueUnits: z.array(unitName).min(1).max(20),
      categories: z.array(category).max(20),
      items: z.array(knownItem).max(50_000),
      itemContext: z.array(itemContext).max(50_000).optional()
        .describe("Capability itemContext: every known, not removed item of every unit, within ITEM_CONTEXT_LIMITS"),
      itemContextComplete: z.boolean().optional().describe("false when itemContext omits items over its size limits"),
      checkpoints: z.record(unitName, checkpoint),
      cache: z.record(z.string().max(200), text(4000)),
      final: z.boolean(),
      structured: z.boolean(),
      postMergeCI: z.boolean().optional().describe("Built-in GitHub PR source: at least one active subscription follows CI after merge"),
      snapshotRequired: z.boolean(),
      startedAt: epochMs,
      cadenceS: z.number().int().positive(),
      now: epochMs,
      deadline: epochMs,
      callAllowance: z.number().int().positive().optional(),
    }).strict(),
    result: readResult,
    errors: [
      { code: PLUGIN_ERR.signIn, message: "Sign-in required" },
      { code: PLUGIN_ERR.notFound, message: "Source not found or no longer accessible" },
      { code: PLUGIN_ERR.rateLimited, message: "Rate limited" },
      { code: PLUGIN_ERR.cancelled, message: "Request cancelled" },
    ],
    examples: [{
      name: "first read",
      params: {
        requestId: "r-1", type: "sample-record", key: "sample-record:one", locator: { id: "one" }, account: "local",
        dueUnits: ["fields", "notes"], categories: ["state", "fields", "comments"], items: [], checkpoints: {}, cache: {},
        final: false, structured: false, snapshotRequired: false, startedAt: 1764496692000, cadenceS: 300, now: 1764496692000,
        deadline: 1764496752000, callAllowance: 30,
      },
      result: {
        units: {
          fields: { outcome: "full", items: [{ key: "state", category: "state", projection: { state: "open" }, transitionFields: ["state"], summary: { what: "state", detail: "open" } }] },
          notes: { outcome: "full", items: [], cursor: "1764496692000" },
        },
        cache: {},
        calls: 1,
      },
    }],
  },
  {
    name: "accounts.describe",
    direction: "daemon-to-plugin",
    notification: false,
    summary: "The configured accounts and their credential state. Capability accountsDescribe.",
    params: z.object({ deadline: epochMs }).strict(),
    result: z.object({ accounts: z.array(describedAccount).max(100) }).strict(),
    examples: [{
      name: "one account",
      params: { deadline: 1764496722000 },
      result: { accounts: [{ account: "local-user", label: "local-user (sample)", server: "sample://records", state: "ready", signIn: { authorize: true, command: ["ssw", "plugin", "run", "sample", "connect"] } }] },
    }],
  },
  {
    name: "authorize",
    direction: "daemon-to-plugin",
    notification: false,
    summary: "Sign one account in interactively; steps for the user arrive as authorize.progress. Capability authorize.",
    params: z.object({ requestId: id(100), account: id(), server: text(500).optional().describe("The connection's server, when the account exists on several: sign in there"), deadline: epochMs }).strict(),
    result: z.object({ account: id(), state: z.enum(["ready", "failed"]), message: text(500).optional() }).strict(),
    errors: [
      { code: PLUGIN_ERR.params, message: "Unknown account or no interactive sign-in" },
      { code: PLUGIN_ERR.cancelled, message: "Request cancelled" },
    ],
    examples: [{
      name: "device code",
      params: { requestId: "1-7", account: "local-user", deadline: 1764497592000 },
      result: { account: "local-user", state: "ready" },
    }],
  },
  {
    name: "recognize",
    direction: "daemon-to-plugin",
    notification: false,
    summary: "Which of the plugin's types a URL belongs to, by parsing alone, before canonicalize. Capability recognize.",
    params: z.object({ url: text(2000), deadline: epochMs }).strict(),
    result: z.object({ type: sourceType.describe("One of the plugin's types whose urlPatterns match the URL") }).strict(),
    errors: [{ code: PLUGIN_ERR.params, message: "The plugin does not recognize the URL" }],
    examples: [{
      name: "recognized",
      params: { url: "https://records.example.com/r/one", deadline: 1764496697000 },
      result: { type: "sample-record" },
    }],
  },
  {
    name: "hints",
    direction: "daemon-to-plugin",
    notification: false,
    summary: "Which watched sources changed since their last complete read, from a cheap provider feed. Capability hints.",
    params: z.object({ type: sourceType, groups: z.array(hintGroup).max(5000), now: epochMs, deadline: epochMs }).strict(),
    result: z.object({
      due: z.array(id(500)).max(5000).describe("Keys of groups with changes newer than lastReadAt"),
      nextAt: epochMs.describe("When to ask again; the daemon waits at least 10 seconds"),
    }).strict(),
    examples: [{
      name: "one changed",
      params: { type: "sample-record", groups: [{ key: "sample-record:one", locator: { id: "one" }, account: "local-user", lastReadAt: 1764496692000 }], now: 1764496752000, deadline: 1764496767000 },
      result: { due: ["sample-record:one"], nextAt: 1764496812000 },
    }],
  },
  {
    name: "cancel",
    direction: "daemon-to-plugin",
    notification: true,
    summary: "Abandon a request; answer it promptly with its result or error -32800.",
    params: z.object({ requestId: id(100) }).strict(),
  },
  {
    name: "accounts.reload",
    direction: "daemon-to-plugin",
    notification: true,
    summary: "Credentials changed after an interactive sign-in; reload them.",
    params: empty(),
  },
  {
    name: "shutdown",
    direction: "daemon-to-plugin",
    notification: false,
    summary: "Finish or abandon in-flight work, then exit.",
    params: empty(),
    result: empty(),
  },
  {
    name: "account.state",
    direction: "plugin-to-daemon",
    notification: true,
    summary: "An account became ready or needs sign-in.",
    params: z.object({ account: id(), state: z.enum(["ready", "sign-in-required"]), message: text(500).optional() }).strict(),
  },
  {
    name: "authorize.progress",
    direction: "plugin-to-daemon",
    notification: true,
    summary: "A step of a running authorize request. Never include a token; a user code is shown, not logged.",
    params: z.object({ requestId: id(100), step: authorizeStep }).strict(),
  },
  {
    name: "sources.changed",
    direction: "plugin-to-daemon",
    notification: true,
    summary: "Watched sources probably changed; the daemon reads them earlier, rate-limited. Capability changeNotifications.",
    params: z.object({
      type: sourceType,
      keys: z.array(id(500)).min(1).max(100),
      account: id().optional().describe("Only groups read with this account"),
    }).strict(),
  },
  {
    name: "log",
    direction: "plugin-to-daemon",
    notification: true,
    summary: "A diagnostic for the plugin log. Never include credentials or source content.",
    params: z.object({ level: z.enum(["debug", "info", "warn", "error"]), message: text(2000) }).strict(),
  },
];

for (const entry of METHODS) {
  registry.add(entry.params, { id: `messages/${entry.name}.params` });
  if (entry.result && !registry.has(entry.result)) registry.add(entry.result, { id: `messages/${entry.name}.result` });
}

export const PROTOCOL_REGISTRY = registry;

export function method(nameOf: string): MethodDefinition | undefined {
  return METHODS.find((entry) => entry.name === nameOf);
}

/** Validate one side of a message; returns the data or the first issue as `label.path: message`. */
export function check<T>(schema: z.ZodType<T>, value: unknown, label: string): { ok: true; value: T } | { ok: false; error: string } {
  const parsed = schema.safeParse(value);
  if (parsed.success) return { ok: true, value: parsed.data };
  const issue = parsed.error.issues[0];
  const path = issue?.path.length ? `.${issue.path.join(".")}` : "";
  return { ok: false, error: `${label}${path}: ${issue?.message ?? "invalid"}` };
}
