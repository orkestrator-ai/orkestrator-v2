/**
 * The form subset the shared interaction card can collect faithfully: scalar
 * fields, string enums, and bounded choices (a labelled `oneOf` single choice
 * and an array multi-select whose items are a string enum or labelled
 * `anyOf`/`oneOf` options). Nested objects, free arrays, other combinators
 * and unknown constraints must be declined visibly rather than presented as a
 * string input, so every unknown key fails closed.
 *
 * Antigravity's `ask_question` forms are the shape that motivated the choice
 * support: `qN` single or multiple choices, each optionally followed by a
 * `qN_other` free-text field. `orderedMcpFormEntries` pairs those and orders
 * them by question number for the card.
 */
import { AGENT_INTERACTION_LIMITS } from "./agent-interactions.js";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const ROOT_KEYS = new Set([
  "type",
  "properties",
  "required",
  "title",
  "description",
  "$schema",
  "additionalProperties",
]);
const FIELD_KEYS = new Set([
  "type",
  "title",
  "description",
  "default",
  "enum",
  "oneOf",
  "writeOnly",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
]);
const ARRAY_FIELD_KEYS = new Set([
  "type",
  "title",
  "description",
  "default",
  "items",
  "minItems",
  "maxItems",
]);
const ARRAY_ITEM_KEYS = new Set(["type", "enum", "anyOf", "oneOf"]);
const OPTION_KEYS = new Set(["const", "title", "description"]);

/** One option of a choice field: the native value and what the person sees. */
export interface McpFormChoice {
  value: string;
  label: string;
  description?: string;
}

function stringList(value: unknown): string[] | undefined {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > AGENT_INTERACTION_LIMITS.maxOptionsPerQuestion ||
    !value.every((item) => typeof item === "string") ||
    new Set(value).size !== value.length
  ) {
    return undefined;
  }
  return value as string[];
}

/** A labelled option list (`[{ const, title?, description? }]`), or undefined. */
function labelledChoices(value: unknown): McpFormChoice[] | undefined {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > AGENT_INTERACTION_LIMITS.maxOptionsPerQuestion
  ) {
    return undefined;
  }
  const choices: McpFormChoice[] = [];
  for (const option of value) {
    if (!record(option) || Object.keys(option).some((key) => !OPTION_KEYS.has(key))) {
      return undefined;
    }
    if (typeof option.const !== "string") return undefined;
    if (option.title !== undefined && typeof option.title !== "string") return undefined;
    if (option.description !== undefined && typeof option.description !== "string") {
      return undefined;
    }
    choices.push({
      value: option.const,
      label: typeof option.title === "string" && option.title ? option.title : option.const,
      ...(typeof option.description === "string" && option.description
        ? { description: option.description }
        : {}),
    });
  }
  return new Set(choices.map((choice) => choice.value)).size === choices.length
    ? choices
    : undefined;
}

function arrayItemChoices(items: unknown): McpFormChoice[] | undefined {
  if (!record(items) || Object.keys(items).some((key) => !ARRAY_ITEM_KEYS.has(key))) {
    return undefined;
  }
  if (items.type !== undefined && items.type !== "string") return undefined;
  const shapes = [items.enum, items.anyOf, items.oneOf].filter((shape) => shape !== undefined);
  if (shapes.length !== 1) return undefined;
  if (items.enum !== undefined) {
    if (items.type !== "string") return undefined;
    return stringList(items.enum)?.map((value) => ({ value, label: value }));
  }
  return labelledChoices(items.anyOf ?? items.oneOf);
}

function nonNegativeInteger(value: unknown): boolean {
  return value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);
}

function withinStringBounds(field: Record<string, unknown>, value: string): boolean {
  const length = Array.from(value).length;
  return (
    (typeof field.minLength !== "number" || length >= field.minLength) &&
    (typeof field.maxLength !== "number" || length <= field.maxLength)
  );
}

