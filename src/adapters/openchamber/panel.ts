// SPDX-License-Identifier: Apache-2.0
import { connectHost } from "@openchamber/sdk";
import { applyHostReady } from "@openchamber/sdk/ui";

type Watch = {
  id: string; url: string; label: string; state: string; health: string; revision: number;
  status: string; pending: number; gap?: string; preview?: string; signIn?: string;
};

const host = connectHost();
const list = document.querySelector<HTMLElement>("#watches")!;
const message = document.querySelector<HTMLElement>("#message")!;
const refresh = document.querySelector<HTMLButtonElement>("#refresh")!;
let session: string | undefined;
let generation = 0;

function addText(parent: HTMLElement, tag: string, value: string) {
  const node = document.createElement(tag);
  node.textContent = value;
  parent.append(node);
  return node;
}

function draw(watches: Watch[]) {
  list.replaceChildren();
  for (const watch of watches) {
    const card = document.createElement("li");
    list.append(card);
    const title = addText(card, "button", watch.label) as HTMLButtonElement;
    title.className = "source";
    if (/^https:\/\//.test(watch.url)) title.onclick = () => void host.openUrl(watch.url).catch(() => { message.textContent = "Could not open the watched source."; });
    addText(card, "p", `${watch.state} · ${watch.health} · ${watch.status}`);
    if (watch.preview) addText(card, "p", watch.preview);
    if (watch.signIn) addText(card, "p", watch.signIn);
    if (watch.gap) addText(card, "p", watch.gap);
    if (watch.pending) addText(card, "p", `${watch.pending} pending`);
    const actions = document.createElement("div");
    card.append(actions);
    const toggle = watch.state === "paused" ? "resume" : watch.state === "active" ? "pause" : undefined;
    for (const action of toggle ? [toggle, "remove"] : ["remove"]) {
      const button = addText(actions, "button", action[0]!.toUpperCase() + action.slice(1)) as HTMLButtonElement;
      button.onclick = () => void load(action, watch);
    }
  }
}

async function load(action?: string, watch?: Watch) {
  const request = ++generation;
  if (!session) {
    list.replaceChildren();
    message.textContent = "Open an OpenCode session to see its watches.";
    return;
  }
  refresh.disabled = true;
  list.inert = true;
  try {
    const response = await host.serviceRequest({
      method: action ? "POST" : "GET",
      path: `/watches/${encodeURIComponent(session)}${action ? `/${action}` : ""}`,
      ...(watch ? { body: JSON.stringify({ watch: watch.id, expectedRevision: watch.revision }) } : {}),
    });
    if (request !== generation) return;
    const data = JSON.parse(response.body) as { watches?: Watch[]; error?: string };
    if (response.status !== 200 || !data.watches) throw new Error(data.error ?? "Watches are unavailable.");
    draw(data.watches);
    message.textContent = data.watches.length ? "Updates are queued for the session’s next turn." : "No watches. Ask the agent to watch a supported URL.";
  } catch (error) {
    if (request === generation) message.textContent = error instanceof Error ? error.message : "Watches are unavailable.";
  } finally {
    if (request === generation) {
      refresh.disabled = false;
      list.inert = false;
    }
  }
}

host.onReady((context) => applyHostReady(context, document.documentElement));
host.onSession((current) => {
  if (session === current?.id) return;
  session = current?.id;
  list.replaceChildren();
  refresh.disabled = !session;
  void load();
});
refresh.onclick = () => void load();
window.addEventListener("pagehide", () => host.dispose(), { once: true });
