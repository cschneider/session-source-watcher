// SPDX-License-Identifier: Apache-2.0
import { connectHost } from "@openchamber/sdk";

const host = connectHost();
const listeners = new Set<() => void>();
const revisions = new Map<string, number>();
let session: string | null | undefined;
let generation = 0;
const themeRules = Array.from(document.styleSheets).flatMap((sheet) => Array.from(sheet.cssRules))
  .filter((rule): rule is CSSMediaRule => rule instanceof CSSMediaRule && rule.conditionText.replaceAll(" ", "") === "(prefers-color-scheme:dark)");

host.onReady(({ theme }) => {
  document.documentElement.style.colorScheme = theme.mode;
  for (const rule of themeRules) rule.media.mediaText = theme.mode === "dark" ? "all" : "not all";
});

host.onSession((current) => {
  const next = current?.id ?? null;
  if (next === session) return;
  session = next;
  generation++;
  revisions.clear();
  for (const listener of listeners) listener();
});

const watcherHost = {
  context: () => generation,
  onSession(listener: () => void) {
    listeners.add(listener);
    if (session !== undefined) listener();
  },
  openUrl: (url: string) => host.openUrl(url),
  async call(path: string, input?: { action: string; target: string }) {
    if (path.startsWith("/api/changed")) {
      if (!session) throw new Error("No session.");
      const after = new URL(path, "http://panel").searchParams.get("after") ?? "-1";
      const response = await host.serviceRequest({ path: `/watches/${encodeURIComponent(session)}/changed?after=${encodeURIComponent(after)}`, method: "GET" });
      if (response.status !== 200) throw new Error("Change notifications are unavailable.");
      return JSON.parse(response.body);
    }
    const reading = path === "/api/state";
    if (!session) {
      if (reading) return { watches: [], removed: [], pending: { events: [], history: [] }, noSession: true };
      throw new Error("Open a chat to manage its watches.");
    }
    const captured = generation;
    const route = `/watches/${encodeURIComponent(session)}`;
    const action = input?.action;
    const revision = input && revisions.get(input.target);
    if (input && action !== "restore" && action !== "refresh" && revision === undefined) {
      throw new Error("The watch changed. Refresh and retry.");
    }
    const request = {
      path: reading ? route : `${route}/${action}`,
      method: reading ? "GET" as const : "POST" as const,
      ...(input && action !== "refresh" ? { body: JSON.stringify({
        watch: input.target, expectedRevision: action === "restore" ? undefined : revision,
      }) } : {}),
    };
    const response = await host.serviceRequest(request);
    const data = JSON.parse(response.body);
    if (response.status !== 200) throw new Error(data.error ?? "Watches are unavailable.");
    if (reading && captured === generation) {
      revisions.clear();
      for (const watch of data.watches) revisions.set(watch.id, watch.revision);
    }
    return data;
  },
};

Object.assign(globalThis, { watcherHost });
window.addEventListener("pagehide", () => host.dispose(), { once: true });
