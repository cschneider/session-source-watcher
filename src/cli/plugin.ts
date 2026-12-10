// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { connectDaemon } from "../protocol/client.js";
import { resolvePaths } from "../protocol/paths.js";
import { runConformance } from "../plugin/conformance.js";
import { pluginEnv, resolveCommand } from "../plugin/host.js";
import { installPlugin, pluginStateDir, readInstalled, removePlugin, setEnabled, verifyFiles } from "../plugin/install.js";
import { loadManifest } from "../plugin/manifest.js";
import { describeOutcome, readPluginList, syncPlugins } from "../plugin/sync.js";
import { readSettings } from "../daemon/settings.js";
import type { PluginStatus } from "../plugin/manager.js";
import { defaultSources } from "./sources.js";

export const PLUGIN_USAGE = `Usage: ssw plugin <command>

Commands:
  install <dir>                        Install or upgrade a plugin from a directory
  sync [--list <file>]                 Install or upgrade the plugins in a plugin list to the
                                       release each repository publishes (default: settings pluginList)
  enable <name> | disable <name>       Let the daemon run a plugin, or stop it
  remove <name> [--purge]              Remove a plugin; --purge also deletes its state directory
  list [--json]                        Installed plugins, their state and accounts
  run <name> <command> [args...]       Run a plugin's interactive command, such as sign-in
  check <dir> [--url <url>]... [--state-dir <dir>] [--json]
                                       Validate a manifest and run the conformance suite

Installing is an explicit trust decision, like installing the watcher. See docs/plugin-api.md.`;

/** Ask a running daemon; returns undefined when none is running, without starting one. */
async function daemon<T>(method: string, params: Record<string, unknown> = {}): Promise<T | undefined> {
  let connection;
  try {
    ({ connection } = await connectDaemon({ role: "cli", client: "ssw-plugin", startTimeoutMs: 1 }));
  } catch {
    return undefined;
  }
  try {
    return await connection.request<T>(method, params, 60_000);
  } finally {
    connection.close();
  }
}

function builtIns(): Array<{ type: string; hosts?: readonly string[] }> {
  return defaultSources().builtIn().map((adapter) => ({ type: adapter.type, ...(adapter.hosts ? { hosts: adapter.hosts } : {}) }));
}

async function reload(): Promise<string> {
  const reply = await daemon<{ plugins: PluginStatus[] }>("plugins.reload");
  return reply ? "The running daemon reloaded its plugins." : "The daemon is not running; it loads plugins when it starts.";
}

function option(args: string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === name && args[index + 1] !== undefined) values.push(args[++index]!);
  }
  return values;
}

