// SPDX-License-Identifier: Apache-2.0
import { connectHost } from "@openchamber/sdk";
import { applyHostReady, mountBadge, mountBanner, mountButton, mountEmpty, mountMenu, mountSpinner } from "@openchamber/sdk/ui";

type Watch = {
  id: string; url: string; type?: string; label: string; state: string; health: string; revision: number;
  status: string; pending: number; gap?: string; preview?: string; previewUrl?: string; signIn?: string;
  statusLabel?: string; statusTone?: string; previewActor?: string; previewAt?: string;
  checkedAt?: string; checking?: boolean; sleeping?: boolean; coverage?: string; changes?: string[];
  reason?: string; origin?: string; thread?: { quote: string; actor?: string };
  deliveries?: { label: string; url?: string | number; state: string }[];
};
type Target = { id: string; revision?: number };
type Action = "pause" | "resume" | "remove" | "wake" | "restore" | "refresh" | "clear-finished";
type WatchList = {
  watches?: Watch[]; removed?: { watch?: string; source: string; url: string; undoable: boolean }[];
  previewsOmitted?: number; refreshed?: number; warning?: string; error?: string;
};

const host = connectHost();
const list = document.querySelector<HTMLElement>("#watches")!;
const errorRoot = document.querySelector<HTMLElement>("#error")!;
const delivery = document.querySelector<HTMLElement>("#delivery")!;
const refreshRoot = document.querySelector<HTMLElement>("#refresh")!;
const announcement = document.querySelector<HTMLElement>("#announcement")!;
let session: string | undefined;
let generation = 0;
let mounted = false;
let refresh: ReturnType<typeof mountButton>;
let notice: ReturnType<typeof mountBanner> | undefined;
let lastView: string | undefined;
let timeout: ReturnType<typeof setTimeout> | undefined;
let poll: ReturnType<typeof setInterval> | undefined;
let busy = false;
const rowControls: { dispose: () => void }[] = [];
const expanded = new Set<string>();

const groupNames = ["Needs attention", "Watching", "Done"] as const;
const finished = (watch: Watch) => watch.state === "completed" || watch.state === "expired";

function group(watch: Watch) {
  if (finished(watch)) return "Done";
  if (watch.gap || watch.signIn || watch.health === "blocked" || watch.health === "degraded") return "Needs attention";
  return "Watching";
}

const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: "auto", style: "short" });
function ago(timestamp: string | undefined) {
  if (!timestamp) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(timestamp)) / 60_000));
  if (!Number.isFinite(minutes)) return "";
  if (minutes === 0) return "just now";
  if (minutes < 60) return relativeTime.format(-minutes, "minute");
  if (minutes < 1440) return relativeTime.format(-Math.floor(minutes / 60), "hour");
  return relativeTime.format(-Math.floor(minutes / 1440), "day");
}

function addText(parent: HTMLElement, tag: string, value: string) {
  const node = document.createElement(tag);
  node.textContent = value;
  parent.append(node);
  return node;
}

function clearRows() {
  for (const control of rowControls.splice(0)) control.dispose();
  list.replaceChildren();
  delivery.hidden = true;
}

function showError(message?: string) {
  notice?.dispose();
  notice = message ? mountBanner(errorRoot, { title: "Watches couldn’t update", body: message, tone: "error" }) : undefined;
}

function link(parent: HTMLElement, label: string, url: string | undefined, className: string) {
  if (url && /^https:\/\//i.test(url)) {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.textContent = label;
    anchor.className = className;
    anchor.addEventListener("click", (event) => {
      event.preventDefault();
      void host.openUrl(url).catch(() => showError("Could not open the link."));
    });
    parent.append(anchor);
  } else {
    addText(parent, "span", label).className = className;
  }
}

