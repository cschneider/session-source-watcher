// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import type { ObservationKind, Urgency } from "./model.js";
import type { KnownItem, ObservedItem, UnitResult } from "./source.js";

export interface KnownItemState extends KnownItem {
  summary: Record<string, string | number>;
  removed: boolean;
}

export interface DiffObservation {
  itemKey: string;
  unit: string;
  revision: number;
  kind: ObservationKind;
  category: string;
  version?: string | undefined;
  actor?: string | undefined;
  actorIsSelf?: boolean | undefined;
  keepOwnUrgency?: boolean | undefined;
  urgency?: Urgency | undefined;
  occurredAt?: number | undefined;
  summary: Record<string, string | number>;
  previous?: Record<string, string | number> | undefined;
}

export interface ItemWrite {
  key: string;
  unit: string;
  revision: number;
  fingerprint: string;
  version?: string | undefined;
  projection: Record<string, unknown>;
  summary: Record<string, string | number>;
  missingCount: number;
  removed: boolean;
}

export interface DiffResult {
  observations: DiffObservation[];
  items: ItemWrite[];
}

/** Stable JSON: object keys sorted, so equal values hash equally. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

export function fingerprint(projection: Record<string, unknown>): string {
  return createHash("sha256").update(stableStringify(projection)).digest("hex").slice(0, 32);
}

/**
 * Compare unit results with the latest known items.
 *
 * Deletion is only inferred from two consecutive complete full reads; unchanged,
 * delta, partial and failed results never make a known item look missing.
 * Units listed in `baselineUnits` record their items without observations.
 */
export function diffRead(
  units: Record<string, UnitResult>,
  known: ReadonlyMap<string, KnownItemState>,
  baselineUnits: ReadonlySet<string>,
  /**
   * Units whose projection format changed since their items were stored. An item reporting the
   * same provider version as before is re-baselined without an observation; a versionless item
   * still produces one, marked `reason: "plugin-upgrade"`.
   */
  rebaselineUnits: ReadonlySet<string> = new Set(),
): DiffResult {
  const observations: DiffObservation[] = [];
  const items = new Map<string, ItemWrite>();

  for (const [unit, result] of Object.entries(units)) {
    if (result.outcome === "unchanged" || result.outcome === "failed") continue;
    const baseline = baselineUnits.has(unit);
    const rebaseline = rebaselineUnits.has(unit);
    const seen = new Set<string>();

    for (const observed of result.items) {
      const item = { ...observed, summary: { ...observed.summary, category: observed.category } };
      seen.add(item.key);
      const print = fingerprint(item.projection);
      const prior = items.get(item.key) ?? known.get(item.key);
      if (prior && !prior.removed && prior.fingerprint === print) {
        // Unchanged: no observation, but keep the stored summary current, so fields added by a
        // newer adapter version (such as a pull request's head repository) reach existing watches.
        const summaryChanged = "summary" in prior && stableStringify(prior.summary) !== stableStringify(item.summary);
        if (prior.missingCount > 0 || summaryChanged || prior.version !== item.version) {
          items.set(item.key, { ...toWrite(prior), summary: item.summary, missingCount: 0, version: item.version });
        }
        continue;
      }
      if (rebaseline && prior && !prior.removed && prior.version !== undefined && prior.version === item.version) {
        items.set(item.key, { ...toWrite(prior), fingerprint: print, projection: item.projection, summary: item.summary, missingCount: 0 });
        continue;
      }
      // A newer adapter version may add or drop projection fields. When every field both versions
      // have is equal, the item did not change: refresh it without an observation.
      if (prior && !prior.removed && sameSharedFields(prior.projection, item.projection)) {
        items.set(item.key, { ...toWrite(prior), fingerprint: print, projection: item.projection, summary: item.summary, missingCount: 0, version: item.version });
        continue;
      }
      const revision = (prior?.revision ?? 0) + 1;
      items.set(item.key, {
        key: item.key,
        unit,
        revision,
        fingerprint: print,
        version: item.version,
        projection: item.projection,
        summary: item.summary,
        missingCount: 0,
        removed: false,
      });
      if (baseline) continue;
      const upgraded = rebaseline && prior && !prior.removed && item.version === undefined;
      observations.push({
        itemKey: item.key,
        unit,
        revision,
        kind: classify(prior, item),
        category: item.category,
        version: item.version,
        actor: item.actor,
        ...(item.actorIsSelf ? { actorIsSelf: true } : {}),
        ...(item.keepOwnUrgency ? { keepOwnUrgency: true } : {}),
        ...(item.urgency ? { urgency: item.urgency } : {}),
        occurredAt: item.occurredAt,
        summary: upgraded ? { ...item.summary, reason: "plugin-upgrade" } : item.summary,
        previous: prior && !prior.removed ? prior.summary : undefined,
      });
    }

    if (result.outcome !== "full") continue;
    for (const prior of known.values()) {
      if (prior.unit !== unit || prior.removed || seen.has(prior.key)) continue;
      if (result.scope !== undefined && !prior.key.startsWith(result.scope)) continue;
      const missingCount = prior.missingCount + 1;
      if (missingCount < 2 || baseline) {
        items.set(prior.key, { ...toWrite(prior), missingCount });
        continue;
      }
      const revision = prior.revision + 1;
      items.set(prior.key, { ...toWrite(prior), revision, missingCount, removed: true });
      observations.push({
        itemKey: prior.key,
        unit,
        revision,
        kind: "removed",
        category: String(prior.summary["category"] ?? unit),
        summary: prior.summary,
      });
    }
  }
  return { observations, items: [...items.values()] };
}

export function classify(prior: Pick<KnownItemState, "projection" | "removed"> | undefined, item: ObservedItem): ObservationKind {
  if (!prior || prior.removed) return "created";
  for (const field of item.transitionFields ?? []) {
    if (stableStringify(prior.projection[field]) !== stableStringify(item.projection[field])) return "transition";
  }
  return "updated";
}

function sameSharedFields(before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  const shared = Object.keys(before).filter((key) => key in after);
  if (shared.length === Object.keys(before).length && shared.length === Object.keys(after).length) return false;
  return shared.length > 0 && shared.every((key) => stableStringify(before[key]) === stableStringify(after[key]));
}

function toWrite(item: KnownItemState): ItemWrite {
  return {
    key: item.key,
    unit: item.unit,
    revision: item.revision,
    fingerprint: item.fingerprint,
    version: item.version,
    projection: item.projection,
    summary: item.summary,
    missingCount: item.missingCount,
    removed: item.removed,
  };
}