export async function pluginCommand(args: string[]): Promise<void> {
  const paths = resolvePaths();
  const [command, target, ...rest] = args;
  const json = args.includes("--json");
  switch (command) {
    case undefined:
    case "help":
    case "--help":
      console.log(PLUGIN_USAGE);
      return;
    case "install": {
      if (!target) throw new Error("Usage: ssw plugin install <dir>");
      const { plugin, previous } = installPlugin(paths, resolve(target), builtIns());
      console.log(previous
        ? `Upgraded ${plugin.name} ${previous.version} -> ${plugin.version}${plugin.enabled ? "" : " (disabled)"}.`
        : `Installed ${plugin.name} ${plugin.version}. Its state directory is ${pluginStateDir(paths, plugin.name)}.`);
      console.log(await reload());
      return;
    }
    case "sync": {
      const list = option(args, "--list")[0] ?? readSettings(paths.stateDir).pluginList;
      if (!list) throw new Error("No plugin list: pass --list <file> or set pluginList in the watcher settings.");
      const outcomes = await syncPlugins(paths, readPluginList(resolve(list)), { builtIn: builtIns() });
      if (json) console.log(JSON.stringify(outcomes, null, 2));
      else for (const outcome of outcomes) console.log(describeOutcome(outcome));
      if (outcomes.some((outcome) => outcome.result === "installed" || outcome.result === "upgraded")) {
        // Keep --json output a single JSON value; the status line goes to stderr.
        (json ? console.error : console.log)(await reload());
      }
      if (outcomes.some((outcome) => outcome.result === "failed")) process.exitCode = 1;
      return;
    }
    case "enable":
    case "disable": {
      if (!target) throw new Error(`Usage: ssw plugin ${command} <name>`);
      const plugin = setEnabled(paths, target, command === "enable");
      console.log(`${plugin.name} ${command === "enable" ? "enabled" : "disabled"}. ${await reload()}`);
      return;
    }
    case "remove": {
      if (!target) throw new Error("Usage: ssw plugin remove <name> [--purge]");
      removePlugin(paths, target, rest.includes("--purge"));
      console.log(`Removed ${target}; its watches show the gap until it is installed again. ${await reload()}`);
      return;
    }
    case "list": {
      const installed = readInstalled(paths);
      const running = await daemon<PluginStatus[]>("plugins.list");
      const rows = Object.values(installed).map((plugin) => ({
        ...plugin,
        files: verifyFiles(plugin).length ? "changed" : "intact",
        daemon: running?.find((status) => status.name === plugin.name),
      }));
      if (json) return console.log(JSON.stringify(rows, null, 2));
      if (!rows.length) console.log("No plugins installed.");
      for (const row of rows) {
        const state = row.daemon ? row.daemon.state : row.enabled ? "enabled" : "disabled";
        console.log(`${row.name} ${row.version}  [${state}]  files ${row.files}  ${row.dir}`);
        if (row.disabledReason ?? row.daemon?.disabledReason) console.log(`      disabled: ${row.disabledReason ?? row.daemon?.disabledReason}`);
        for (const account of row.daemon?.accounts ?? []) {
          console.log(`      account ${account.account}: ${account.state}${account.message ? ` (${account.message})` : ""}`);
        }
      }
      return;
    }
    case "run": {
      const [name, interactive, ...extra] = args.slice(1);
      if (!name || !interactive) throw new Error("Usage: ssw plugin run <name> <command> [args...]");
      const plugin = readInstalled(paths)[name];
      if (!plugin) throw new Error(`No plugin named ${name}; see ssw plugin list.`);
      const changed = verifyFiles(plugin);
      if (changed.length) throw new Error(`The files of ${name} changed since installation (${changed.slice(0, 3).join(", ")}); install it again.`);
      const { manifest } = loadManifest(plugin.dir);
      const { program, args: base } = resolveCommand(plugin.dir, manifest.command);
      const code = await new Promise<number>((done) => {
        const child = spawn(program, [...base, interactive, ...extra], {
          cwd: plugin.dir, env: pluginEnv(pluginStateDir(paths, name), "interactive"), stdio: "inherit",
        });
        child.once("error", (error) => {
          console.error(error.message);
          done(1);
        });
        child.once("exit", (exitCode) => done(exitCode ?? 1));
      });
      if (code !== 0) {
        process.exitCode = code;
        return;
      }
      const reloaded = await daemon<{ accounts: number }>("plugins.accountsReload", { name });
      if (reloaded) console.log(`The running daemon reloaded ${name}'s accounts.`);
      return;
    }
    case "check": {
      if (!target) throw new Error("Usage: ssw plugin check <dir> [--url <url>]... [--state-dir <dir>]");
      const stateDir = option(rest, "--state-dir")[0];
      const results = await runConformance(resolve(target), { urls: option(rest, "--url"), ...(stateDir ? { stateDir: resolve(stateDir) } : {}) });
      if (json) console.log(JSON.stringify(results, null, 2));
      else for (const result of results) console.log(`${result.status === "pass" ? "ok  " : result.status === "skip" ? "skip" : "FAIL"}  ${result.name}${result.detail ? `: ${result.detail}` : ""}`);
      if (results.some((result) => result.status === "fail")) process.exitCode = 1;
      return;
    }
    default:
      throw new Error(`Unknown plugin command "${command}".\n\n${PLUGIN_USAGE}`);
  }
}

/** Doctor lines for installed plugins: files, state and accounts that need sign-in. */
export async function pluginDoctor(check: (label: string, ok: boolean, detail: string) => boolean): Promise<boolean> {
  const paths = resolvePaths();
  const installed = Object.values(readInstalled(paths));
  if (!installed.length) return true;
  let healthy = true;
  let status: PluginStatus[] | undefined;
  try {
    status = await daemon<PluginStatus[]>("plugins.list");
  } catch {
    status = undefined;
  }
  for (const plugin of installed) {
    const changed = verifyFiles(plugin);
    const live = status?.find((entry) => entry.name === plugin.name);
    const reason = live?.disabledReason ?? plugin.disabledReason;
    if (changed.length) healthy &&= check(`Plugin ${plugin.name}`, false, `files changed since installation (${changed.slice(0, 3).join(", ")}); run "ssw plugin install <dir>" again`);
    else if (live?.error) healthy &&= check(`Plugin ${plugin.name}`, false, live.error);
    else if (!plugin.enabled) {
      if (reason) healthy &&= check(`Plugin ${plugin.name}`, false, `disabled: ${reason}; fix it, then run "ssw plugin enable ${plugin.name}"`);
      else check(`Plugin ${plugin.name}`, true, `${plugin.version}, disabled`);
    } else check(`Plugin ${plugin.name}`, true, `${plugin.version}, ${live ? live.state : "enabled"}`);
    for (const account of live?.accounts ?? []) {
      if (account.state !== "sign-in-required") continue;
      healthy &&= check(`Plugin ${plugin.name} account ${account.account}`, false,
        `sign-in required${account.message ? ` (${account.message})` : ""}; run "${live?.signIn ?? `ssw plugin run ${plugin.name} <sign-in command>`}"`);
    }
  }
  return healthy;
}
