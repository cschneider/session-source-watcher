// SPDX-License-Identifier: Apache-2.0
import type { Urgency } from "./model.js";

export interface ReadUnit {
  name: string;
  category: string;
  model: "snapshot" | "delta" | "query";
}

export interface KnownItem {
  key: string;
  unit: string;
  revision: number;
  fingerprint: string;
  projection: Record<string, unknown>;
  missingCount: number;
}

export interface Checkpoint {
  unit: string;
  coverage: "complete" | "partial" | "failed";
  cursor?: string | undefined;
  lastFullAt?: number | undefined;
  nextDueAt: number;
}

export interface ObservedItem {
  key: string;
  category: string;
  /** Provider version used for echo matching, such as an ID, timestamp or SHA. */
  version?: string | undefined;
  /** Normalized state without volatile fields; its hash detects changes. */
  projection: Record<string, unknown>;
  /** A change of one of these projection fields is a state transition. */
  transitionFields?: readonly string[];
  actor?: string | undefined;
  occurredAt?: number | undefined;
  /** Bounded fields used to render the change. */
  summary: Record<string, string | number>;
}

export type UnitResult =
  | { outcome: "unchanged" }
  | { outcome: "full"; items: ObservedItem[]; scope?: string; cursor?: string }
  | { outcome: "delta"; items: ObservedItem[]; cursor: string }
  /** `cursor` only sets a first watermark; a partial read never advances one. */
  | { outcome: "partial"; items: ObservedItem[]; cursor?: string }
  | { outcome: "failed"; error: string };

export interface ReadInput<L> {
  locator: L;
  account: string;
  dueUnits: readonly string[];
  categories: readonly string[];
  items: ReadonlyMap<string, KnownItem>;
  checkpoints: ReadonlyMap<string, Checkpoint>;
  cache: Record<string, string>;
  final: boolean;
  cadenceS: number;
  now: number;
  signal: AbortSignal;
}

export type ReadErrorKind = "auth" | "not-found" | "rate-limit" | "network" | "server";

export interface ReadResult {
  units: Record<string, UnitResult>;
  cache: Record<string, string>;
  terminal?: string | undefined;
  /** Seconds until each read unit is due again. */
  nextDueS?: Record<string, number>;
  rateLimit?: { remaining: number; limit: number; resetAt: number };
  error?: { kind: ReadErrorKind; message: string; retryAfterS?: number };
}

export interface SourceAdapter<L = unknown> {
  type: string;
  categories: readonly string[];
  units: readonly ReadUnit[];
  defaults: { cadenceS: number; minCadenceS: number; until: readonly string[] };
  canonicalize(input: unknown): { key: string; locator: L; url: string };
  resolveAccount(locator: L): Promise<string>;
  read(input: ReadInput<L>): Promise<ReadResult>;
  /** Icon shown before the source has been read. */
  icon?: readonly IconPart[];
  /** Display state of the source, such as an open or merged pull request, from its known items. */
  status?(items: ReadonlyMap<string, Record<string, unknown>>): SourceStatus | undefined;
  /** Default urgency of a change, before subscription policy. */
  urgency(category: string, summary: Record<string, string | number>, kind: string): Urgency;
}

/** Meaning of a status; user interfaces choose the colors. */
export type StatusTone = "active" | "draft" | "done" | "closed" | "attention";

/** One shape of a 16x16 icon. Icons are data, never markup. */
export interface IconPart {
  shape: "path" | "circle" | "rect" | "line";
  attrs: Record<string, number | string>;
}

export interface SourceStatus {
  /** Stable machine value, such as "merged". */
  state: string;
  /** Short text for people, such as "Merged". */
  label: string;
  tone: StatusTone;
  icon: readonly IconPart[];
}

const ICON_ATTRS: Record<IconPart["shape"], readonly string[]> = {
  path: ["d"],
  circle: ["cx", "cy", "r"],
  rect: ["x", "y", "width", "height", "rx"],
  line: ["x1", "y1", "x2", "y2"],
};
const TONES: readonly StatusTone[] = ["active", "draft", "done", "closed", "attention"];

/** Keep only well-formed icon shapes: known shapes, their geometry attributes, numbers or path data. */
export function safeIcon(parts: unknown): IconPart[] {
  if (!Array.isArray(parts)) return [];
  const safe: IconPart[] = [];
  for (const part of parts.slice(0, 12)) {
    const shape = (part as IconPart)?.shape;
    if (!shape || !Object.hasOwn(ICON_ATTRS, shape)) continue;
    const attrs: Record<string, number | string> = {};
    for (const name of ICON_ATTRS[shape]) {
      const value = (part as IconPart).attrs?.[name];
      if (typeof value === "number" && Number.isFinite(value)) attrs[name] = value;
      else if (name === "d" && typeof value === "string" && value.length <= 500 && /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s-]+$/.test(value)) attrs[name] = value;
    }
    if (Object.keys(attrs).length) safe.push({ shape, attrs });
  }
  return safe;
}

export function safeStatus(status: SourceStatus | undefined): SourceStatus | undefined {
  if (!status || typeof status.state !== "string" || typeof status.label !== "string") return undefined;
  return {
    state: status.state.slice(0, 40),
    label: status.label.slice(0, 40),
    tone: TONES.includes(status.tone) ? status.tone : "active",
    icon: safeIcon(status.icon),
  };
}
