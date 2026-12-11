// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { serviceInfo, serviceStatus, uninstallService, type CommandRunner } from "../src/daemon/service.js";
import { processSupervisor, stopRefusal } from "../src/daemon/supervisor.js";

const homes: string[] = [];
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "ssw-home-"));
  homes.push(dir);
  return dir;
}

/** A fake launchctl/systemctl: records calls; `loaded` is what the service manager has. */
function fake(loaded: boolean): { run: CommandRunner; calls: string[]; loaded: () => boolean } {
  let state = loaded;
  const calls: string[] = [];
  const run: CommandRunner = async (program, args) => {
    calls.push([program, ...args].join(" "));
    if (program === "launchctl" && args[0] === "print") return { code: state ? 0 : 113, stdout: "", stderr: state ? "" : "Could not find service" };
    if (program === "launchctl" && args[0] === "bootout") {
      if (!state) return { code: 3, stdout: "", stderr: "No such process" };
      state = false;
      return { code: 0, stdout: "", stderr: "" };
    }
    if (program === "systemctl" && args[1] === "is-active") return { code: state ? 0 : 3, stdout: state ? "active\n" : "inactive\n", stderr: "" };
    if (program === "systemctl" && args[1] === "disable") {
      state = false;
      return { code: 0, stdout: "", stderr: "" };
    }
    if (program === "systemctl" && args[1] === "daemon-reload") return { code: 0, stdout: "", stderr: "" };
    throw new Error(`unexpected ${program} ${args.join(" ")}`);
  };
  return { run, calls, loaded: () => state };
}

const PLIST = `<plist><dict><key>Label</key><string>io.github.session-source-watcher</string><key>KeepAlive</key><true/></dict></plist>`;

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

describe("login service", () => {
  it("uninstalls the launchd service: bootout, then the plist; idempotent", async () => {
    const dir = home();
    const plist = join(dir, "Library", "LaunchAgents", "io.github.session-source-watcher.plist");
    write(plist, PLIST);
    const launchctl = fake(true);
    const env = { home: dir, platform: "darwin" as const, uid: 501, run: launchctl.run };
    const status = await serviceStatus(env);
    assert.deepEqual(status, { manager: "launchd", path: plist, installed: true, restartsAfterExit: true, active: true });

    const lines = await uninstallService(env);
    assert.ok(launchctl.calls.includes("launchctl bootout gui/501/io.github.session-source-watcher"));
    assert.equal(existsSync(plist), false);
    assert.match(lines.join("\n"), /Unloaded[\s\S]*Removed[\s\S]*runs on demand/);
    assert.equal((await serviceStatus(env))?.active, false);

    launchctl.calls.length = 0;
    assert.deepEqual(await uninstallService(env), ["No login service is installed; the daemon runs on demand."]);
    assert.ok(!launchctl.calls.some((call) => call.includes("bootout")), "nothing to unload");
  });

  it("unloads a loaded launchd job whose plist is already gone", async () => {
    const launchctl = fake(true);
    const lines = await uninstallService({ home: home(), platform: "darwin", uid: 501, run: launchctl.run });
    assert.equal(launchctl.loaded(), false);
    assert.match(lines[0]!, /Unloaded/);
  });

  it("uninstalls the systemd user service and tells Restart=always apart", async () => {
    const dir = home();
    const unit = join(dir, ".config", "systemd", "user", "session-source-watcher.service");
    write(unit, "[Service]\nExecStart=node ssw daemon\nRestart=on-failure\n");
    const systemctl = fake(true);
    const env = { home: dir, platform: "linux" as const, run: systemctl.run };
    assert.equal(serviceInfo(env)?.restartsAfterExit, false);
    write(unit, "[Service]\nRestart=always\n");
    assert.equal(serviceInfo(env)?.restartsAfterExit, true);
    await uninstallService(env);
    assert.deepEqual(systemctl.calls.filter((call) => !call.includes("is-active")),
      ["systemctl --user disable --now session-source-watcher.service", "systemctl --user daemon-reload"]);
    assert.equal(existsSync(unit), false);
    assert.deepEqual(await uninstallService(env), ["No login service is installed; the daemon runs on demand."]);
  });

  it("refuses a stop under a service that restarts the daemon, not a restart", () => {
    const dir = home();
    write(join(dir, "Library", "LaunchAgents", "io.github.session-source-watcher.plist"), PLIST);
    const launchd = processSupervisor(dir, { XPC_SERVICE_NAME: "io.github.session-source-watcher" }, dir);
    if (process.platform === "darwin") assert.equal(launchd.info.service?.installed, true);
    assert.equal(launchd.info.restartsAfterStop, true);
    assert.equal(stopRefusal(launchd.info), "The watcher daemon runs as a login service, which macOS restarts. To end it for good: ssw service uninstall");
    const detached = processSupervisor(dir, { SSW_DAEMON_STARTED_BY: "client" }, dir);
    assert.equal(stopRefusal(detached.info), undefined);
  });
});
