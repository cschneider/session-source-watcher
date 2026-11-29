// SPDX-License-Identifier: Apache-2.0
declare const __SSW_VERSION__: string | undefined;

/** Release of this build, set when packaging; "dev" for builds run from source. */
export const RELEASE: string = typeof __SSW_VERSION__ === "string" ? __SSW_VERSION__ : "dev";

/** Whether release a is older than release b; "dev" and unknown releases are never compared. */
export function olderRelease(a: string | undefined, b: string): boolean {
  if (b === "dev") return false;
  if (!a) return true;
  if (a === "dev") return false;
  const parse = (value: string) => value.replace(/^v/, "").split(/[.-]/).slice(0, 3).map((part) => Number(part) || 0);
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if (x[i]! !== y[i]!) return x[i]! < y[i]!;
  return false;
}
