// SPDX-License-Identifier: Apache-2.0
// Builds the installable harness packages into harness/, which is committed so that release and next
// can be installed directly: OpenChamber reads the `openchamber` manifest in the root package.json
// (it cannot install from a subdirectory), and the Copilot marketplace points at harness/copilot.
// `--check` rebuilds into a temporary directory and fails if the committed files differ.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseManifest } from "@openchamber/sdk/schemas";

const check = process.argv.includes("--check");
const prefix = "harness/openchamber";

for (const script of ["package:copilot", "package:opencode"]) {
  execFileSync("npm", ["run", "--silent", script], { stdio: "inherit" });
}

const out = check ? mkdtempSync(join(tmpdir(), "ssw-harness-")) : "harness";
rmSync(out, { recursive: true, force: true });

const copilot = join(out, "copilot");
mkdirSync(join(copilot, "extensions"), { recursive: true });
cpSync("dist/copilot-plugin/com.github.copilot/extensions/session-source-watcher", join(copilot, "extensions", "session-source-watcher"), { recursive: true });
cpSync("LICENSE", join(copilot, "LICENSE"));
const plugin = JSON.parse(readFileSync("dist/copilot-plugin/plugin.json", "utf8"));
plugin.extensions = "extensions/";
writeFileSync(join(copilot, "plugin.json"), `${JSON.stringify(plugin, null, 2)}\n`);

const openchamber = join(out, "openchamber");
cpSync("dist/openchamber-extension", openchamber, { recursive: true, filter: (src) => !src.endsWith("openchamber-extension/package.json") });

// The root manifest is generated from the one package:opencode validated, with its paths moved
// under harness/openchamber.
const built = JSON.parse(readFileSync("dist/openchamber-extension/package.json", "utf8")).openchamber;
const contributes = structuredClone(built.contributes);
contributes.opencodePlugin = `${prefix}/${contributes.opencodePlugin}`;
contributes.panel.entry = `${prefix}/${contributes.panel.entry}`;
contributes.page.entry = `${prefix}/${contributes.page.entry}`;
contributes.service.entry = `${prefix}/${contributes.service.entry}`;
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const manifest = { ...built, contributes };
const parsed = parseManifest({ ...pkg, openchamber: manifest });
if (!parsed.ok) throw new Error(JSON.stringify(parsed));

const files = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });

if (check) {
  const problems = [];
  if (JSON.stringify(pkg.openchamber) !== JSON.stringify(manifest)) problems.push("package.json openchamber manifest");
  const fresh = files(out).map((f) => relative(out, f));
  const committed = existsSync("harness") ? files("harness").map((f) => relative("harness", f)) : [];
  for (const f of new Set([...fresh, ...committed])) {
    const a = join(out, f);
    const b = join("harness", f);
    if (!existsSync(a) || !existsSync(b) || !readFileSync(a).equals(readFileSync(b))) problems.push(`harness/${f}`);
  }
  rmSync(out, { recursive: true, force: true });
  if (problems.length) {
    console.error(`harness/ does not match a fresh build of ${pkg.version}; run npm run package:harness:\n  ${problems.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`harness/ matches ${pkg.version}`);
} else {
  pkg.openchamber = manifest;
  writeFileSync("package.json", `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(`Built harness/ for ${pkg.version}`);
}
