// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import { accessSync, closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "node:net";
import { proof, PROTOCOL_VERSION, readSecret, type Role } from "./auth.js";
import { Connection } from "./connection.js";
import { olderRelease } from "../core/version.js";
import { resolvePaths, type Paths } from "./paths.js";

export interface ConnectOptions {
  role: Role;
  client: string;
  paths?: Paths;
  /** Command that starts the daemon when no socket is reachable. */
  daemonCommand?: readonly string[];
  startTimeoutMs?: number;
}

export interface Welcome {
  protocol: number;
  connectionId: string;
  /** Release of the daemon; absent before 0.1.10. */
  release?: string;
}

function openSocket(path: string): Promise<Connection> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    socket.once("connect", () => resolve(new Connection(socket)));
    socket.once("error", reject);
  });
}

async function handshake(connection: Connection, paths: Paths, role: Role, client: string): Promise<Welcome> {
  const nonce = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Daemon sent no challenge")), 5000);
    connection.onNotification = (method, params) => {
      if (method === "challenge") {
        clearTimeout(timer);
        resolve(String((params as { nonce?: unknown })?.nonce ?? ""));
      }
    };
    connection.onClose(() => reject(new Error("Daemon closed the connection")));
  });
  connection.onNotification = () => {};
  const secret = readSecret(paths.secret);
  return connection.request<Welcome>("hello", {
    protocol: PROTOCOL_VERSION,
    role,
    client,
    proof: proof(secret, nonce, role, client),
  });
}

/** Start the daemon detached; its stderr goes to daemon.stderr.log for diagnosis. */
export function startDaemon(command: readonly string[], paths: Paths): Promise<void> {
  const [program, ...args] = command;
  if (!program) return Promise.reject(new Error("No daemon command configured"));
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const stderr = openSync(join(paths.stateDir, "daemon.stderr.log"), "a", 0o600);
  return new Promise<void>((resolve, reject) => {
    const child = spawn(program, args, { detached: true, stdio: ["ignore", "ignore", stderr], env: { ...process.env, SSW_DAEMON_STARTED_BY: "client" } });
    child.once("error", (error) => reject(Object.assign(new Error(`Could not start "${command.join(" ")}": ${error.message}`), { code: (error as NodeJS.ErrnoException).code })));
    child.once("spawn", () => resolve());
    child.unref();
  }).finally(() => closeSync(stderr));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function accessError(error: unknown, paths: Paths): Error | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code !== "EACCES" && code !== "EPERM") return undefined;
  return new Error(
    `Watcher access denied (${code}): ${error instanceof Error ? error.message : String(error)}. ` +
    `Check filesystem and sandbox permissions for ${paths.stateDir} and ${paths.runtimeDir}; ` +
    "the watcher cannot override those permissions.",
  );
}

/** Whether a `connectDaemon` failure (without a daemon command) means no daemon is running: no secret, no socket, or nobody listening. */
export function daemonAbsent(error: unknown): boolean {
  const cause = (error as { cause?: unknown } | undefined)?.cause;
  if (cause instanceof Error && cause.message === "no secret") return true;
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ECONNREFUSED";
}

/** Connect and authenticate, starting the daemon if needed. */
export async function connectDaemon(options: ConnectOptions): Promise<{ connection: Connection; welcome: Welcome }> {
  const paths = options.paths ?? resolvePaths();
  let started = false;
  const deadline = Date.now() + (options.startTimeoutMs ?? 5000);
  let delay = 100;
  for (;;) {
    try {
      try {
        accessSync(paths.secret);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        throw new Error("no secret");
      }
      const connection = await openSocket(paths.socket);
      const welcome = await handshake(connection, paths, options.role, options.client);
      return { connection, welcome };
    } catch (error) {
      const denied = accessError(error, paths);
      if (denied) throw denied;
      if (!options.daemonCommand) throw new Error(`The watcher daemon is not reachable at ${paths.socket}: ${String(error)}`, { cause: error });
      if (!started) {
        started = true;
        try {
          await startDaemon(options.daemonCommand, paths);
        } catch (startError) {
          throw accessError(startError, paths) ?? startError;
        }
      }
      if (Date.now() > deadline) {
        throw new Error(
          `The watcher daemon did not start within the timeout (command: ${options.daemonCommand.join(" ")}; see ${join(paths.stateDir, "daemon.stderr.log")}). Run "ssw doctor".`,
        );
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 1000);
    }
  }
}

/**
 * A daemon from an older release lacks what a newer adapter relies on (new methods, fixes), and
 * updating the adapter's bundled files does not restart it. Stop it, so the caller's reconnect
 * starts its own release. Newer and development daemons are left alone. Returns whether it
 * stopped one; the caller closes nothing else and should connect again.
 */
export async function stopOlderDaemon(release: string | undefined, connection: Connection, paths: Paths, own: string): Promise<boolean> {
  if (!olderRelease(release, own)) return false;
  let pid = 0;
  try {
    pid = Number(readFileSync(paths.lock, "utf8").trim());
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  connection.close();
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return true;
  }
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}
