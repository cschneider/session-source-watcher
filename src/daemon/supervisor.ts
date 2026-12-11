// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";

import { SERVICE_LABEL, serviceInfo, type ServiceInfo } from "./service.js";

export { SERVICE_LABEL };

/** Set by whatever starts the daemon detached: `client` (an adapter or the CLI on demand), `detach` (`ssw daemon --detach`) or `restart`. */
export const STARTED_BY_ENV = "SSW_DAEMON_STARTED_BY";

/** systemd restarts a unit with `Restart=on-failure` only after an unclean exit; this one (EX_TEMPFAIL) asks for it. */
export const RESTART_EXIT_CODE = 75;

/**
 * What started the daemon, and so how it restarts:
 * - `launchd`: the macOS service (`KeepAlive`); it starts the daemon again after any exit, so a stop does not last.
 * - `systemd`: the Linux user service (`Restart=on-failure`); a restart exits with 75, a stop with 0.
 * - `detached`: started on demand by an adapter or the CLI, or by `ssw daemon --detach`; a restart spawns a new detached daemon.
 * - `foreground`: `ssw daemon` in a terminal; a restart continues detached, leaving the terminal.
 */
export type SupervisorKind = "launchd" | "systemd" | "detached" | "foreground";

export interface SupervisorInfo {
  kind: SupervisorKind;
  /** Who starts the new daemon on `daemon.restart`. */
  restart: "supervisor" | "respawn";
  /** Whether the supervisor starts the daemon again after `daemon.stop`. */
  restartsAfterStop: boolean;
  /** `startedBy` of a detached daemon, when its starter said. */
  startedBy?: string;
  /** The login service file of this platform (`ssw service install`), whether or not it started this daemon. */
  service?: ServiceInfo;
}

export interface Supervisor {
  readonly info: SupervisorInfo;
  /** The process exit code after a stop or restart. */
  exitCode(restart: boolean): number;
  /** After the daemon released its lock and socket on restart: start the next one if no supervisor will. */
  restart(): void;
}

export function detectSupervisor(env: NodeJS.ProcessEnv = process.env, interactive = process.stdin.isTTY === true): SupervisorKind {
  // A starter's mark comes first: a daemon an adapter started inherits the adapter's service environment.
  if (env[STARTED_BY_ENV]) return "detached";
  if (env["XPC_SERVICE_NAME"] === SERVICE_LABEL) return "launchd";
  if (env["INVOCATION_ID"] && (env["SYSTEMD_EXEC_PID"] === undefined || env["SYSTEMD_EXEC_PID"] === String(process.pid))) return "systemd";
  return interactive ? "foreground" : "detached";
}

/** The supervisor of this process: detected from its environment, respawning itself when nothing else restarts it. */
export function processSupervisor(stateDir: string, env: NodeJS.ProcessEnv = process.env, home?: string): Supervisor {
  const kind = detectSupervisor(env);
  const startedBy = env[STARTED_BY_ENV];
  const service = serviceInfo(home ? { home } : {});
  const info: SupervisorInfo = {
    kind,
    restart: kind === "launchd" || kind === "systemd" ? "supervisor" : "respawn",
    // A plist without KeepAlive would not restart, but launchd is assumed to when the file is unreadable or gone.
    restartsAfterStop: kind === "launchd" ? (service?.installed ? service.restartsAfterExit : true) : kind === "systemd" ? service?.restartsAfterExit ?? false : false,
    ...(startedBy ? { startedBy } : {}),
    ...(service ? { service } : {}),
  };
  return {
    info,
    exitCode: (restart) => (restart && kind === "systemd" ? RESTART_EXIT_CODE : 0),
    restart: () => {
      if (info.restart === "supervisor") return;
      const stderr = openSync(join(stateDir, "daemon.stderr.log"), "a", 0o600);
      try {
        const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
          detached: true, stdio: ["ignore", "ignore", stderr], env: { ...env, [STARTED_BY_ENV]: "restart" },
        });
        child.unref();
      } finally {
        closeSync(stderr);
      }
    },
  };
}

/** Why `daemon.stop` is refused: the login service would start the daemon again at once. */
export function stopRefusal(info: SupervisorInfo): string | undefined {
  if (!info.restartsAfterStop) return undefined;
  const who = info.kind === "launchd" ? "macOS" : "systemd";
  return `The watcher daemon runs as a login service, which ${who} restarts. To end it for good: ssw service uninstall`;
}
