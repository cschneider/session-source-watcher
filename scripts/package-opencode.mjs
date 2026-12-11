// SPDX-License-Identifier: Apache-2.0
import { build } from "esbuild";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { parseManifest } from "@openchamber/sdk/schemas";

const { version, license } = JSON.parse(await readFile("package.json", "utf8"));
const [view] = (await build({ entryPoints: ["src/adapters/watch-panel.ts"], format: "esm", write: false })).outputFiles;
const { WATCH_SCRIPT, watchPage } = await import(`data:text/javascript;base64,${Buffer.from(view.contents).toString("base64")}`);
const root = "dist/openchamber-extension";
await mkdir(`${root}/plugin`, { recursive: true });
await mkdir(`${root}/panel`, { recursive: true });
await mkdir(`${root}/page`, { recursive: true });
const common = {
  bundle: true, platform: "node", format: "esm", target: "node22", legalComments: "eof",
  define: { __SSW_VERSION__: JSON.stringify(version) },
  banner: { js: "import { createRequire as __sswCreateRequire } from 'node:module'; const require = __sswCreateRequire(import.meta.url);" },
};
await Promise.all([
  build({ ...common, entryPoints: ["src/adapters/opencode/plugin.ts"], outfile: `${root}/plugin/index.js` }),
  build({ ...common, entryPoints: ["src/cli/main.ts"], outfile: `${root}/plugin/ssw.mjs` }),
  build({ ...common, entryPoints: ["src/adapters/openchamber/service.ts"], outfile: `${root}/service/main.mjs` }),
  build({ bundle: true, format: "iife", platform: "browser", legalComments: "eof", entryPoints: ["src/adapters/openchamber/panel.ts"], outfile: `${root}/panel/bridge.js` }),
  build({ bundle: true, format: "iife", platform: "browser", legalComments: "eof", entryPoints: ["src/adapters/openchamber/watcher-page.ts"], outfile: `${root}/page/main.js` }),
  writeFile(`${root}/page/index.html`, '<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Watcher</title></head>\n<body><div id="app"></div><script src="main.js"></script></body></html>\n'),
  writeFile(`${root}/panel/index.html`, watchPage('<script src="bridge.js"></script><script src="main.js"></script>')),
  writeFile(`${root}/panel/main.js`, WATCH_SCRIPT),
  copyFile("node_modules/@openchamber/sdk/LICENSE", `${root}/LICENSE-openchamber-sdk`),
  copyFile("LICENSE", `${root}/LICENSE`),
]);
await writeFile(`${root}/plugin/package.json`, JSON.stringify({ name: "session-source-watcher-opencode", type: "module", exports: "./index.js", version }, null, 2) + "\n");
const manifest = {
  name: "session-source-watcher-openchamber", version, license,
  openchamber: {
    apiVersion: 1, engines: { openchamber: ">=2.8.2" },
    contributes: {
      opencodePlugin: "plugin",
      panel: { id: "session-source-watcher", name: "Watches", icon: "eye", entry: "panel/index.html", mobile: true },
      page: { entry: "page/index.html", title: "Watcher", mobile: true },
      service: { entry: "service/main.mjs", runtime: "host", provides: ["opencode"] },
    },
  },
};
const parsed = parseManifest(manifest);
if (!parsed.ok) throw new Error(JSON.stringify(parsed));
await writeFile(`${root}/package.json`, JSON.stringify(manifest, null, 2) + "\n");
console.log(`Built ${root}`);
