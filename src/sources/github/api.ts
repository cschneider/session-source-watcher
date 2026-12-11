// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolvePaths } from "../../protocol/paths.js";
import type { ReadErrorKind } from "../../core/source.js";

export class GitHubError extends Error {
  constructor(readonly kind: ReadErrorKind, message: string, readonly retryAfterS?: number) {
    super(message);
  }
}

export interface RateLimit {
  remaining: number;
  limit: number;
  resetAt: number;
}

export interface GitHubResponse<T> {
  status: 200 | 304;
  body?: T;
  etag?: string;
  next?: string;
  /** Seconds the provider asks clients to wait between polls (X-Poll-Interval). */
  pollInterval?: number;
}

/** Token for a host and, when known, the repository owner the request is about. */
/** Token for a host and, optionally, the `owner` or `owner/repo` being read. */
export type TokenProvider = (host: string, scope?: string) => Promise<string>;

export interface GitHubApiOptions {
  fetch?: typeof fetch;
  token?: TokenProvider;
  /** Override API base URLs by host, for tests and proxies. */
  apiBase?: Record<string, string>;
}

/**
 * The GitHub CLI account for a repository owner from `github-accounts.json` in the state
 * directory: keys `host`, `host/owner` or `host/owner/repo`, the longest match wins. Without a
 * match, the CLI's active account for the host is used.
 */
export function mappedAccount(host: string, scope: string | undefined, file = join(resolvePaths().stateDir, "github-accounts.json")): string | undefined {
  let map: Record<string, unknown>;
  try {
    map = (JSON.parse(readFileSync(file, "utf8")) as { accounts?: Record<string, unknown> }).accounts ?? {};
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") {
      throw new GitHubError("auth", `Cannot read GitHub account mapping ${file} (${code}); check filesystem and sandbox permissions.`);
    }
    return undefined;
  }
  // host/owner/repo, then host/owner, then host.
  const parts = [host, ...(scope ? scope.split("/").slice(0, 2) : [])];
  const keys = parts.map((_, i) => parts.slice(0, parts.length - i).join("/").toLowerCase());
  for (const key of keys) {
    const found = Object.entries(map).find(([scope]) => scope.toLowerCase() === key)?.[1];
    if (typeof found === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(found)) return found;
  }
  return undefined;
}

/** Token from the GitHub CLI's credential store; never persisted by the watcher. */
export function ghCliToken(host: string, scope?: string): Promise<string> {
  const override = process.env["SSW_GITHUB_TOKEN"];
  if (override) return Promise.resolve(override);
  const user = mappedAccount(host, scope);
  return new Promise((resolve, reject) => {
    execFile("gh", ["auth", "token", "--hostname", host, ...(user ? ["--user", user] : [])], { timeout: 10_000 }, (error, stdout) => {
      const token = stdout.trim();
      if (error || !token) {
        if (error && (error.code === "EACCES" || error.code === "EPERM")) {
          reject(new GitHubError("auth", `Cannot run the GitHub CLI (${error.code}); check executable and sandbox permissions.`));
          return;
        }
        reject(new GitHubError("auth", user
          ? `GitHub CLI credentials for ${user} on ${host} are unavailable. Check credential-store and sandbox access, or run "gh auth login --hostname ${host}" as ${user}.`
          : `GitHub CLI credentials for ${host} are unavailable. Check credential-store and sandbox access, or run "gh auth login --hostname ${host}".`));
      } else resolve(token);
    });
  });
}

/** `owner/repo` named by an API path such as /repos/{owner}/{repo}/... */
function scopeOf(path: string): string | undefined {
  const match = /\/repos\/([^/]+)\/([^/?]+)/.exec(path);
  return match ? `${match[1]}/${match[2]}` : undefined;
}

function graphqlRateLimited(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null && "errors" in payload && Array.isArray(payload.errors)
    && payload.errors.some((error: unknown) => typeof error === "object" && error !== null && "type" in error && error.type === "RATE_LIMITED");
}