function drawRow(parent: HTMLElement, watch: Watch) {
  const row = addText(parent, "li", "");
  row.className = "row";
  const content = addText(row, "div", "");
  const heading = addText(content, "div", "");
  heading.className = "source-heading";
  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const glyph = document.createElementNS("http://www.w3.org/2000/svg", "path");
  icon.setAttribute("viewBox", "0 0 16 16");
  icon.setAttribute("aria-hidden", "true");
  icon.setAttribute("class", "glyph");
  glyph.setAttribute("d", watch.thread ? "M3 3.5h10v7H8l-3.5 2.5v-2.5H3z" : watch.type?.startsWith("github.pull") ?
    "M4.5 5.5v5m7 0V7.5c0-1.6-.8-3-3-3m0 0L10 3m-1.5 1.5L10 6M6 4a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0m0 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0m7 0a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0" :
    "M4.5 8h7M8 4.5v7M13.5 8a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0z");
  icon.append(glyph);
  heading.append(icon);
  link(heading, watch.label, watch.url, "source");
  if (watch.status) addText(content, "p", watch.status).className = "summary";
  const badges = addText(content, "div", "");
  badges.className = "row-badges";
  const warning = watch.health === "blocked" || watch.health === "degraded";
  const stateLabel = warning ? (watch.health === "blocked" ? "Blocked" : "Degraded") :
    ({ active: watch.statusLabel ?? "Watching", completed: watch.statusLabel ?? "Done", expired: "Expired", paused: "Paused", suspended: "Suspended" } as Record<string, string>)[watch.state] ?? watch.state;
  const tone = warning || watch.statusTone === "attention" ? "warning" : watch.statusTone === "done" || watch.state === "completed" ? "success" : "neutral";
  rowControls.push(mountBadge(badges, { label: stateLabel, tone }));
  if (watch.pending) rowControls.push(mountBadge(badges, { label: `${watch.pending} awaiting delivery`, tone: "info" }));
  if (watch.gap) rowControls.push(mountBadge(badges, { label: "Delivery gap", tone: "warning" }));
  if (watch.checking) rowControls.push(mountSpinner(badges, { label: "Checking" }));
  else if (watch.sleeping && !warning) addText(badges, "span", "Sleeping").className = "quiet";
  if (watch.thread) {
    const opening = addText(content, "p", "");
    opening.className = "preview quiet";
    addText(opening, "strong", "Thread: ");
    link(opening, [watch.thread.actor, watch.thread.quote].filter(Boolean).join(" · "), watch.url, "evidence");
  }
  if (watch.preview) {
    const preview = addText(content, "p", "");
    preview.className = "preview";
    addText(preview, "strong", "Latest: ");
    link(preview, [watch.previewActor, watch.preview].filter(Boolean).join(" · "), watch.previewUrl ?? watch.url, "evidence");
    if (watch.previewAt) addText(preview, "time", ` · ${ago(watch.previewAt)}`).setAttribute("datetime", watch.previewAt);
  }
  if (watch.signIn || watch.gap) addText(content, "p", [watch.signIn, watch.gap].filter(Boolean).join(" · ")).className = "hint";
  if (watch.coverage || watch.checkedAt || watch.changes?.length) {
    const details = document.createElement("details");
    details.className = "details";
    details.open = expanded.has(watch.id);
    details.ontoggle = () => { if (details.open) expanded.add(watch.id); else expanded.delete(watch.id); };
    content.append(details);
    addText(details, "summary", "Watch details");
    if (watch.checkedAt) addText(details, "p", `Last checked ${ago(watch.checkedAt)}`).title = watch.checkedAt;
    if (watch.coverage) addText(details, "p", `Coverage: ${watch.coverage}`);
    if (watch.changes?.length) addText(details, "p", `Changes: ${watch.changes.join(", ")}`);
    if (watch.origin) addText(details, "p", watch.origin === "user" ? "Added by you" : `Added by the agent${watch.reason ? `: ${watch.reason}` : ""}`);
    if (watch.deliveries?.length) {
      addText(details, "strong", "Outstanding updates");
      for (const update of watch.deliveries) {
        const line = addText(details, "p", "");
        link(line, update.label, typeof update.url === "string" ? update.url : undefined, "evidence");
        const state = ({ admitted: "Queued for next turn", reconciling: "Checking delivery", unconfirmed: "Delivery not confirmed", undeliverable: "Delivery failed" } as Record<string, string>)[update.state];
        addText(line, "span", ` · ${state ?? "Waiting to send"}`);
      }
    }
  }

  const actions = addText(row, "div", "");
  actions.className = "actions";
  const items = [];
  if (watch.state === "active" && watch.health === "blocked" && watch.type?.startsWith("github.")) {
    items.push({ id: "wake", label: "Retry with current credentials" });
  } else if (watch.state === "active" && watch.sleeping) {
    items.push({ id: "wake", label: "Wake for faster checks" });
  }
  if (watch.state === "active") items.push({ id: "pause", label: "Pause" });
  if (watch.state === "paused") items.push({ id: "resume", label: "Resume" });
  items.push({ id: "remove", label: "Remove", destructive: true });
  rowControls.push(mountMenu(actions, {
    label: "⋯", size: "xs", variant: "ghost", items,
    onSelect: (id) => void load(id as Action, watch),
  }));
  const trigger = actions.querySelector("button");
  trigger?.setAttribute("aria-label", `Actions for ${watch.label}`);
  return trigger;
}

