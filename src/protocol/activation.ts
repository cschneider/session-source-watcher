// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Paths } from "./paths.js";

/** Whether sessions use the watcher, and why. */
export interface Activation {
  active: boolean;
  reason: "enabled" | "disabled" | "default" | "opt-in required";
}

/**
 * A distribution that bundles the extension for many users, such as a shared
 * repository, can ship `ssw.config.json` with `{"activation": "opt-in"}` next
 * to the extension, so the watcher stays off until each user runs `ssw enable`.
 * `ssw disable` turns it off for the user in either mode.
 */
export function activation(paths: Paths, extensionDir?: string): Activation {
  if (existsSync(join(paths.stateDir, "disabled"))) return { active: false, reason: "disabled" };
  if (existsSync(join(paths.stateDir, "enabled"))) return { active: true, reason: "enabled" };
  return optIn(extensionDir) ? { active: false, reason: "opt-in required" } : { active: true, reason: "default" };
}

export function setActivation(paths: Paths, active: boolean): void {
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  rmSync(join(paths.stateDir, active ? "disabled" : "enabled"), { force: true });
  writeFileSync(join(paths.stateDir, active ? "enabled" : "disabled"), "", { mode: 0o600 });
}

function optIn(extensionDir: string | undefined): boolean {
  if (!extensionDir) return false;
  try {
    const config = JSON.parse(readFileSync(join(extensionDir, "ssw.config.json"), "utf8")) as { activation?: unknown };
    return config.activation === "opt-in";
  } catch {
    return false;
  }
}