function rateLimitError(headers: Headers, status: number): GitHubError {
  const retryAfter = Number(headers.get("retry-after"));
  const reset = Number(headers.get("x-ratelimit-reset"));
  const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter
    : Number.isFinite(reset) && reset > 0 ? Math.max(1, reset - Date.now() / 1000) : 60;
  return new GitHubError("rate-limit", `GitHub rate limit reached (${status})`, Math.ceil(wait));
}

/**
 * A 403 that is not a rate limit: GitHub refuses this resource, not the credentials (those fail
 * with 401). The message says why when GitHub does: SAML single sign-on the token is not
 * authorized for, or an organization's IP allow list.
 */
async function forbiddenError(response: Response, host: string): Promise<GitHubError> {
  let message = "";
  try {
    const body = JSON.parse(await response.text()) as { message?: unknown };
    if (typeof body.message === "string") message = body.message.replace(/\s+/g, " ").trim().slice(0, 300);
  } catch {
    // No readable body: the status alone.
  }
  if (/secondary rate limit|abuse detection/i.test(message)) return new GitHubError("rate-limit", `GitHub secondary rate limit reached (403)`, 60);
  const sso = response.headers.get("x-github-sso") ?? "";
  const ssoUrl = /url=(\S+)/.exec(sso)?.[1];
  if (/required/i.test(sso)) {
    return new GitHubError("denied", ssoUrl
      ? `GitHub requires SAML single sign-on for this organization (403); authorize the token at ${ssoUrl}`
      : `GitHub requires SAML single sign-on for this organization (403); authorize the token for it with "gh auth refresh --hostname ${host}"`);
  }
  if (/IP allow list|IP address is not permitted/i.test(message)) {
    return new GitHubError("denied", `GitHub: the organization allows access only from permitted IP addresses (403); connect to a permitted network, such as the corporate VPN. ${message}`.trim());
  }
  return new GitHubError("denied", `GitHub denied access to this resource (403)${message ? `: ${message}` : ""}`);
}

