// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import { defaultGitHubSources, githubBuiltIn } from "../src/sources/github/plugin.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../src/core/clock.js";
import type { Urgency } from "../src/core/model.js";
import type { AccountRef, Canonical, ObservedItem, ReadUnit, ReadInput, ReadResult, SourceAdapter, SourceStatus, StatusItem, UnitResult } from "../src/core/source.js";
import { Daemon, type DaemonOptions } from "../src/daemon/daemon.js";
import { silentLogger } from "../src/daemon/log.js";
import { SourceRegistry } from "../src/daemon/registry.js";
import { connectDaemon } from "../src/protocol/client.js";
import type { Connection } from "../src/protocol/connection.js";
import type { DeliverParams, ProgressReply, ReconcileParams, StructuredDelivery, StructuredDeliveryV2 } from "../src/protocol/methods.js";
import { resolvePaths, type Paths } from "../src/protocol/paths.js";

/** A scripted source: tests set the current items and terminal state. */
export class FakeSource implements SourceAdapter<{ name: string }> {
  readonly type: string = "test.resource";
  readonly categories = ["state", "comments", "checks"] as const;
  readonly units: readonly ReadUnit[] = [
    { name: "state", category: "state", model: "snapshot" },
    { name: "comments", category: "comments", model: "snapshot" },
  ];
  readonly defaults = { cadenceS: 60, minCadenceS: 10, until: ["closed"] };
  items: ObservedItem[] = [];
  terminal: string | undefined;
  fail: ReadResult["error"] | undefined;
  /** Failures of single resources by source key; they take precedence over `fail`. */
  failFor = new Map<string, NonNullable<ReadResult["error"]>>();
  reads = 0;
  lastInput: ReadInput<{ name: string }> | undefined;
  /** Status for tests; undefined disables the status feature. */
  statusOf: ((items: ReadonlyMap<string, StatusItem>) => SourceStatus | undefined) | undefined;
  partial = false;
  evidenceKind?: { kind: string; kindVersion: number };

  get status() {
    return this.statusOf;
  }

  /** Keys the fake notification feed reports as changed. */
  hintKeys: string[] = [];
  hintCalls: Array<{ key: string; lastReadAt: number }[]> = [];

  async hints(groups: readonly { key: string; lastReadAt: number }[], _signal: AbortSignal, now: number) {
    this.hintCalls.push(groups.map((g) => ({ key: g.key, lastReadAt: g.lastReadAt })));
    return { due: this.hintKeys, nextAt: this.hintKeys.length ? now + 60_000 : now };
  }

  canonicalize(input: unknown): Canonical<{ name: string }> | Promise<Canonical<{ name: string }>> {
    const raw = typeof input === "string" ? input : String((input as { url?: string }).url);
    const match = /^test:\/\/([\w-]+)$/.exec(raw);
    if (!match) throw new Error(`Not a test resource: ${raw}`);
    return { key: `test/${match[1]}`, locator: { name: match[1]! }, url: `https://test.example/${match[1]}` };
  }

  async resolveAccount(): Promise<string | AccountRef> {
    return "tester";
  }

  urgency(_category: string, summary: Record<string, string | number>): Urgency {
    return (summary["urgency"] as Urgency | undefined) ?? "immediate";
  }

  /** Runs while a read is in flight, for tests of concurrent writes. */
  duringRead: (() => Promise<void>) | undefined;

  async read(input: ReadInput<{ name: string }>): Promise<ReadResult> {
    this.reads++;
    this.lastInput = input;
    if (this.duringRead) await this.duringRead();
    const fail = (input.key !== undefined ? this.failFor.get(input.key) : undefined) ?? this.fail;
    if (fail) return { units: { state: { outcome: "failed", error: fail.message } }, cache: input.cache, error: fail };
    const units: Record<string, UnitResult> = {
      state: { outcome: "full", items: this.items.filter((i) => i.category === "state") },
      comments: this.partial
        ? { outcome: "partial", items: this.items.filter((i) => i.category === "comments") }
        : { outcome: "full", items: this.items.filter((i) => i.category === "comments") },
    };
    return { units, cache: input.cache, terminal: this.terminal };
  }

  comment(id: string, body: string, extra: Partial<ObservedItem> = {}): ObservedItem {
    return {
      key: `comment:${id}`,
      category: "comments",
      version: id,
      projection: { body },
      summary: { what: "comment", actor: "reviewer", quote: body, url: `https://test.example/c/${id}` },
      ...extra,
    };
  }
}

export interface Harness {
  daemon: Daemon;
  clock: FakeClock;
  source: FakeSource;
  paths: Paths;
  dir: string;
  cleanup(): Promise<void>;
}

/** The GitHub CLI token check the built-in GitHub plugin sees in tests: a fingerprint, or undefined without a token. */
export const githubTokens = { of: async (_host: string, _login: string): Promise<string | undefined> => "t" };

