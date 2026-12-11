// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { installPlugin, readInstalled } from "../src/plugin/install.js";
import { resolvePaths } from "../src/protocol/paths.js";

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function doctor(env: Record<string, string>): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(process.cwd(), ".test-build/src/cli/main.js"), "doctor"], {
      env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("exit", (code) => resolve({ stdout, stderr, code }));
  });
}

describe("ssw doctor", () => {
  it("runs every check after a failure, reports each FAIL line and exits non-zero", async () => {
    const root = mkdtempSync(join(tmpdir(), "ssw-doctor-"));
    dirs.push(root);
    const stateDir = join(root, "state");
    const home = join(root, "home");
    mkdirSync(home);
    const paths = resolvePaths({ SSW_STATE_DIR: stateDir });
    installPlugin(paths, join(process.cwd(), "examples/plugin-sample"), [{ type: "github.pull_request", hosts: ["https://github.com"] }]);
    // Two failures: a state directory other users can read, and an installed plugin whose files changed.
    const installed = Object.values(readInstalled(paths))[0]!;
    appendFileSync(join(installed.dir, "main.mjs"), "\n// changed\n");
    chmodSync(stateDir, 0o755);

    const result = await doctor({ SSW_STATE_DIR: stateDir, HOME: home, SSW_GITHUB_TOKEN: "t" });
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /^FAIL {2}State directory: /m);
    assert.match(result.stdout, /^FAIL {2}Plugin sample: files changed since installation/m);
    // Checks after the failures still run.
    assert.match(result.stdout, /^ok {4}GitHub CLI credentials: /m);
    assert.match(result.stdout, /Login service: /);
    assert.match(result.stdout, /Daemon: not running/);
    assert.match(result.stdout, /^2 checks failed\.$/m);

    chmodSync(stateDir, 0o700);
    rmSync(join(stateDir, "plugins"), { recursive: true, force: true });
    rmSync(join(stateDir, "installed.json"), { force: true });
    const healthy = await doctor({ SSW_STATE_DIR: stateDir, HOME: home, SSW_GITHUB_TOKEN: "t" });
    assert.doesNotMatch(healthy.stdout, /FAIL|checks? failed/, healthy.stdout);
    assert.equal(healthy.code, 0, healthy.stdout);
  });
});
