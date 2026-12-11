// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { detectSupervisor, RESTART_EXIT_CODE, type Supervisor, type SupervisorInfo } from "../src/daemon/supervisor.js";
import type { DaemonInfo, DaemonShutdown } from "../src/protocol/methods.js";
import { FakeAdapter, ssw, startHarness, user, type Harness } from "./helpers.js";

/** A supervisor that records restarts and whether the daemon had released its lock and socket by then. */
class FakeSupervisor implements Supervisor {
  restarts: Array<{ lock: boolean; socket: boolean }> = [];
  paths: { lock: string; socket: string } | undefined;
  constructor(readonly info: SupervisorInfo) {}
  exitCode(restart: boolean): number {
    return restart && this.info.kind === "systemd" ? RESTART_EXIT_CODE : 0;
  }
  restart(): void {
    this.restarts.push({ lock: existsSync(this.paths!.lock), socket: existsSync(this.paths!.socket) });
  }
}

const waitFor = async (check: () => boolean, what: string, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

describe("daemon.stop and daemon.restart", () => {
  let h: Harness;
  let supervisor: FakeSupervisor;
  let stopped: number;

  async function start(info: SupervisorInfo): Promise<void> {
    supervisor = new FakeSupervisor(info);
    h = await startHarness(undefined, [], { supervisor });
    supervisor.paths = h.paths;
    stopped = 0;
    h.daemon.onStop = () => stopped++;
  }

  beforeEach(() => {
    stopped = 0;
  });

  afterEach(async () => {
    await h.cleanup();
  });

  it("refuses bound adapters, refuses a stop under launchd but restarts, and reports the supervisor in daemon.info", async () => {
    await start({ kind: "launchd", restart: "supervisor", restartsAfterStop: true });
    const adapter = await FakeAdapter.connect(h.paths);
    const cli = await user(h.paths);
    try {
      await assert.rejects(adapter.request("daemon.stop"), { code: -32001 });
      await assert.rejects(adapter.request("daemon.restart"), { code: -32001 });
      await assert.rejects(cli.request("daemon.stop"), (error: Error) => /login service, which macOS restarts\. To end it for good: ssw service uninstall/.test(error.message));
      assert.equal(stopped, 0);
      const info = await cli.request<DaemonInfo>("daemon.info");
      assert.deepEqual(info.supervisor, { kind: "launchd", restart: "supervisor", restartsAfterStop: true });
      assert.equal(stopped, 0);
      assert.equal((await cli.request<DaemonShutdown>("daemon.restart", { drainMs: 0 })).action, "restart", "a restart still works");
      await waitFor(() => stopped === 1, "restarted");
      assert.equal(supervisor.restarts.length, 1);
    } finally {
      adapter.close();
      cli.close();
    }
  });

  it("drains: takes no new leases, lets a read in progress commit, then stops without restarting", async () => {
    await start({ kind: "detached", restart: "respawn", restartsAfterStop: false });
    const cli = await user(h.paths);
    let release: () => void = () => {};
    let reading = false;
    h.source.duringRead = () => new Promise<void>((resolve) => {
      reading = true;
      release = resolve;
    });
    const adapter = await FakeAdapter.connect(h.paths);
    await adapter.request("watch.add", { source: "test://one" });
    const collecting = h.daemon.collector.tick();
    await waitFor(() => reading, "read in progress");
    const result = await cli.request<DaemonShutdown>("daemon.stop", { drainMs: 5000 });
    assert.equal(result.action, "stop");
    assert.equal(result.started, true);
    assert.equal(result.drainMs, 5000);
    await waitFor(() => h.daemon.collector.draining, "draining");
    assert.equal(await h.daemon.collector.tick(), 0, "no new leases while draining");
    const again = await cli.request<DaemonShutdown>("daemon.restart");
    assert.deepEqual([again.action, again.started], ["stop", false], "one planned stop at a time");
    assert.equal(stopped, 0, "waits for the read in progress");
    release();
    await collecting;
    await waitFor(() => stopped === 1, "stopped");
    assert.equal(h.source.reads, 1);
    assert.equal(supervisor.restarts.length, 0);
    assert.equal(h.daemon.exitCode, 0);
  });

  it("stops after the drain bound when a read never finishes, and restarts through the supervisor after releasing the lock and socket", async () => {
    await start({ kind: "systemd", restart: "supervisor", restartsAfterStop: false });
    const cli = await user(h.paths);
    h.source.duringRead = () => new Promise<void>(() => {});
    const adapter = await FakeAdapter.connect(h.paths);
    await adapter.request("watch.add", { source: "test://two" });
    void h.daemon.collector.tick();
    await waitFor(() => h.source.reads === 1, "read in progress");
    const started = Date.now();
    const result = await cli.request<DaemonShutdown>("daemon.restart", { drainMs: 100 });
    assert.equal(result.action, "restart");
    await waitFor(() => stopped === 1, "stopped");
    assert.ok(Date.now() - started < 3000, "bounded drain");
    assert.deepEqual(supervisor.restarts, [{ lock: false, socket: false }]);
    assert.equal(h.daemon.exitCode, RESTART_EXIT_CODE);
  });

  it("ssw stop reports a restart already in progress instead of a stop", async () => {
    await start({ kind: "detached", restart: "respawn", restartsAfterStop: false });
    let release: () => void = () => {};
    h.source.duringRead = () => new Promise<void>((resolve) => (release = resolve));
    const adapter = await FakeAdapter.connect(h.paths);
    await adapter.request("watch.add", { source: "test://three" });
    adapter.close();
    const collecting = h.daemon.collector.tick();
    await waitFor(() => h.source.reads === 1, "read in progress");
    const cli = await user(h.paths);
    assert.equal((await cli.request<DaemonShutdown>("daemon.restart", { drainMs: 10_000 })).action, "restart");
    cli.close();
    const result = await ssw(["stop", "--yes"], { SSW_STATE_DIR: h.dir });
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /A daemon restart \(pid \d+\) is already in progress; the stop was not started/);
    assert.doesNotMatch(result.stdout, /Stopped/);
    release();
    await collecting;
    await waitFor(() => stopped === 1, "restarted");
  });

  it("destroys a client socket that never closes, so a stop finishes", async () => {
    await start({ kind: "detached", restart: "respawn", restartsAfterStop: false });
    // A suspended client: it keeps its end open and never answers the daemon's close.
    const stuck = connect({ path: h.paths.socket, allowHalfOpen: true });
    stuck.on("error", () => {});
    await new Promise<void>((resolve) => stuck.once("connect", () => resolve()));
    stuck.pause();
    const cli = await user(h.paths);
    const started = Date.now();
    assert.equal((await cli.request<DaemonShutdown>("daemon.stop", { drainMs: 0 })).action, "stop");
    await waitFor(() => stopped === 1, "stopped despite the stuck client", 10_000);
    assert.ok(Date.now() - started < 8000, `stopped after ${Date.now() - started} ms`);
    stuck.destroy();
  });
});

describe("detectSupervisor", () => {
  it("recognizes services, detached starts and terminals", () => {
    assert.equal(detectSupervisor({ XPC_SERVICE_NAME: "io.github.session-source-watcher" }, false), "launchd");
    assert.equal(detectSupervisor({ INVOCATION_ID: "x", SYSTEMD_EXEC_PID: String(process.pid) }, false), "systemd");
    assert.equal(detectSupervisor({ INVOCATION_ID: "x", SYSTEMD_EXEC_PID: "1" }, false), "detached", "inherited from a service that started a client");
    assert.equal(detectSupervisor({ SSW_DAEMON_STARTED_BY: "client", XPC_SERVICE_NAME: "io.github.session-source-watcher" }, true), "detached");
    assert.equal(detectSupervisor({}, true), "foreground");
    assert.equal(detectSupervisor({ XPC_SERVICE_NAME: "com.apple.Terminal" }, false), "detached");
  });
});
