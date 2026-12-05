// SPDX-License-Identifier: Apache-2.0
// Runs against an actual OpenCode server and a synthetic GitHub PR. No model
// credentials or external endpoints are needed for next-turn admission.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const root = await mkdtemp(join(tmpdir(), "ssw-oc-"));
const daemonState = join(root, "ssw");
const home = join(root, "home");
const project = join(root, "project");
const fixture = join(root, "fixture");
const worktree = join(root, "worktree");
const resultFile = join(root, "tool.json");
const interruptAdmission = join(root, "interrupt-admission");
const holdInInbox = join(root, "hold-in-inbox");
const build = resolve(process.env.SSW_OPENCODE_PACKAGE ?? "dist/openchamber-extension");
const cli = process.env.OPENCODE_CLI_PATH ?? "opencode";
const source = "https://github.com/octo/app/pull/7";
let head = "a".repeat(40);
const modelRequests = [];
const github = createServer(async (request, response) => {
  const path = new URL(request.url, "http://test").pathname;
  if (path === "/v1/chat/completions") {
    let body = "";
    for await (const chunk of request) body += chunk;
    modelRequests.push(JSON.parse(body));
    response.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = { id: "smoke", object: "chat.completion.chunk", created: 1, model: "smoke", choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }] };
    response.write(`data: ${JSON.stringify(chunk)}\n\n`);
    chunk.choices[0] = { index: 0, delta: {}, finish_reason: "stop" };
    return response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  }
  let data = [];
  if (path === "/user") data = { login: "smoke-user" };
  if (path === "/repos/octo/app/pulls/7") data = {
    state: "open", draft: false, merged: false, mergeable_state: "clean", title: "Synthetic PR", commits: 2,
    updated_at: "2027-01-04T09:00:00Z", html_url: source, head: { sha: head, ref: "feature", repo: { full_name: "octo/app" } }, base: { ref: "main" },
  };
  if (path === "/graphql") data = { data: { repository: { pullRequest: { headRefOid: head, reviewDecision: null } } } };
  if (path.endsWith("/check-runs")) data = { check_runs: [] };
  if (path.endsWith("/status")) data = { statuses: [] };
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
});
github.listen(0, "127.0.0.1");
await once(github, "listening");

await Promise.all([mkdir(home), mkdir(project), mkdir(daemonState), mkdir(fixture)]);
const git = (...args) => execFileSync("git", ["-C", project, ...args], { env: { ...process.env, HOME: home }, stdio: "ignore" });
git("init", "-q");
git("-c", "user.name=Smoke test", "-c", "user.email=smoke@example.test", "commit", "--allow-empty", "-qm", "Initial commit");
git("worktree", "add", "--detach", worktree);
await writeFile(join(fixture, "package.json"), JSON.stringify({ name: "watcher-test", type: "module", exports: "./index.js" }));
await writeFile(join(fixture, "index.js"), `
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import plugin from ${JSON.stringify(pathToFileURL(join(build, "plugin/index.js")).href)};
export default {
  id: plugin.id,
  async setup(ctx) {
    const tools = new Map();
    const dispose = await plugin.setup({ ...ctx, session: {
      ...ctx.session,
      async synthetic(input, options) {
        const interrupted = existsSync(${JSON.stringify(interruptAdmission)});
        // Hold test messages in the inbox for crash/cancellation injection only.
        const hold = interrupted || existsSync(${JSON.stringify(holdInInbox)});
        const receipt = await ctx.session.synthetic(hold ? { ...input, resume: false } : input, options);
        if (interrupted) await new Promise(() => {});
        return receipt;
      },
    }, tool: {
      transform: (register) => ctx.tool.transform((editor) => register({ add(tool) { tools.set(tool.name, tool); editor.add(tool); } })),
    } });
    await ctx.command.transform((editor) => editor.add({ name: 'watcher-test', execute: async ({sessionID, prompt}) => {
      try {
        const {name, args} = JSON.parse(prompt.text);
        const result = await tools.get(name).execute(args, {sessionID});
        await writeFile(${JSON.stringify(resultFile)}, result.content);
      } catch (error) { await writeFile(${JSON.stringify(resultFile)}, JSON.stringify({error: String(error)})); }
    } }));
    return dispose;
  }
};
`);
const originFixture = `http://127.0.0.1:${github.address().port}`;
await writeFile(join(project, "opencode.json"), JSON.stringify({
  plugins: [fixture], model: "fixture/smoke",
  providers: { fixture: { package: "@opencode/ai/providers/openai-compatible", name: "Fixture", env: ["SSW_TEST_MODEL_KEY"],
    settings: { baseURL: `${originFixture}/v1` }, models: { smoke: { name: "Smoke test" } } } },
}));
const env = {
  PATH: process.env.PATH, HOME: home, USER: "ssw-smoke", LANG: "C.UTF-8",
  OPENCODE_PASSWORD: randomUUID(),
  OPENCODE_CONFIG: join(project, "opencode.json"),
  XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"), XDG_CACHE_HOME: join(home, "cache"),
  SSW_STATE_DIR: daemonState, SSW_GITHUB_TOKEN: "synthetic-token", SSW_GITHUB_API_BASE: originFixture, SSW_TEST_MODEL_KEY: "synthetic-model-key",
  SSW_DAEMON_COMMAND: JSON.stringify([process.execPath, join(build, "plugin/ssw.mjs"), "daemon"]),
};

