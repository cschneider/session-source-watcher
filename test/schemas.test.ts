// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { unsupportedKeywords, validateJson } from "../src/core/jsonSchema.js";
import { METHODS, check, manifest } from "../src/plugin/protocol.js";
import { generateSchemaFiles } from "../src/plugin/schemas.js";

const root = process.cwd();

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [relative(root, join(dir, entry.name)).split("\\").join("/")]);
}

describe("published schemas", () => {
  it("match the protocol and kind definitions; run npm run schemas after changing them", () => {
    const generated = generateSchemaFiles();
    assert.deepEqual(files(join(root, "schemas")).sort(), [...generated.keys()].sort());
    for (const [path, content] of generated) assert.equal(readFileSync(join(root, path), "utf8"), content, `${path} is out of date`);
  });

  it("describe every method, and the OpenRPC examples satisfy the definitions", () => {
    const rpc = JSON.parse(readFileSync(join(root, "schemas/plugin/v1/openrpc.json"), "utf8")) as { methods: Array<{ name: string }> };
    assert.deepEqual(rpc.methods.map((m) => m.name), METHODS.map((m) => m.name));
    for (const method of METHODS) {
      for (const example of method.examples ?? []) {
        assert.equal(check(method.params, example.params, `${method.name}.params`).ok, true, `${method.name} example params`);
        if (method.result) assert.deepEqual(check(method.result, example.result, `${method.name}.result`), { ok: true, value: example.result });
      }
    }
  });
});

describe("sample plugin manifest", () => {
  it("satisfies the published manifest definition", () => {
    const sample = JSON.parse(readFileSync(join(root, "examples/plugin-sample/plugin.json"), "utf8"));
    assert.equal(check(manifest, sample, "plugin.json").ok, true);
  });
});

describe("extension schema validation", () => {
  const schema = {
    type: "object",
    required: ["type", "version", "priority"],
    properties: {
      type: { const: "sample.record" },
      version: { type: "integer", minimum: 1 },
      priority: { $ref: "#/$defs/field" },
    },
    additionalProperties: false,
    $defs: {
      field: { anyOf: [
        { type: "object", required: ["coverage", "value"], properties: { coverage: { const: "complete" }, value: { type: "integer" } }, additionalProperties: false },
        { type: "object", required: ["coverage", "reason"], properties: { coverage: { enum: ["unknown", "unavailable"] }, reason: { type: "string", maxLength: 100 } } },
      ] },
    },
  };

  it("validates instances with the supported keywords", () => {
    assert.deepEqual(unsupportedKeywords(schema), []);
    assert.equal(validateJson(schema, { type: "sample.record", version: 1, priority: { coverage: "complete", value: 3 } }), undefined);
    assert.equal(validateJson(schema, { type: "sample.record", version: 1, priority: { coverage: "complete", value: "high" } }), "/priority: matches none of anyOf");
    assert.equal(validateJson(schema, { type: "sample.record", version: 1 }), "/priority: required");
    assert.equal(validateJson(schema, { type: "sample.record", version: 1, priority: { coverage: "unknown", reason: "x" }, extra: 1 }), "/extra: not allowed");
  });

  it("refuses schemas whose constraints it would ignore", () => {
    assert.deepEqual(unsupportedKeywords({ type: "string", format: "email", properties: { a: { $ref: "https://example.com/x" } } }), [
      "#/format",
      "#/properties/a/$ref (only local #/$defs references)",
    ]);
  });
});
