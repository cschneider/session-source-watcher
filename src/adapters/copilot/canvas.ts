// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { WATCH_SCRIPT, watchPage } from "../watch-panel.js";

export interface CanvasBackend {
  state(): Promise<unknown>;
  /** Resolve with the daemon's view revision once it is newer than `after`, or after a timeout. */
  changed?(after: number): Promise<{ revision: number }>;
  action(action: "pause" | "resume" | "remove" | "restore" | "refresh" | "wake", target: string): Promise<unknown>;
}

const PAGE = watchPage(`<script>${WATCH_SCRIPT}</script>`);

/** A local page for the watch list. User actions here act with user authority. */
export class CanvasServer {
  private server: Server | undefined;
  private readonly token = randomBytes(24).toString("hex");
  private origin = "";

  constructor(private readonly backend: CanvasBackend) {}

  async start(): Promise<string> {
    if (this.server) return `${this.origin}/?t=${this.token}`;
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    this.origin = `http://127.0.0.1:${port}`;
    return `${this.origin}/?t=${this.token}`;
  }

  stop(): void {
    this.server?.close();
    this.server = undefined;
  }

  private send(res: ServerResponse, status: number, body: unknown, type = "application/json"): void {
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
    });
    res.end(type === "application/json" ? JSON.stringify(body) : String(body));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.origin);
    try {
      if (req.method === "GET" && url.pathname === "/") {
        if (url.searchParams.get("t") !== this.token) return this.send(res, 403, "Forbidden", "text/plain");
        return this.send(res, 200, PAGE, "text/html; charset=utf-8");
      }
      if (req.headers["x-token"] !== this.token) return this.send(res, 403, { error: "forbidden" });
      if (req.method === "GET" && url.pathname === "/api/state") return this.send(res, 200, await this.backend.state());
      if (req.method === "GET" && url.pathname === "/api/changed" && this.backend.changed) {
        return this.send(res, 200, await this.backend.changed(Number(url.searchParams.get("after") ?? -1)));
      }
      if (req.method === "POST" && url.pathname === "/api/action") {
        if (req.headers.origin !== this.origin) return this.send(res, 403, { error: "bad origin" });
        const body = await readBody(req);
        const action = body["action"];
        const target = body["target"];
        if (!["pause", "resume", "remove", "restore", "refresh", "wake"].includes(String(action)) || typeof target !== "string") {
          return this.send(res, 400, { error: "bad request" });
        }
        return this.send(res, 200, await this.backend.action(action as "pause", target));
      }
      return this.send(res, 404, { error: "not found" });
    } catch (error) {
      return this.send(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  }
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      data += chunk;
      if (data.length > 10_000) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(data || "{}") as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}
