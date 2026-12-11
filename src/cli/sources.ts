// SPDX-License-Identifier: Apache-2.0
import { SourceRegistry } from "../daemon/registry.js";
import type { BuiltInPlugin } from "../plugin/manager.js";
import { githubBuiltIn } from "../sources/github/plugin.js";

/** Source adapters linked into the daemon outside any plugin; every built-in source is a plugin now. */
export function defaultSources(): SourceRegistry {
  return new SourceRegistry();
}

/** Plugins built into the daemon, which run in its process. */
export function defaultBuiltIns(): BuiltInPlugin[] {
  return [githubBuiltIn()];
}

/** Source types and hosts the built-in plugins claim, for plugin installation checks. */
export function builtInClaims(): Array<{ type: string; hosts?: readonly string[] }> {
  return defaultBuiltIns().flatMap((builtIn) => builtIn.plugin.manifest.sources.map((source) => ({ type: source.type, hosts: source.hosts })));
}
