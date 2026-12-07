// SPDX-License-Identifier: Apache-2.0
import { SourceRegistry } from "../daemon/registry.js";
import { GitHubPullRequestSource } from "../sources/github/pullRequest.js";
import { GitHubIssueSource } from "../sources/github/issue.js";
import { GitHubBranchSource } from "../sources/github/branch.js";
import { GitHubWorkflowRunSource } from "../sources/github/workflowRun.js";
import { GitHubCommitSource } from "../sources/github/commit.js";

export function defaultSources(): SourceRegistry {
  const registry = new SourceRegistry();
  registry.register(new GitHubPullRequestSource());
  registry.register(new GitHubIssueSource());
  registry.register(new GitHubBranchSource());
  registry.register(new GitHubWorkflowRunSource());
  registry.register(new GitHubCommitSource());
  return registry;
}
