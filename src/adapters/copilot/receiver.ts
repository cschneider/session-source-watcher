// SPDX-License-Identifier: Apache-2.0
import { randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { Connection, ERR, RemoteError } from "../../protocol/connection.js";
import type { ProgressReply, StructuredDelivery, StructuredDeliveryV2, StructuredReconcile, StructuredSupport } from "../../protocol/methods.js";

const receipt = z.object({
  status: z.enum(["admitted", "not-admitted", "unknown"]),
  processed: z.array(z.string().min(1).max(200)).min(1).max(200).optional(),
}).strict();

export class LocalReceiver {
  private readonly token = randomBytes(32).toString("hex");
  private readonly peers = new Set<Connection>();
  private peer: Connection | undefined;
  private requested: StructuredSupport | undefined;
  private stopped = false;
  private readonly server = createServer((socket) => {
    if (this.stopped || this.peers.size >= 4) return void socket.destroy();
    const connection = new Connection(socket);
    this.peers.add(connection);
    const authDeadline = setTimeout(() => socket.destroy(), 2000);
    connection.onClose(() => {
      clearTimeout(authDeadline);
      this.peers.delete(connection);
      if (this.peer === connection) {
        this.peer = undefined;
        this.requested = undefined;
        this.changed();
      }
    });
    connection.onRequest = (method, params) => {
      if (method !== "receiver.register" || this.peer) throw new RemoteError(ERR.refused, "Receiver registration unavailable");
      const request = z.union([
        z.object({ schemaVersion: z.literal(1), token: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
        z.object({
          schemaVersion: z.literal(2),
          token: z.string().regex(/^[a-f0-9]{64}$/),
          accepts: z.record(z.string().min(1).max(50), z.array(z.number().int().positive()).min(1).max(10)),
        }).strict(),
      ]).safeParse(params);
      if (!request.success || !timingSafeEqual(Buffer.from(request.data.token), Buffer.from(this.token))) {
        throw new RemoteError(ERR.unauthorized, "Receiver authentication failed");
      }
      clearTimeout(authDeadline);
      this.peer = connection;
      this.requested = request.data.schemaVersion === 2 ? { version: 2, accepts: request.data.accepts } : { version: 1, accepts: {} };
      this.changed();
      return { schemaVersion: request.data.schemaVersion };
    };
  });

  constructor(private readonly changed: () => void, private readonly report: (error: Error) => void) {
    this.server.on("error", this.report);
  }

  get registered(): boolean {
    return this.peer !== undefined;
  }

  /** The packet version and kinds the registered receiver asked for. */
  get support(): StructuredSupport | undefined {
    return this.peer ? this.requested : undefined;
  }

  async listen(workspace: string): Promise<void> {
    const dir = join(workspace, "session-source-watcher");
    await mkdir(dir, { mode: 0o700, recursive: true });
    const info = await lstat(dir);
    if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
      throw new Error("Receiver directory is not private");
    }
    if (this.stopped) return;
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    if (this.stopped) return;
    const addr = this.server.address();
    if (!addr || typeof addr === "string") throw new Error("No local receiver address");
    const route = join(dir, "receiver.json");
    const temporary = join(dir, `receiver-${randomBytes(8).toString("hex")}.tmp`);
    await writeFile(temporary, JSON.stringify({ schemaVersion: 1, port: addr.port, token: this.token }), { flag: "wx", mode: 0o600 });
    try {
      if (!this.stopped) {
        await rename(temporary, route);
      }
    } finally {
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") this.report(error);
      });
    }
  }

  async forward(
    method: "packet.deliver" | "packet.reconcile",
    params: StructuredDelivery | StructuredDeliveryV2 | StructuredReconcile,
    confirmDelivery: (ids: string[]) => Promise<unknown>,
  ): Promise<ProgressReply> {
    const receiver = this.peer;
    if (!receiver) return { status: "unknown", reason: "Structured receiver disconnected" };
    try {
      const result = receipt.parse(await receiver.request(method, params, 8000));
      if (receiver !== this.peer) return { status: "unknown", reason: "Structured receiver changed" };
      if (result.processed) {
        if (result.status !== "admitted" || new Set(result.processed).size !== result.processed.length) throw new Error("Invalid delivery receipt");
        if ("events" in params && (result.processed.length !== params.events.length || params.events.some(({ id }) => !result.processed!.includes(id)))) {
          throw new Error("Delivery receipt does not cover the packet");
        }
        await confirmDelivery(result.processed);
      }
      return { status: result.status };
    } catch (error) {
      this.report(error instanceof Error ? error : new Error(String(error)));
      return { status: "unknown", reason: "Structured receipt could not be verified" };
    }
  }

  stop(): void {
    this.stopped = true;
    for (const peer of this.peers) peer.socket.destroy();
    this.server.close();
    // The descriptor dies with this endpoint; the next adapter replaces it atomically.
  }
}
