/**
 * What a coordinator's tools do with an argument that is slightly wrong
 * (docs/architecture/coordinator.md, "Arguments that are slightly wrong"):
 *
 * - a tool that only reads ignores a `requestId` it has no use for;
 * - a tool that only reads answers a page size or byte limit above its maximum
 *   with the maximum, and says so in `inputNotes`;
 * - every other unknown field is still reported. A tool that refuses unknown
 *   fields names it and the fields it takes; a read that always dropped them
 *   answers as before and names it in `inputNotes`.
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

function quoted(fields: readonly string[]): string {
  const shown = fields
    .slice(0, MAX_NAMED_FIELDS)
    .map((field) => JSON.stringify(field.slice(0, MAX_FIELD_NAME)));
  return `${shown.join(", ")}${fields.length > shown.length ? ` and ${fields.length - shown.length} more` : ""}`;
}

/** The input with what a read may overlook put right, and what to tell the caller about it. */
function forgiveRead(
  input: JsonRecord,
  properties: JsonRecord,
  dropsUnknown: boolean,
): { input: JsonRecord; notes: string[] } {
  const forgiven = { ...input };
  const notes: string[] = [];
  if (!Object.hasOwn(properties, "requestId")) delete forgiven.requestId;
  for (const [field, asked] of Object.entries(forgiven)) {
    const property = Object.hasOwn(properties, field) ? properties[field] : undefined;
    const maximum = isRecord(property) ? property.maximum : undefined;
    if (
      READ_LIMIT_FIELD.test(field) &&
      typeof asked === "number" &&
      typeof maximum === "number" &&
      asked > maximum
    ) {
      forgiven[field] = maximum;
      notes.push(`${field} was lowered from ${asked} to ${maximum}, the most this tool allows.`);
    }
  }
  const unknown = Object.keys(forgiven).filter((field) => !Object.hasOwn(properties, field));
  if (dropsUnknown && unknown.length > 0)
    notes.push(
      `Ignored ${quoted(unknown)}: not a field of this tool. ${fieldsSentence(properties)}`,
    );
  return { input: forgiven, notes };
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
      const { input, notes } = readOnly
        ? forgiveRead(value, properties, !strict)
        : { input: value, notes: [] };
      const result = await standard.validate(input);
      if ("issues" in result && result.issues)
        return { issues: strict ? explainUnknownFields(result.issues, properties) : result.issues };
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
