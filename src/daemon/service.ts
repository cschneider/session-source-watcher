// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The launchd label and systemd unit name of the login service `ssw service install` writes. */
export const SERVICE_LABEL = "io.github.session-source-watcher";
export const SYSTEMD_UNIT = "session-source-watcher.service";

export type ServiceManager = "launchd" | "systemd";

/** Runs a service manager command; resolves with its exit code and output, never rejects. */
export type CommandRunner = (program: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export const runCommand: CommandRunner = (program, args) => new Promise((resolve) => {
  execFile(program, args, { timeout: 15_000 }, (error, stdout, stderr) => {
    const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0;
    resolve({ code, stdout: String(stdout), stderr: String(stderr) });
  });
});

export interface ServiceEnv {
  home?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  run?: CommandRunner;
}

/** Where the login service file lives on this platform; undefined where none is supported. */
export function serviceFile(env: ServiceEnv = {}): { manager: ServiceManager; path: string } | undefined {
  const home = env.home ?? homedir();
  const platform = env.platform ?? process.platform;
  if (platform === "darwin") return { manager: "launchd", path: join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`) };
  if (platform === "linux") return { manager: "systemd", path: join(home, ".config", "systemd", "user", SYSTEMD_UNIT) };
  return undefined;
}

/** The installed login service, from its file alone (no command): what `daemon.info` reports. */
export interface ServiceInfo {
  manager: ServiceManager;
  installed: boolean;
  path: string;
  /** Whether the service manager starts the daemon again after it exits on its own. */
  restartsAfterExit: boolean;
}

export function serviceInfo(env: ServiceEnv = {}): ServiceInfo | undefined {
  const file = serviceFile(env);
  if (!file) return undefined;
  const installed = existsSync(file.path);
  let restartsAfterExit = false;
  if (installed) {
    try {
      const text = readFileSync(file.path, "utf8");
      // launchd: KeepAlive true restarts after any exit; systemd: only Restart=always does.
      restartsAfterExit = file.manager === "launchd" ? /<key>KeepAlive<\/key>\s*<true\/>/.test(text) : /^\s*Restart\s*=\s*always\s*$/m.test(text);
    } catch {
      // Unreadable: report it installed without a restart policy.
    }
  }
  return { ...file, installed, restartsAfterExit };
}

export interface ServiceStatus extends ServiceInfo {
  /** Loaded in launchd, or `systemctl --user is-active` reports active. */
  active: boolean;
}

export async function serviceStatus(env: ServiceEnv = {}): Promise<ServiceStatus | undefined> {
  const info = serviceInfo(env);
  if (!info) return undefined;
  const run = env.run ?? runCommand;
  const active = info.manager === "launchd"
    ? (await run("launchctl", ["print", `gui/${env.uid ?? process.getuid?.() ?? 0}/${SERVICE_LABEL}`])).code === 0
    : (await run("systemctl", ["--user", "is-active", SYSTEMD_UNIT])).stdout.trim() === "active";
  return { ...info, active };
}

/**
 * Remove the login service: unload it (which ends a daemon it runs) and delete its file. Safe to
 * run again; afterwards the daemon runs on demand. Returns what was done, one line per step.
 */
export async function uninstallService(env: ServiceEnv = {}): Promise<string[]> {
  const status = await serviceStatus(env);
  if (!status) return ["Login services are supported on macOS and Linux; nothing to uninstall."];
  if (!status.installed && !status.active) return ["No login service is installed; the daemon runs on demand."];
  const run = env.run ?? runCommand;
  const done: string[] = [];
  if (status.manager === "launchd") {
    if (status.active) {
      const result = await run("launchctl", ["bootout", `gui/${env.uid ?? process.getuid?.() ?? 0}/${SERVICE_LABEL}`]);
      if (result.code !== 0) throw new Error(`launchctl bootout failed (${result.code}): ${result.stderr.trim() || result.stdout.trim()}`);
      done.push(`Unloaded ${SERVICE_LABEL} from launchd.`);
    }
  } else {
    const result = await run("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT]);
    if (result.code !== 0 && status.active) throw new Error(`systemctl --user disable --now failed (${result.code}): ${result.stderr.trim() || result.stdout.trim()}`);
    if (result.code === 0) done.push(`Disabled and stopped ${SYSTEMD_UNIT}.`);
  }
  if (status.installed) {
    rmSync(status.path, { force: true });
    done.push(`Removed ${status.path}.`);
    if (status.manager === "systemd") await run("systemctl", ["--user", "daemon-reload"]);
  }
  done.push("The daemon now runs on demand: adapters start it when they need it, and it exits after 10 minutes without watches or clients.");
  return done;
}
