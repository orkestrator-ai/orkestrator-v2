/**
 * What a coordinator's tools do with an argument that is slightly wrong
 * (docs/architecture/coordinator.md, "Arguments that are slightly wrong"):
 *
 * - a tool that only reads ignores a `requestId` it has no use for. One that
 *   changes something keeps its schema's own answer, because every coordinator
 *   is told to send one with each mutation and a scheduled action always does;
 * - a tool that only reads answers a page size or byte limit above its maximum
 *   with the maximum, and says so in `inputNotes`;
 * - every other unknown field is refused by name, with the fields the tool
 *   takes, also by a tool whose own schema would drop it: a misspelt filter or
 *   option would otherwise run the call with another meaning.
 *
 * It sits between the MCP SDK and the tool's own schema, so no tool declares
 * any of this and the published tool list does not grow.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { rewriteToolResult } from "./environment-links.js";
import { isRecord, type JsonRecord } from "./tool-support.js";

/** Fields that bound an answer. An offset, an id or a goal's turn count is never lowered. */
export const READ_LIMIT_FIELD = /^(?:limit|lines|max[A-Z]\w*)$/;

const MAX_NAMED_FIELDS = 10;
const MAX_FIELD_NAME = 80;

type Issue = { readonly message: string; readonly path?: ReadonlyArray<unknown> };
type Validated = { readonly value: unknown } | { readonly issues: ReadonlyArray<Issue> };
interface StandardInput {
  readonly validate: (value: unknown) => Validated | Promise<Validated>;
  readonly jsonSchema: { readonly input: (options: { target: string }) => unknown };
}

function standardInput(config: JsonRecord): StandardInput | null {
  const standard = isRecord(config.inputSchema) ? config.inputSchema["~standard"] : null;
  return isRecord(standard) &&
    typeof standard.validate === "function" &&
    isRecord(standard.jsonSchema) &&
    typeof standard.jsonSchema.input === "function"
    ? (standard as unknown as StandardInput)
    : null;
}

/** The input with the limits above their maximum lowered to it, and what to tell the caller. */
function lowerLimits(
  input: JsonRecord,
  properties: JsonRecord,
): { input: JsonRecord; notes: string[] } {
  const lowered = { ...input };
  const notes: string[] = [];
  for (const [field, asked] of Object.entries(input)) {
    const property = Object.hasOwn(properties, field) ? properties[field] : undefined;
    const maximum = isRecord(property) ? property.maximum : undefined;
    if (
      READ_LIMIT_FIELD.test(field) &&
      // A fraction is no limit at all: the tool's own schema refuses it.
      Number.isSafeInteger(asked) &&
      typeof maximum === "number" &&
      (asked as number) > maximum
    ) {
      lowered[field] = maximum;
      notes.push(
        `${field} was lowered from ${String(asked)} to ${maximum}, the most this tool allows.`,
      );
    }
  }
  return { input: lowered, notes };
}

/** One issue for each field the tool does not have, for a schema that would drop them. */
function unknownFieldIssues(input: JsonRecord, properties: JsonRecord): Issue[] {
  return Object.keys(input)
    .filter((field) => field !== "requestId" && !Object.hasOwn(properties, field))
    .slice(0, MAX_NAMED_FIELDS)
    .map((field) => ({ message: "", path: [field.slice(0, MAX_FIELD_NAME)] }));
}

function fieldsSentence(properties: JsonRecord): string {
  const fields = Object.keys(properties);
  return fields.length > 0 ? `It takes ${fields.join(", ")}.` : "It takes no fields.";
}

/** Says what to do about a field the tool does not have, in place of the schema's own words. */
function explainUnknownFields(
  issues: ReadonlyArray<Issue>,
  properties: JsonRecord,
): ReadonlyArray<Issue> {
  let listed = false;
  return issues.map((issue) => {
    const field = issue.path?.length === 1 ? issue.path[0] : undefined;
    if (typeof field !== "string" || Object.hasOwn(properties, field)) return issue;
    if (field === "requestId")
      return { ...issue, message: "This tool takes none. Repeat the call without it." };
    const message = listed
      ? "Not a field of this tool."
      : `Not a field of this tool. ${fieldsSentence(properties)}`;
    listed = true;
    return { ...issue, message };
  });
}

function withNotes(result: unknown, notes: readonly string[]): unknown {
  if (!isRecord(result)) return result;
  return rewriteToolResult(result, (value) => ({ ...value, inputNotes: [...notes] }));
}

/** `server`, whose tools treat their arguments as this file describes. */
export function forgivingToolServer(server: McpServer): McpServer {
  const register = (name: string, config: unknown, handler: (...args: unknown[]) => unknown) => {
    const add = server.registerTool.bind(server) as unknown as (
      name: string,
      config: unknown,
      handler: (...args: unknown[]) => unknown,
    ) => unknown;
    const standard = isRecord(config) ? standardInput(config) : null;
    if (!isRecord(config) || !standard) return add(name, config, handler);
    const readOnly = isRecord(config.annotations) && config.annotations.readOnlyHint === true;
    /** What each accepted input has to be told, by the decoded value the handler receives. */
    const notesOf = new WeakMap<object, readonly string[]>();
    const validate = async (value: unknown): Promise<Validated> => {
      if (!isRecord(value)) return standard.validate(value);
      // Built only for a call: every request registers all the tools again.
      const schema = standard.jsonSchema.input({ target: "draft-2020-12" });
      const properties = isRecord(schema) && isRecord(schema.properties) ? schema.properties : {};
      const strict = isRecord(schema) && schema.additionalProperties === false;
      const given = { ...value };
      if (readOnly && !Object.hasOwn(properties, "requestId")) delete given.requestId;
      const { input, notes } = readOnly
        ? lowerLimits(given, properties)
        : { input: given, notes: [] };
      const result = await standard.validate(input);
      const issues = [
        ...(strict ? [] : unknownFieldIssues(input, properties)),
        ...("issues" in result && result.issues ? result.issues : []),
      ];
      if (issues.length > 0) return { issues: explainUnknownFields(issues, properties) };
      if (notes.length > 0 && "value" in result && isRecord(result.value))
        notesOf.set(result.value, notes);
      return result;
    };
    return add(
      name,
      {
        ...config,
        inputSchema: {
          ...(config.inputSchema as JsonRecord),
          "~standard": { ...standard, validate },
        },
      },
      async (...args: unknown[]) => {
        const result = await handler(...args);
        const notes = isRecord(args[0]) ? notesOf.get(args[0]) : undefined;
        return notes ? withNotes(result, notes) : result;
      },
    );
  };
  return { registerTool: register as unknown as McpServer["registerTool"] } as McpServer;
}
