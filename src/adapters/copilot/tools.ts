// SPDX-License-Identifier: Apache-2.0
import { sourceName } from "../../core/source.js";
import type { PendingView, PruneResult, WatchView } from "../../protocol/methods.js";

export interface ToolSpec {
  name: string;
  description: string;
  method: string;
  parameters: Record<string, unknown>;
  format: (result: unknown) => string;
}

const watchArg = { type: "string", description: "Watch label such as w-1a2b3c, or its ID" };
const revisionArg = { type: "integer", description: "Revision from watch_list; a stale revision is refused" };
const changesArg = {
  type: "array",
  items: { type: "string" },
  description: "Change categories to report, such as state, commits, reviews, comments, checks or activity; they depend on the source type. Defaults to all",
};

function describe(watch: WatchView): string {
  const until = watch.until.length ? ` until ${watch.until.join(" or ")}` : "";
  const status = watch.status ? ` [${watch.status.label}${watch.status.summary ? `: ${watch.status.summary}` : ""}]` : "";
  const delivery = watch.delivery === "structured" ? ` · structured (${watch.structuredBaseline})${watch.deliveryGap ? ` · ${watch.deliveryGap}` : ""}` : "";
  const signIn = watch.signIn ? ` · sign-in required: ${watch.signIn.hint}` : "";
  const name = watch.status?.title ? `${watch.status.title} (${watch.source.url})` : sourceName(watch.source);
  const progress = watch.status?.progress ? ` ${watch.status.progress.done}/${watch.status.progress.total}` : "";
  const ci = watch.postMergeCI;
  return `${watch.label}: ${name}${status}${progress} (${watch.changes.join(", ")}) ${watch.state}${until}${delivery}${signIn}${ci ? ` · Post-merge CI: ${ci.label}${ci.url ? ` (${ci.url})` : ""}` : ""}`;
}