let server, origin, service, proxy, logs = "";
async function until(check, label) {
  for (let attempt = 0; attempt < 240; attempt++) {
    const result = await check();
    if (result) return result;
    await delay(250);
  }
  const watcher = await readFile(join(daemonState, "daemon.log"), "utf8").catch(() => "");
  throw new Error(`Timed out: ${label}\n${logs.slice(-3500)}\n${watcher.slice(-3500)}`);
}
async function start() {
  logs = "";
  server = spawn(cli, ["serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs"], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
  server.on("error", (error) => { logs += String(error); });
  server.stdout.on("data", (text) => { logs += text; });
  server.stderr.on("data", (text) => { logs += text; });
  origin = await until(() => logs.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0], "OpenCode listening");
}
async function stop() {
  if (server?.exitCode === null && server.pid) {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
}
async function api(path, method = "GET", body) {
  const authorization = `Basic ${Buffer.from(`opencode:${env.OPENCODE_PASSWORD}`).toString("base64")}`;
  const response = await fetch(origin + path, { method, headers: { "content-type": "application/json", authorization }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}\n${logs.slice(-4500)}`);
  return text ? JSON.parse(text) : undefined;
}
async function tool(session, name, args = {}) {
  await rm(resultFile, { force: true });
  await api(`/api/session/${session}/command`, "POST", { name: "watcher-test", text: JSON.stringify({ name, args }) });
  const result = JSON.parse(await readFile(resultFile, "utf8"));
  assert.ok(!result.error, result.error);
  return result;
}
const inbox = async (id) => (await api(`/api/session/${id}/inbox`)).data;

async function openChamberService() {
  // Model only the documented host proxy; the extension service and daemon
  // use their actual credential and IPC paths in this test.
  const token = randomUUID();
  proxy = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    assert.match(request.url, /^\/api\/session\/ses[\w-]+$/);
    const data = await api(request.url);
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  service = spawn(process.execPath, [join(build, "service/main.mjs")], { env: {
    ...env, OPENCHAMBER_SERVICE_PORT: String(port), OPENCHAMBER_SERVICE_TOKEN: token,
    OPENCHAMBER_OPENCODE_URL: `http://127.0.0.1:${proxy.address().port}`,
  }, stdio: "ignore" });
  const call = (path, method = "GET", body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  await until(() => call("/health").then((response) => response.ok).catch(() => false), "OpenChamber panel service ready");
  return call;
}