export async function startHarness(existing?: { dir: string; clock: FakeClock; source: FakeSource }, additionalSources: SourceAdapter[] = [],
  options: Partial<DaemonOptions> = {}): Promise<Harness> {
  const dir = existing?.dir ?? mkdtempSync(join(tmpdir(), "ssw-"));
  const paths = resolvePaths({ SSW_STATE_DIR: dir });
  const clock = existing?.clock ?? new FakeClock();
  const source = existing?.source ?? new FakeSource();
  const registry = new SourceRegistry();
  // GitHub source types run as the built-in GitHub plugin, as in the daemon.
  const github = [source, ...additionalSources].filter((adapter) => adapter.type.startsWith("github."));
  for (const adapter of [source, ...additionalSources]) if (!github.includes(adapter)) registry.register(adapter);
  const builtIns = github.length
    ? [githubBuiltIn({ sources: github, accountsFile: join(dir, "github-accounts.json"), token: (host, login) => githubTokens.of(host, login), cliAccounts: () => [] })]
    : [];
  const daemon = new Daemon({ paths, sources: registry, clock, logger: silentLogger, manual: true, idleExitMs: 0, builtIns,
    completionDatabase: join(dir, "completion.sqlite"), ...options });
  await daemon.start();
  return {
    daemon,
    clock,
    source,
    paths,
    dir,
    async cleanup() {
      await daemon.stop();
      if (!existing) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A fake harness adapter that records deliveries and answers as told. */
export class FakeAdapter {
  delivered: DeliverParams[] = [];
  structured: StructuredDelivery[] = [];

  /** Structured packets received in the kind-based version 2 form. */
  get v2(): StructuredDeliveryV2[] {
    return (this.structured as unknown as Array<StructuredDelivery | StructuredDeliveryV2>)
      .filter((packet): packet is StructuredDeliveryV2 => packet.schemaVersion === 2);
  }
  structuredAnswer: () => ProgressReply = () => ({ status: "admitted" });
  answer: (params: DeliverParams) => ProgressReply | Promise<ProgressReply> = () => ({ status: "admitted", receipt: "msg-1" });
  reconcileAnswer: (params: ReconcileParams) => ProgressReply = () => ({ status: "unknown" });
  bindingId = "";
  epoch = 0;
  accepts: Record<string, number[]> | undefined;

  constructor(readonly connection: Connection) {
    connection.onRequest = (method, params) => {
      if (method === "packet.deliver") {
        if ((params as { delivery?: string }).delivery === "structured") {
          this.structured.push(params as StructuredDelivery);
          return this.structuredAnswer();
        }
        this.delivered.push(params as DeliverParams);
        return this.answer(params as DeliverParams);
      }
      if (method === "packet.reconcile") return this.reconcileAnswer(params as ReconcileParams);
      throw new Error(`unexpected ${method}`);
    };
  }

  /** `structured`: true for version 1 packets, or the accepted kinds for version 2. */
  static async connect(paths: Paths, session = "session-1", structured: boolean | Record<string, number[]> = false): Promise<FakeAdapter> {
    const { connection } = await connectDaemon({ role: "adapter", client: "fake", paths });
    const adapter = new FakeAdapter(connection);
    const version = structured === false ? 0 : structured === true ? 1 : 2;
    const bound = await connection.request<{ bindingId: string; epoch: number; capabilities?: { structuredPackets: number; accepts?: Record<string, number[]> } }>("session.bind", {
      harness: "fake",
      hostId: "host-1",
      nativeSessionId: session,
      tier: "message",
      ...(version === 1 ? { capabilities: { structuredPackets: 1 } } : version === 2 ? { capabilities: { structuredPackets: 2, accepts: structured } } : {}),
    });
    if (version && bound.capabilities?.structuredPackets !== version) throw new Error("Structured negotiation failed");
    adapter.accepts = bound.capabilities?.accepts;
    adapter.bindingId = bound.bindingId;
    adapter.epoch = bound.epoch;
    return adapter;
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    return this.connection.request<T>(method, params);
  }

  last(): DeliverParams {
    const packet = this.delivered.at(-1);
    if (!packet) throw new Error("nothing delivered");
    return packet;
  }

  close(): void {
    this.connection.close();
  }
}

export async function user(paths: Paths): Promise<Connection> {
  return (await connectDaemon({ role: "cli", client: "test-user", paths })).connection;
}

export const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

/** The GitHub source adapters on their own, for URL routing tests below the plugin protocol. */
export function githubSources(): SourceRegistry {
  const registry = new SourceRegistry();
  for (const adapter of defaultGitHubSources()) registry.register(adapter);
  return registry;
}

/** Run the built ssw CLI; `onStdout` sees the output so far. */
export function ssw(args: string[], env: Record<string, string>, onStdout?: (text: string) => void): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(process.cwd(), ".test-build/src/cli/main.js"), ...args], {
      env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      onStdout?.(stdout);
    });
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("exit", (code) => resolve({ stdout, stderr, code }));
  });
}