export const TOOLS: readonly ToolSpec[] = [
  {
    name: "watch_add",
    method: "watch.add",
    description:
      "Watch an external resource. Call it immediately for each watchable link directly supplied in the session's first user message, or right after you open or update a pull request, start a build, or ask someone a question, unless the user said not to. Never re-add a watch the user removed. The watcher polls it outside the model, at no token cost, and sends this session a message when something meaningful changes. Once watching, rely on updates rather than sleep-and-check loops, repeated provider reads or forced refreshes. Continue independent work, or end the turn with the task pending and resume on an update. Direct reads remain appropriate for initial context, investigating updates, reported watcher gaps, explicit current-check requests and verification immediately before an authorized action. Bounded manual waits are a fallback only when watching is unavailable or confirmed not functioning.",
    parameters: {
      type: "object",
      properties: {
        source: { type: "string", description: "GitHub pull request, issue, branch, commit or Actions run URL (e.g. https://github.com/owner/repo/tree/main, https://github.com/owner/repo/commit/<sha> or https://github.com/owner/repo/actions/runs/123), or a URL of a source type an installed plugin provides" },
        changes: changesArg,
        reason: { type: "string", description: "Why you are watching, shown to the user" },
        baseline: { type: "string", enum: ["current", "assess"], description: "assess: report collected existing content once; large GitHub issue histories may be omitted" },
        delivery: { type: "string", enum: ["chat", "structured"], description: "Defaults to chat. Use structured only when explicitly requested and a local evidence receiver is registered." },
        policy: {
          type: "object",
          properties: {
            until: { type: "array", items: { type: "string" }, description: "Terminal states that end the watch; defaults depend on the source" },
            expiresAt: { type: "string", description: "ISO time when the watch ends; default and maximum apply" },
            postMergeCI: { type: "boolean", description: "Follow pull request CI after merge; defaults to true" },
          },
        },
      },
      required: ["source", "reason"],
    },
    format: (result) => {
      const watch = result as WatchView & { created: boolean };
      // The first read tells the agent whether the state shown is current or not read yet.
      const read = watch.checkedAt ? `first read ${watch.checkedAt}` : "not read yet";
      return `${watch.created ? "Watching" : "Already watching"} ${describe(watch)} · ${read}.`;
    },
  },
  {
    name: "watch_list",
    method: "watch.list",
    description: "List this session's watches with their state, coverage and pending changes.",
    parameters: { type: "object", properties: {} },
    format: (result) => {
      const { watches, removed } = result as { watches: WatchView[]; removed: Array<{ source: string; removedBy: string }> };
      const lines = watches.map((watch) => `${describe(watch)} · revision ${watch.revision} · coverage ${watch.coverage}${watch.pending ? ` · ${watch.pending} pending` : ""}`);
      for (const entry of removed) lines.push(`removed by ${entry.removedBy}: ${entry.source}`);
      return lines.length ? lines.join("\n") : "No watches in this session.";
    },
  },
  {
    name: "watch_update",
    method: "watch.update",
    description: "Change a watch's categories, reason or policy.",
    parameters: {
      type: "object",
      properties: { watch: watchArg, expectedRevision: revisionArg, changes: changesArg, reason: { type: "string" }, policy: { type: "object", properties: {
        postMergeCI: { type: "boolean", description: "Follow pull request CI after merge; defaults to true" },
      } } },
      required: ["watch"],
    },
    format: (result) => `Updated ${describe(result as WatchView)}.`,
  },
  {
    name: "watch_pause",
    method: "watch.pause",
    description: "Pause a watch without removing it.",
    parameters: { type: "object", properties: { watch: watchArg, expectedRevision: revisionArg }, required: ["watch"] },
    format: (result) => `Paused ${describe(result as WatchView)}.`,
  },
  {
    name: "watch_resume",
    method: "watch.resume",
    description: "Resume a paused watch.",
    parameters: { type: "object", properties: { watch: watchArg, expectedRevision: revisionArg }, required: ["watch"] },
    format: (result) => `Resumed ${describe(result as WatchView)}.`,
  },
  {
    name: "watch_remove",
    method: "watch.remove",
    description: "Remove a watch this session no longer needs.",
    parameters: { type: "object", properties: { watch: watchArg, expectedRevision: revisionArg }, required: ["watch"] },
    format: (result) => `Removed ${(result as { removed: string }).removed}.`,
  },
  {
    name: "watch_prune",
    method: "watch.prune",
    description: "List watches this session added that are no longer needed (finished, or of a session archived, done or gone). Pass dryRun false to remove them; removal can be undone for a minute. User-added watches are never pruned.",
    parameters: {
      type: "object",
      properties: {
        dryRun: { type: "boolean", description: "Default true: only list candidates." },
        olderThan: { type: "string", description: "Minimum age such as 12h or 7d." },
      },
    },
    format: (result) => {
      const r = result as PruneResult;
      const lines = Object.entries(r.candidates).flatMap(([reason, list]) => list.map((c) => `${c.watch} ${reason}: ${c.source} (${c.state} since ${c.since})`));
      if (!r.dryRun) return `Removed ${r.removed} watch${r.removed === 1 ? "" : "es"}.${lines.length ? "\n" + lines.join("\n") : ""}`;
      return lines.length ? `${lines.join("\n")}\nDry run; call again with dryRun false to remove them.` : "Nothing to prune.";
    },
  },
  {
    name: "watch_pending",
    method: "watch.pending",
    description: "List updates awaiting delivery and delivery gaps for this session. This is not a follow-up task list.",
    parameters: { type: "object", properties: {} },
    format: (result) => {
      const view = result as PendingView;
      // Passive changes never need an answer and the source status summarizes them; only count them.
      const info = view.events.filter((event) => event.urgency === "passive" && event.state === "pending").length;
      const lines = view.events.filter((event) => !(event.urgency === "passive" && event.state === "pending")).map((event) => {
        const s = event.summary;
        const text = [s["what"], s["detail"], s["actor"] ? `@${String(s["actor"])}` : "", s["url"]].filter(Boolean).join(" · ");
        return `[${event.id}] ${event.watch} ${event.state}${event.packet ? ` in ${event.packet}` : ""}: ${text}`;
      });
      for (const packet of view.packets) lines.push(`message ${packet.id} ${packet.state}${packet.closeReason ? ` (${packet.closeReason})` : ""}`);
      if (info) lines.push(`${info} informational change${info > 1 ? "s" : ""}, such as passing checks, need no action; the watch status summarizes them.`);
      return lines.length ? lines.join("\n") : "Nothing pending.";
    },
  },
];
