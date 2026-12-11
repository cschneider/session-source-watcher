// SPDX-License-Identifier: Apache-2.0

type Send = (state: "busy" | "idle") => Promise<unknown>;

/**
 * Turn transitions for the daemon. A transition observed while the adapter is disconnected, or
 * whose request fails, is kept and sent after the next bind, in order: a turn that started while
 * disconnected still continues a done session, and a turn that ended does not stay busy.
 */
export class TurnSync {
  private busy = false;
  private idle = false;
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly connection: () => Send | undefined) {}

  /** A user message started a turn. */
  started(): Promise<void> {
    this.busy = true;
    this.idle = false;
    return this.flush();
  }

  /** The session became idle. */
  ended(): Promise<void> {
    this.idle = true;
    return this.flush();
  }

  /** Send what is unsent; call after each bind. */
  flush(): Promise<void> {
    this.chain = this.chain.then(() => this.send());
    return this.chain;
  }

  private async send(): Promise<void> {
    const send = this.connection();
    if (!send) return;
    for (const state of ["busy", "idle"] as const) {
      if (!this[state]) continue;
      this[state] = false;
      try {
        await send(state);
      } catch {
        // Kept for the next bind; a later transition must not overtake it.
        this[state] = true;
        return;
      }
    }
  }
}
