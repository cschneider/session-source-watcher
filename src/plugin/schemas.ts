// SPDX-License-Identifier: Apache-2.0
/** Generates `schemas/plugin/v1/` and `schemas/evidence/` from the protocol and kind definitions. */
import { z } from "zod/v4";
import { METHODS, PLUGIN_PROTOCOL, PROTOCOL_REGISTRY } from "./protocol.js";

export const SCHEMA_BASE = "https://raw.githubusercontent.com/cschneider/session-source-watcher/main/schemas";
const PLUGIN_BASE = `${SCHEMA_BASE}/plugin/v${PLUGIN_PROTOCOL}`;

function uri(id: string): string {
  const evidence = /^evidence\/([a-z]+)\/v(\d+)$/.exec(id);
  if (evidence) return `${SCHEMA_BASE}/evidence/${evidence[1]}/v${evidence[2]}.schema.json`;
  if (id === "manifest" || id.startsWith("messages/")) return `${PLUGIN_BASE}/${id}.schema.json`;
  return `${PLUGIN_BASE}/defs.schema.json#/$defs/${id}`;
}

/** Repository-relative path to file content, in a stable order. */
export function generateSchemaFiles(): Map<string, string> {
  const generated = z.toJSONSchema(PROTOCOL_REGISTRY, { target: "draft-2020-12", uri }) as { schemas: Record<string, Record<string, unknown>> };
  const files = new Map<string, unknown>();
  const defs: Record<string, unknown> = {};
  for (const [id, schema] of Object.entries(generated.schemas).sort(([a], [b]) => a.localeCompare(b))) {
    const target = uri(id);
    if (target.includes("#/$defs/")) {
      const { $schema: _schema, $id: _id, ...body } = schema;
      defs[id] = body;
      continue;
    }
    const path = target.slice(SCHEMA_BASE.length + 1);
    const title = id.startsWith("evidence/") ? `${id.split("/")[1]} evidence, version ${id.split("/")[2]!.slice(1)}`
      : id === "manifest" ? "Source plugin manifest (plugin.json)" : `${id.slice("messages/".length)}`;
    files.set(`schemas/${path}`, { $schema: schema["$schema"], $id: target, title, ...schema });
  }
  files.set(`schemas/plugin/v${PLUGIN_PROTOCOL}/defs.schema.json`, {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `${PLUGIN_BASE}/defs.schema.json`,
    title: "Shared definitions of the source plugin protocol",
    $defs: defs,
  });
  // A result registered as a shared definition still gets its own message file.
  for (const method of METHODS) {
    const path = `schemas/plugin/v${PLUGIN_PROTOCOL}/messages/${method.name}.result.schema.json`;
    if (!method.result || files.has(path)) continue;
    const id = PROTOCOL_REGISTRY.get(method.result)?.id;
    if (!id) continue;
    files.set(path, {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: `${PLUGIN_BASE}/messages/${method.name}.result.schema.json`,
      title: `${method.name}.result`,
      $ref: uri(id),
    });
  }
  files.set(`schemas/plugin/v${PLUGIN_PROTOCOL}/openrpc.json`, openRpc());
  return new Map([...files].sort(([a], [b]) => a.localeCompare(b)).map(([path, value]) => [path, `${JSON.stringify(value, null, 2)}\n`]));
}

function openRpc(): unknown {
  return {
    openrpc: "1.3.2",
    info: {
      title: "Session source watcher plugin protocol",
      version: String(PLUGIN_PROTOCOL),
      description: "JSON-RPC 2.0 over newline-delimited stdin/stdout between the watcher daemon and an out-of-process source plugin. "
        + "x-direction names the sender; methods marked x-notification have no reply.",
      license: { name: "Apache-2.0" },
    },
    methods: METHODS.map((method) => {
      const params = `${PLUGIN_BASE}/messages/${method.name}.params.schema.json`;
      const shape = (method.params as z.ZodObject).shape as Record<string, z.ZodType>;
      return {
        name: method.name,
        summary: method.summary,
        paramStructure: "by-name",
        params: Object.entries(shape).map(([key, schema]) => ({
          name: key,
          required: !schema.safeParse(undefined).success,
          schema: { $ref: `${params}#/properties/${key}` },
        })),
        ...(method.result ? { result: { name: "result", schema: { $ref: `${PLUGIN_BASE}/messages/${method.name}.result.schema.json` } } } : {}),
        ...(method.errors?.length ? { errors: method.errors } : {}),
        ...(method.examples?.length ? {
          examples: method.examples.map((example) => ({
            name: example.name,
            params: Object.entries(example.params).map(([key, value]) => ({ name: key, value })),
            ...(example.result !== undefined ? { result: { name: "result", value: example.result } } : {}),
          })),
        } : {}),
        "x-direction": method.direction,
        "x-notification": method.notification,
      };
    }),
  };
}
