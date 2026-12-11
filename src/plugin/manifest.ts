// SPDX-License-Identifier: Apache-2.0
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import { SUPPORTED_KINDS } from "../core/evidenceKinds.js";
import { unsupportedKeywords } from "../core/jsonSchema.js";
import { check, manifest as manifestSchema, SUPPORTED_PLUGIN_PROTOCOLS, type Manifest, type ManifestSource } from "./protocol.js";

export interface LoadedManifest {
  manifest: Manifest;
  /** Extension JSON Schema per source type, when the type declares one. */
  extensionSchemas: Map<string, Record<string, unknown>>;
}

export class ManifestError extends Error {}

/** A path inside `dir`, or undefined if it escapes it. */
export function inside(dir: string, path: string): string | undefined {
  if (isAbsolute(path)) return undefined;
  const target = normalize(join(dir, path));
  const rel = relative(dir, target);
  return rel && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel) ? target : undefined;
}

/**
 * The literal text a pattern requires at its start: the characters after `^` up to the first
 * unescaped metacharacter, with escapes resolved.
 */
export function literalPrefix(pattern: string): string | undefined {
  if (!pattern.startsWith("^")) return undefined;
  let prefix = "";
  for (let index = 1; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (char === "\\") {
      const next = pattern[index + 1];
      if (next === undefined || /[A-Za-z0-9]/.test(next)) break;
      prefix += next;
      index++;
      continue;
    }
    if ("[](){}?*+|.$^".includes(char)) {
      // A quantifier applies to the previous character, which is then not required.
      if ("?*{".includes(char)) prefix = prefix.slice(0, -1);
      break;
    }
    prefix += char;
  }
  return prefix;
}

/** Whether a pattern has an alternation outside groups and classes, which would end its anchor. */
export function topLevelAlternation(pattern: string): boolean {
  let depth = 0;
  let inClass = false;
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === "\\") {
      index++;
      continue;
    }
    if (inClass) {
      if (char === "]") inClass = false;
      continue;
    }
    if (char === "[") inClass = true;
    else if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (char === "|" && depth === 0) return true;
  }
  return false;
}

/** A pattern is anchored when its required literal start is a declared host followed by a slash. */
function anchored(pattern: string, hosts: readonly string[]): boolean {
  const prefix = literalPrefix(pattern);
  return prefix !== undefined && !topLevelAlternation(pattern) && hosts.some((host) => prefix.startsWith(`${host}/`));
}

