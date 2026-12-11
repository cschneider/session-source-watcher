// SPDX-License-Identifier: Apache-2.0
/**
 * Public evidence kinds. A kind describes a resource (an issue, a change under review, a
 * discussion thread), not a provider, so consumers handle each kind once for every source.
 * These definitions validate built-in and plugin evidence and generate `schemas/evidence/`.
 */
import { z } from "zod/v4";
import { stableStringify } from "./diff.js";
import type { PullRequestEvidence } from "./evidence.js";

const reason = z.string().min(1).max(100);
const name = z.string().min(1).max(200);
const epochMs = z.number().int().nonnegative();

/** One field of a snapshot: a verified value, or why there is none. */
export function evidenceField<T extends z.ZodType>(value: T) {
  return z.union([
    z.object({ coverage: z.literal("complete"), value }).strict(),
    z.object({ coverage: z.enum(["unknown", "unavailable"]), reason }).strict(),
  ]);
}

const people = z.array(name).max(100);

export const issueFields = {
  state: evidenceField(z.enum(["open", "closed"])),
  resolution: evidenceField(z.enum(["completed", "not_planned", "duplicate", "other"]).nullable()),
  statusName: evidenceField(z.string().max(200)),
  title: evidenceField(z.string().max(2000)),
  assignees: evidenceField(people),
  labels: evidenceField(z.array(z.string().min(1).max(200)).max(200)),
  priority: evidenceField(z.string().max(100).nullable()),
  dueDate: evidenceField(epochMs.nullable()),
  updated: evidenceField(epochMs),
  latestComment: evidenceField(z.object({ id: name, author: name.nullable(), updated: epochMs }).strict().nullable()),
};

export const changeFields = {
  state: evidenceField(z.enum(["open", "closed", "merged"])),
  draft: evidenceField(z.boolean()),
  headSha: evidenceField(z.string().min(1).max(200)),
  reviewDecision: evidenceField(z.enum(["approved", "changes_requested", "review_required"]).nullable()),
  mergeability: evidenceField(z.string().max(100).nullable()),
  mergedAt: evidenceField(epochMs.nullable()),
};

export const threadFields = {
  replyCount: evidenceField(z.number().int().nonnegative()),
  latestReply: evidenceField(z.object({ id: name, author: name.nullable(), at: epochMs }).strict().nullable()),
  rootAuthor: evidenceField(name.nullable()),
  latestEdit: evidenceField(z.object({ id: name, editedAt: epochMs }).strict().nullable()),
};

export const extensionRef = z.object({
  type: z.string().regex(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9_-]*)+$/).max(100),
  version: z.number().int().positive(),
}).loose();

function snapshotSchema<K extends string>(kind: K, fields: Record<string, z.ZodType>) {
  return z.object({
    kind: z.literal(kind),
    kindVersion: z.literal(1),
    observedAt: epochMs,
    ...fields,
    extension: extensionRef.optional(),
  }).strict();
}

export const KINDS = {
  issue: { 1: { fields: issueFields, schema: snapshotSchema("issue", issueFields) } },
  change: { 1: { fields: changeFields, schema: snapshotSchema("change", changeFields) } },
  thread: { 1: { fields: threadFields, schema: snapshotSchema("thread", threadFields) } },
} as const;

export type EvidenceKind = keyof typeof KINDS;
export const SUPPORTED_KINDS: Record<string, readonly number[]> = { issue: [1], change: [1], thread: [1] };

export type FieldValue =
  | { coverage: "complete"; value: unknown }
  | { coverage: "unknown" | "unavailable"; reason: string };

/** A kind-based snapshot: `kind`, `kindVersion`, `observedAt`, one entry per core field and an optional extension. */
export interface KindSnapshot {
  kind: string;
  kindVersion: number;
  observedAt: number;
  extension?: { type: string; version: number; [field: string]: unknown };
  [field: string]: unknown;
}

export function kindDefinition(kind: string, version: number): { fields: Record<string, z.ZodType>; schema: z.ZodType } | undefined {
  const versions = (KINDS as Record<string, Record<number, { fields: Record<string, z.ZodType>; schema: z.ZodType }>>)[kind];
  return versions?.[version];
}

export function coreFields(kind: string, version: number): string[] {
  return Object.keys(kindDefinition(kind, version)?.fields ?? {});
}

