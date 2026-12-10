// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { olderRelease } from "../core/version.js";
import type { Paths } from "../protocol/paths.js";
import { apiBaseFor, ghCliToken } from "../sources/github/api.js";
import { installPlugin, readInstalled } from "./install.js";

/** The file a plugin repository publishes on its release branch to name its current release. */
export const RELEASE_FILE = "ssw-release.json";
export const RELEASE_BRANCH = "release";

const repoRef = z.string().regex(/^[a-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "repo must be host/owner/name");

const listSchema = z.object({
  plugins: z.array(z.object({
    repo: repoRef,
    /** Branch that carries the release file; defaults to RELEASE_BRANCH. */
    ref: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/).optional(),
  }).strict()).max(50),
}).strict();

const releaseSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  tag: z.string().min(1).max(100),
  asset: z.string().regex(/^[A-Za-z0-9_.-]+\.(?:tgz|tar\.gz)$/),
  /** Directory in the archive that holds the plugin; "package" for npm pack archives. */
  root: z.string().regex(/^[A-Za-z0-9_.-]+$/).refine((value) => value !== "." && value !== "..").default("package"),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

export type PluginRelease = z.infer<typeof releaseSchema>;

export interface SyncOutcome {
  repo: string;
  /** installed, upgraded, current, or failed */
  result: "installed" | "upgraded" | "current" | "failed";
  name?: string;
  version?: string;
  previous?: string;
  error?: string;
}

export interface SyncOptions {
  fetch?: typeof fetch;
  token?: (host: string, scope?: string) => Promise<string>;
  /** Unpacks a .tgz into a directory; defaults to the system tar. */
  extract?: (archive: string, into: string) => Promise<void>;
  builtIn: Array<{ type: string; hosts?: readonly string[] }>;
}

export interface ListedPlugin {
  repo: string;
  ref?: string;
}

export function readPluginList(path: string): ListedPlugin[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`Cannot read plugin list ${path}: ${String(error)}`);
  }
  try {
    return listSchema.parse(JSON.parse(text)).plugins.map((plugin) => ({ repo: plugin.repo, ...(plugin.ref ? { ref: plugin.ref } : {}) }));
  } catch (error) {
    throw new Error(`Invalid plugin list ${path}: ${String(error)}`);
  }
}

function systemExtract(archive: string, into: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("tar", ["-xzf", archive, "-C", into], { timeout: 60_000 }, (error) => (error ? reject(error) : resolve()));
  });
}

async function request(fetchImpl: typeof fetch, url: string, token: string, accept: string): Promise<Response> {
  const response = await fetchImpl(url, { headers: { authorization: `Bearer ${token}`, accept, "user-agent": "session-source-watcher" }, redirect: "follow" });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
}

/** Read the release a plugin repository publishes on its release branch. */
export async function publishedRelease(repo: string, options: SyncOptions, ref = RELEASE_BRANCH): Promise<PluginRelease> {
  const [host, owner, name] = repo.split("/") as [string, string, string];
  const token = await (options.token ?? ghCliToken)(host, `${owner}/${name}`);
  const base = apiBaseFor(host);
  const response = await request(options.fetch ?? fetch,
    `${base}/repos/${owner}/${name}/contents/${RELEASE_FILE}?ref=${encodeURIComponent(ref)}`, token, "application/vnd.github.raw");
  return releaseSchema.parse(JSON.parse(await response.text()));
}

async function download(repo: string, release: PluginRelease, options: SyncOptions): Promise<Buffer> {
  const [host, owner, name] = repo.split("/") as [string, string, string];
  const fetchImpl = options.fetch ?? fetch;
  const token = await (options.token ?? ghCliToken)(host, `${owner}/${name}`);
  const base = apiBaseFor(host);
  const meta = await (await request(fetchImpl, `${base}/repos/${owner}/${name}/releases/tags/${encodeURIComponent(release.tag)}`, token, "application/vnd.github+json")).json() as
    { assets?: Array<{ name: string; url: string }> };
  const asset = meta.assets?.find((candidate) => candidate.name === release.asset);
  if (!asset) throw new Error(`Release ${release.tag} of ${repo} has no asset ${release.asset}`);
  const bytes = Buffer.from(await (await request(fetchImpl, asset.url, token, "application/octet-stream")).arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== release.sha256) throw new Error(`${release.asset} from ${repo} has SHA-256 ${digest}, expected ${release.sha256}`);
  return bytes;
}

/**
 * Install or upgrade every listed plugin to the release its repository publishes. A plugin is
 * never downgraded and a disabled plugin stays disabled. One failure does not stop the others.
 */
export async function syncPlugins(paths: Paths, plugins: ReadonlyArray<ListedPlugin | string>, options: SyncOptions): Promise<SyncOutcome[]> {
  const outcomes: SyncOutcome[] = [];
  for (const listed of plugins) {
    const { repo, ref } = typeof listed === "string" ? { repo: listed, ref: undefined } : listed;
    let release: PluginRelease | undefined;
    try {
      release = await publishedRelease(repo, options, ref);
      const installed = readInstalled(paths)[release.name];
      if (installed && !olderRelease(installed.version, release.version)) {
        outcomes.push({ repo, result: "current", name: release.name, version: installed.version });
        continue;
      }
      const bytes = await download(repo, release, options);
      const work = mkdtempSync(join(tmpdir(), "ssw-plugin-"));
      try {
        const archive = join(work, release.asset);
        writeFileSync(archive, bytes, { mode: 0o600 });
        await (options.extract ?? systemExtract)(archive, work);
        const { plugin, previous } = installPlugin(paths, join(work, release.root), options.builtIn);
        if (plugin.name !== release.name || plugin.version !== release.version) {
          throw new Error(`${release.asset} contains ${plugin.name} ${plugin.version}, but ${repo} published ${release.name} ${release.version}`);
        }
        outcomes.push({ repo, result: previous ? "upgraded" : "installed", name: plugin.name, version: plugin.version, ...(previous ? { previous: previous.version } : {}) });
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    } catch (error) {
      outcomes.push({ repo, result: "failed", ...(release ? { name: release.name, version: release.version } : {}), error: error instanceof Error ? error.message : String(error) });
    }
  }
  return outcomes;
}

export function describeOutcome(outcome: SyncOutcome): string {
  switch (outcome.result) {
    case "installed": return `Installed ${outcome.name} ${outcome.version} from ${outcome.repo}.`;
    case "upgraded": return `Upgraded ${outcome.name} ${outcome.previous} -> ${outcome.version} from ${outcome.repo}.`;
    case "current": return `${outcome.name} ${outcome.version} is current (${outcome.repo}).`;
    case "failed": return `Could not sync ${outcome.repo}: ${outcome.error}`;
  }
}
