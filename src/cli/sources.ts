// SPDX-License-Identifier: Apache-2.0
import { SourceRegistry } from "../daemon/registry.js";
import { GitHubPullRequestSource } from "../sources/github/pullRequest.js";
import { GitHubIssueSource } from "../sources/github/issue.js";
import { GitHubBranchSource } from "../sources/github/branch.js";

export function defaultSources(): SourceRegistry {
  const registry = new SourceRegistry();
  registry.register(new GitHubPullRequestSource());
  registry.register(new GitHubIssueSource());
  registry.register(new GitHubBranchSource());
  return registry;
}