export function isKindSnapshot(value: unknown): value is KindSnapshot {
  return !!value && typeof value === "object" && typeof (value as KindSnapshot).kind === "string";
}

/** Validate a snapshot's core fields; returns the issue path on failure. */
export function validateSnapshot(value: unknown): { ok: true; snapshot: KindSnapshot } | { ok: false; error: string } {
  if (!isKindSnapshot(value) || typeof value.kindVersion !== "number") return { ok: false, error: "evidence: kind and kindVersion are required" };
  const definition = kindDefinition(value.kind, value.kindVersion);
  if (!definition) return { ok: false, error: `evidence: unsupported kind ${value.kind} v${value.kindVersion}` };
  const parsed = definition.schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `evidence.${issue?.path.join(".") ?? ""}: ${issue?.message ?? "invalid"}` };
  }
  return { ok: true, snapshot: value };
}

/** Every core field set to the same gap, for reads that produced no evidence at all. */
export function unavailableSnapshot(kind: string, version: number, observedAt: number, why: string): KindSnapshot {
  const snapshot: KindSnapshot = { kind, kindVersion: version, observedAt };
  for (const field of coreFields(kind, version)) snapshot[field] = { coverage: "unavailable", reason: why };
  return snapshot;
}

/** A field counts as settled when it is verified or the provider does not have it. */
export function settled(field: unknown): boolean {
  const value = field as FieldValue | undefined;
  return value?.coverage === "complete" || (value?.coverage === "unavailable" && value.reason === "unsupported");
}

export function snapshotFingerprintInput(snapshot: KindSnapshot | PullRequestEvidence): string {
  const { observedAt: _observedAt, ...fields } = snapshot as Record<string, unknown>;
  return stableStringify(fields);
}

/** The `change` v1 form of a GitHub pull request snapshot, for receivers of kind-based packets. */
export function changeFromPullRequest(pr: PullRequestEvidence): KindSnapshot {
  const reviewDecision = pr.reviewDecision.coverage === "complete"
    ? { coverage: "complete" as const, value: pr.reviewDecision.value === null ? null : pr.reviewDecision.value.toLowerCase() }
    : pr.reviewDecision;
  const mergedAt = pr.mergedAt.coverage === "complete"
    ? { coverage: "complete" as const, value: pr.mergedAt.value === null ? null : Date.parse(pr.mergedAt.value) }
    : pr.mergedAt;
  return {
    kind: "change",
    kindVersion: 1,
    observedAt: pr.observedAt,
    state: pr.state,
    draft: pr.draft,
    headSha: pr.headSha,
    reviewDecision,
    mergeability: pr.mergeability,
    mergedAt,
  };
}

/**
 * The version 1 packet form of `change` v1 evidence: the legacy pull request snapshot that
 * structured packets version 1 carry. The inverse of changeFromPullRequest.
 */
export function pullRequestFromChange(change: KindSnapshot): PullRequestEvidence {
  const field = (name: string) => (change as Record<string, unknown>)[name] as PullRequestEvidence["state"] | undefined
    ?? { coverage: "unavailable" as const, reason: "missing" };
  const review = field("reviewDecision") as unknown as PullRequestEvidence["reviewDecision"] | { coverage: "complete"; value: string | null };
  const merged = field("mergedAt") as unknown as { coverage: "complete"; value: number | null } | { coverage: "unknown" | "unavailable"; reason: string };
  return {
    type: "github.pull_request",
    observedAt: change.observedAt,
    state: field("state"),
    draft: field("draft") as unknown as PullRequestEvidence["draft"],
    headSha: field("headSha") as unknown as PullRequestEvidence["headSha"],
    reviewDecision: review.coverage === "complete"
      ? { coverage: "complete", value: review.value === null ? null : review.value.toUpperCase() as "APPROVED" }
      : review,
    mergeability: field("mergeability") as unknown as PullRequestEvidence["mergeability"],
    mergedAt: merged.coverage === "complete"
      ? { coverage: "complete", value: merged.value === null ? null : new Date(merged.value).toISOString() }
      : merged,
  };
}

/** Whether evidence is `change` v1, which version 1 structured packets carry as a pull request snapshot. */
export function isChangeV1(snapshot: unknown): snapshot is KindSnapshot {
  return isKindSnapshot(snapshot) && snapshot.kind === "change" && snapshot.kindVersion === 1;
}
