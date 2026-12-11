// SPDX-License-Identifier: Apache-2.0
import type { AccountRef, Canonical, SourceAdapter } from "../core/source.js";

export const DEFAULT_READ_DEADLINE_S = 30;
/** How long enrollment may wait for canonicalization and account resolution. */
export const RESOLVE_DEADLINE_MS = 30_000;

function isSlackUrl(input: string): boolean {
  const url = URL.parse(input.includes("://") ? input : `https://${input}`);
  return url !== null && (url.protocol === "https:" || url.protocol === "http:") &&
    (url.hostname === "slack.com" || url.hostname.endsWith(".slack.com"));
}

export class SourceRegistry {
  private readonly adapters = new Map<string, SourceAdapter>();
  /** Reports URLs that more than one plugin or type claims; receives identifiers only, never the URL. */
  warn: (message: string) => void = () => {};

  register(adapter: SourceAdapter): void {
    this.adapters.set(adapter.type, adapter);
  }

  unregister(type: string): void {
    this.adapters.delete(type);
  }

  all(): SourceAdapter[] {
    return [...this.adapters.values()];
  }

  /** Sources not installed by the user: built-in adapters and plugins built into the daemon. */
  builtIn(): SourceAdapter[] {
    return this.all().filter((adapter) => !adapter.plugin || adapter.inProcess);
  }

  has(type: string): boolean {
    return this.adapters.has(type);
  }

  get(type: string): SourceAdapter {
    const adapter = this.adapters.get(type);
    if (!adapter) throw new Error(`Unknown source type ${type}`);
    return adapter;
  }

  /**
   * Find the adapter for a URL, or the named type. Untyped Slack URLs go only to matching
   * plugins; other URLs try built-in sources first. A plugin is asked only on a pattern match
   * or explicit selection because canonicalization may read the provider.
   */
  async resolve(input: string, type?: string, signal?: AbortSignal): Promise<{ adapter: SourceAdapter } & Canonical> {
    const slack = !type && isSlackUrl(input);
    const all = this.all();
    const candidates = type
      ? [this.get(type)]
      : [...(slack ? [] : this.builtIn()), ...await this.claim(all.filter((adapter) => adapter.plugin && !adapter.inProcess && adapter.matches?.(input)), input, signal)];
    let failure: string | undefined;
    for (const adapter of candidates) {
      try {
        return { adapter, ...(await adapter.canonicalize(input, signal)) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A matching plugin owns the URL: its answer is final and more specific than a built-in's.
        if (adapter.plugin && !adapter.inProcess) throw new Error(message);
        failure ??= message;
      }
    }
    if (slack) {
      throw new Error("Unsupported Slack link: no installed, enabled connector matches this URL. Use a Slack message or thread permalink from a supported workspace.");
    }
    throw new Error(failure ?? `Unsupported source: ${input}`);
  }

  /**
   * Of the plugin types whose URL patterns match, the one to canonicalize with. A plugin with
   * several matching types chooses among them through `recognize`; a plugin that does not answer
   * it, or does not answer in time, gets its first matching type. When several plugins, or several types without a choice, claim the
   * URL, the first wins and a warning names them.
   */
  private async claim(matching: SourceAdapter[], url: string, signal?: AbortSignal): Promise<SourceAdapter[]> {
    const byPlugin = new Map<string, SourceAdapter[]>();
    for (const adapter of matching) byPlugin.set(adapter.plugin!, [...(byPlugin.get(adapter.plugin!) ?? []), adapter]);
    const claimed: SourceAdapter[] = [];
    for (const [plugin, types] of byPlugin) {
      // A single matching type needs no choice; asking would wait for a plugin slot behind slow reads.
      if (types.length === 1) {
        claimed.push(types[0]!);
        continue;
      }
      let answer: string | null | undefined;
      try {
        answer = await types[0]!.recognize?.(url, signal);
      } catch {
        this.warn(`Plugin ${plugin} did not answer recognize; using ${types[0]!.type}`);
        claimed.push(types[0]!);
        continue;
      }
      if (answer === null) continue;
      if (answer === undefined) {
        if (types.length > 1) this.warn(`Plugin ${plugin} types ${types.map((adapter) => adapter.type).join(", ")} all match a URL; using ${types[0]!.type}`);
        claimed.push(types[0]!);
        continue;
      }
      const chosen = types.find((adapter) => adapter.type === answer);
      if (!chosen) throw new Error(`${plugin}: recognized the URL as ${answer}, which is not one of its types matching it`);
      claimed.push(chosen);
    }
    if (claimed.length > 1) this.warn(`Plugins ${claimed.map((adapter) => adapter.plugin).join(", ")} all claim a URL; using ${claimed[0]!.plugin}`);
    return claimed.slice(0, 1);
  }
}

export function accountRef(adapter: SourceAdapter, resolved: string | AccountRef): AccountRef {
  return typeof resolved === "string" ? { account: resolved, budgetKey: `${adapter.type}:${resolved}` } : resolved;
}

export function readDeadlineMs(adapter: SourceAdapter): number {
  return (adapter.readDeadlineS ?? DEFAULT_READ_DEADLINE_S) * 1000;
}

/** Reject when `promise` does not settle within `ms`, aborting `controller`. */
export function withDeadline<T>(promise: Promise<T>, ms: number, controller: AbortController, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`${what} timed out after ${Math.round(ms / 1000)} s`));
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
