// SPDX-License-Identifier: Apache-2.0
// Renders the Watcher page in a stand-in OpenChamber host against a running daemon and saves
// screenshots. The daemon is the one SSW_STATE_DIR names (use a copy of real state, never the live
// directory). Run `npm run build && npm run package:opencode` first.
// --redact replaces account names, hosts other than github.com, opaque IDs and home paths, so the
// images can go into a public pull request.
// --alias from=to adds a replacement, such as a private plugin name.
//   SSW_STATE_DIR=<dir> node scripts/watcher-page-screenshot.mjs <out-dir> [--redact] [--alias from=to]... [--authorize <account>]
import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { WatcherRoutes } from "../dist/adapters/openchamber/watcher-routes.js";
import { connectDaemon } from "../dist/protocol/client.js";

const out = resolve(process.argv[2] ?? "watcher-page-shots");
const authorizeIndex = process.argv.indexOf("--authorize");
const authorizeId = authorizeIndex > 0 ? process.argv[authorizeIndex + 1] : undefined;
const redacting = process.argv.includes("--redact");
const aliases = new Map(process.argv.flatMap((arg, i) => process.argv[i - 1] === "--alias" ? [arg.split("=")] : []));
function alias(value, prefix) {
  if (!aliases.has(value)) aliases.set(value, `${prefix}-${[...aliases.values()].filter((v) => v.startsWith(prefix)).length + 1}`);
  return aliases.get(value);
}
/** Rewrites a service answer: every account and non-public host gets a stable placeholder. */
function redact(text) {
  let data;
  try { data = JSON.parse(text); } catch { return text; }
  for (const c of data.connections ?? []) {
    for (const part of String(c.account).split(/[:/]/)) if (part && !/^[0-9a-f]{32,}$/i.test(part) && !/^(jira|slack|github\.com)$/.test(part)) alias(part, "user");
    if (c.server && c.server !== "github.com") alias(c.server, "ghe.example");
  }
  let out = JSON.stringify(data)
    .replace(/[0-9a-f]{32,}/gi, "0".repeat(40))
    .replace(/\b[A-Z][A-Z0-9]{8,10}\b/g, "T0EXAMPLE")
    .replace(/\/Users\/[^"]*\/([^"/]+)/g, "~/$1")
    .replace(/"pid":\d+/g, '"pid":4242');
  for (const [from, to] of [...aliases].sort((a, b) => b[0].length - a[0].length)) out = out.replaceAll(from, to.startsWith("ghe.example") ? "ghe.example.com" : to);
  return out;
}
if (!process.env.SSW_STATE_DIR) throw new Error("Set SSW_STATE_DIR to a copy of the watcher state");
mkdirSync(out, { recursive: true });

