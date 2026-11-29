// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { activation, setActivation } from "../src/protocol/activation.js";
import { resolvePaths, type Paths } from "../src/protocol/paths.js";

describe("activation", () => {
  let dir: string;
  let paths: Paths;
  let extensionDir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ssw-act-"));
    paths = resolvePaths({ SSW_STATE_DIR: join(dir, "state") });
    extensionDir = join(dir, "ext");
    mkdirSync(extensionDir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("is on by default and follows enable and disable", () => {
    assert.deepEqual(activation(paths, extensionDir), { active: true, reason: "default" });
    setActivation(paths, false);
    assert.deepEqual(activation(paths, extensionDir), { active: false, reason: "disabled" });
    setActivation(paths, true);
    assert.deepEqual(activation(paths, extensionDir), { active: true, reason: "enabled" });
  });

  it("stays off in an opt-in distribution until the user enables it", () => {
    writeFileSync(join(extensionDir, "ssw.config.json"), JSON.stringify({ activation: "opt-in" }));
    assert.deepEqual(activation(paths, extensionDir), { active: false, reason: "opt-in required" });
    setActivation(paths, true);
    assert.equal(activation(paths, extensionDir).active, true);
    setActivation(paths, false);
    assert.equal(activation(paths, extensionDir).active, false);
  });

  it("treats an unreadable config as the default", () => {
    writeFileSync(join(extensionDir, "ssw.config.json"), "{not json");
    assert.equal(activation(paths, extensionDir).active, true);
  });
});