function draw(watches: Watch[], removed: NonNullable<WatchList["removed"]>, previewsOmitted: number, focusWatch?: string) {
  clearRows();
  if (!watches.length && !removed.length) {
    rowControls.push(mountEmpty(list, { title: "No watches yet", body: "Ask the agent in this chat to watch a pull request, issue, or thread." }));
    return;
  }
  delivery.hidden = !watches.length;
  if (previewsOmitted) addText(list, "p", "Some previews are hidden because this list is large.").className = "quiet";
  let focus: HTMLButtonElement | null | undefined;
  for (const name of groupNames) {
    const members = watches.filter((watch) => group(watch) === name);
    if (!members.length) continue;
    const section = addText(list, "section", "");
    section.className = "group";
    const heading = addText(section, "h2", name);
    heading.className = "group-heading";
    addText(heading, "span", String(members.length)).className = "count";
    if (name === "Done") {
      const clear = addText(heading, "span", "");
      clear.className = "group-action";
      rowControls.push(mountButton(clear, { label: "Clear finished", size: "xs", variant: "ghost", onClick: () => void load("clear-finished") }));
    }
    const rows = addText(section, "ul", "");
    rows.className = "rows";
    for (const watch of members) {
      const trigger = drawRow(rows, watch);
      if (watch.id === focusWatch) focus = trigger;
    }
  }
  if (removed.length) {
    const section = addText(list, "section", "");
    section.className = "group";
    addText(section, "h2", "Recently removed").className = "group-heading";
    const rows = addText(section, "ul", "");
    rows.className = "rows";
    for (const entry of removed) {
      const id = entry.watch;
      if (!id) continue;
      const row = addText(rows, "li", "");
      row.className = "row";
      link(row, entry.source, entry.url, "source quiet");
      rowControls.push(mountButton(addText(row, "span", ""), { label: "Undo", size: "xs", variant: "secondary", onClick: () => void load("restore", { id }) }));
    }
  }
  if (focusWatch) focus?.focus();
}

async function load(action?: Action, watch?: Target, passive = false) {
  if (passive && (!session || busy || document.hidden || list.contains(document.activeElement))) return;
  const request = ++generation;
  if (!passive) {
    clearTimeout(timeout);
    showError();
  }
  if (!session) {
    clearRows();
    refresh.update({ disabled: true, loading: false });
    list.inert = false;
    list.removeAttribute("aria-busy");
    rowControls.push(mountEmpty(list, { title: "Open a chat", body: "Watches belong to the session that follows them." }));
    return;
  }
  if (!passive) {
    busy = true;
    refresh.update({ disabled: true, loading: true });
    list.inert = true;
    list.setAttribute("aria-busy", "true");
    if (!list.hasChildNodes()) rowControls.push(mountSpinner(list, { label: "Loading watches" }));
  }
  try {
    const response = await host.serviceRequest({
      method: action ? "POST" : "GET",
      path: `/watches/${encodeURIComponent(session)}${action ? `/${action}` : ""}`,
      ...(watch ? { body: JSON.stringify({ watch: watch.id, expectedRevision: watch.revision }) } : {}),
    });
    if (request !== generation) return;
    const data = JSON.parse(response.body) as WatchList;
    if (response.status !== 200 || !data.watches) throw new Error(data.error ?? "Watches are unavailable.");
    if (passive && list.contains(document.activeElement)) return;
    const removed = (data.removed ?? []).filter((entry) => entry.watch && entry.undoable);
    const snapshot = JSON.stringify([data.watches, removed, data.previewsOmitted]);
    if (snapshot !== lastView || !list.hasChildNodes()) {
      lastView = snapshot;
      list.inert = false;
      draw(data.watches, removed, data.previewsOmitted ?? 0, action !== "remove" ? watch?.id : undefined);
    }
    if (data.warning) showError(data.warning);
    if (action === "refresh" || action === "wake") {
      announcement.textContent = action === "refresh" && !data.refreshed ? "No new checks scheduled." : "Checking sources…";
      timeout = setTimeout(() => { announcement.textContent = ""; void load(undefined, undefined, true); }, 1400);
    }
  } catch (error) {
    if (request === generation && !passive) {
      if (!list.querySelector(".rows")) clearRows();
      showError(error instanceof Error ? error.message : "Watches are unavailable.");
    }
  } finally {
    if (request === generation && !passive) {
      busy = false;
      refresh.update({ disabled: false, loading: false });
      list.inert = false;
      list.removeAttribute("aria-busy");
      if (action === "remove") refreshRoot.querySelector("button")?.focus();
    }
  }
}

host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  if (mounted) return;
  mounted = true;
  refresh = mountButton(refreshRoot, { label: "Refresh", size: "xs", variant: "ghost", onClick: () => void load("refresh") });
  session = context.session?.id;
  void load();
  poll = setInterval(() => void load(undefined, undefined, true), 5000);
  host.onSession((current) => {
    if (session === current?.id) return;
    session = current?.id;
    lastView = undefined;
    busy = false;
    announcement.textContent = "";
    clearRows();
    void load();
  });
});
window.addEventListener("pagehide", () => {
  generation++;
  clearTimeout(timeout);
  clearInterval(poll);
  clearRows();
  notice?.dispose();
  refresh?.dispose();
  host.dispose();
}, { once: true });
