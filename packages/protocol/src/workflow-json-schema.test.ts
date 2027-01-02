import { describe, expect, test } from "bun:test";
import { STRUCTURED_REVIEW_REPORT_JSON_SCHEMA } from "./structured-review.js";
import { STRUCTURED_REVIEW_REPORT_EXAMPLE } from "./structured-review/example.js";
import {
  validateWorkflowJsonSchema,
  WORKFLOW_JSON_SCHEMA_MAX_MESSAGE_CHARS,
} from "./workflow-json-schema.js";

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["scope", "count"],
  properties: {
    scope: {
      type: "object",
      additionalProperties: false,
      required: ["branch"],
      properties: { branch: { type: "string" }, outcome: { type: "string" } },
    },
    count: { type: "integer" },
    sealed: { type: "object", additionalProperties: false, properties: {} },
  },
} as const;

describe("validateWorkflowJsonSchema refusals", () => {
  test("an unknown field names itself and the fields allowed beside it", () => {
    expect(
      validateWorkflowJsonSchema(schema, { scope: { branch: "main", extra: 1 }, count: 1 }),
    ).toEqual([
      {
        path: "$.scope.extra",
        code: "unknown_field",
        message:
          'Field is not allowed. Allowed fields here: branch, outcome. Example: {"branch":"<branch>"}',
      },
    ]);
    expect(
      validateWorkflowJsonSchema(schema, { scope: { branch: "main" }, count: 1, sealed: { a: 1 } }),
    ).toEqual([
      {
        path: "$.sealed.a",
        code: "unknown_field",
        message: "Field is not allowed. No fields are allowed here.",
      },
    ]);
  });

  test("a wrong type says what was expected and received, with an example", () => {
    expect(validateWorkflowJsonSchema(schema, { scope: { branch: null }, count: "1" })).toEqual([
      {
        path: "$.scope.branch",
        code: "invalid_type",
        message: 'Expected string, received null. Example: "<branch>"',
      },
      {
        path: "$.count",
        code: "invalid_type",
        message: "Expected integer, received string. Example: 1",
      },
    ]);
    expect(validateWorkflowJsonSchema(schema, [])).toEqual([
      {
        path: "$",
        code: "invalid_type",
        message:
          'Expected object { scope, count, sealed? }, received array. Example: {"scope":{"branch":"<branch>"},"count":1}',
      },
    ]);
  });

  test("a missing field is named by its path", () => {
    expect(validateWorkflowJsonSchema(schema, { scope: {} })).toEqual([
      {
        path: "$.count",
        code: "missing_field",
        message: "Required field is missing: expected integer. Example: 1",
      },
      {
        path: "$.scope.branch",
        code: "missing_field",
        message: 'Required field is missing: expected string. Example: "<branch>"',
      },
    ]);
  });

  test("a long list of allowed fields is cut, and the message stays bounded", () => {
    const properties = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`field${index}`, { type: "string" }]),
    );
    const [issue] = validateWorkflowJsonSchema(
      { type: "object", additionalProperties: false, properties },
      { unknown: 1 },
    );
    expect(issue?.message).toContain("field23, …");
    expect(issue?.message).not.toContain("field24");
    expect(issue!.message.length).toBeLessThanOrEqual(WORKFLOW_JSON_SCHEMA_MAX_MESSAGE_CHARS);
  });

  test("a value of an allowed alternative is refused by the field inside it", () => {
    const nullable = {
      type: "object",
      properties: { scope: { anyOf: [schema.properties.scope, { type: "null" }] } },
    };
    expect(validateWorkflowJsonSchema(nullable, { scope: null })).toEqual([]);
    expect(validateWorkflowJsonSchema(nullable, { scope: { branch: 1 } })).toEqual([
      {
        path: "$.scope.branch",
        code: "invalid_type",
        message: 'Expected string, received number. Example: "<branch>"',
      },
    ]);
    expect(validateWorkflowJsonSchema(nullable, { scope: "main" })).toEqual([
      {
        path: "$.scope",
        code: "invalid_type",
        message:
          'Expected object { branch, outcome? } or null, received string. Example: {"branch":"<branch>"}',
      },
    ]);
  });

  test("repeated faults inside nullable values share one allowance of examples", () => {
    const entries = (fields: string[]) => ({
      type: "array",
      items: {
        anyOf: [
          {
            type: "object",
            required: fields,
            properties: Object.fromEntries(
              fields.map((field) => [field, { type: "string", minLength: 200 }]),
            ),
          },
          { type: "null" },
        ],
      },
    });
    const shown = (fields: string[], values: unknown[]) =>
      validateWorkflowJsonSchema(entries(fields), values).flatMap(
        ({ message }) => message.split("Example: ")[1] ?? [],
      );
    expect(shown(["note"], [{}, {}, {}, {}])).toHaveLength(1);
    // Different examples stop at the refusal's allowance too.
    const many = shown(
      Array.from({ length: 20 }, (_, index) => `field${index}`),
      [{}],
    );
    expect(many).toHaveLength(9);
    expect(many.join("").length).toBeLessThanOrEqual(2_000);
  });

  test("a review report's usual slips name the field, what it takes and an example", () => {
    const report = structuredClone(STRUCTURED_REVIEW_REPORT_EXAMPLE) as any;
    report.reviewScope.commit = "abc123";
    report.reviewScope.commandsRun = [{ command: "bun test" }];
    report.whatChanged.keyCodeChanges[0].symbol = "main";
    const issues = validateWorkflowJsonSchema(STRUCTURED_REVIEW_REPORT_JSON_SCHEMA, report);
    const at = (path: string) => issues.find((issue) => issue.path === path)?.message;
    expect(issues).toHaveLength(4);
    expect(at("$.reviewScope.commit")).toBe(
      'Expected object { sha, subject } or null, received string. Example: {"sha":"<sha>","subject":"<subject>"}',
    );
    expect(at("$.reviewScope.commandsRun[0].result")).toBe(
      'Required field is missing: expected one of passed, failed. Example: "passed"',
    );
    expect(at("$.reviewScope.commandsRun[0].summary")).toBe(
      'Required field is missing: expected string. Example: "<summary>"',
    );
    expect(at("$.whatChanged.keyCodeChanges[0].symbol")).toContain(
      "Allowed fields here: file, line, description. Example: {",
    );
  });
});