/**
 * The options of a choice field the card shows as buttons: a labelled `oneOf`
 * single choice or an array multi-select. Plain string enums stay a select
 * and return undefined here, as do fields that are not choices.
 */
export function mcpFormFieldChoices(field: unknown): McpFormChoice[] | undefined {
  if (!record(field)) return undefined;
  if (field.type === "string" && field.oneOf !== undefined) {
    return labelledChoices(field.oneOf)?.filter((choice) =>
      withinStringBounds(field, choice.value),
    );
  }
  if (field.type === "array") return arrayItemChoices(field.items);
  return undefined;
}

function isSupportedArrayField(field: Record<string, unknown>): boolean {
  if (Object.keys(field).some((key) => !ARRAY_FIELD_KEYS.has(key))) return false;
  const choices = arrayItemChoices(field.items);
  if (!choices) return false;
  if (!nonNegativeInteger(field.minItems) || !nonNegativeInteger(field.maxItems)) return false;
  if (
    typeof field.minItems === "number" &&
    (field.minItems > choices.length ||
      (typeof field.maxItems === "number" && field.minItems > field.maxItems))
  ) {
    return false;
  }
  if (field.default !== undefined) {
    const values = new Set(choices.map((choice) => choice.value));
    if (
      !Array.isArray(field.default) ||
      !field.default.every((item) => typeof item === "string" && values.has(item))
    ) {
      return false;
    }
  }
  return true;
}

function isSupportedScalarField(field: Record<string, unknown>, allowChoices: boolean): boolean {
  if (Object.keys(field).some((key) => !FIELD_KEYS.has(key))) return false;
  if (!["string", "number", "integer", "boolean"].includes(String(field.type))) return false;
  // Unchanged from the scalar-only validator: any non-empty list of strings.
  if (
    field.enum !== undefined &&
    (field.type !== "string" ||
      !Array.isArray(field.enum) ||
      field.enum.length === 0 ||
      !field.enum.every((item) => typeof item === "string"))
  )
    return false;
  for (const key of ["minLength", "maxLength", "minimum", "maximum"] as const) {
    if (field[key] === undefined) continue;
    if (typeof field[key] !== "number" || !Number.isFinite(field[key])) return false;
    if (
      key.endsWith("Length") &&
      (field.type !== "string" || !Number.isSafeInteger(field[key]) || field[key] < 0)
    )
      return false;
    if (!key.endsWith("Length") && field.type !== "number" && field.type !== "integer")
      return false;
  }
  return (
    field.oneOf === undefined ||
    (allowChoices && field.enum === undefined && (mcpFormFieldChoices(field)?.length ?? 0) > 0)
  );
}

/** New ACP choice shapes require explicit opt-in at admission. */
export function isSupportedMcpForm(
  schema: unknown,
  { allowChoices = false } = {},
): schema is Record<string, unknown> {
  if (
    !record(schema) ||
    schema.type !== "object" ||
    Object.keys(schema).some((key) => !ROOT_KEYS.has(key))
  )
    return false;
  if (schema.additionalProperties !== undefined && schema.additionalProperties !== false)
    return false;
  const properties = schema.properties ?? {};
  if (!record(properties)) return false;
  if (
    schema.required !== undefined &&
    (!Array.isArray(schema.required) ||
      !schema.required.every((key) => typeof key === "string" && Object.hasOwn(properties, key)))
  )
    return false;
  return Object.values(properties).every(
    (field) =>
      record(field) &&
      (field.type === "array"
        ? allowChoices && isSupportedArrayField(field)
        : isSupportedScalarField(field, allowChoices)),
  );
}

function isValidArrayValue(field: Record<string, unknown>, value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const allowed = new Set((mcpFormFieldChoices(field) ?? []).map((choice) => choice.value));
  if (!value.every((item) => typeof item === "string" && allowed.has(item))) return false;
  if (new Set(value).size !== value.length) return false;
  if (typeof field.minItems === "number" && value.length < field.minItems) return false;
  return typeof field.maxItems !== "number" || value.length <= field.maxItems;
}

