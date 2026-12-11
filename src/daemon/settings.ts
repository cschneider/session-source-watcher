// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const settingsSchema = z.object({
  batchSeconds: z.number().int().min(5).max(30).default(30),
  /** Aliases of `pollSeconds` for `github.issue`, `github.pull_request` and `github.workflow_run`. */
  githubIssuePollSeconds: z.number().int().min(30).max(86400).optional(),
  githubPullRequestPollSeconds: z.number().int().min(30).max(86400).optional(),
  githubWorkflowRunPollSeconds: z.number().int().min(30).max(86400).optional(),
  /** Sleeping interval per source type, such as `{"github.issue": 600}`; wins over the github*PollSeconds aliases. */
  pollSeconds: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,63}(\.[a-z][a-z0-9_-]{0,63})?$/), z.number().int().min(30).max(86400)).default({}),
  activePollSeconds: z.number().int().min(30).max(86400).default(30),
  activeWindowSeconds: z.number().int().min(30).max(86400).default(600),
  /** Absolute path of a plugin list; the daemon keeps each listed plugin at its published release. */
  pluginList: z.string().regex(/^\//, "pluginList must be an absolute path").optional(),
  pluginSyncHours: z.number().int().min(1).max(168).default(6),
  /** Days a watch of an archived session stays suspended before it expires. */
  archivedWatchExpiryDays: z.number().int().min(1).max(365).default(7),
  /** Mark a session done when its Session Completion State record gets an outcome, if that store exists. */
  completionSignal: z.boolean().default(true),
  /** Days without reconnect after which the watches of a disconnected session expire. */
  disconnectedWatchExpiryDays: z.number().int().min(1).max(365).default(14),
  /** Days removed, expired and completed watches and completed collectors are kept before deletion. */
  finishedWatchRetentionDays: z.number().int().min(1).max(3650).default(30),
}).strict().transform((settings) => {
  const aliases: Record<string, number | undefined> = {
    "github.issue": settings.githubIssuePollSeconds,
    "github.pull_request": settings.githubPullRequestPollSeconds,
    "github.workflow_run": settings.githubWorkflowRunPollSeconds,
  };
  const pollSeconds = { ...settings.pollSeconds };
  for (const [type, seconds] of Object.entries(aliases)) if (seconds !== undefined) pollSeconds[type] ??= seconds;
  return { ...settings, pollSeconds };
});

export type Settings = z.infer<typeof settingsSchema>;

export function readSettings(stateDir: string): Settings {
  const path = join(stateDir, "settings.json");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return settingsSchema.parse({});
    throw new Error(`Cannot read watcher settings ${path}: ${String(error)}`);
  }
  try {
    return settingsSchema.parse(JSON.parse(text));
  } catch (error) {
    throw new Error(`Invalid watcher settings ${path}: ${String(error)}`);
  }
}
