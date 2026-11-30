// SPDX-License-Identifier: Apache-2.0
export type EvidenceField<T> =
  | { coverage: "complete"; value: T }
  | { coverage: "unknown" | "unavailable"; reason: string };

export interface PullRequestEvidence {
  type: "github.pull_request";
  observedAt: number;
  state: EvidenceField<"open" | "closed" | "merged">;
  draft: EvidenceField<boolean>;
  headSha: EvidenceField<string>;
  reviewDecision: EvidenceField<"APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null>;
  mergeability: EvidenceField<string | null>;
  mergedAt: EvidenceField<string | null>;
}

export const PR_EVIDENCE_UNITS = ["state", "draft", "headSha", "reviewDecision", "mergeability", "mergedAt"] as const;
export type EvidenceTimes = Partial<Record<(typeof PR_EVIDENCE_UNITS)[number], number>>;

export function unavailablePullRequestEvidence(observedAt: number): PullRequestEvidence {
  const gap = { coverage: "unavailable", reason: "state-read-failed" } as const;
  return { type: "github.pull_request", observedAt, state: gap, draft: gap, headSha: gap, reviewDecision: gap, mergeability: gap, mergedAt: gap };
}
