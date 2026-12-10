// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const settingsSchema = z.object({
  batchSeconds: z.number().int().min(5).max(30).default(30),
  githubIssuePollSeconds: z.number().int().min(30).max(86400).default(300),
  githubPullRequestPollSeconds: z.number().int().min(30).max(86400).default(300),
  githubWorkflowRunPollSeconds: z.number().int().min(30).max(86400).default(60),
  activePollSeconds: z.number().int().min(30).max(86400).default(30),
  activeWindowSeconds: z.number().int().min(30).max(86400).default(600),
  /** Absolute path of a plugin list; the daemon keeps each listed plugin at its published release. */
  pluginList: z.string().regex(/^\//, "pluginList must be an absolute path").optional(),
  pluginSyncHours: z.number().int().min(1).max(168).default(6),
}).strict();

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
