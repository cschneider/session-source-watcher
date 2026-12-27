#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { githubHost, sourceName } from "../core/source.js";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { connectDaemon, daemonAbsent } from "../protocol/client.js";
import { shellCommand } from "./shell.js";
import type { Connection } from "../protocol/connection.js";
import type { ConnectionAuthorizeProgress, ConnectionAuthorizeStarted, ConnectionView, DaemonInfo, DaemonShutdown, PendingView, PruneResult, SourceEvidence, SourceView, WatchView } from "../protocol/methods.js";
import { activation, setActivation } from "../protocol/activation.js";
import { resolvePaths } from "../protocol/paths.js";
import { mappedAccount } from "../sources/github/api.js";
import { pluginCommand, pluginDoctor } from "./plugin.js";
import { stopRefusal } from "../daemon/supervisor.js";
import type { ServiceStatus } from "../daemon/service.js";

const USAGE = `Usage: ssw <command> [options]

Commands:
  daemon [--detach] [--no-idle-exit]   Run the watcher daemon
  status                               Daemon, collectors and budgets
  info                                 Daemon release, protocol, pid, uptime, settings and supervisor
  restart [--yes]                      Drain and restart the daemon; watches are kept
  stop [--yes]                         Drain and stop the daemon; adapters start it again on demand
  sessions                             Sessions known to the daemon
  list [--session <id>]                Watches of a session
  read <url> [--json]                  Read typed evidence without adding a watch
  add <url> [--session <id>] [--changes a,b] [--reason <text>] [--no-post-merge-ci]
  pause <watch> [--session <id>]       Pause a watch
  resume <watch> [--session <id>]      Resume a watch
  remove <watch> [--session <id>]      Remove a watch; agents cannot re-add it
  pending [--session <id>]             Updates awaiting delivery and delivery gaps
  prune [--apply] [--session <id>] [--source <url|watch>] [--older-than <7d>]
                                       List (or with --apply remove, undoable) watches of
                                       archived, done or gone sessions and finished watches
  accounts [set <scope> <login> | clear <scope>]
                                       GitHub CLI account per host or host/owner
  sources [enable|disable|accounts-reload <id>]
                                       Sources (github and plugins); enable, disable or
                                       retry reads after a sign-in
  connections [authorize <id>]         One row per source and account: auth, budget, watches;
                                       authorize signs a connection in and waits until done
  plugin <install|enable|disable|remove|list|run|check> ...
                                       Source plugins; see "ssw plugin help"
  enable                               Let Copilot sessions use the watcher
  disable                              Stop new Copilot sessions from using the watcher
  doctor                               Check credentials, socket and daemon
  service install|uninstall|status     Start the daemon at login, go back to on-demand
                                       starts, or show whether the login service runs

Add --json to print raw results.`;

const script = fileURLToPath(import.meta.url);
const daemonCommand = [process.execPath, script, "daemon"];

async function user(): Promise<Connection> {
  const { connection } = await connectDaemon({ role: "cli", client: "ssw", daemonCommand });
  return connection;
}

async function confirm(question: string): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("This command acts with your authority and needs an interactive terminal to confirm.");
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
  rl.close();
  if (answer !== "y" && answer !== "yes") throw new Error("Cancelled.");
}

function printWatches(result: { watches: WatchView[]; removed: Array<{ source: string; removedBy: string; removedAt: string | null }> }): void {
  if (!result.watches.length) console.log("No watches.");
  for (const watch of result.watches) {
    const pending = watch.pending ? ` · ${watch.pending} pending` : "";
    console.log(`${watch.label}  ${sourceName(watch.source)}  [${watch.state}, ${watch.health}]${pending}${watch.problem ? `  no access: ${watch.problem.message}` : ""}`);
    const origin = watch.origin === "agent" ? `added by agent${watch.reason ? `: "${watch.reason}"` : ""}` : "added by you";
    const until = watch.until.length ? ` · until ${watch.until.join(" or ")}` : "";
    const expires = watch.expiresAt ? ` · expires ${watch.expiresAt}` : "";
    console.log(`      ${watch.changes.join(", ")} · ${origin}${until}${expires}`);
    console.log(`      coverage ${watch.coverage}`);
    if (watch.postMergeCI) console.log(`      Post-merge CI: ${watch.postMergeCI.label}${watch.postMergeCI.url ? ` · ${watch.postMergeCI.url}` : ""}`);
  }
  for (const removed of result.removed) console.log(`removed: ${removed.source} (by ${removed.removedBy}, ${removed.removedAt ?? "?"})`);
}

