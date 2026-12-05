// SPDX-License-Identifier: Apache-2.0
import { sourceName } from "../../core/source.js";
import type { WatchView } from "../../protocol/methods.js";
import { ENROLLMENT, WATCH_SCOPE } from "../watch-guide.js";

export const GUIDE = `Session source watcher is available. It watches external resources outside the model and sends this session a message when they change, so waiting costs no tokens.

${ENROLLMENT}
- Once a watch is active, rely on <watch-update> messages instead of repeated provider reads, sleep-and-check loops or forced refreshes just to wait. Continue independent work; when blocked only on the watched resource, end the turn stating what remains pending and resume on an update. Ending that turn does not complete the delegated task.
- Direct reads are appropriate to establish initial context, investigate an update, diagnose a reported monitoring or delivery gap, satisfy an explicit request for a current check, or verify current state immediately before an authorized action. Use bounded manual waits only when watching is unavailable or confirmed not functioning; an absent or delayed update alone does not establish a failure.
${WATCH_SCOPE}
- PR commits and merges, and workflow job failures and failed runs, are delivered immediately once observed, including your own. Other changes made with your account are usually delayed and batched; comments mentioning @copilot retain their normal urgency.`;

export function sessionContext(watches: readonly WatchView[]): string {
  const active = watches.filter((watch) => watch.state === "active" || watch.state === "paused");
  if (!active.length) return GUIDE;
  const lines = active.map(
    (watch) =>
      `- ${watch.label} ${sourceName(watch.source)} (${watch.changes.join(", ")}) ${watch.state}` +
      (watch.status ? `, ${watch.status.label}${watch.status.turn === "session" ? " (your turn)" : ""}` : "") +
      (watch.signIn ? ", sign-in required (only the user can sign in)" : "") +
      (watch.reason ? `: ${watch.reason}` : ""),
  );
  return `${GUIDE}\n\nCurrent watches of this session:\n${lines.join("\n")}`;
}
