// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { issueKey, numericId, type } from "./config.mjs";

const exec = promisify(execFile);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const verifyEveryMs = 15 * 60_000;
const maxBodyBytes = 2 * 1024 * 1024;
const pageSize = 25;
const fields = "summary,status,resolution,assignee,labels,priority,duedate,updated";
const text = (value, max = 200) => typeof value === "string" && value.length > 0 && value.length <= max;
const id = (value) => typeof value === "string" && numericId.test(value);
const timestamp = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value) && Date.parse(value) >= 0;
const complete = (value) => ({ coverage: "complete", value });
const unknown = (reason) => ({ coverage: "unknown", reason });

export class JiraError extends Error {
  constructor(kind, message, retryAfterS) {
    super(message);
    this.kind = kind;
    this.retryAfterS = retryAfterS;
  }
}

function requireShape(ok) {
  if (!ok) throw new JiraError("partial", "Jira returned an incomplete or unsupported response.");
}

export function context(signal, allowance = 18) {
  return { signal, allowance, calls: 0 };
}

function retryAfter(value) {
  if (!value) return undefined;
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  return Number.isFinite(seconds) ? Math.min(86400, Math.max(1, seconds)) : undefined;
}

async function json(response) {
  requireShape(/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") && response.body);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    requireShape(bytes <= maxBodyBytes);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new JiraError("partial", "Jira returned invalid JSON."); }
}

async function keychain({ service, account }, signal) {
  if (process.platform !== "darwin") throw new JiraError("auth", "Keychain PAT mode requires macOS.");
  try {
    const { stdout } = await exec("/usr/bin/security", ["find-generic-password", "-s", service, "-a", account, "-w"],
      { signal, timeout: 5000, maxBuffer: 8192 });
    return stdout.trim();
  } catch {
    signal.throwIfAborted();
    throw new JiraError("auth", "The configured PAT is missing or the login Keychain is unavailable.");
  }
}

export const sourceKey = (baseUrl, issueId) => `${type}:${baseUrl}:${issueId}`;
export const browseUrl = (instance, key) => `${instance.baseUrl}/browse/${key}`;

export class Jira {
  #verified = new Map();

  constructor({ fetcher = fetch, credential = keychain } = {}) {
    this.fetcher = fetcher;
    this.credential = credential;
  }

  clearIdentityCache() {
    this.#verified.clear();
  }

  async #get(instance, path, query, token, ctx) {
    ctx.signal.throwIfAborted();
    if (ctx.calls >= ctx.allowance) throw new JiraError("partial", "Jira read reached its request budget.");
    const url = new URL(`${instance.baseUrl}/rest/api/2/${path}`);
    url.search = new URLSearchParams(query).toString();
    const headers = { accept: "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    ctx.calls++;
    try {
      const response = await this.fetcher(url, { method: "GET", headers, redirect: "manual",
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(12_000)]) });
      if (response.ok) return await json(response);
      const status = response.status;
      await response.body?.cancel();
      if (status === 429 || (status === 503 && response.headers.has("retry-after"))) {
        throw new JiraError("rate-limit", "Jira asked the watcher to slow down.", retryAfter(response.headers.get("retry-after")));
      }
      if ((status === 401 && token) || (path === "myself" && status === 403)) {
        throw new JiraError("auth", "Jira rejected the Keychain PAT.");
      }
      if (status === 401 || status === 403 || status === 404) {
        throw new JiraError("not-found", "The Jira resource is unavailable to this profile.");
      }
      if (status >= 300 && status < 400) throw new JiraError("server", "Jira redirected the REST request; check the configured base URL.");
      throw new JiraError("server", `Jira returned HTTP ${status}.`);
    } catch (error) {
      ctx.signal.throwIfAborted();
      if (error instanceof JiraError) throw error;
      throw new JiraError("network", "Could not read the Jira REST API over HTTPS.");
    }
  }

  async authenticate(instance, ctx, expected) {
    let token;
    let principal = "anonymous";
    if (instance.auth.mode === "keychain-pat") {
      token = await this.credential(instance.auth, ctx.signal);
      if (typeof token !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(token)) {
        throw new JiraError("auth", "The configured Keychain entry is not a valid bearer token.");
      }
      const fingerprint = digest(token);
      let verified = this.#verified.get(instance.baseUrl);
      if (verified?.fingerprint !== fingerprint || Date.now() >= verified.until) {
        const user = await this.#get(instance, "myself", {}, token, ctx);
        requireShape(text(user?.key));
        if (user.active === false) throw new JiraError("auth", "The Jira account is inactive.");
        verified = { fingerprint, key: user.key, until: Date.now() + verifyEveryMs };
        this.#verified.set(instance.baseUrl, verified);
      }
      principal = `pat:${verified.key}`;
    }
    const account = digest(`${instance.baseUrl}\n${principal}`);
    if (expected !== undefined && expected !== account) {
      throw new JiraError("auth", "This watch belongs to a different Jira identity or auth mode; re-enroll it to switch.");
    }
    return { token, account, budgetKey: instance.origin };
  }

  async issue(instance, reference, token, ctx, detail = false) {
    const isId = id(reference);
    if (!isId && (typeof reference !== "string" || !issueKey.test(reference))) throw new JiraError("params", "Invalid Jira issue reference.");
    const issue = await this.#get(instance, `issue/${reference}`, { fields: detail ? fields : "updated" }, token, ctx);
    requireShape(id(issue?.id) && (!isId || issue.id === reference) && typeof issue.key === "string" && issueKey.test(issue.key));
    return issue;
  }

  async comments(instance, issue, token, ctx, limits) {
    const items = [];
    const seen = new Set();
    let latest = null;
    let start = 0;
    let total;
    let size = 0;
    try {
      for (;;) {
        const page = await this.#get(instance, `issue/${issue.id}/comment`, { startAt: start, maxResults: pageSize, orderBy: "-created" }, token, ctx);
        const list = page?.comments;
        requireShape(page?.startAt === start && Number.isSafeInteger(page.total) && (total === undefined || total === page.total) &&
          Array.isArray(list) && list.length <= pageSize && start + list.length <= page.total && (list.length > 0 || start === page.total));
        total = page.total;
        for (const comment of list) {
          const item = commentItem(instance, issue.key, comment);
          requireShape(!seen.has(comment.id));
          size += Buffer.byteLength(JSON.stringify(item)) + 1;
          if (items.length >= limits.maxItems || size > limits.maxMessageBytes / 2) throw new JiraError("partial", "Jira comments exceeded the watcher response budget.");
          seen.add(comment.id);
          items.push(item);
          if (!latest || item.occurredAt > latest.updated || (item.occurredAt === latest.updated && comment.id > latest.id)) {
            latest = { id: comment.id, author: item.projection.author, updated: item.occurredAt };
          }
        }
        start += list.length;
        if (start === total) return { result: { outcome: "full", items }, latest: complete(latest) };
      }
    } catch (error) {
      if (!(error instanceof JiraError) || error.kind === "auth") throw error;
      const partial = error.kind === "partial" || items.length > 0;
      return { result: partial ? { outcome: "partial", items } : { outcome: "failed", error: error.message },
        latest: unknown("comments-incomplete"), ...(error.kind === "partial" ? {} : { error }) };
    }
  }
}

