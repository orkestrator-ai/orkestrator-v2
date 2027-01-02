import { describe, expect, test } from "bun:test";
import {
  JsonSchemaExamples,
  jsonSchemaExample,
  jsonSchemaExpectation,
  withJsonSchemaHints,
} from "./json-schema-hint.js";
import { STRUCTURED_REVIEW_REPORT_JSON_SCHEMA } from "./structured-review.js";
import { validateWorkflowJsonSchema } from "./workflow-json-schema.js";

const commit = {
  anyOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["sha", "subject"],
      properties: {
        sha: { type: "string" },
        subject: { type: "string" },
        note: { type: "string" },
      },
    },
    { type: "null" },
  ],
};

describe("what a schema expects, in words", () => {
  test.each([
    [commit, "object { sha, subject, note? } or null"],
    [{ type: "array", items: { enum: ["passed", "failed"] } }, "array of one of passed, failed"],
    [{ type: "integer", minimum: 0, maximum: 100 }, "integer from 0 to 100"],
    [{ type: "integer", minimum: 1 }, "integer of at least 1"],
    [{ const: 1 }, "1"],
    [{}, "value"],
  ])("%j", (schema, expected) => {
    expect(jsonSchemaExpectation(schema)).toBe(expected);
  });
});

describe("an example value", () => {
  test("is accepted by the schema it comes from", () => {
    const report = jsonSchemaExample(STRUCTURED_REVIEW_REPORT_JSON_SCHEMA);
    expect(validateWorkflowJsonSchema(STRUCTURED_REVIEW_REPORT_JSON_SCHEMA, report)).toEqual([]);
    for (const schema of [
      { type: "string", minLength: 12 },
      { type: "string", maxLength: 3 },
      { type: "array", minItems: 2, items: { type: "integer", minimum: 5 } },
      commit,
    ])
      expect(validateWorkflowJsonSchema(schema, jsonSchemaExample(schema, "field"))).toEqual([]);
  });

  test("shows the object of a nullable field at the top, and null inside another value", () => {
    expect(jsonSchemaExample(commit)).toEqual({ sha: "<sha>", subject: "<subject>" });
    expect(
      jsonSchemaExample({ type: "object", required: ["commit"], properties: { commit } }),
    ).toEqual({ commit: null });
  });
});

describe("the examples of one refusal", () => {
  test("each is given once, and a long one not at all", () => {
    const examples = new JsonSchemaExamples();
    expect(examples.text({ type: "string" }, "$.a.branch")).toBe('. Example: "<branch>"');
    expect(examples.text({ type: "string" }, "$.b.branch")).toBe("");
    expect(examples.text({ type: "string", minLength: 600 }, "$.long")).toBe("");
    expect(examples.text(undefined, "$.unknown")).toBe("");
  });

  test("stop once the refusal carries enough of them", () => {
    const examples = new JsonSchemaExamples();
    const given = Array.from({ length: 30 }, (_, index) =>
      examples.text({ type: "string", minLength: 200 }, `$.field${index}`),
    ).filter(Boolean);
    expect(given.length).toBe(9);
  });
});

describe("issues of a check that does not know the schema", () => {
  const hint = (path: string, code: string, message: string) =>
    withJsonSchemaHints([{ path, code, message }], STRUCTURED_REVIEW_REPORT_JSON_SCHEMA)[0]!
      .message;

  test("gain what the field expects and an example", () => {
    expect(hint("$.reviewScope.commit", "invalid_type", "Expected object, received string.")).toBe(
      'Expected object, received string. Expected object { sha, subject } or null. Example: {"sha":"<sha>","subject":"<subject>"}',
    );
    expect(hint("$.reviewScope.commandsRun[1].summary", "missing_field", "Missing field.")).toBe(
      'Missing field. Expected string. Example: "<summary>"',
    );
    expect(
      hint("$.whatChanged.keyCodeChanges[0].symbol", "unknown_field", 'Unknown field "symbol".'),
    ).toContain(
      "Expected $.whatChanged.keyCodeChanges[0] to be object { file, line, description }. Example: {",
    );
  });

  test("stay as they are when the schema has nothing to add", () => {
    for (const [path, code, message] of [
      ["$.testResults.total", "inconsistent_value", "total must equal the sum."],
      ["$.nowhere.at.all", "invalid_value", "Wrong."],
      ["$.issues", "invalid_type", "Wrong. Example: []"],
    ] as const)
      expect(hint(path, code, message)).toBe(message);
  });
});