const routes = new WatcherRoutes(async () => (await connectDaemon({ role: "ui", client: "watcher-page-screenshot" })).connection);
const page = resolve("dist/openchamber-extension/page");
// OpenChamber's default dark theme, as the host hands it to a frame.
const tokens = {
  background: "#151313", elevated: "#1c1a1a", foreground: "#e8e3df", muted: "#9a928c", subtle: "#2a2726", border: "#332f2d",
  hover: "#24211f", selection: "#3a3533", focus: "#c08b5c", primary: "#c08b5c", mutedSurface: "#1f1c1b", elevatedForeground: "#e8e3df",
  active: "#2f2b29", selectionForeground: "#f4efe9", primaryForeground: "#151313", primaryText: "#d9a476", successText: "#8cc58a",
  warningText: "#e0b45c", errorText: "#ef8a80", infoText: "#8ab4e0", success: "#5f9e5c", warning: "#c99a3a", error: "#d0574c", info: "#5b8ec7",
  font: "-apple-system, system-ui, sans-serif", fontSize: "14px", mono: "ui-monospace, SFMono-Regular, monospace", radius: "8px",
};
const hostHtml = `<!doctype html><style>body{margin:0;background:${tokens.background}}iframe{display:block;width:100vw;height:100vh;border:0}</style>
<script>
  const envelope = { channel: 'openchamber.sdk', v: 1 };
  const send = (packet) => document.querySelector('iframe').contentWindow.postMessage({ ...envelope, ...packet }, '*');
  const ready = () => send({ type: 'ready', payload: { theme: { mode: 'dark', tokens: ${JSON.stringify(tokens)} }, locale: 'en', directory: null,
    session: null, surface: 'page', connection: { connected: false, account: '' }, settings: {}, item: null } });
  addEventListener('message', async ({ data }) => {
    if (data.channel !== envelope.channel) return;
    if (data.type === 'hello') return ready();
    const reply = (payload) => send({ type: 'result', id: data.id, ok: true, payload });
    if (data.type === 'open-url') return reply();
    if (data.type !== 'service-request') return reply();
    const r = await fetch('/svc' + data.payload.path, { method: data.payload.method, body: data.payload.method === 'POST' ? (data.payload.body ?? '') : undefined });
    reply({ status: r.status, body: await r.text() });
  });
</script><iframe sandbox="allow-scripts" src="/page/index.html"></iframe>`;

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  if (url.pathname === "/") return response.writeHead(200, { "content-type": "text/html" }).end(hostHtml);
  if (url.pathname.startsWith("/page/")) {
    const name = url.pathname.slice("/page/".length);
    if (!/^[\w.-]+$/.test(name)) return response.writeHead(404).end();
    return response.writeHead(200, { "content-type": name.endsWith(".html") ? "text/html" : "text/javascript" }).end(readFileSync(join(page, name)));
  }
  if (url.pathname.startsWith("/svc/")) {
    let body = "";
    for await (const chunk of request) body += chunk;
    // The page sends back the placeholders it was shown; the daemon needs the real names.
    if (redacting) for (const [from, to] of aliases) body = body.replaceAll(`"${to.startsWith("ghe.example") ? "ghe.example.com" : to}`, `"${from}`).replaceAll(`/${to}"`, `/${from}"`);
    const path = new URL(url.pathname.slice(4) + url.search, "http://service");
    // Restart and an applied prune would change the daemon; the screenshots only preview them.
    if (path.pathname === "/watcher/restart" || (path.pathname === "/watcher/prune" && !body.includes('"dryRun":true'))) {
      return response.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "Not in screenshots" }));
    }
    const result = await routes.handle(request.method ?? "GET", path, body);
    const text = JSON.stringify(result.data);
    return response.writeHead(result.status, { "content-type": "application/json" }).end(redacting ? redact(text) : text);
  }
  response.writeHead(404).end();
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch();
try {
  const tab = await browser.newPage({ viewport: { width: 960, height: 1100 }, deviceScaleFactor: 2 });
  await tab.goto(origin);
  const frame = tab.frameLocator("iframe");
  await frame.getByText("Sources").waitFor();
  await tab.screenshot({ path: join(out, "1-overview.png") });
  const rows = frame.locator(".src-row");
  for (let i = 0; i < await rows.count(); i++) await rows.nth(i).click({ position: { x: 20, y: 20 } });
  await tab.waitForTimeout(300);
  await tab.screenshot({ path: join(out, "2-sources-expanded.png"), fullPage: false });
  const height = await frame.locator("main").evaluate((node) => node.scrollHeight);
  await tab.setViewportSize({ width: 960, height: Math.min(4000, height + 20) });
  await tab.screenshot({ path: join(out, "2b-sources-expanded-full.png") });
  await tab.setViewportSize({ width: 960, height: 1100 });
  await frame.getByRole("button", { name: "Settings" }).click();
  await frame.locator(".card.head").screenshot({ path: join(out, "3-settings.png") });
  await frame.getByRole("button", { name: "Settings" }).click();
  await frame.getByRole("button", { name: "Prune finished…" }).click();
  await frame.locator(".panel").waitFor();
  await frame.locator(".card.head").screenshot({ path: join(out, "4-prune-preview.png") });
  await frame.getByRole("button", { name: "Cancel" }).click();
  await frame.getByRole("button", { name: "Update plugins" }).click();
  await frame.locator(".panel").getByRole("button", { name: "Close" }).waitFor({ timeout: 300_000 });
  await frame.locator(".card.head").screenshot({ path: join(out, "7-update-plugins.png") });
  await frame.locator(".panel").getByRole("button", { name: "Close" }).click();
  await frame.getByRole("button", { name: "Restart…" }).click();
  await frame.locator(".card.head").screenshot({ path: join(out, "5-restart-confirm.png") });
  await frame.getByRole("button", { name: "Cancel" }).click();
  if (authorizeId) {
    const shown = redacting ? aliases.get(authorizeId) ?? authorizeId : authorizeId;
    const conn = frame.locator(".conn", { hasText: shown }).first();
    await conn.getByRole("button", { name: "Authorize" }).click();
    await conn.locator(".signin pre, .signin .code, .signin a, .signin .err").first().waitFor({ timeout: 15_000 })
      .catch(async (error) => { await tab.screenshot({ path: join(out, "6-authorize-failed.png") }); throw error; });
    await conn.screenshot({ path: join(out, "6-authorize.png") });
    await conn.getByRole("button", { name: "Cancel" }).click();
    await conn.locator(".signin .err").waitFor({ timeout: 10_000 });
  }
  console.log(`Saved screenshots to ${out}`);
} finally {
  await browser.close();
  routes.close();
  server.close();
}
