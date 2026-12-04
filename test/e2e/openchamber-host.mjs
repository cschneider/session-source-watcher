// SPDX-License-Identifier: Apache-2.0
import { join, resolve } from "node:path";

/** Host the packaged iframe and translate the SDK contract to the test canvas backend. */
export async function openChamberHost(page, url) {
  const origin = new URL(url).origin;
  const panel = resolve("dist/openchamber-extension/panel");
  await page.route(`${origin}/test-panel/**`, (route) => {
    const name = new URL(route.request().url()).pathname.split("/").at(-1);
    return route.fulfill({ path: join(panel, name) });
  });
  await page.route(`${origin}/test-host`, (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: `<!doctype html>
    <style>body{margin:0}iframe{display:block;width:100vw;height:100vh;border:0}</style>
    <script>
      const envelope = { channel: 'openchamber.sdk', v: 1 };
      const session = { id: 'ses_fixture', title: 'Test' };
      // The panel shares Copilot's CSS; only the host's theme mode is used.
      const tokens = Object.fromEntries('background elevated foreground muted subtle border hover selection focus primary mutedSurface elevatedForeground active selectionForeground primaryForeground primaryText successText warningText errorText infoText success warning error info font mono radius'.split(' ').map(key => [key, 'inherit']));
      const send = (packet) => document.querySelector('iframe').contentWindow.postMessage({ ...envelope, ...packet }, '*');
      const media = matchMedia('(prefers-color-scheme: dark)');
      const ready = () => send({ type: 'ready', payload: { theme: { mode: media.matches ? 'dark' : 'light', tokens },
        locale: 'en', directory: '/test', session, surface: 'panel', connection: { connected: false, account: '' }, settings: {}, item: null } });
      media.addEventListener('change', ready);
      addEventListener('message', async ({ data }) => {
        if (data.channel !== envelope.channel) return;
        if (data.type === 'hello') return ready();
        const reply = (payload) => send({ type: 'result', id: data.id, ok: true, payload });
        if (data.type === 'open-url') { window.lastOpened = data.payload.url; return reply(); }
        if (data.type !== 'service-request') return;
        if (data.payload.path.includes('ses_other')) return reply({ status: 200, body: JSON.stringify({ watches: [], removed: [], pending: { events: [], history: [] } }) });
        const method = data.payload.method;
        const action = data.payload.path.split('/').at(-1);
        const target = JSON.parse(data.payload.body || '{}').watch || '';
        const response = await fetch(method === 'GET' ? '/api/state' : '/api/action', {
          method, headers: { 'x-token': ${JSON.stringify(new URL(url).searchParams.get("t"))}, 'content-type': 'application/json' },
          ...(method === 'POST' ? { body: JSON.stringify({ action, target }) } : {}),
        });
        reply({ status: response.status, body: await response.text() });
      });
      window.switchSession = (id) => send({ type: 'session', payload: { session: { ...session, id } } });
    </script><iframe title="Watches" sandbox="allow-scripts" src="/test-panel/index.html"></iframe>` }));
  return `${origin}/test-host`;
}
