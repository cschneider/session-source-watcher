// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { z } from "zod";
import type { ProgressReply } from "../../protocol/methods.js";
import type { OpenCodeHost } from "./host.js";

const receiptSchema = z.object({ packet: z.string(), state: z.enum(["sending", "admitted", "consumed", "cancelled"]) });
const locator = z.object({ packet: z.string().min(1).max(200), epoch: z.number().int().nonnegative() });
export const deliveryPacket = locator.extend({
  title: z.string().max(1000),
  text: z.string().max(65_536),
  urgency: z.enum(["immediate", "batched", "low", "passive"]).optional(),
});
export const reconciliationPacket = locator;

export class SessionDelivery {
  constructor(private readonly host: () => OpenCodeHost, private readonly sessionID: string, private readonly hostId: string) {}

  private get key() { return `receipt/${this.sessionID}`; }

  messageId(packet: string): string {
    return `msg_${createHash("sha256").update(JSON.stringify([this.hostId, this.sessionID, packet])).digest("hex")}`;
  }

  private async receipt() {
    const raw = await this.host().storage.get(this.key);
    return raw === undefined ? undefined : receiptSchema.parse(raw);
  }

  async record(inboxId: string, state: "consumed" | "cancelled") {
    const receipt = await this.receipt();
    if (!receipt || this.messageId(receipt.packet) !== inboxId || receipt.state === "consumed" || receipt.state === "cancelled") return;
    await this.host().storage.set(this.key, { packet: receipt.packet, state });
    return receipt.packet;
  }

  async reconcile(packet: string, sentAt?: number): Promise<ProgressReply> {
    const receipt = await this.receipt();
    const id = this.messageId(packet);
    if (receipt?.packet === packet) {
      if (receipt.state === "consumed") return { status: "consumed", receipt: id };
      if (receipt.state === "cancelled") return { status: "cancelled", receipt: id };
    }
    const context = await this.host().session.context({ sessionID: this.sessionID }, { signal: AbortSignal.timeout(5000) });
    if (!Array.isArray(context)) return { status: "unknown" };
    if (context.some((message) => message.id === id && message.type === "synthetic" && message.metadata?.watcherPacket === packet)) {
      return { status: "consumed", receipt: id };
    }
    if (receipt?.packet === packet && receipt.state === "admitted") return { status: "admitted", receipt: id };
    if (sentAt === undefined && receipt?.packet !== packet) return { status: "not-admitted" };
    return { status: "unknown", reason: "OpenCode could not confirm the watcher message" };
  }

  async deliver(packet: z.infer<typeof deliveryPacket>): Promise<ProgressReply> {
    const host = this.host();
    if ((await this.receipt())?.packet === packet.packet) return this.reconcile(packet.packet);
    const session = await host.session.get({ sessionID: this.sessionID }, { signal: AbortSignal.timeout(5000) });
    if (session.id !== this.sessionID || session.time.archived !== undefined) return { status: "not-admitted" };
    const id = this.messageId(packet.packet);
    // Record intent before crossing the admission boundary. If the response is
    // lost, reconcile the original ID rather than risking a second submission.
    await host.storage.set(this.key, { packet: packet.packet, state: "sending" });
    const item = await host.session.synthetic({
      sessionID: this.sessionID,
      id,
      text: packet.text,
      description: "Session source watcher update",
      metadata: { watcherPacket: packet.packet },
      // Like a finished background command, an update starts a turn when the session is idle.
      // Immediate updates steer a running turn; others wait until it finishes.
      delivery: packet.urgency === "immediate" ? "steer" : "queue",
      resume: true,
    }, { signal: AbortSignal.timeout(5000) });
    if (item.id !== id || item.sessionID !== this.sessionID || item.type !== "synthetic") return { status: "unknown" };
    await host.storage.set(this.key, { packet: packet.packet, state: "admitted" });
    return { status: "admitted", receipt: id };
  }
}
