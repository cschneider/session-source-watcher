// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { Paths } from "../protocol/paths.js";
import { collisions, loadManifest, ManifestError, type Claims } from "./manifest.js";
import type { Manifest } from "./protocol.js";

/** A plugin recorded by `ssw plugin install`. Its files are immutable; mutable data lives in its state directory. */
export interface InstalledPlugin {
  name: string;
  version: string;
  /** Absolute path of the installed copy. */
  dir: string;
  enabled: boolean;
  /** SHA-256 of every file, by path relative to `dir`. */
  hashes: Record<string, string>;
  installedAt: number;
  /** Why the daemon or the user disabled it. */
  disabledReason?: string;
}

interface RegistryFile {
  plugins: Record<string, InstalledPlugin>;
}

const IGNORED = new Set([".git", ".DS_Store"]);

export function pluginsDir(paths: Paths): string {
  return join(paths.stateDir, "plugins");
}

/** The plugin's private, writable directory (`SSW_PLUGIN_STATE_DIR`); kept across upgrades. */
export function pluginStateDir(paths: Paths, name: string): string {
  return join(paths.stateDir, "plugin-state", name);
}

export function pluginLog(paths: Paths, name: string): string {
  return join(pluginsDir(paths), `${name}.log`);
}

function registryPath(paths: Paths): string {
  return join(pluginsDir(paths), "registry.json");
}

export function readInstalled(paths: Paths): Record<string, InstalledPlugin> {
  try {
    return (JSON.parse(readFileSync(registryPath(paths), "utf8")) as RegistryFile).plugins ?? {};
  } catch {
    return {};
  }
}

function writeInstalled(paths: Paths, plugins: Record<string, InstalledPlugin>): void {
  const path = registryPath(paths);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ plugins }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

/** Every regular file below `dir`, relative and with forward slashes; symbolic links are refused. */
export function listFiles(dir: string, base = dir): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED.has(entry.name)) continue;
    const path = join(dir, entry.name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new ManifestError(`${relative(base, path)} is a symbolic link; plugins must not contain links`);
    if (stat.isDirectory()) files.push(...listFiles(path, base));
    else if (stat.isFile()) files.push(relative(base, path).split(sep).join("/"));
  }
  return files.sort();
}

export function hashFiles(dir: string): Record<string, string> {
  return Object.fromEntries(listFiles(dir).map((file) => [file, createHash("sha256").update(readFileSync(join(dir, file))).digest("hex")]));
}

/** Files that differ from the hashes recorded at installation; empty when the copy is intact. */
export function verifyFiles(plugin: InstalledPlugin): string[] {
  let current: Record<string, string>;
  try {
    current = hashFiles(plugin.dir);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  const names = new Set([...Object.keys(current), ...Object.keys(plugin.hashes)]);
  return [...names].filter((name) => current[name] !== plugin.hashes[name]).sort();
}

/** Claims of built-in sources and of every installed plugin except `except`. */
export function claims(paths: Paths, builtIn: Array<{ type: string; hosts?: readonly string[] }>, except?: string): Claims {
  const result: Claims = { types: new Map(), hosts: new Map() };
  for (const source of builtIn) {
    result.types.set(source.type, "a built-in source");
    for (const host of source.hosts ?? []) result.hosts.set(host.toLowerCase(), "a built-in source");
  }
  for (const plugin of Object.values(readInstalled(paths))) {
    if (plugin.name === except) continue;
    try {
      for (const source of loadManifest(plugin.dir).manifest.sources) {
        result.types.set(source.type, `plugin ${plugin.name}`);
        for (const host of source.hosts) result.hosts.set(host.toLowerCase(), `plugin ${plugin.name}`);
      }
    } catch {
      // A broken installation claims nothing; doctor reports it.
    }
  }
  return result;
}

/**
 * Copy a plugin into the state directory and record its files' hashes. Installing a plugin that
 * is already installed under the same name upgrades it; its enabled state is kept.
 */
export function installPlugin(paths: Paths, source: string, builtIn: Array<{ type: string; hosts?: readonly string[] }>): { plugin: InstalledPlugin; manifest: Manifest; previous?: InstalledPlugin } {
  const { manifest } = loadManifest(source);
  const problems = collisions(manifest, claims(paths, builtIn, manifest.name));
  if (problems.length) throw new ManifestError(`Cannot install ${manifest.name}: ${problems.join("; ")}`);
  const hashes = hashFiles(source);
  const digest = createHash("sha256").update(JSON.stringify(hashes)).digest("hex").slice(0, 12);
  const target = join(pluginsDir(paths), manifest.name, `${manifest.version}-${digest}`);
  const installed = readInstalled(paths);
  const previous = installed[manifest.name];
  if (!existsSync(target)) {
    const staging = `${target}.${randomBytes(4).toString("hex")}.tmp`;
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    cpSync(source, staging, { recursive: true, filter: (path) => !IGNORED.has(path.split(sep).pop() ?? "") });
    const copied = hashFiles(staging);
    if (JSON.stringify(copied) !== JSON.stringify(hashes)) {
      rmSync(staging, { recursive: true, force: true });
      throw new ManifestError(`Files of ${manifest.name} changed while they were copied; install again.`);
    }
    renameSync(staging, target);
  }
  mkdirSync(pluginStateDir(paths, manifest.name), { recursive: true, mode: 0o700 });
  const plugin: InstalledPlugin = {
    name: manifest.name,
    version: manifest.version,
    dir: target,
    enabled: previous ? previous.enabled || previous.disabledReason !== undefined : true,
    hashes,
    installedAt: Date.now(),
  };
  writeInstalled(paths, { ...installed, [manifest.name]: plugin });
  if (previous && previous.dir !== target) rmSync(previous.dir, { recursive: true, force: true });
  return { plugin, manifest, ...(previous ? { previous } : {}) };
}

export function setEnabled(paths: Paths, name: string, enabled: boolean, reason?: string): InstalledPlugin {
  const installed = readInstalled(paths);
  const plugin = installed[name];
  if (!plugin) throw new Error(`No plugin named ${name}; see ssw plugin list.`);
  const { disabledReason: _reason, ...rest } = plugin;
  const updated: InstalledPlugin = { ...rest, enabled, ...(!enabled && reason ? { disabledReason: reason } : {}) };
  writeInstalled(paths, { ...installed, [name]: updated });
  return updated;
}

/** Remove a plugin's files and record. Its state directory stays unless `purge` is set. */
export function removePlugin(paths: Paths, name: string, purge = false): void {
  const installed = readInstalled(paths);
  const plugin = installed[name];
  if (!plugin) throw new Error(`No plugin named ${name}; see ssw plugin list.`);
  delete installed[name];
  writeInstalled(paths, installed);
  rmSync(join(pluginsDir(paths), name), { recursive: true, force: true });
  if (purge) rmSync(pluginStateDir(paths, name), { recursive: true, force: true });
}