function sourceRules(plugin: string, source: ManifestSource, dir: string, schemas: Map<string, Record<string, unknown>>): string[] {
  const problems: string[] = [];
  const at = `sources.${source.type}`;
  // Dotted types are namespaced by their source: <plugin>.<name>.
  if (source.type.includes(".") && source.type.slice(0, source.type.indexOf(".")) !== plugin) {
    problems.push(`${at}.type: a dotted type must start with the plugin name, as ${plugin}.<name>`);
  }
  const units = new Set<string>();
  for (const unit of source.units) {
    if (units.has(unit.name)) problems.push(`${at}.units: duplicate unit ${unit.name}`);
    units.add(unit.name);
    if (!source.categories.includes(unit.category)) problems.push(`${at}.units.${unit.name}: category ${unit.category} is not listed in categories`);
  }
  for (const category of Object.keys(source.urgency)) {
    if (!source.categories.includes(category)) problems.push(`${at}.urgency: unknown category ${category}`);
  }
  for (const category of Object.keys(source.removedUrgency ?? {})) {
    if (!source.categories.includes(category)) problems.push(`${at}.removedUrgency: unknown category ${category}`);
  }
  if (source.defaults.minCadenceS > source.defaults.cadenceS) problems.push(`${at}.defaults: minCadenceS exceeds cadenceS`);
  if (new Set(source.hosts).size !== source.hosts.length) problems.push(`${at}.hosts: duplicate host`);
  for (const pattern of source.urlPatterns) {
    try {
      new RegExp(pattern, "u");
    } catch {
      problems.push(`${at}.urlPatterns: invalid regular expression ${pattern}`);
      continue;
    }
    if (!anchored(pattern, source.hosts)) problems.push(`${at}.urlPatterns: ${pattern} must start with ^ and a host listed in hosts`);
  }
  const evidence = source.evidence;
  if (evidence) {
    if (!SUPPORTED_KINDS[evidence.kind]?.includes(evidence.kindVersion)) problems.push(`${at}.evidence: unsupported kind ${evidence.kind} v${evidence.kindVersion}`);
    if (evidence.extension) {
      const path = inside(dir, evidence.extension.schema);
      if (!path || !existsSync(path)) problems.push(`${at}.evidence.extension.schema: ${evidence.extension.schema} not found in the plugin directory`);
      else {
        try {
          const schema = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
          const unsupported = unsupportedKeywords(schema);
          if (unsupported.length) problems.push(`${at}.evidence.extension.schema: unsupported keywords ${unsupported.join(", ")}`);
          else schemas.set(source.type, schema);
        } catch (error) {
          problems.push(`${at}.evidence.extension.schema: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }
  return problems;
}

/** Read and check `plugin.json` in `dir`; throws a ManifestError listing every problem. */
export function loadManifest(dir: string): LoadedManifest {
  const file = join(dir, "plugin.json");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new ManifestError(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = check(manifestSchema, raw, "plugin.json");
  if (!parsed.ok) throw new ManifestError(parsed.error);
  const manifest = parsed.value;
  const problems: string[] = [];
  if (!SUPPORTED_PLUGIN_PROTOCOLS.includes(manifest.protocol)) {
    problems.push(`plugin.json.protocol: version ${manifest.protocol} is not supported; this watcher supports ${SUPPORTED_PLUGIN_PROTOCOLS.join(", ")}`);
  }
  const [program] = manifest.command;
  if (program !== "node") {
    const path = inside(dir, program!);
    if (!path || !existsSync(path)) problems.push(`plugin.json.command: ${program} must be node or a file in the plugin directory`);
    else if (lstatSync(path).isSymbolicLink()) problems.push(`plugin.json.command: ${program} is a symbolic link`);
  }
  // Every argument stays inside the plugin directory, so the hashes cover the code that runs.
  for (const arg of manifest.command.slice(1)) {
    if (program === "node" && arg.startsWith("-")) problems.push(`plugin.json.command: Node.js option ${arg} is not allowed`);
    else if (!inside(dir, arg)) problems.push(`plugin.json.command: ${arg} is outside the plugin directory`);
  }
  if (program === "node") {
    const script = manifest.command[1] ? inside(dir, manifest.command[1]) : undefined;
    if (!script || !existsSync(script) || lstatSync(script).isSymbolicLink()) problems.push("plugin.json.command: node needs a script in the plugin directory");
  }
  const types = new Set<string>();
  const hosts = new Set<string>();
  const schemas = new Map<string, Record<string, unknown>>();
  for (const source of manifest.sources) {
    if (types.has(source.type)) problems.push(`sources: duplicate type ${source.type}`);
    types.add(source.type);
    for (const host of source.hosts) {
      if (hosts.has(host)) problems.push(`sources.${source.type}.hosts: ${host} is claimed by another type of this plugin`);
      hosts.add(host);
    }
    problems.push(...sourceRules(manifest.name, source, dir, schemas));
  }
  if (problems.length) throw new ManifestError(problems.join("; "));
  return { manifest, extensionSchemas: schemas };
}

/** Types and hosts already claimed: by built-in sources and other installed plugins. */
export interface Claims {
  types: Map<string, string>;
  hosts: Map<string, string>;
}

/** Collisions of a manifest with existing claims, as messages. */
export function collisions(manifest: Manifest, claims: Claims): string[] {
  const problems: string[] = [];
  for (const source of manifest.sources) {
    const owner = claims.types.get(source.type);
    if (owner) problems.push(`source type ${source.type} is provided by ${owner}`);
    for (const host of source.hosts) {
      const holder = claims.hosts.get(host.toLowerCase());
      if (holder) problems.push(`host ${host} is claimed by ${holder}`);
    }
  }
  return problems;
}
