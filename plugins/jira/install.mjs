// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apache, manifest, profiles } from "./config.mjs";

const [file, ...extra] = process.argv.slice(2);
if (extra.length || file === "--help") {
  console.log("Usage: node plugins/jira/install.mjs [instances.json]  (SSW_BIN selects the ssw executable)");
  process.exit(extra.length ? 2 : 0);
}

let stage;
try {
  let config = { instances: [apache] };
  if (file) {
    try { config = JSON.parse(readFileSync(file, "utf8")); }
    catch { throw new Error("Cannot read the Jira instances file as JSON."); }
  }
  const instances = profiles(config);
  stage = mkdtempSync(join(tmpdir(), "ssw-jira-"));
  for (const file of ["config.mjs", "jira.mjs", "main.mjs"]) copyFileSync(new URL(file, import.meta.url), join(stage, file));
  const settings = { instances: [...instances.values()].map(({ baseUrl, auth }) => ({ baseUrl, auth })) };
  writeFileSync(join(stage, "instances.json"), JSON.stringify(settings), { mode: 0o600 });
  writeFileSync(join(stage, "plugin.json"), JSON.stringify(manifest(instances), null, 2));
  execFileSync(process.env.SSW_BIN || "ssw", ["plugin", "install", stage], { stdio: "inherit" });
} catch (error) {
  console.error(error.status ? "Jira plugin installation failed." : error.code === "ENOENT" ? "Set SSW_BIN to the path of your ssw executable." : error.message);
  process.exitCode = 1;
} finally {
  if (stage) rmSync(stage, { recursive: true, force: true });
}