export function isValidMcpFormContent(schema: unknown, content: unknown): boolean {
  // Provider admission happens before parking. A pending choice form can still
  // be answered after upgrading a bridge that used to admit it.
  if (!isSupportedMcpForm(schema, { allowChoices: true }) || !record(content)) return false;
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  if ((schema.required as string[] | undefined)?.some((key) => !Object.hasOwn(content, key)))
    return false;
  return Object.entries(content).every(([key, value]) => {
    if (!Object.hasOwn(properties, key)) return false;
    const field = properties[key]!;
    if (field.type === "array") return isValidArrayValue(field, value);
    if (
      field.type === "integer"
        ? typeof value !== "number" || !Number.isInteger(value)
        : typeof value !== field.type
    )
      return false;
    if (
      typeof value === "number" &&
      (!Number.isFinite(value) ||
        (typeof field.minimum === "number" && value < field.minimum) ||
        (typeof field.maximum === "number" && value > field.maximum))
    )
      return false;
    if (typeof value === "string" && !withinStringBounds(field, value)) return false;
    if (Array.isArray(field.oneOf) && !field.oneOf.some((option) => option.const === value)) {
      return false;
    }
    return !Array.isArray(field.enum) || field.enum.includes(value);
  });
}

/** One field the card shows, with the free-text "Other" field that belongs to it. */
export interface McpFormEntry {
  key: string;
  field: Record<string, unknown>;
  /** A `qN_other` free-text field shown inside its `qN` choice. */
  other?: { key: string; field: Record<string, unknown> };
}

const QUESTION_KEY = /^q(\d{1,6})$/;
const OTHER_KEY = /^q(\d{1,6})_other$/;

function isPlainTextField(field: unknown): field is Record<string, unknown> {
  return (
    record(field) &&
    field.type === "string" &&
    field.writeOnly !== true &&
    !(typeof field.format === "string" && /password|secret|token/i.test(field.format)) &&
    field.enum === undefined &&
    field.oneOf === undefined
  );
}

/**
 * The fields of a supported form in the order the card shows them. Numbered
 * questions (`q2`, `q10`) are ordered by their number, not as text, and a
 * plain-text `qN_other` is folded into its `qN` choice. Other fields keep
 * their relative order. Legacy forms keep the schema's declaration order.
 */
export function orderedMcpFormEntries(
  schema: unknown,
  { orderQuestions = true } = {},
): McpFormEntry[] {
  if (!record(schema) || !record(schema.properties)) return [];
  const properties = schema.properties;
  if (!orderQuestions || !Object.values(properties).some(mcpFormFieldChoices)) {
    return Object.entries(properties)
      .filter((entry): entry is [string, Record<string, unknown>] => record(entry[1]))
      .map(([key, field]) => ({ key, field }));
  }
  const entries: Array<McpFormEntry & { index: number }> = [];
  for (const [key, field] of Object.entries(properties)) {
    if (!record(field)) continue;
    const otherMatch = OTHER_KEY.exec(key);
    if (otherMatch && isPlainTextField(field)) {
      const owner = properties[`q${otherMatch[1]}`];
      if (mcpFormFieldChoices(owner)) continue;
    }
    const questionMatch = QUESTION_KEY.exec(key);
    const number = questionMatch?.[1] ?? otherMatch?.[1];
    const otherKey = `${key}_other`;
    const otherField = properties[otherKey];
    entries.push({
      key,
      field,
      index: number === undefined ? Number.POSITIVE_INFINITY : Number(number),
      ...(questionMatch && mcpFormFieldChoices(field) && isPlainTextField(otherField)
        ? { other: { key: otherKey, field: otherField } }
        : {}),
    });
  }
  // Array.prototype.sort is stable, so equal indexes keep the schema's order.
  return entries
    .sort((left, right) => (left.index === right.index ? 0 : left.index < right.index ? -1 : 1))
    .map((entry) => ({
      key: entry.key,
      field: entry.field,
      ...(entry.other ? { other: entry.other } : {}),
    }));
}
