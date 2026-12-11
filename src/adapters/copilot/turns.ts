// SPDX-License-Identifier: Apache-2.0

type Send = (state: "busy" | "idle", at: number) => Promise<unknown>;

/**
 * Turn transitions for the daemon. A transition observed while the adapter is disconnected, or
 * whose request fails, is kept and sent after the next bind, in order: a turn that started while
 * disconnected still continues a done session, and a turn that ended does not stay busy.
 */
export class TurnSync {
  private busy: number | undefined;
  private idle: number | undefined;
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly connection: () => Send | undefined, private readonly now: () => number = Date.now) {}

  /** A user message started a turn. */
  started(): Promise<void> {
    this.busy = this.now();
    this.idle = undefined;
    return this.flush();
  }

  /** The session became idle. */
  ended(): Promise<void> {
    this.idle = this.now();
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
    // A busy is always sent before any idle: a turn that starts while a send is awaited is sent first.
    for (;;) {
      const state = this.busy !== undefined ? "busy" : this.idle !== undefined ? "idle" : undefined;
      if (!state) return;
      const at = this[state]!;
      this[state] = undefined;
      try {
        // The observed time keeps a late busy's turn start, so outcomes of that turn still apply.
        await send(state, at);
      } catch {
        // Kept for the next bind; a later transition must not overtake it.
        this[state] ??= at;
        return;
      }
    }
  }
}
