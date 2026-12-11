// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { shellCommand } from "../src/cli/shell.js";
import { ssw } from "./helpers.js";

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ssw stop and restart without a daemon", () => {
  it("reports an absent daemon as JSON with --json", async () => {
    const root = mkdtempSync(join(tmpdir(), "ssw-cli-"));
    dirs.push(root);
    for (const command of ["stop", "restart"]) {
      const result = await ssw([command, "--json"], { SSW_STATE_DIR: join(root, "state") });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { action: command, running: false, socket: join(root, "state", "daemon.sock") });
    }
  });

  it("fails on a permission error instead of reporting the daemon as not running", async () => {
    const root = mkdtempSync(join(tmpdir(), "ssw-cli-"));
    dirs.push(root);
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { mode: 0o700 });
    chmodSync(root, 0o000);
    try {
      const result = await ssw(["stop"], { SSW_STATE_DIR: stateDir });
      assert.equal(result.code, 1, result.stdout);
      assert.match(result.stderr, /access denied/);
      assert.doesNotMatch(result.stdout, /not running/);
    } finally {
      chmodSync(root, 0o700);
    }
  });
});

describe("shellCommand", () => {
  it("quotes arguments so a printed command keeps its boundaries", () => {
    assert.equal(shellCommand(["gh", "auth", "login", "--hostname", "github.com"]), "gh auth login --hostname github.com");
    assert.equal(shellCommand(["/Applications/My Tool/bin/login", "it's", "a;b", ""]), "'/Applications/My Tool/bin/login' 'it'\\''s' 'a;b' ''");
  });
});
