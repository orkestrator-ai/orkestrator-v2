/**
 * Bounded validator for the JSON-Schema subset workflow result contracts use.
 *
 * It lives in the protocol so the backend (submit-time validation of every
 * workflow result) and the browser (the graph designer checking a custom
 * type's example, mock runs) apply exactly the same rules. Supported keywords:
 * `type` (one string), `anyOf`, `const`, `enum`, `minimum`, `maximum`,
 * `minLength`, `maxLength`, `items`, `minItems`, `maxItems`, `properties`,
 * `required` and `additionalProperties: false`. Anything else is ignored here;
 * `graphs/schema-subset.ts` rejects it before a graph type can use it.
 */
import { JsonSchemaExamples, jsonSchemaExpectation } from "./json-schema-hint.js";
import type { JsonSchema } from "./structured-output.js";
import type { WorkflowResultValidationIssue } from "./workflow-results.js";

/** Issues one validation reports at most. */
export const WORKFLOW_JSON_SCHEMA_MAX_ISSUES = 32;
/** Nesting depth beyond which a value is rejected rather than walked. */
export const WORKFLOW_JSON_SCHEMA_MAX_DEPTH = 32;
/** Array entries validated per array; longer arrays are rejected. */
export const WORKFLOW_JSON_SCHEMA_MAX_ARRAY_ITEMS = 4096;
/** One issue's longest message: what was expected and a short valid example. */
export const WORKFLOW_JSON_SCHEMA_MAX_MESSAGE_CHARS = 1_024;

function issue(path: string, code: string, message: string): WorkflowResultValidationIssue {
  return {
    path: path.slice(0, 256),
    code,
    message: message.slice(0, WORKFLOW_JSON_SCHEMA_MAX_MESSAGE_CHARS),
  };
}

/**
 * An issue before its example is written. Examples are written once, for the
 * issues a refusal returns, so that an `anyOf` branch that was not chosen
 * spends none of the refusal's allowance and a chosen one shares it.
 */
interface IssueDraft {
  path: string;
  code: string;
  message: string;
  /** The field to show an example of, and what ends the message without one. */
  example?: { schema: unknown; path: string; otherwise?: string };
}

function draft(
  path: string,
  code: string,
  message: string,
  example?: IssueDraft["example"],
): IssueDraft {
  return { path, code, message, ...(example ? { example } : {}) };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The JSON type of a value, as a refusal names it. */
function describeJsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number" && !Number.isFinite(value)) return "non-finite number";
  return typeof value;
}

/** Allowed field names listed in one unknown-field refusal. */
const MAX_LISTED_FIELDS = 24;

function allowedFieldsText(properties: Record<string, unknown>): string {
  const names = Object.keys(properties);
  if (names.length === 0) return "No fields are allowed here";
  const listed = names.slice(0, MAX_LISTED_FIELDS).join(", ");
  return `Allowed fields here: ${listed}${names.length > MAX_LISTED_FIELDS ? ", …" : ""}`;
}

function schemaTypeMatches(type: unknown, value: unknown): boolean {
  if (type === "object") return record(value);
  if (type === "array") return Array.isArray(value);
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return Number.isSafeInteger(value);
  if (type === "boolean") return typeof value === "boolean";
  if (type === "null") return value === null;
  return true;
}

/**
 * The alternative of an `anyOf` the value was meant for: of those with its
 * JSON type, the one it breaks least. Its own issues name the field inside the
 * value that is wrong, where "no alternative matched" would not.
 */
function closestAlternativeIssues(
  alternatives: readonly unknown[],
  results: readonly IssueDraft[][],
  value: unknown,
): IssueDraft[] | undefined {
  const matching = results.filter((_, index) => {
    const alternative = alternatives[index];
    return (
      record(alternative) &&
      alternative.type !== undefined &&
      schemaTypeMatches(alternative.type, value)
    );
  });
  // Several scalar alternatives of one type are equally close: name them all.
  const nested = record(value) || Array.isArray(value);
  if (!nested && matching.length !== 1) return undefined;
  return matching.sort((left, right) => left.length - right.length)[0];
}

