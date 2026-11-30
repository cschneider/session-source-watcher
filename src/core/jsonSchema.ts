// SPDX-License-Identifier: Apache-2.0
/**
 * A JSON Schema (draft 2020-12) validator for the keyword subset that evidence extension schemas
 * may use. Schemas with other keywords are refused at installation, so validation never silently
 * ignores a constraint.
 */

type Schema = boolean | { [keyword: string]: unknown };

const SUPPORTED = new Set([
  "$schema", "$id", "$comment", "$defs", "$ref", "title", "description", "examples", "default",
  "type", "enum", "const", "properties", "required", "additionalProperties", "items", "prefixItems",
  "anyOf", "oneOf", "allOf", "not", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
  "minLength", "maxLength", "pattern", "minItems", "maxItems", "uniqueItems", "minProperties", "maxProperties",
]);

/** Keywords outside the supported subset, as JSON pointers; empty when the schema is usable. */
export function unsupportedKeywords(schema: unknown, path = "#"): string[] {
  if (typeof schema === "boolean") return [];
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return [`${path} (not a schema)`];
  const found: string[] = [];
  for (const [keyword, value] of Object.entries(schema)) {
    if (!SUPPORTED.has(keyword)) found.push(`${path}/${keyword}`);
    else if (keyword === "$ref" && (typeof value !== "string" || !/^#\/\$defs\/[\w.-]+$/.test(value))) found.push(`${path}/$ref (only local #/$defs references)`);
    else if (keyword === "pattern" && typeof value === "string") {
      try {
        new RegExp(value, "u");
      } catch {
        found.push(`${path}/pattern (invalid)`);
      }
    }
  }
  const object = schema as Record<string, unknown>;
  for (const keyword of ["properties", "$defs"]) {
    const children = object[keyword];
    if (children && typeof children === "object") {
      for (const [name, child] of Object.entries(children)) found.push(...unsupportedKeywords(child, `${path}/${keyword}/${name}`));
    }
  }
  for (const keyword of ["additionalProperties", "items", "not"]) {
    if (keyword in object && typeof object[keyword] !== "boolean") found.push(...unsupportedKeywords(object[keyword], `${path}/${keyword}`));
  }
  for (const keyword of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
    const list = object[keyword];
    if (Array.isArray(list)) list.forEach((child, index) => found.push(...unsupportedKeywords(child, `${path}/${keyword}/${index}`)));
  }
  return found;
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function equal(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Validate `value`; returns the first failure as `<instance path>: <reason>`, or undefined. */
export function validateJson(schema: Schema, value: unknown, root: Schema = schema, path = ""): string | undefined {
  if (schema === true) return undefined;
  if (schema === false) return `${path || "/"}: not allowed`;
  const at = path || "/";
  if (typeof schema["$ref"] === "string") {
    const name = schema["$ref"].slice("#/$defs/".length);
    const target = (root as Record<string, Record<string, Schema>>)["$defs"]?.[name];
    if (target === undefined) return `${at}: unresolved ${schema["$ref"]}`;
    const failure = validateJson(target, value, root, path);
    if (failure) return failure;
  }
  const type = schema["type"];
  if (type !== undefined) {
    const types = Array.isArray(type) ? type : [type];
    const actual = typeOf(value);
    if (!types.some((t) => t === actual || (t === "number" && actual === "integer"))) return `${at}: expected ${types.join(" or ")}`;
  }
  if (Array.isArray(schema["enum"]) && !schema["enum"].some((option) => equal(option, value))) return `${at}: not an allowed value`;
  if ("const" in schema && !equal(schema["const"], value)) return `${at}: not the constant value`;
  if (typeof value === "number") {
    if (typeof schema["minimum"] === "number" && value < schema["minimum"]) return `${at}: below minimum`;
    if (typeof schema["maximum"] === "number" && value > schema["maximum"]) return `${at}: above maximum`;
    if (typeof schema["exclusiveMinimum"] === "number" && value <= schema["exclusiveMinimum"]) return `${at}: not above minimum`;
    if (typeof schema["exclusiveMaximum"] === "number" && value >= schema["exclusiveMaximum"]) return `${at}: not below maximum`;
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof schema["minLength"] === "number" && length < schema["minLength"]) return `${at}: too short`;
    if (typeof schema["maxLength"] === "number" && length > schema["maxLength"]) return `${at}: too long`;
    if (typeof schema["pattern"] === "string" && !new RegExp(schema["pattern"], "u").test(value)) return `${at}: does not match the pattern`;
  }
  if (Array.isArray(value)) {
    if (typeof schema["minItems"] === "number" && value.length < schema["minItems"]) return `${at}: too few items`;
    if (typeof schema["maxItems"] === "number" && value.length > schema["maxItems"]) return `${at}: too many items`;
    if (schema["uniqueItems"] === true && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) return `${at}: items are not unique`;
    const prefix = Array.isArray(schema["prefixItems"]) ? schema["prefixItems"] as Schema[] : [];
    for (let index = 0; index < value.length; index++) {
      const itemSchema = index < prefix.length ? prefix[index] : schema["items"] as Schema | undefined;
      if (itemSchema === undefined) continue;
      const failure = validateJson(itemSchema, value[index], root, `${path}/${index}`);
      if (failure) return failure;
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object);
    if (typeof schema["minProperties"] === "number" && keys.length < schema["minProperties"]) return `${at}: too few properties`;
    if (typeof schema["maxProperties"] === "number" && keys.length > schema["maxProperties"]) return `${at}: too many properties`;
    for (const name of Array.isArray(schema["required"]) ? schema["required"] as string[] : []) {
      if (!(name in object)) return `${path}/${name}: required`;
    }
    const properties = (schema["properties"] ?? {}) as Record<string, Schema>;
    for (const key of keys) {
      const child = Object.hasOwn(properties, key) ? properties[key] : schema["additionalProperties"] as Schema | undefined;
      if (child === undefined) continue;
      const failure = validateJson(child, object[key], root, `${path}/${key}`);
      if (failure) return failure;
    }
  }
  if (Array.isArray(schema["allOf"])) {
    for (const child of schema["allOf"] as Schema[]) {
      const failure = validateJson(child, value, root, path);
      if (failure) return failure;
    }
  }
  if (Array.isArray(schema["anyOf"]) && !(schema["anyOf"] as Schema[]).some((child) => !validateJson(child, value, root, path))) {
    return `${at}: matches none of anyOf`;
  }
  if (Array.isArray(schema["oneOf"]) && (schema["oneOf"] as Schema[]).filter((child) => !validateJson(child, value, root, path)).length !== 1) {
    return `${at}: does not match exactly one of oneOf`;
  }
  if (schema["not"] !== undefined && !validateJson(schema["not"] as Schema, value, root, path)) return `${at}: matches a forbidden schema`;
  return undefined;
}