export function apiBaseFor(host: string, overrides: Record<string, string> = {}): string {
  const env = process.env["SSW_GITHUB_API_BASE"];
  if (overrides[host]) return overrides[host]!;
  if (env) return env;
  return host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`;
}

/**
 * Budget key of a GitHub account. GitHub's rate limit applies per server and login across all
 * resource types, so every GitHub source type shares this key for rate-limit backoff.
 */
export function githubBudgetKey(host: string, login: string): string {
  return `github:${host.toLowerCase()}/${login}`;
}

export class GitHubApi {
  private readonly fetchImpl: typeof fetch;
  private readonly tokenFor: TokenProvider;
  private readonly logins = new Map<string, string>();
  rateLimit: RateLimit | undefined;

  constructor(private readonly options: GitHubApiOptions = {}) {
    this.fetchImpl = options.fetch ?? fetch;
    this.tokenFor = options.token ?? ghCliToken;
  }

  async login(host: string, scope?: string): Promise<string> {
    return (await this.credentialAccount(host, scope)).account;
  }

  async credentialAccount(host: string, scope?: string): Promise<{ account: string; credentialVersion: string }> {
    const token = await this.tokenFor(host, scope);
    const key = `${host}:${createHash("sha256").update(token).digest("hex")}`;
    const cached = this.logins.get(key);
    if (cached) return { account: cached, credentialVersion: key };
    const response = await this.get<{ login: string }>(host, "/user", { signal: AbortSignal.timeout(15_000), ...(scope ? { scope } : {}) });
    const login = response.body?.login;
    if (!login) throw new GitHubError("auth", "GitHub did not return the account for the token");
    this.logins.set(key, login);
    return { account: login, credentialVersion: key };
  }

  async get<T>(
    host: string,
    path: string,
    options: { etag?: string | undefined; signal: AbortSignal; scope?: string },
  ): Promise<GitHubResponse<T>> {
    const url = path.startsWith("http") ? path : `${apiBaseFor(host, this.options.apiBase)}${path}`;
    return this.request<T>(host, url, options, undefined, scopeOf(path.startsWith("http") ? new URL(path).pathname : path));
  }

  async graphql<T>(host: string, query: string, variables: Record<string, unknown>, options: { signal: AbortSignal; scope?: string }): Promise<T> {
    const base = apiBaseFor(host, this.options.apiBase);
    const url = base.endsWith("/api/v3") ? `${base.slice(0, -3)}/graphql` : `${base}/graphql`;
    const response = await this.request<{ data?: T; errors?: Array<{ message?: string }> }>(host, url, options, { query, variables });
    if (response.body?.errors?.length || !response.body?.data) {
      throw new GitHubError("server", `GitHub GraphQL: ${response.body?.errors?.map((error) => error.message ?? "unknown error").join("; ") || "missing data"}`);
    }
    return response.body.data;
  }

  private async request<T>(
    host: string,
    url: string,
    options: { etag?: string | undefined; signal: AbortSignal; scope?: string },
    body?: { query: string; variables: Record<string, unknown> },
    inferredScope?: string,
  ): Promise<GitHubResponse<T>> {
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "session-source-watcher",
      authorization: `Bearer ${await this.tokenFor(host, options.scope ?? inferredScope)}`,
    };
    if (options.etag) headers["if-none-match"] = options.etag;
    if (body) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await this.fetchImpl(url, { headers, signal: options.signal, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      const code = (cause as NodeJS.ErrnoException | undefined)?.code ?? (error as NodeJS.ErrnoException | undefined)?.code;
      const detail = error instanceof Error ? error.message : String(error);
      throw new GitHubError("network", code === "EACCES" || code === "EPERM"
        ? `GitHub network access denied (${code}): ${detail}. Check network and sandbox permissions for ${host}.`
        : detail);
    }
    this.recordRateLimit(response.headers);
    if (response.status === 304) return { status: 304 };
    if (response.ok) {
      const payload: unknown = await response.json();
      if (body && graphqlRateLimited(payload)) throw rateLimitError(response.headers, response.status);
      const result: GitHubResponse<T> = { status: 200, body: payload as T };
      const etag = response.headers.get("etag");
      if (etag) result.etag = etag;
      const next = nextLink(response.headers.get("link"));
      if (next) result.next = next;
      const poll = Number(response.headers.get("x-poll-interval"));
      if (Number.isFinite(poll) && poll > 0) result.pollInterval = poll;
      return result;
    }
    const retryAfter = Number(response.headers.get("retry-after"));
    const remaining = response.headers.get("x-ratelimit-remaining");
    if (response.status === 429 || (response.status === 403 && (remaining === "0" || Number.isFinite(retryAfter) && retryAfter > 0))) {
      throw rateLimitError(response.headers, response.status);
    }
    if (response.status === 401) throw new GitHubError("auth", "GitHub rejected the credentials (401)");
    if (response.status === 403) throw await forbiddenError(response, host);
    if (response.status === 404) throw new GitHubError("not-found", "GitHub resource not found (404)");
    throw new GitHubError("server", `GitHub returned ${response.status}`);
  }

  private recordRateLimit(headers: Headers): void {
    const remaining = Number(headers.get("x-ratelimit-remaining"));
    const limit = Number(headers.get("x-ratelimit-limit"));
    const reset = Number(headers.get("x-ratelimit-reset"));
    if (Number.isFinite(remaining) && Number.isFinite(limit) && headers.get("x-ratelimit-limit") !== null) {
      this.rateLimit = { remaining, limit, resetAt: Number.isFinite(reset) ? reset * 1000 : Date.now() + 3_600_000 };
    }
  }
}

function nextLink(header: string | null): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (match) return match[1];
  }
  return undefined;
}
