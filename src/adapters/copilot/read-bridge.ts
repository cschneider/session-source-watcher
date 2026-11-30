// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { fingerprint } from "../../core/diff.js";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type ObjectArgs = { [key: string]: Json };

export interface NativeReadHost {
  listTools(params: { serverName: string }): Promise<{ tools: Array<{ name: string; inputSchema: unknown }> }>;
  callTool(params: { serverName: string; toolName: string; arguments: ObjectArgs }): Promise<unknown>;
}

export interface ReadProfile {
  name: string;
  version: number;
  serverName: string;
  toolName: string;
  inputSchema: unknown;
  args: z.ZodType<ObjectArgs>;
  decode(response: unknown): {
    account: string;
    scope: string;
    value: Json;
    next?: string;
    truncated?: boolean;
  };
  cursorArg?: string;
  maxPages: number;
  maxBytes: number;
  timeoutMs: number;
}

export interface ReadGrant {
  account: string;
  scope: string;
  epoch: number;
}

export type BridgeResult =
  | { status: "complete"; pages: Json[] }
  | { status: "gap"; reason: "unavailable" | "stale" | "mismatch" | "invalid-arguments" | "busy" | "timeout" | "failed" | "truncated" };

class BridgeGap extends Error {
  constructor(readonly reason: Extract<BridgeResult, { status: "gap" }>["reason"]) { super(reason); }
}

/** Transport and profiles are supplied by the owning host, never by a read request. */
export class ReadBridge {
  private active = 0;
  private grant: ReadGrant | undefined;
  private lastEpoch = -1;
  private readonly profiles: Map<string, ReadProfile>;

  constructor(private readonly host: NativeReadHost, profiles: readonly ReadProfile[], private readonly concurrency = 1) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error("Invalid bridge concurrency");
    this.profiles = new Map(profiles.map((profile) => {
      if (!profile.name || !profile.serverName || !profile.toolName ||
          !Number.isSafeInteger(profile.version) || profile.version < 1 ||
          !Number.isSafeInteger(profile.maxPages) || profile.maxPages < 1 || profile.maxPages > 20 ||
          (profile.maxPages > 1 && !profile.cursorArg) ||
          !Number.isSafeInteger(profile.maxBytes) || profile.maxBytes < 1 || profile.maxBytes > 1024 * 1024 ||
          !Number.isSafeInteger(profile.timeoutMs) || profile.timeoutMs < 1 || profile.timeoutMs > 30_000) {
        throw new Error("Invalid bridge profile");
      }
      return [profile.name, { ...profile, inputSchema: structuredClone(profile.inputSchema) }];
    }));
    if (this.profiles.size !== profiles.length) throw new Error("Duplicate bridge profile");
  }

  /** The owner must verify the authenticated account and access scope before registration. */
  register(grant: ReadGrant): void {
    if (!grant.account || !grant.scope || !Number.isSafeInteger(grant.epoch) || grant.epoch <= this.lastEpoch) {
      throw new Error("Invalid or stale bridge registration");
    }
    this.lastEpoch = grant.epoch;
    this.grant = { ...grant };
  }

  disconnect(): void {
    this.grant = undefined;
  }

  capabilities() {
    if (!this.grant) return undefined;
    return {
      ...this.grant, schemaVersion: 1 as const, concurrency: this.concurrency,
      profiles: [...this.profiles.values()].map(({ name, version, cursorArg, maxPages, maxBytes, timeoutMs }) => ({
        name, version, paging: Boolean(cursorArg), maxPages, maxBytes, timeoutMs,
      })),
    };
  }

  async read(request: ReadGrant & { schemaVersion: number; name: string; version: number; args: unknown; deadline: number }): Promise<BridgeResult> {
    const gap = (reason: Extract<BridgeResult, { status: "gap" }>["reason"]): BridgeResult => ({ status: "gap", reason });
    const grant = this.grant;
    if (!grant) return gap("unavailable");
    if (request.epoch !== grant.epoch) return gap("stale");
    const profile = this.profiles.get(request.name);
    if (!profile || request.schemaVersion !== 1 || request.version !== profile.version ||
        request.account !== grant.account || request.scope !== grant.scope) return gap("mismatch");
    const args = profile.args.safeParse(request.args);
    if (!args.success || (profile.cursorArg && Object.hasOwn(args.data, profile.cursorArg))) return gap("invalid-arguments");
    if (!Number.isFinite(request.deadline) || request.deadline <= Date.now()) return gap("timeout");
    if (this.active >= this.concurrency) return gap("busy");
    const deadline = Math.min(request.deadline, Date.now() + profile.timeoutMs);
    const assertLive = () => {
      if (this.grant !== grant) throw new BridgeGap("stale");
      if (Date.now() >= deadline) throw new BridgeGap("timeout");
    };
    const settings = { serverName: profile.serverName, toolName: profile.toolName };
    this.active++;
    const work = (async (): Promise<BridgeResult> => {
      try {
        assertLive();
        const { tools } = await this.host.listTools(settings);
        assertLive();
        const matches = tools.filter(({ name }) => name === profile.toolName);
        if (matches.length !== 1 || fingerprint({ schema: matches[0]!.inputSchema }) !== fingerprint({ schema: profile.inputSchema })) {
          return gap("mismatch");
        }
        const pages: Json[] = [];
        const cursors = new Set<string>();
        let next: string | undefined;
        let bytes = 0;
        for (let index = 0; index < profile.maxPages; index++) {
          const response = await this.host.callTool({ ...settings, arguments: { ...args.data, ...(next && profile.cursorArg ? { [profile.cursorArg]: next } : {}) } });
          assertLive();
          bytes += Buffer.byteLength(JSON.stringify(response) ?? "");
          if (bytes > profile.maxBytes) return gap("truncated");
          const decoded = profile.decode(response);
          if (decoded.account !== grant.account || decoded.scope !== grant.scope) return gap("mismatch");
          if (decoded.truncated) return gap("truncated");
          pages.push(decoded.value);
          next = decoded.next;
          if (!next) return { status: "complete", pages };
          if (!profile.cursorArg || next.length > 1024 || cursors.has(next)) return gap("truncated");
          cursors.add(next);
        }
        return gap("truncated");
      } catch (error) {
        return gap(error instanceof BridgeGap ? error.reason : "failed");
      }
    })().finally(() => { this.active--; });
    // The host API cannot cancel a native call. A deadline races the result, not its slot.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work, new Promise<BridgeResult>((resolve) => {
        timer = setTimeout(() => resolve(gap("timeout")), Math.max(0, deadline - Date.now()));
      })]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