function commentItem(instance, key, comment) {
  const { id: commentId, body, author, updateAuthor, updated, created } = comment ?? {};
  requireShape(id(commentId) && typeof body === "string" && timestamp(updated));
  const who = text(author?.key) ? author.key : null;
  const editor = updated === created ? author : updateAuthor;
  const actor = text(editor?.key) ? editor.key : undefined;
  const summary = { what: "Comment", quote: body.slice(0, 400), url: `${browseUrl(instance, key)}?focusedCommentId=${commentId}` };
  const displayName = (updated === created ? author : updateAuthor)?.displayName;
  if (text(displayName)) summary.actor = displayName;
  return { key: `comment:${commentId}`, category: "comments", version: updated, ...(actor ? { actor } : {}),
    occurredAt: Date.parse(updated), projection: { author: who, bodyHash: digest(body) }, summary };
}

function issueFields(issue) {
  const f = issue.fields;
  requireShape(text(f?.summary, 2000) && text(f.status?.name) && timestamp(f.updated) &&
    (f.resolution == null || text(f.resolution?.name)) && (f.assignee == null || text(f.assignee?.key)) &&
    Array.isArray(f.labels) && f.labels.length <= 200 && f.labels.every((label) => text(label)) &&
    (f.priority == null || text(f.priority?.name, 100)) && (f.duedate == null || /^\d{4}-\d{2}-\d{2}$/.test(f.duedate) && timestamp(f.duedate)));
  const state = f.status.name.trim().toLowerCase() === "closed" ? "closed" : "open";
  const resolutionName = f.resolution?.name.toLowerCase().replaceAll("\u2019", "'");
  const resolution = !resolutionName ? null : ["fixed", "done"].includes(resolutionName) ? "completed" :
    ["won't fix", "won't do"].includes(resolutionName) ? "not_planned" : resolutionName === "duplicate" ? "duplicate" : "other";
  return { state, resolution, statusName: f.status.name, title: f.summary, assignees: f.assignee ? [f.assignee.key] : [],
    labels: [...new Set(f.labels)].sort(), priority: f.priority?.name ?? null, dueDate: f.duedate ? Date.parse(f.duedate) : null,
    updated: Date.parse(f.updated) };
}