function printPending(view: PendingView): void {
  if (!view.events.length && !view.packets.length) console.log("Nothing pending.");
  for (const packet of view.packets) console.log(`message ${packet.id}  ${packet.state}${packet.closeReason ? ` (${packet.closeReason})` : ""}  ${packet.title}`);
  for (const event of view.events) {
    const s = event.summary;
    const text = [s["what"], s["detail"], s["actor"] ? `@${String(s["actor"])}` : ""].filter(Boolean).join(" · ");
    console.log(`${event.id}  ${event.watch}  ${event.state}  ${event.urgency}  ${text}`);
  }
}

async function runDaemon(detach: boolean, idleExit: boolean): Promise<void> {
  const paths = resolvePaths();
  if (detach) {
    const child = spawn(process.execPath, [script, "daemon", ...(idleExit ? [] : ["--no-idle-exit"])], {
      detached: true, stdio: "ignore", env: { ...process.env, SSW_DAEMON_STARTED_BY: "detach" },
    });
    child.unref();
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        (await connectDaemon({ role: "cli", client: "ssw" })).connection.close();
        console.log(`Daemon running; socket ${paths.socket}`);
        return;
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  }
  // Loaded lazily: only the daemon needs the store and the sources.
  const { AlreadyRunning, Daemon } = await import("../daemon/daemon.js");
  const { defaultBuiltIns, defaultSources } = await import("./sources.js");
  let daemon: InstanceType<typeof Daemon>;
  try {
    daemon = new Daemon({ paths, sources: defaultSources(), builtIns: defaultBuiltIns(), idleExitMs: idleExit ? 10 * 60_000 : 0 });
    await daemon.start();
  } catch (error) {
    if (error instanceof AlreadyRunning) {
      console.error(error.message);
      process.exitCode = 0;
      return;
    }
    throw error;
  }
  daemon.onStop = () => process.exit(daemon.exitCode);
  const stop = () => void daemon.stop();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

/** `ssw restart` and `ssw stop`: never starts a daemon to stop it. */
async function shutdownDaemon(restart: boolean, yes: boolean, json: boolean): Promise<void> {
  const paths = resolvePaths();
  let connection: Connection;
  try {
    connection = (await connectDaemon({ role: "cli", client: "ssw" })).connection;
  } catch (error) {
    // Only a confirmed absent daemon is a no-op; permissions, authentication and the like are errors.
    if (!daemonAbsent(error)) throw error;
    if (json) console.log(JSON.stringify({ action: restart ? "restart" : "stop", running: false, socket: paths.socket }, null, 2));
    else console.log(`The daemon is not running (socket ${paths.socket}).`);
    return;
  }
  let result: DaemonShutdown;
  try {
    const info = await connection.request<DaemonInfo>("daemon.info");
    const supervisor = info.supervisor;
    const refusal = !restart && supervisor ? stopRefusal(supervisor) : undefined;
    if (refusal) throw new Error(refusal);
    const how = restart
      ? supervisor?.restart === "supervisor" ? `${supervisor.kind} starts it again` : "it starts its successor detached"
      : "connected adapters start it again when they need it";
    if (!yes) await confirm(`${restart ? "Restart" : "Stop"} the watcher daemon ${info.release} (pid ${info.pid}, ${info.clients - 1} other clients)? ${how[0]!.toUpperCase()}${how.slice(1)}.`);
    result = await connection.request<DaemonShutdown>(restart ? "daemon.restart" : "daemon.stop");
  } finally {
    connection.close();
  }
  const requested = restart ? "restart" : "stop";
  if (result.action !== requested) {
    throw new Error(`A daemon ${result.action} (pid ${result.pid}) is already in progress; the ${requested} was not started. Run "ssw ${requested}" again once it has finished.`);
  }
  // Wait for the old process to exit, then, on restart, for its successor.
  const deadline = Date.now() + result.drainMs + 15_000;
  const alive = () => {
    try {
      process.kill(result.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  while (alive() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
  if (alive()) throw new Error(`The daemon (pid ${result.pid}) is still running after ${Math.round((result.drainMs + 15_000) / 1000)} s; see ${paths.log}.`);
  let next: DaemonInfo | undefined;
  while (restart && !next && Date.now() < deadline) {
    try {
      const reconnected = (await connectDaemon({ role: "cli", client: "ssw" })).connection;
      try {
        next = await reconnected.request<DaemonInfo>("daemon.info");
      } finally {
        reconnected.close();
      }
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  if (json) console.log(JSON.stringify({ ...result, ...(next ? { next: { pid: next.pid, release: next.release } } : {}) }, null, 2));
  else if (!restart) console.log(`Stopped the daemon (pid ${result.pid}).`);
  else if (next) console.log(`Restarted the daemon: pid ${result.pid} -> ${next.pid}, release ${next.release}.`);
  if (restart && !next) throw new Error(`The daemon stopped but no new daemon answered; see ${paths.log} and ${join(paths.stateDir, "daemon.stderr.log")}.`);
}

function describeService(status: ServiceStatus | undefined): string {
  if (!status) return "Login services are supported on macOS and Linux; the daemon runs on demand.";
  if (!status.installed && !status.active) return `No login service is installed (${status.path}); the daemon runs on demand.`;
  return `Login service (${status.manager}): ${status.installed ? `installed at ${status.path}` : "file missing"}, ${status.active ? "active" : "not active"}${status.restartsAfterExit ? `, restarted by ${status.manager} after any exit` : ""}.`;
}

/** Failed `check` lines of the current `ssw doctor` run. */
let failedChecks = 0;

function check(label: string, ok: boolean, detail: string): boolean {
  if (!ok) failedChecks++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${label}: ${detail}`);
  return ok;
}

/** Show or change github-accounts.json, which selects the GitHub CLI account per host, owner or repository. */
function accounts(args: string[]): void {
  const paths = resolvePaths();
  const file = join(paths.stateDir, "github-accounts.json");
  let map: Record<string, string> = {};
  try {
    map = (JSON.parse(readFileSync(file, "utf8")) as { accounts?: Record<string, string> }).accounts ?? {};
  } catch {
    map = {};
  }
  const [action, scope, login] = args;
  if (action === "set" || action === "clear") {
    if (!scope || !/^[\w.-]+(\/[\w.-]+){0,2}$/.test(scope)) throw new Error("Scope must be host, host/owner or host/owner/repo, e.g. github.com/my-org");
    if (action === "set") {
      if (!login || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(login)) throw new Error("Usage: ssw accounts set <scope> <login>");
      map[scope.toLowerCase()] = login;
    } else delete map[scope.toLowerCase()];
    mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify({ accounts: map }, null, 2)}\n`, { mode: 0o600 });
  } else if (action !== undefined) {
    throw new Error("Usage: ssw accounts [set <scope> <login> | clear <scope>]");
  }
  const entries = Object.entries(map);
  if (!entries.length) console.log("No account mappings; each host uses the GitHub CLI's active account.");
  for (const [key, value] of entries.sort()) console.log(`${key}  ${value}`);
}

async function doctor(): Promise<void> {
  const paths = resolvePaths();
  // Every check runs, whatever failed before it; the exit code reflects all of them.
  failedChecks = 0;
  const state = activation(paths, dirname(script));
  check("Activation", true, state.active ? `on (${state.reason})` : `off (${state.reason}); run "ssw enable" to turn it on`);
  const [major, minor] = process.versions.node.split(".").map(Number) as [number, number];
  check("Node.js", major > 22 || (major === 22 && minor >= 13), process.versions.node);
  try {
    const mode = statSync(paths.stateDir).mode & 0o777;
    check("State directory", (mode & 0o077) === 0, `${paths.stateDir} (mode ${mode.toString(8)})`);
  } catch {
    check("State directory", true, `${paths.stateDir} (created on first start)`);
  }
  // Check every host and account in use: github.com, hosts of watched sources and mapped accounts.
  const targets = new Map<string, string | undefined>([["github.com", mappedAccount("github.com", undefined)]]);
  try {
    const map = (JSON.parse(readFileSync(join(paths.stateDir, "github-accounts.json"), "utf8")) as { accounts?: Record<string, string> }).accounts ?? {};
    for (const [scope, login] of Object.entries(map)) targets.set(`${scope.split("/")[0]}|${login}`, login);
  } catch {
    // No mappings.
  }
  let status: { watches: number; sessions: number; release?: string; overdueCollectors?: number;
    connectionProblems?: Array<{ id: string; label: string; state: string; message: string | null; since: string; fix: string | null }>; collectors: Array<{ source: string; type?: string; state?: string; health: string; overdue?: boolean; error: string | null }> } | undefined;
  try {
    const { connection } = await connectDaemon({ role: "cli", client: "ssw-doctor", startTimeoutMs: 1 });
    status = (await connection.request<Record<string, unknown>>("status")) as typeof status;
    connection.close();
  } catch {
    status = undefined;
  }
  for (const collector of status?.collectors ?? []) {
    const host = githubHost(collector);
    if (host && ![...targets.keys()].some((key) => key.split("|")[0] === host)) targets.set(host, mappedAccount(host, undefined));
  }
  for (const [key, login] of targets) {
    const host = key.split("|")[0]!;
    const ok = !!process.env["SSW_GITHUB_TOKEN"] || (await new Promise<boolean>((resolve) =>
      execFile("gh", ["auth", "token", "--hostname", host, ...(login ? ["--user", login] : [])], { timeout: 10_000 }, (error, stdout) => resolve(!error && !!stdout.trim())),
    ));
    const who = login ? `${login} on ${host}` : host;
    const required = host !== "github.com" || !!login;
    if (ok) check("GitHub CLI credentials", true, `gh auth token works for ${who}`);
    else if (required) check("GitHub CLI credentials", false, `none for ${who}; run "gh auth login --hostname ${host}"`);
    else check("GitHub CLI credentials", true, `none for ${host} (only needed to watch its pull requests, issues and branches)`);
  }
  await pluginDoctor(check);
  {
    const { serviceStatus } = await import("../daemon/service.js");
    const service = await serviceStatus();
    // Installed but not loaded means the daemon does not start at login as intended.
    const ok = !service || !service.installed || service.active;
    check("Login service", ok, `${describeService(service)}${ok ? "" : ` Load it again with "ssw service install", or remove it with "ssw service uninstall".`}`);
  }
  if (status) {
    check("Daemon", true, `release ${status.release ?? "unknown"}, ${status.watches} active watches, ${status.sessions} connected sessions`);
    if (status.overdueCollectors) {
      console.log(`warn  Overdue collectors: ${status.overdueCollectors} due for longer than their cadence with no read in progress`);
      for (const collector of status.collectors) if (collector.overdue) console.log(`warn  Overdue ${collector.source}`);
    }
    for (const problem of status.connectionProblems ?? []) {
      const what = problem.state === "denied" ? "access denied" : "needs sign-in";
      check(`Connection ${problem.id}`, false,
        `${what} since ${problem.since}${problem.fix ? `; run "${problem.fix}"` : problem.message ? `: ${problem.message}` : ""}`);
    }
    for (const collector of status.collectors) {
      if (collector.state === "idle" || collector.state === "disabled") continue;
      check(`Collector ${collector.source}`, collector.health !== "blocked", collector.error ?? collector.health);
    }
  } else {
    check("Daemon", true, `not running; it starts on demand (socket ${paths.socket})`);
  }
  if (failedChecks) {
    console.log(`${failedChecks} ${failedChecks === 1 ? "check" : "checks"} failed.`);
    process.exitCode = 1;
  }
}

function installService(): void {
  const label = "io.github.session-source-watcher";
  if (process.platform === "darwin") {
    const path = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
    mkdirSync(dirname(path), { recursive: true });
    const args = [process.execPath, script, "daemon", "--no-idle-exit"].map((arg) => `    <string>${arg}</string>`).join("\n");
    writeFileSync(
      path,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
`,
    );
    console.log(`Wrote ${path}\nLoad it with: launchctl bootstrap gui/$(id -u) ${path}`);
    return;
  }
  if (process.platform === "linux") {
    const path = join(homedir(), ".config", "systemd", "user", "session-source-watcher.service");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `[Unit]
Description=Session source watcher

[Service]
ExecStart=${process.execPath} ${script} daemon --no-idle-exit
Restart=on-failure

[Install]
WantedBy=default.target
`,
    );
    console.log(`Wrote ${path}\nEnable it with: systemctl --user enable --now session-source-watcher`);
    return;
  }
  throw new Error("Service installation is supported on macOS and Linux.");
}

async function main(argv: string[]): Promise<void> {
  // Plugin commands pass their own arguments through, such as an interactive command's flags.
  if (argv[0] === "plugin") return pluginCommand(argv.slice(1));
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      session: { type: "string" },
      changes: { type: "string" },
      reason: { type: "string" },
      json: { type: "boolean" },
      apply: { type: "boolean" },
      source: { type: "string" },
      "older-than": { type: "string" },
      detach: { type: "boolean" },
      "no-idle-exit": { type: "boolean" },
      "no-post-merge-ci": { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, argument] = positionals;
  const out = (result: unknown, human: (value: never) => void) => (values.json ? console.log(JSON.stringify(result, null, 2)) : human(result as never));
  const session = values.session;

  switch (command) {
    case undefined:
    case "help":
      console.log(USAGE);
      return;
    case "daemon":
      return runDaemon(!!values.detach, !values["no-idle-exit"]);
    case "doctor":
      return doctor();
    case "accounts":
      return accounts(positionals.slice(1));
    case "enable":
    case "disable":
      setActivation(resolvePaths(), command === "enable");
      console.log(
        command === "enable"
          ? "Enabled. New Copilot sessions use the watcher; running sessions pick it up after a restart."
          : "Disabled. New Copilot sessions start without the watcher; existing watches are kept and resume after ssw enable.",
      );
      return;
    case "service":
      if (argument === "install") return installService();
      if (argument === "uninstall") {
        const { uninstallService } = await import("../daemon/service.js");
        for (const line of await uninstallService()) console.log(line);
        return;
      }
      if (argument === "status") {
        const { serviceStatus } = await import("../daemon/service.js");
        const status = await serviceStatus();
        if (values.json) console.log(JSON.stringify(status ?? null, null, 2));
        else console.log(describeService(status));
        return;
      }
      throw new Error("Usage: ssw service install|uninstall|status");
    case "restart":
    case "stop":
      if (argument) throw new Error(`Usage: ssw ${command} [--yes]`);
      return shutdownDaemon(command === "restart", !!values.yes, !!values.json);
  }

  const connection = await user();
  try {
    switch (command) {
      case "info":
        out(await connection.request("daemon.info"), (s: Record<string, unknown>) => console.log(JSON.stringify(s, null, 2)));
        break;
      case "status":
        out(await connection.request("status"), (s: Record<string, unknown>) => console.log(JSON.stringify(s, null, 2)));
        break;
      case "sessions":
        out(await connection.request("sessions.list"), (rows: Array<Record<string, unknown>>) => {
          if (!rows.length) console.log("No sessions.");
          for (const row of rows) console.log(`${String(row["id"])}  ${String(row["harness"])}  ${String(row["status"])}  ${String(row["watches"])} watches  ${String(row["label"] ?? row["session"])}`);
        });
        break;
      case "list":
        out(await connection.request("watch.list", { session }), printWatches);
        break;
      case "sources": {
        if (!argument || argument === "list") {
          out(await connection.request<SourceView[]>("sources.list"), printSources);
          break;
        }
        const id = positionals[2];
        const methods: Record<string, string> = { enable: "sources.enable", disable: "sources.disable", "accounts-reload": "sources.accountsReload" };
        const method = methods[argument];
        if (!method || !id || positionals.length !== 3) throw new Error("Usage: ssw sources [enable|disable|accounts-reload <id>]");
        out(await connection.request(method, { id }), (result: unknown) =>
          argument === "accounts-reload" ? console.log(JSON.stringify(result)) : printSources([result as SourceView]));
        break;
      }
      case "connections":
        if (argument === "authorize") {
          const id = positionals[2];
          if (!id || positionals.length !== 3) throw new Error("Usage: ssw connections authorize <id>");
          await authorizeConnection(connection, id, !!values.json);
          break;
        }
        if (argument) throw new Error("Usage: ssw connections [authorize <id>]");
        out(await connection.request<ConnectionView[]>("connections.list"), printConnections);
        break;
      case "read": {
        if (!argument || positionals.length !== 2) throw new Error("Usage: ssw read <url> [--json]");
        // Two 30 s resolution phases, a provider read of up to 120 s, and IPC overhead.
        const evidence = await connection.request<SourceEvidence>("source.read", { source: argument }, 185_000);
        out(evidence, (result: SourceEvidence) => console.log(JSON.stringify(result, null, 2)));
        break;
      }
      case "pending":
        out(await connection.request("watch.pending", { session }), printPending);
        break;
      case "add": {
        if (!argument) throw new Error("Usage: ssw add <url> [--session <id>]");
        await confirm(`Watch ${argument}${session ? ` for session ${session}` : ""}?`);
        const params: Record<string, unknown> = { session, source: argument };
        if (values.changes) params["changes"] = values.changes.split(",").map((change) => change.trim());
        if (values.reason) params["reason"] = values.reason;
        if (values["no-post-merge-ci"]) params["policy"] = { postMergeCI: false };
        out(await connection.request("watch.add", params), (watch: WatchView) => console.log(`Watching ${watch.label}: ${sourceName(watch.source)}`));
        break;
      }
      case "pause":
      case "resume":
      case "remove": {
        if (!argument) throw new Error(`Usage: ssw ${command} <watch> [--session <id>]`);
        await confirm(`${command[0]!.toUpperCase()}${command.slice(1)} ${argument}?`);
        out(await connection.request(`watch.${command}`, { session, watch: argument }), (result: unknown) => console.log(JSON.stringify(result)));
        break;
      }
      case "prune": {
        const params = { session, source: values.source, olderThan: values["older-than"] };
        const preview = await connection.request<PruneResult>("watch.prune", { ...params, dryRun: true });
        const total = Object.values(preview.candidates).reduce((n, list) => n + list.length, 0);
        if (!values.apply || !total) {
          out(preview, printPrune);
          break;
        }
        printPrune(preview, false);
        await confirm(`Remove these ${total} watches?`);
        // Only the watches shown and confirmed; one that became eligible meanwhile stays.
        const watches = Object.values(preview.candidates).flat().map((candidate) => candidate.watch);
        out(await connection.request<PruneResult>("watch.prune", { ...params, dryRun: false, watches }), (result: PruneResult) =>
          console.log(`Removed ${result.removed} watches; each can be restored for a minute.`));
        break;
      }
      default:
        throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
    }
  } finally {
    connection.close();
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

/** Start a sign-in and print its steps until it is done or failed; Ctrl-C cancels it. */
async function authorizeConnection(connection: Connection, id: string, json: boolean): Promise<void> {
  let authorization: string | undefined;
  const early: ConnectionAuthorizeProgress[] = [];
  let finish: (step: ConnectionAuthorizeProgress["step"]) => void = () => {};
  let ended = false;
  const finished = new Promise<ConnectionAuthorizeProgress["step"]>((resolve) => (finish = resolve));
  const show = (progress: ConnectionAuthorizeProgress) => {
    const { step } = progress;
    if (json) console.log(JSON.stringify(progress));
    else if (step.kind === "device_code") console.log(`Open ${step.verificationUri} and enter the code ${step.userCode} (expires ${new Date(step.expiresAt).toISOString()}).`);
    else if (step.kind === "browser") console.log(`Open ${step.url}`);
    else if (step.kind === "command") console.log(`${step.label ? `${step.label}\n` : ""}Run in a terminal: ${shellCommand(step.argv)}`);
    else if (step.kind === "waiting") console.log(step.message);
    else if (step.kind === "done") console.log(`Signed in: ${progress.id}`);
    else console.log(`Sign-in failed: ${step.message}`);
    if (step.kind === "done" || step.kind === "failed") {
      ended = true;
      finish(step);
    }
  };
  connection.onNotification = (method, params) => {
    if (method !== "connection.authorize.progress") return;
    const progress = params as ConnectionAuthorizeProgress;
    if (authorization === undefined) early.push(progress);
    else if (progress.authorization === authorization) show(progress);
  };
  const started = await connection.request<ConnectionAuthorizeStarted>("connections.authorize", { id });
  authorization = started.authorization;
  for (const progress of early.splice(0)) if (progress.authorization === authorization) show(progress);
  const cancel = () => void connection.request("connections.authorize.cancel", { id: started.id }).catch(() => {});
  process.once("SIGINT", cancel);
  // Shown like any failed step, unless the sign-in already ended.
  connection.onClose(() => {
    if (!ended) show({ id: started.id, authorization: started.authorization, step: { kind: "failed", message: "The daemon closed the connection" } });
  });
  try {
    const last = await finished;
    if (last.kind === "failed") process.exitCode = 1;
  } finally {
    process.off("SIGINT", cancel);
  }
}

function printSources(sources: SourceView[]): void {
  for (const source of sources) {
    const version = source.version ? ` ${source.version}` : "";
    console.log(`${source.id}${version}  ${source.kind}  [${source.state}]  ${source.connections} connections  ${source.types.join(", ")}`);
    if (source.disabledReason) console.log(`      disabled: ${source.disabledReason}`);
    if (source.error) console.log(`      error: ${source.error}`);
  }
}

function printConnections(connections: ConnectionView[]): void {
  if (!connections.length) {
    console.log("No connections.");
    return;
  }
  const rows = connections.map((c) => {
    const totals = { active: 0, sleeping: 0, idle: 0, done: 0, disabled: 0, blocked: 0, degraded: 0, overdue: 0 };
    for (const counts of Object.values(c.counts.byType)) for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += counts[key];
    const state = [`${totals.active} active`, `${totals.sleeping} sleeping`, `${totals.idle} idle`, `${totals.done} done`,
      ...(["disabled", "blocked", "degraded", "overdue"] as const).filter((key) => totals[key]).map((key) => `${totals[key]} ${key}`)].join(", ");
    const budget = c.budget ? `${c.budget.remaining ?? "?"}/${c.budget.limit ?? "?"}` : "-";
    return [c.id, c.auth.state, String(c.watches), budget, state];
  });
  const header = ["CONNECTION", "AUTH", "WATCHES", "BUDGET", "COLLECTORS"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
  for (const row of [header, ...rows]) console.log(row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  "));
  for (const c of connections) if (c.auth.message && c.auth.state !== "ready") console.log(`${c.id}: ${c.auth.message}`);
  for (const c of connections) if (c.problem?.fix) console.log(`${c.id}: ${c.problem.state === "denied" ? "access denied" : "needs sign-in"} since ${c.problem.since}; fix: ${c.problem.fix}`);
}

function printPrune(result: PruneResult, hint = true): void {
  const reasons = Object.entries(result.candidates);
  if (!reasons.length) {
    console.log("Nothing to prune.");
    return;
  }
  for (const [reason, list] of reasons) {
    console.log(`${reason} (${list.length})`);
    for (const c of list) console.log(`  ${c.watch}  ${c.state}${c.endReason ? ` (${c.endReason})` : ""}  since ${c.since}  ${c.source}  session ${c.session}`);
  }
  if (result.dryRun && hint) console.log("Dry run; add --apply to remove them.");
}