try {
  await start();
  const { data: session } = await api("/api/session", "POST", { title: "Watcher smoke test" });
  const { data: other } = await api("/api/session", "POST", { title: "Unrelated session" });
  const id = session.id;
  assert.ok(id);
  await tool(id, "watch_add", { source, changes: ["commits"] });
  await until(async () => (await tool(id, "watch_list")).watches[0]?.checkedAt, "source baseline");
  assert.equal((await inbox(id)).length, 0);
  await writeFile(interruptAdmission, "");
  head = "b".repeat(40);
  const first = await until(async () => (await inbox(id))[0], "source update in OpenCode inbox");
  assert.equal(first.type, "synthetic");
  assert.match(first.payload.text, /watch-update/);
  assert.equal((await inbox(other.id)).length, 0);
  assert.equal((await api(`/api/session/${id}`)).data.time.busy, undefined, "queue admission did not wake the model");
  await stop();
  await rm(interruptAdmission);
  await start();
  const watches = await tool(id, "watch_list");
  assert.equal(watches.watches.length, 1, "same binding after restart");
  assert.deepEqual((await inbox(id)).map(({ id }) => id), [first.id], "one durable inbox entry after restart");
  await api(`/api/session/${id}/prompt`, "POST", { text: `Review ${source}. Reply with OK in this smoke test.` });
  const context = await until(async () => {
    const { data } = await api(`/api/session/${id}/context`);
    return data.some((message) => message.id === first.id) && data;
  }, "exact synthetic message in the transcript");
  assert.equal(context.filter((message) => message.id === first.id && message.type === "synthetic").length, 1);
  const request = await until(() => modelRequests.find((item) => item.messages?.some((message) =>
    message.role === "user" && JSON.stringify(message.content).includes(`Review ${source}`))), "watch guide reached the model with the user's prompt");
  const instructions = JSON.stringify(request.messages.filter((message) => message.role === "system" || message.role === "developer"));
  assert.match(instructions, /first user message in the session contains watchable links/);
  assert.match(instructions, /Follow the user's instructions about watching/);
  assert.match(instructions, /Never re-add a watch the user removed/);
  assert.match(instructions, /starts a turn when the session is idle/);
  await until(async () => !(await tool(id, "watch_pending")).packets.some((packet) => packet.state !== "closed"), "daemon confirmed receipt");
  head = "c".repeat(40);
  const resumed = await until(async () => {
    const { data } = await api(`/api/session/${id}/context`);
    return data.find((message) => message.type === "synthetic" && message.id !== first.id);
  }, "a watch update starts an idle turn without a user prompt");
  assert.match(resumed.text, /watch-update/);
  await until(async () => !(await tool(id, "watch_pending")).packets.some((packet) => packet.state !== "closed"), "daemon confirmed idle wake receipt");
  await writeFile(holdInInbox, "");
  head = "d".repeat(40);
  const second = await until(async () => (await inbox(id)).find((item) => item.type === "synthetic"), "second update in inbox");
  await api(`/api/session/${id}/inbox/${second.id}`, "DELETE");
  await until(async () => (await tool(id, "watch_pending")).packets.find((packet) => packet.closeReason === "undeliverable"), "cancelled update preserved as delivery gap");
  assert.equal((await inbox(id)).length, 0, "cancellation does not requeue the message");
  await api(`/api/session/${id}`, "PATCH", { archived: true });
  assert.equal((await tool(id, "watch_list")).watches[0].state, "suspended");
  await api(`/api/session/${id}`, "PATCH", { archived: false });
  assert.equal((await tool(id, "watch_list")).watches[0].state, "active");
  await api(`/api/session/${id}/move`, "POST", { directory: worktree, delivery: "queue" });
  await until(async () => (await api(`/api/session/${id}`)).data.location.directory.endsWith("/worktree"), "session moved to worktree");
  const call = await openChamberService();
  const panel = async (session, action = "", body) => {
    const response = await call(`/watches/${session}${action ? `/${action}` : ""}`, action ? "POST" : "GET", body);
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual((await panel(other.id)).watches, []);
  const state = await panel(id);
  const [watch] = state.watches;
  assert.equal(watch.id, watches.watches[0].id, "same binding across worktree move and clients");
  assert.equal(watch.source.url, source);
  assert.equal(state.pending.events.find((event) => event.watch === watch.label).state, "undeliverable", "panel shows the cancelled delivery in watch details");
  const refreshed = await call(`/watches/${id}/refresh`, "POST");
  assert.equal(refreshed.status, 200);
  assert.equal((await refreshed.json()).refreshed, 1, "Refresh schedules a source read");
  const paused = await panel(id, "pause", { watch: watch.id, expectedRevision: watch.revision });
  assert.equal(paused.state, "paused");
  await panel(id, "remove", { watch: paused.id, expectedRevision: paused.revision });
  assert.deepEqual((await panel(id)).watches, []);
  const restored = await panel(id, "restore", { watch: paused.id });
  assert.equal(restored.state, "paused");
  await panel(id, "remove", { watch: restored.id, expectedRevision: restored.revision });
  await rm(resultFile, { force: true });
  await api(`/api/session/${id}/command`, "POST", { name: "watcher-test", text: JSON.stringify({ name: "watch_add", args: { source } }) });
  assert.match(JSON.parse(await readFile(resultFile, "utf8")).error, /removed/i);
  assert.equal((await tool(id, "watch_list")).watches.length, 0);
  console.log("OpenCode and OpenChamber: restart-safe transcript delivery, cancellation, archive, worktree move and panel controls passed");
} finally {
  service?.kill();
  proxy?.closeAllConnections();
  proxy?.close();
  await stop();
  github.closeAllConnections();
  github.close();
  const lock = join(daemonState, "daemon.lock");
  const pid = Number(await readFile(lock, "utf8").catch(() => ""));
  if (Number.isSafeInteger(pid) && pid > 0) {
    process.kill(pid, "SIGTERM");
    await until(async () => !(await readFile(lock, "utf8").catch(() => "")), "test daemon shutdown");
  }
  await rm(root, { recursive: true, force: true });
}
