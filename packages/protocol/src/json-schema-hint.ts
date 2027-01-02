/**
 * What a JSON Schema asks for, in words and as a small valid value.
 *
 * A refusal that only says "expected object" costs an agent another guess. The
 * workflow contract walker (`workflow-json-schema.ts`) adds these to every
 * issue it reports, so the message alone is enough to correct the field. Both
 * are derived from the schema, so they cannot drift from what is accepted.
 *
 * Covers the schema subset the walker checks; any other keyword is ignored.
 */
type SchemaNode = Readonly<Record<string, unknown>>;

/** Nesting beyond which a hint stops describing. */
const MAX_DEPTH = 8;
/** Field names one object description lists. */
const MAX_LISTED_FIELDS = 24;
/** Values one enum description lists. */
const MAX_LISTED_VALUES = 24;

function node(value: unknown): SchemaNode | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as SchemaNode)
    : null;
}

function alternatives(schema: SchemaNode): SchemaNode[] | null {
  return Array.isArray(schema.anyOf)
    ? schema.anyOf.map(node).filter((entry): entry is SchemaNode => entry !== null)
    : null;
}

function requiredKeys(schema: SchemaNode): string[] {
  return Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === "string")
    : [];
}

function numberRange({ minimum, maximum }: SchemaNode): string {
  if (typeof minimum === "number" && typeof maximum === "number")
    return ` from ${minimum} to ${maximum}`;
  if (typeof minimum === "number") return ` of at least ${minimum}`;
  return typeof maximum === "number" ? ` of at most ${maximum}` : "";
}

/** What a check after the schema asks of one field, for its refusals to say. */
export interface JsonSchemaNodeHint {
  /** In place of the words derived from the schema. */
  expects?: string;
  /**
   * In place of the derived example. Given as `undefined`, the field has no
   * example, and neither has a value that must contain it.
   */
  example?: unknown;
}

/**
 * Kept beside the schema rather than in it: providers receive the schema, and
 * strict ones refuse keywords they do not know.
 */
const NODE_HINTS = new WeakMap<object, JsonSchemaNodeHint>();

/**
 * Attaches what a later check accepts to the schema node of a field whose
 * schema accepts more, so that an example never earns a second refusal.
 * Returns `schema`.
 */
export function hintJsonSchema<S extends object>(schema: S, hint: JsonSchemaNodeHint): S {
  NODE_HINTS.set(schema, hint);
  return schema;
}

function carryHints(from: unknown, to: unknown): void {
  if (!from || !to || typeof from !== "object" || typeof to !== "object") return;
  const hint = NODE_HINTS.get(from);
  if (hint) NODE_HINTS.set(to, hint);
  for (const [key, value] of Object.entries(from))
    carryHints(value, (to as Record<string, unknown>)[key]);
}

/** A deep copy of a schema that keeps its {@link hintJsonSchema} hints. */
export function cloneJsonSchema<S>(schema: S): S {
  const copy = structuredClone(schema);
  carryHints(schema, copy);
  return copy;
}

/** The value a schema accepts, in words: `object { sha, subject } or null`. */
export function jsonSchemaExpectation(schema: unknown, depth = 0): string {
  const at = node(schema);
  if (!at || depth > MAX_DEPTH) return "value";
  const said = NODE_HINTS.get(at)?.expects;
  if (said) return said;
  const options = alternatives(at);
  if (options)
    return [...new Set(options.map((entry) => jsonSchemaExpectation(entry, depth + 1)))].join(
      " or ",
    );
  if (at.const !== undefined) return JSON.stringify(at.const);
  if (Array.isArray(at.enum)) {
    const listed = at.enum.slice(0, MAX_LISTED_VALUES).map(String).join(", ");
    return `one of ${listed}${at.enum.length > MAX_LISTED_VALUES ? ", …" : ""}`;
  }
  if (at.type === "object") {
    const required = new Set(requiredKeys(at));
    const names = Object.keys(node(at.properties) ?? {});
    if (names.length === 0) return "object";
    const listed = names
      .slice(0, MAX_LISTED_FIELDS)
      .map((name) => (required.has(name) ? name : `${name}?`));
    return `object { ${listed.join(", ")}${names.length > MAX_LISTED_FIELDS ? ", …" : ""} }`;
  }
  if (at.type === "array")
    return at.items === undefined
      ? "array"
      : `array of ${jsonSchemaExpectation(at.items, depth + 1)}`;
  if (at.type === "integer" || at.type === "number") return `${at.type}${numberRange(at)}`;
  return typeof at.type === "string" ? at.type : "value";
}

function exampleNumber({ minimum, maximum }: SchemaNode): number {
  // A bounded scale (a confidence) reads better from its top than as zero.
  if (typeof minimum === "number" && typeof maximum === "number") return maximum;
  if (typeof minimum === "number") return minimum;
  return typeof maximum === "number" ? Math.min(1, maximum) : 1;
}

function exampleString(schema: SchemaNode, name: string): string {
  let text = `<${name}>`;
  if (typeof schema.minLength === "number") text = text.padEnd(schema.minLength, ".");
  if (typeof schema.maxLength === "number") text = text.slice(0, schema.maxLength);
  return text;
}

/**
 * A small value the schema accepts. `name` labels its strings (`"<sha>"`).
 * Inside another value, a field that may be null is null and a list that may
 * be empty is empty, so the example stays short. Undefined when there is none
 * to give: the value nests too deeply, or a field in it has no example.
 */
