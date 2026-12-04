// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const origin = "https://watcher.example";
const panel = resolve("dist/openchamber-extension/panel");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 360, height: 720 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  await page.route(`${origin}/**`, async (route) => {
    switch (new URL(route.request().url()).pathname) {
      case "/index.html": return route.fulfill({ path: join(panel, "index.html") });
      case "/main.js": return route.fulfill({ path: join(panel, "main.js") });
      case "/": return route.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html>
        <style>body{margin:0}iframe{display:block;width:100vw;height:100vh;border:0}</style>
        <script>
          const envelope = { channel: 'openchamber.sdk', v: 1 };
          const base = { url: 'https://github.com/example/project/pull/42', revision: 1, health: 'fresh', pending: 0 };
          const rows = [
            {...base, id: 'pr', type: 'github.pull_request', label: 'API timeout handling', state: 'active', statusLabel: 'Ready to merge', statusTone: 'done', status: '1 approval · 2/2 checks passed', sleeping: true, checkedAt: new Date().toISOString(), pending: 1, preview: 'The new timeout covers both request paths.', previewAt: new Date().toISOString(), previewUrl: 'https://github.com/example/project/pull/42#discussion_r7'},
            {...base, id: 'thread', label: 'Build discussion', state: 'active', health: 'blocked', status: 'Sign-in required', signIn: 'Reconnect the source account.', gap: '1 unconfirmed update', thread: { actor: 'Reader', quote: 'Can we look at the failing build?' }, preview: 'The build is waiting on the <timeout> setting.', previewUrl: 'javascript:void(0)'},
            {...base, id: 'issue', label: 'Settings page cleanup', state: 'completed', status: 'Closed as completed'},
          ];
          const removed = [];
          window.calls = [];
          window.setTheme = (mode) => {
            const dark = mode === 'dark';
            const background = dark ? '#141414' : '#ffffff';
            const foreground = dark ? '#e5e5e5' : '#202020';
            const muted = dark ? '#a2a2a2' : '#606060';
            const hover = dark ? '#222222' : '#f6f6f6';
            const primary = dark ? '#92b8ff' : '#1754b0';
            send('ready', { theme: { mode, tokens: { background, elevated: hover, foreground, muted, subtle: muted,
              border: dark ? '#373737' : '#e5e5e5', hover, selection: hover, focus: primary, primary,
              mutedSurface: hover, elevatedForeground: foreground, active: hover, selectionForeground: foreground,
              primaryForeground: background, primaryText: primary, successText: dark ? '#8fd4aa' : '#1f683c',
              warningText: dark ? '#e1c281' : '#775610', errorText: dark ? '#f09898' : '#a62020', infoText: primary,
              success: '#3a9a64', warning: '#bc871f', error: '#d34a4a', info: primary, font: 'system-ui', mono: 'monospace', radius: '8px' } },
              locale: 'en', directory: '/test', session: { id: 'ses_test', title: 'Test' }, surface: 'panel',
              connection: { connected: false, account: '' }, settings: {}, item: null });
          };
          function send(type, payload) { document.querySelector('iframe').contentWindow.postMessage({ ...envelope, type, payload }, '*'); }
          addEventListener('message', ({ data }) => {
            if (data.channel !== envelope.channel) return;
            if (data.type === 'hello') return setTheme('light');
            calls.push([data.type, data.payload]);
            const reply = (payload) => document.querySelector('iframe').contentWindow.postMessage({ ...envelope, type: 'result', id: data.id, ok: true, payload }, '*');
            if (data.type === 'open-url') return reply();
            if (data.type !== 'service-request') return;
            if (data.payload.method === 'POST' && data.payload.body) {
              const {watch, expectedRevision} = JSON.parse(data.payload.body);
              const action = data.payload.path.split('/').pop();
              if (action === 'restore') {
                const index = removed.findIndex((entry) => entry.watch === watch);
                if (index < 0) return reply({ status: 409, body: JSON.stringify({ error: 'Undo expired' }) });
                rows.push(removed.splice(index, 1)[0].row);
              } else {
              const row = rows.find((item) => item.id === watch && item.revision === expectedRevision);
              if (!row) return reply({ status: 409, body: JSON.stringify({ error: 'Watch changed' }) });
              if (action === 'remove') {
                rows.splice(rows.indexOf(row), 1);
                removed.push({ watch: row.id, source: row.label, url: row.url, undoable: true, row });
              } else if (action === 'wake') row.sleeping = false;
              else { row.state = action === 'pause' ? 'paused' : 'active'; row.revision++; }
              }
            }
            if (data.payload.path.endsWith('/clear-finished')) {
              for (const row of rows.filter((item) => item.state === 'completed')) rows.splice(rows.indexOf(row), 1);
            }
            const other = data.payload.path.includes('ses_other');
            reply({ status: 200, body: JSON.stringify({ watches: other ? [] : rows, removed: other ? [] : removed, refreshed: data.payload.path.endsWith('/refresh') ? 1 : undefined }) });
          });
        </script><iframe title="Watch panel" src="/index.html"></iframe>` });
      default: return route.fulfill({ status: 404 });
    }
  });
  await page.goto(origin);
  const frame = page.frameLocator("iframe");
  for (const name of [/Needs attention/, /Watching/, /Done/]) await frame.getByRole("heading", { name }).waitFor();
  assert.equal(await frame.locator("a[href^='javascript:'], b").count(), 0);
  await frame.getByText("The build is waiting on the <timeout> setting.", { exact: true }).waitFor();
  assert.equal(await frame.locator("timeout").count(), 0);
  await frame.getByRole("link", { name: /failing build/ }).waitFor();
  await frame.getByRole("link", { name: /new timeout/ }).click();
  await page.waitForFunction(() => window.calls.some(([type]) => type === "open-url"));
  assert.equal(await page.evaluate(() => window.calls.find(([type]) => type === "open-url")[1].url), "https://github.com/example/project/pull/42#discussion_r7");

  const screenshots = process.env.WATCHES_SCREENSHOT_DIR;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  for (const [width, mode] of [[240, "dark"], [360, "light"]]) {
    await page.setViewportSize({ width, height: 720 });
    await page.evaluate((theme) => window.setTheme(theme), mode);
    await frame.locator(`html[data-oc-theme="${mode}"]`).waitFor();
    assert.ok(await frame.locator("body").evaluate((body) => body.scrollWidth <= innerWidth));
    if (screenshots) await page.screenshot({ path: join(screenshots, `openchamber-${mode}.png`), animations: "disabled" });
  }

  const menu = frame.getByRole("button", { name: "Actions for API timeout handling" });
  await menu.click();
  await frame.getByRole("menuitem", { name: "Wake for faster checks" }).click();
  await frame.getByText("Sleeping", { exact: true }).waitFor({ state: "hidden" });
  await menu.press("Enter");
  await frame.getByRole("menu").press("ArrowDown");
  await frame.getByRole("menu").press("Enter");
  await frame.getByText("Paused", { exact: true }).waitFor();
  assert.ok(await menu.evaluate((button) => document.activeElement === button));
  await menu.click();
  await frame.getByRole("menuitem", { name: "Resume" }).click();
  await frame.getByText("Paused", { exact: true }).waitFor({ state: "hidden" });
  await menu.click();
  await frame.getByRole("menuitem", { name: "Remove" }).click();
  await menu.waitFor({ state: "hidden" });
  await frame.getByRole("button", { name: "Undo" }).click();
  await menu.waitFor();
  await frame.getByRole("button", { name: "Clear finished" }).click();
  await frame.getByRole("heading", { name: /Done/ }).waitFor({ state: "hidden" });
  await frame.getByRole("button", { name: "Refresh" }).click();
  await frame.getByText("Checking sources…").waitFor();
  await page.evaluate(() => document.querySelector("iframe").contentWindow.postMessage({
    channel: "openchamber.sdk", v: 1, type: "session", payload: { session: { id: "ses_other", title: "Other session" } },
  }, "*"));
  await frame.getByText("No watches yet", { exact: true }).waitFor();
  assert.equal(await frame.getByText("Build discussion").count(), 0);
  assert.deepEqual(errors, []);
  console.log("OpenChamber panel: status groups, themes, narrow layout, evidence links, keyboard controls and session switching passed");
} finally {
  await browser.close();
}
