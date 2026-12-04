// SPDX-License-Identifier: Apache-2.0
export const name = "jira-rest";
export const type = "jira-rest-issue";
export const version = "0.1.0";
export const apache = { baseUrl: "https://issues.apache.org/jira", auth: { mode: "anonymous" } };
export const issueKey = /^[A-Z][A-Z0-9_]*-\d{1,20}$/;
export const numericId = /^\d{1,30}$/;
export const units = ["fields", "comments"];

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const selector = (value) => typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\x00-\x1f\x7f]/.test(value);
const only = (object, keys) => object && Object.keys(object).every((key) => keys.includes(key));

export function profiles(config) {
  if (!only(config, ["instances"]) || !Array.isArray(config.instances) || !config.instances.length || config.instances.length > 10) {
    throw new Error("Configure between one and ten Jira instances.");
  }
  const result = new Map();
  for (const entry of config.instances) {
    if (!only(entry, ["baseUrl", "auth"]) || typeof entry.baseUrl !== "string") throw new Error("Each Jira instance needs a base URL and auth mode.");
    let url;
    try { url = new URL(entry.baseUrl); } catch { throw new Error("Invalid Jira base URL."); }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        !/^(?:\/[A-Za-z0-9._~-]+)*\/?$/.test(url.pathname) || url.href.length > 220 || url.origin.length > 200) {
      throw new Error("Use an HTTPS Jira base URL with a plain deployment path and no credentials, query, or fragment.");
    }
    const baseUrl = url.origin + url.pathname.replace(/\/$/, "");
    if (result.has(baseUrl)) throw new Error("Each Jira base URL may be configured only once.");
    const auth = entry.auth;
    if (auth?.mode === "anonymous" && only(auth, ["mode"])) {
      result.set(baseUrl, { baseUrl, origin: url.origin, auth: { mode: "anonymous" } });
    } else if (auth?.mode === "keychain-pat" && only(auth, ["mode", "service", "account"]) && selector(auth.service) && selector(auth.account)) {
      result.set(baseUrl, { baseUrl, origin: url.origin, auth: { mode: "keychain-pat", service: auth.service, account: auth.account } });
    } else {
      throw new Error("Use anonymous auth or keychain-pat with a Keychain service and account. Do not put PAT values in the config.");
    }
  }
  return result;
}

export function manifest(instances) {
  return {
    protocol: 1, name, version, command: ["node", "main.mjs"], signIn: "verify", concurrency: 2,
    budget: { callsPerHour: 240, callsPerRead: 18 },
    sources: [{
      type,
      hosts: [...new Set([...instances.values()].map(({ origin }) => origin))],
      urlPatterns: [...instances.keys()].map((base) => `^${escapeRegex(base)}/browse/[A-Za-z][A-Za-z0-9_]*-[0-9]+(?:[?#].*)?$`),
      units: units.map((unit) => ({ name: unit, category: unit, model: "snapshot" })),
      categories: ["state", ...units], defaults: { cadenceS: 300, minCadenceS: 60, until: ["closed"] },
      readDeadlineS: 60, projectionVersion: 1,
      urgency: { state: "immediate", fields: "batched", comments: "batched" },
      evidence: { kind: "issue", kindVersion: 1 },
    }],
  };
}

export function browse(instances, raw) {
  let url;
  try { url = new URL(raw); } catch { return undefined; }
  if (url.username || url.password) return undefined;
  const match = /^(.*)\/browse\/([^/]+)$/.exec(url.pathname);
  const key = match?.[2].toUpperCase();
  const instance = match && instances.get(url.origin + match[1]);
  return instance && issueKey.test(key) ? { instance, key } : undefined;
}