export function jsonSchemaExample(schema: unknown, name = "value", depth = 0): unknown {
  const at = node(schema);
  if (!at) return null;
  if (depth > MAX_DEPTH) return undefined;
  const hint = NODE_HINTS.get(at);
  if (hint && "example" in hint) return hint.example;
  const options = alternatives(at);
  if (options) {
    const nullable = options.some((entry) => entry.type === "null");
    // A list that may be null usually is: the backend fills in most of them.
    if (nullable && (depth > 0 || options.some((entry) => entry.type === "array"))) return null;
    return jsonSchemaExample(
      options.find((entry) => entry.type !== "null") ?? options[0],
      name,
      depth,
    );
  }
  if (at.const !== undefined) return at.const;
  if (Array.isArray(at.enum)) return at.enum[0];
  switch (at.type) {
    case "string":
      return exampleString(at, name);
    case "integer":
    case "number":
      return exampleNumber(at);
    case "boolean":
      return true;
    case "array": {
      const minimum = typeof at.minItems === "number" ? at.minItems : 0;
      const count = Math.max(minimum, depth === 0 && at.maxItems !== 0 ? 1 : 0);
      const entries = Array.from({ length: count }, () =>
        jsonSchemaExample(at.items, name, depth + 1),
      );
      return entries.includes(undefined) ? undefined : entries;
    }
    case "object": {
      const properties = node(at.properties) ?? {};
      const entries = requiredKeys(at).map(
        (key) => [key, jsonSchemaExample(properties[key], key, depth + 1)] as const,
      );
      return entries.some(([, value]) => value === undefined)
        ? undefined
        : Object.fromEntries(entries);
    }
    default:
      // No type to go by: null is the only value that claims nothing.
      return null;
  }
}

/** The last field name in an issue path: `$.a.b[2]` is `b`. */
function fieldName(path: string): string {
  return /([^.[\]]+)(?:\[\d+\])*$/.exec(path)?.[1]?.replace(/^\$$/, "value") ?? "value";
}

/** One example's most characters: a longer one is left out, never cut. */
const MAX_EXAMPLE_CHARS = 480;
/** Characters of examples one refusal carries; its later issues carry none. */
const MAX_EXAMPLES_CHARS = 2_000;

/**
 * Hands out the examples of one refusal: each is given once, and only while
 * the refusal stays small, so a report with thirty wrong fields does not
 * answer with thirty examples.
 */
export class JsonSchemaExamples {
  private readonly given = new Set<string>();
  private left = MAX_EXAMPLES_CHARS;

  /** `. Example: <JSON>`, to follow a sentence about the field at `path`, or "" when left out. */
  text(schema: unknown, path: string): string {
    if (!node(schema)) return "";
    const json = JSON.stringify(jsonSchemaExample(schema, fieldName(path)));
    if (json === undefined || json === "{}") return "";
    if (json.length > MAX_EXAMPLE_CHARS) return "";
    if (this.given.has(json) || json.length > this.left) return "";
    this.given.add(json);
    this.left -= json.length;
    return `. Example: ${json}`;
  }
}

/** The schema of the field at an issue path, or undefined when the schema has none there. */
function schemaAt(schema: unknown, path: string): SchemaNode | undefined {
  let at = node(schema);
  for (const [, key, index] of path.matchAll(/\.([^.[\]]+)|\[(\d+)\]/g)) {
    // A nullable object is an `anyOf`: its fields are those of the object.
    const shape: SchemaNode | null | undefined =
      at &&
      (alternatives(at)?.find(
        (entry) => entry.type === (index === undefined ? "object" : "array"),
      ) ??
        at);
    at = node(index === undefined ? node(shape?.properties)?.[key!] : shape?.items);
    if (!at) return undefined;
  }
  return at ?? undefined;
}

/** How a check says a field is absent, rather than that its content falls short. */
const ABSENT_FIELD = /^(?:Required|Missing) field\b/;

/**
 * Whether the schema explains a fault. Any other one (a wrong value, a
 * citation, a relation between fields) has a valid shape, so the shape and an
 * example of it would mislead: the check's own words are the whole reason.
 */
function isShapeFault({ code, message }: { code: string; message: string }): boolean {
  return (
    code === "invalid_type" ||
    code === "unknown_field" ||
    (code === "missing_field" && ABSENT_FIELD.test(message))
  );
}

/**
 * Issues of a check that knows paths but not the schema, each with what its
 * field expects and a short valid example. An issue that already says so,
 * that the schema does not explain, or whose path is not in the schema, is
 * returned as it is. An unknown field gets the fields allowed beside it.
 */
export function withJsonSchemaHints<Issue extends { path: string; code: string; message: string }>(
  issues: readonly Issue[],
  schema: unknown,
): Issue[] {
  const examples = new JsonSchemaExamples();
  return issues.map((issue) => {
    if (issue.message.includes("Example: ") || !isShapeFault(issue)) return issue;
    const path =
      issue.code === "unknown_field" ? issue.path.replace(/\.[^.]+$/, "") || "$" : issue.path;
    const at = schemaAt(schema, path);
    if (!at) return issue;
    const message = issue.message.replace(/[.\s]+$/, "");
    const example = examples.text(at, path);
    return {
      ...issue,
      message: `${message}. Expected ${issue.code === "unknown_field" ? `${path} to be ` : ""}${jsonSchemaExpectation(at)}${example || "."}`,
    };
  });
}
