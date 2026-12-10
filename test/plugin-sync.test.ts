// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { readInstalled, setEnabled, installPlugin } from "../src/plugin/install.js";
import { readPluginList, syncPlugins, type PluginRelease } from "../src/plugin/sync.js";
import type { Paths } from "../src/protocol/paths.js";

const sample = join(process.cwd(), "examples/plugin-sample");
const builtIn = [{ type: "github.pull_request", hosts: ["https://github.com"] }];
const temporary: string[] = [];
after(() => { for (const dir of temporary) rmSync(dir, { recursive: true, force: true }); });

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "ssw-sync-test-"));
  temporary.push(dir);
  return dir;
}

function paths(): Paths {
  const stateDir = temp();
  return { stateDir } as Paths;
}

/** A packed sample plugin at a version, as `npm pack` lays it out (a top-level `package/`). */
function pack(version: string): { bytes: Buffer; dir: string } {
  const work = temp();
  const dir = join(work, "package");
  cpSync(sample, dir, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8"));
  manifest.version = version;
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest));
  execFileSync("tar", ["-czf", join(work, "p.tgz"), "-C", work, "package"]);
  return { bytes: readFileSync(join(work, "p.tgz")), dir };
}

/** A fake GitHub API serving one repository's release file and release asset. */
function github(release: Partial<PluginRelease> & { version: string }, bytes: Buffer) {
  const requests: string[] = [];
  const published: PluginRelease = {
    name: "sample", root: "package", tag: `v${release.version}`, asset: `sample-${release.version}.tgz`,
    sha256: createHash("sha256").update(bytes).digest("hex"), ...release,
  };
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push(url);
    assert.equal((init?.headers as Record<string, string>).authorization, "Bearer token-for-acme/sample-plugin");
    if (url === "https://api.github.com/repos/acme/sample-plugin/contents/ssw-release.json?ref=release") return new Response(JSON.stringify(published));
    if (url === `https://api.github.com/repos/acme/sample-plugin/releases/tags/${published.tag}`) {
      return Response.json({ assets: [{ name: published.asset, url: "https://api.github.com/assets/1" }] });
    }
    if (url === "https://api.github.com/assets/1") return new Response(new Uint8Array(bytes));
    return new Response("missing", { status: 404 });
  }) as typeof fetch;
  return { fetch: fetchImpl, token: async (_host: string, scope?: string) => `token-for-${scope}`, requests };
}

const repo = "github.com/acme/sample-plugin";

describe("plugin sync", () => {
  it("installs, then upgrades, a listed plugin to the published release", async () => {
    const state = paths();
    const first = await syncPlugins(state, [repo], { builtIn, ...github({ version: "1.0.0" }, pack("1.0.0").bytes) });
    assert.deepEqual(first, [{ repo, result: "installed", name: "sample", version: "1.0.0" }]);
    const again = await syncPlugins(state, [repo], { builtIn, ...github({ version: "1.0.0" }, pack("1.0.0").bytes) });
    assert.equal(again[0]!.result, "current");
    const upgraded = await syncPlugins(state, [repo], { builtIn, ...github({ version: "1.1.0" }, pack("1.1.0").bytes) });
    assert.deepEqual(upgraded, [{ repo, result: "upgraded", name: "sample", version: "1.1.0", previous: "1.0.0" }]);
    assert.equal(readInstalled(state)["sample"]!.version, "1.1.0");
  });

  it("never downgrades and keeps a disabled plugin disabled", async () => {
    const state = paths();
    installPlugin(state, pack("2.0.0").dir, builtIn);
    const fake = github({ version: "1.1.0" }, pack("1.1.0").bytes);
    assert.equal((await syncPlugins(state, [repo], { builtIn, ...fake }))[0]!.result, "current");
    assert.equal(fake.requests.length, 1, "only the release file is read");

    const other = paths();
    installPlugin(other, pack("1.0.0").dir, builtIn);
    setEnabled(other, "sample", false);
    await syncPlugins(other, [repo], { builtIn, ...github({ version: "1.1.0" }, pack("1.1.0").bytes) });
    assert.equal(readInstalled(other)["sample"]!.version, "1.1.0");
    assert.equal(readInstalled(other)["sample"]!.enabled, false);
  });

  it("rejects a checksum mismatch or a package that is not the published release", async () => {
    const state = paths();
    const wrongSum = await syncPlugins(state, [repo], { builtIn, ...github({ version: "1.0.0", sha256: "0".repeat(64) }, pack("1.0.0").bytes) });
    assert.equal(wrongSum[0]!.result, "failed");
    assert.match(wrongSum[0]!.error!, /SHA-256/);
    const wrongVersion = await syncPlugins(state, [repo], { builtIn, ...github({ version: "1.2.0" }, pack("1.0.0").bytes) });
    assert.equal(wrongVersion[0]!.result, "failed");
    assert.match(wrongVersion[0]!.error!, /published sample 1.2.0/);
  });

  it("reports an unreachable repository without stopping the others", async () => {
    const state = paths();
    const fake = github({ version: "1.0.0" }, pack("1.0.0").bytes);
    const outcomes = await syncPlugins(state, ["github.com/acme/missing", repo], {
      builtIn, fetch: fake.fetch, token: async (_host, scope) => `token-for-${scope === "acme/missing" ? "acme/sample-plugin" : scope}`,
    });
    assert.deepEqual(outcomes.map((outcome) => outcome.result), ["failed", "installed"]);
  });

  it("installs from a .tar.gz whose plugin directory has another name", async () => {
    const work = temp();
    cpSync(sample, join(work, "sample"), { recursive: true });
    execFileSync("tar", ["-czf", join(work, "p.tar.gz"), "-C", work, "sample"]);
    const outcomes = await syncPlugins(paths(), [repo], { builtIn, ...github({ version: "1.0.0", asset: "sample-1.0.0.tar.gz", root: "sample" }, readFileSync(join(work, "p.tar.gz"))) });
    assert.equal(outcomes[0]!.result, "installed");
  });

  it("validates the plugin list", () => {
    const dir = temp();
    const file = join(dir, "plugins.json");
    writeFileSync(file, JSON.stringify({ plugins: [{ repo }, { repo, ref: "ssw-release" }] }));
    assert.deepEqual(readPluginList(file), [{ repo }, { repo, ref: "ssw-release" }]);
    for (const invalid of ['{"plugins":[{"repo":"acme/x"}]}', '{"plugins":[{"repo":"github.com/a/b","install":"x"}]}', "{"]) {
      writeFileSync(file, invalid);
      assert.throws(() => readPluginList(file), /plugin list/);
    }
    mkdirSync(join(dir, "nested"));
  });
});