export async function collect(jira, instance, request, ctx, limits) {
  const { id: issueId } = request.locator;
  const { token } = await jira.authenticate(instance, ctx, request.account);
  const dueFields = request.dueUnits.includes("fields");
  const issue = await jira.issue(instance, issueId, token, ctx, dueFields);
  const result = { units: {}, cache: request.cache };
  const snapshot = { kind: "issue", kindVersion: 1, observedAt: request.now };
  let values;
  if (dueFields) {
    try {
      values = issueFields(issue);
      const { state, statusName, resolution, updated, ...details } = values;
      const closed = state === "closed";
      const version = issue.fields.updated;
      const url = browseUrl(instance, issue.key);
      const items = [
        { key: "status", category: "state", version, projection: { state, statusName, resolution },
          transitionFields: ["state", "statusName", "resolution"], summary: { what: "Status", detail: statusName, url } },
        { key: "fields", category: "fields", version, projection: { issueKey: issue.key, ...details },
          summary: { what: "Issue fields", detail: values.title, url } },
      ];
      requireShape(items.every((item) => Buffer.byteLength(JSON.stringify(item.projection)) <= limits.maxProjectionBytes));
      result.units.fields = { outcome: "full", items };
      result.status = { state, label: statusName.slice(0, 40), turn: closed ? "none" : "others", tone: closed ? "done" : "active",
        icon: closed ? [{ shape: "path", attrs: { d: "M3 8l3 3 7-7" } }] : [{ shape: "circle", attrs: { cx: 8, cy: 8, r: 5 } }] };
      if (closed) result.terminal = "closed";
    } catch (error) {
      if (!(error instanceof JiraError)) throw error;
      result.units.fields = { outcome: "partial", items: [] };
    }
  }
  if (request.dueUnits.includes("comments")) {
    const { result: comments, latest, error } = await jira.comments(instance, issue, token, ctx, limits);
    result.units.comments = comments;
    snapshot.latestComment = latest;
    if (comments.outcome !== "full") delete result.terminal;
    if (error) result.error = publicError(error);
  }
  if (request.structured) {
    for (const field of ["state", "resolution", "statusName", "title", "assignees", "labels", "priority", "dueDate", "updated"]) {
      snapshot[field] = values ? complete(values[field]) : unknown(dueFields ? "fields-incomplete" : "fields-not-read");
    }
    snapshot.latestComment ??= unknown("comments-not-read");
    result.evidence = snapshot;
  }
  return result;
}

export function publicError(error) {
  return { kind: error.kind, message: error.message, ...(error.retryAfterS !== undefined ? { retryAfterS: error.retryAfterS } : {}) };
}
