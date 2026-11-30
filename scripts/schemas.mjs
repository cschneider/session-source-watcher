// SPDX-License-Identifier: Apache-2.0
// Writes, or with --check verifies, the generated protocol and evidence schemas. Run after `tsc`.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { generateSchemaFiles } from "../dist/plugin/schemas.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
const files = generateSchemaFiles();

function existing(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? existing(join(dir, entry.name)) : [relative(root, join(dir, entry.name)).split("\\").join("/")]);
  } catch {
    return [];
  }
}

const stale = existing(join(root, "schemas")).filter((path) => !files.has(path));
const drift = [...files].filter(([path, content]) => {
  try {
    return readFileSync(join(root, path), "utf8") !== content;
  } catch {
    return true;
  }
}).map(([path]) => path);

if (check) {
  if (drift.length || stale.length) {
    console.error(`Generated schemas differ from the committed ones: ${[...drift, ...stale].join(", ")}\nRun npm run schemas.`);
    process.exit(1);
  }
  console.log(`${files.size} schema files up to date`);
} else {
  for (const path of stale) rmSync(join(root, path));
  for (const [path, content] of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  console.log(`Wrote ${files.size} schema files${stale.length ? `, removed ${stale.length}` : ""}`);
}