function collectIssues(schema: unknown, value: unknown): IssueDraft[] {
  const issues: IssueDraft[] = [];
  const visit = (
    candidateSchema: unknown,
    candidate: unknown,
    path: string,
    depth: number,
  ): void => {
    if (issues.length >= WORKFLOW_JSON_SCHEMA_MAX_ISSUES) return;
    if (depth > WORKFLOW_JSON_SCHEMA_MAX_DEPTH) {
      issues.push(draft(path, "too_deep", "Result exceeds the maximum nesting depth"));
      return;
    }
    if (!record(candidateSchema)) return;
    if (Array.isArray(candidateSchema.anyOf)) {
      const alternatives = candidateSchema.anyOf;
      const results: IssueDraft[][] = [];
      for (const alternative of alternatives) {
        const found = collectIssues(alternative, candidate);
        if (found.length === 0) return;
        results.push(found);
      }
      const closest = closestAlternativeIssues(alternatives, results, candidate);
      if (closest) {
        const below = (inner: string) => `${path}${inner.slice(1)}`;
        for (const { example, ...found } of closest)
          issues.push({
            ...found,
            path: below(found.path),
            ...(example ? { example: { ...example, path: below(example.path) } } : {}),
          });
        return;
      }
      issues.push(
        draft(
          path,
          "invalid_type",
          `Expected ${jsonSchemaExpectation(candidateSchema)}, received ${describeJsonType(candidate)}`,
          { schema: candidateSchema, path },
        ),
      );
      return;
    }
    if (candidateSchema.const !== undefined && candidate !== candidateSchema.const) {
      issues.push(
        draft(path, "invalid_value", `Value must equal ${JSON.stringify(candidateSchema.const)}`),
      );
      return;
    }
    if (Array.isArray(candidateSchema.enum) && !candidateSchema.enum.includes(candidate)) {
      issues.push(
        draft(
          path,
          "invalid_enum",
          `Value must be one of ${candidateSchema.enum.map(String).join(", ")}`,
          { schema: candidateSchema, path },
        ),
      );
      return;
    }
    if (!schemaTypeMatches(candidateSchema.type, candidate)) {
      issues.push(
        draft(
          path,
          "invalid_type",
          `Expected ${jsonSchemaExpectation(candidateSchema)}, received ${describeJsonType(candidate)}`,
          { schema: candidateSchema, path },
        ),
      );
      return;
    }
    if (typeof candidate === "number") {
      if (typeof candidateSchema.minimum === "number" && candidate < candidateSchema.minimum)
        issues.push(
          draft(path, "too_small", `Value must be at least ${candidateSchema.minimum}`, {
            schema: candidateSchema,
            path,
          }),
        );
      if (typeof candidateSchema.maximum === "number" && candidate > candidateSchema.maximum)
        issues.push(
          draft(path, "too_large", `Value must be at most ${candidateSchema.maximum}`, {
            schema: candidateSchema,
            path,
          }),
        );
    }
    if (typeof candidate === "string") {
      if (
        typeof candidateSchema.minLength === "number" &&
        candidate.length < candidateSchema.minLength
      )
        issues.push(
          draft(
            path,
            "too_short",
            `Text must contain at least ${candidateSchema.minLength} characters`,
            { schema: candidateSchema, path },
          ),
        );
      if (
        typeof candidateSchema.maxLength === "number" &&
        candidate.length > candidateSchema.maxLength
      )
        issues.push(
          draft(
            path,
            "too_long",
            `Text must contain at most ${candidateSchema.maxLength} characters`,
          ),
        );
    }
    if (Array.isArray(candidate) && candidateSchema.items !== undefined) {
      if (
        typeof candidateSchema.minItems === "number" &&
        candidate.length < candidateSchema.minItems
      )
        issues.push(
          draft(
            path,
            "too_few_items",
            `Array must contain at least ${candidateSchema.minItems} items`,
            { schema: candidateSchema, path },
          ),
        );
      if (
        typeof candidateSchema.maxItems === "number" &&
        candidate.length > candidateSchema.maxItems
      )
        issues.push(
          draft(
            path,
            "too_many_items",
            `Array must contain at most ${candidateSchema.maxItems} items`,
          ),
        );
      candidate
        .slice(0, WORKFLOW_JSON_SCHEMA_MAX_ARRAY_ITEMS)
        .forEach((entry, index) =>
          visit(candidateSchema.items, entry, `${path}[${index}]`, depth + 1),
        );
      if (candidate.length > WORKFLOW_JSON_SCHEMA_MAX_ARRAY_ITEMS)
        issues.push(draft(path, "too_many_items", "Array exceeds the validation item limit"));
      return;
    }
    if (!record(candidate)) return;
    const properties = record(candidateSchema.properties) ? candidateSchema.properties : {};
    const required = Array.isArray(candidateSchema.required)
      ? candidateSchema.required.filter((key): key is string => typeof key === "string")
      : [];
    for (const key of required) {
      if (Object.hasOwn(candidate, key)) continue;
      const at = `${path}.${key}`;
      issues.push(
        draft(
          at,
          "missing_field",
          `Required field is missing: expected ${jsonSchemaExpectation(properties[key])}`,
          { schema: properties[key], path: at },
        ),
      );
    }
    if (candidateSchema.additionalProperties === false) {
      for (const key of Object.keys(candidate)) {
        if (!Object.hasOwn(properties, key))
          issues.push(
            draft(
              `${path}.${key}`,
              "unknown_field",
              `Field is not allowed. ${allowedFieldsText(properties)}`,
              { schema: candidateSchema, path, otherwise: "." },
            ),
          );
      }
    }
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (Object.hasOwn(candidate, key))
        visit(propertySchema, candidate[key], `${path}.${key}`, depth + 1);
    }
  };
  visit(schema, value, "$", 0);
  return issues.slice(0, WORKFLOW_JSON_SCHEMA_MAX_ISSUES);
}

/**
 * Bounded validator for the JSON-Schema subset used by workflow result
 * contracts. Every issue names the field's path, what was expected there and,
 * within a bound per refusal, a short valid example.
 */
export function validateWorkflowJsonSchema(
  schema: JsonSchema | undefined,
  value: unknown,
): WorkflowResultValidationIssue[] {
  if (!schema) return [];
  const examples = new JsonSchemaExamples();
  return collectIssues(schema, value).map(({ path, code, message, example }) =>
    issue(
      path,
      code,
      example
        ? message + (examples.text(example.schema, example.path) || (example.otherwise ?? ""))
        : message,
    ),
  );
}
