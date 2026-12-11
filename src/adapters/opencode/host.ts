// SPDX-License-Identifier: Apache-2.0
// The OpenCode v2 server plugin contract used by this adapter. The shipped
// plugin has no runtime SDK dependency; OpenCode supplies the context.
export interface OpenCodeHost {
  session: {
    hook(name: "context", callback: (event: { system: { type: "text"; text: string }[] }) => void): Promise<unknown>;
    /** Runs once when a user prompt is admitted; synthetic messages do not run it. */
    hook(name: "prompt", callback: (event: { readonly sessionID: string }) => void): Promise<unknown>;
    get(input: { sessionID: string }, options?: { signal: AbortSignal }): Promise<{
      id: string;
      time: { archived?: number };
    }>;
    context(input: { sessionID: string }, options?: { signal: AbortSignal }): Promise<readonly {
      id: string;
      type: string;
      metadata?: Record<string, unknown>;
    }[]>;
    synthetic(input: {
      sessionID: string;
      id: string;
      text: string;
      description: string;
      metadata: Record<string, string>;
      delivery: "queue" | "steer";
      resume: boolean;
    }, options?: { signal: AbortSignal }): Promise<{ id: string; sessionID: string; type: string }>;
  };
  storage: {
    get(key: string): Promise<unknown>;
    set(key: string, value: string | Record<string, string>): Promise<void>;
    remove(key: string): Promise<void>;
    scan(input: { prefix: string; after?: string; limit: number }): Promise<{
      entries: readonly { key: string; value: unknown }[];
      next?: string;
    }>;
  };
  event: {
    subscribe(input: { types: string[]; signal: AbortSignal }): AsyncIterable<{
      type: string;
      data: { sessionID?: string; inboxID?: string };
    }>;
  };
  tool: {
    transform(transform: (editor: { add(tool: Tool): void }) => void): Promise<unknown>;
  };
}

interface Tool {
  name: string;
  description: string;
  input: Record<string, unknown>;
  execute(input: unknown, context: { sessionID: string }): Promise<{ content: string }>;
}
