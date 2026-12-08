import { expect, test } from "bun:test";
import {
  isSupportedMcpForm,
  isValidMcpFormContent,
  mcpFormFieldChoices,
  orderedMcpFormEntries,
} from "./mcp-elicitation-form";
import { ANTIGRAVITY_QUESTION_FORM_SCHEMA } from "./testing/antigravity-question-form";

test("accepted form schemas enforce required fields, scalar types, enum and bounds", () => {
  const schema = {
    type: "object",
    properties: {
      team: { type: "string", enum: ["core", "web"] },
      count: { type: "integer", minimum: 1, maximum: 5 },
      label: { type: "string", minLength: 1, maxLength: 2 },
      enabled: { type: "boolean" },
    },
    required: ["team", "count"],
  };
  expect(isSupportedMcpForm(schema)).toBe(true);
  expect(
    isValidMcpFormContent(schema, { team: "core", count: 2, enabled: false, label: "界" }),
  ).toBe(true);
  for (const content of [
    { team: "core" },
    { team: "other", count: 2 },
    { team: "core", count: 1.5 },
    { team: "core", count: "2" },
    { team: "core", count: 6 },
    { team: "core", count: 2, label: "long" },
    { team: "core", count: 2, enabled: "false" },
    { team: "core", count: 2, extra: true },
  ]) {
    expect(isValidMcpFormContent(schema, content)).toBe(false);
  }
});

test("unsupported arrays, objects, unions and unknown constraints are refused", () => {
  for (const field of [
    { type: "array", items: { type: "string" } },
    { type: "object" },
    { anyOf: [{ type: "string" }, { type: "number" }] },
    { type: "string", pattern: "a+" },
    { type: "number", enum: [1, 2] },
  ]) {
    expect(isSupportedMcpForm({ type: "object", properties: { value: field } })).toBe(false);
  }
});

// Antigravity's `ask_question` form: numbered choices, each with a `qN_other`
// free-text field. Written from the shape agy sends, not copied from a client.
const deployTarget = {
  type: "string",
  title: "Where should this deploy?",
  oneOf: [
    { const: "opt-a", title: "Staging" },
    { const: "opt-b", title: "Production" },
  ],
};
const checks = {
  type: "array",
  title: "Which checks should run?",
  items: {
    anyOf: [
      { const: "c1", title: "Lint" },
      { const: "c2", title: "Unit tests" },
      { const: "c3", title: "Browser tests" },
    ],
  },
};
const other = { type: "string", title: "Other", description: "Optional free-form answer" };
const agyForm = {
  type: "object",
  properties: {
    q10: checks,
    q10_other: other,
    q2: deployTarget,
    q2_other: other,
  },
  required: ["q2"],
};
const choiceForms = { allowChoices: true };

test("agy's labelled single choice, multi-select and Other fields are supported", () => {
  expect(isSupportedMcpForm(agyForm)).toBe(false);
  expect(isSupportedMcpForm(agyForm, choiceForms)).toBe(true);
  expect(
    isSupportedMcpForm({ type: "object", properties: { q1: deployTarget } }, choiceForms),
  ).toBe(true);
  expect(isSupportedMcpForm({ type: "object", properties: { q1: checks } }, choiceForms)).toBe(
    true,
  );
  expect(
    isSupportedMcpForm(
      {
        type: "object",
        properties: {
          tags: {
            type: "array",
            items: { type: "string", enum: ["a", "b"] },
            minItems: 1,
            maxItems: 2,
            default: ["a"],
          },
        },
      },
      choiceForms,
    ),
  ).toBe(true);
});

test("choice answers carry native option ids, honour required and keep Other separate", () => {
  expect(
    isValidMcpFormContent(agyForm, {
      q2: "opt-b",
      q10: ["c1", "c3"],
      q10_other: "Only the smoke suite",
    }),
  ).toBe(true);
  // Optional fields may be left out; the required one may not.
  expect(isValidMcpFormContent(agyForm, { q2: "opt-a" })).toBe(true);
  expect(isValidMcpFormContent(agyForm, { q10: ["c1"] })).toBe(false);
  for (const content of [
    { q2: "Production" }, // the label, not the native id
    { q2: ["opt-a"] },
    { q2: "opt-a", q10: "c1" },
    { q2: "opt-a", q10: ["c1", "c1"] },
    { q2: "opt-a", q10: ["c9"] },
    { q2: "opt-a", q10: [1] },
    { q2: "opt-a", q2_other: 3 },
  ]) {
    expect(isValidMcpFormContent(agyForm, content)).toBe(false);
  }
  const bounded = {
    type: "object",
    properties: {
      tags: {
        type: "array",
        items: { type: "string", enum: ["a", "b", "c"] },
        minItems: 1,
        maxItems: 2,
      },
    },
  };
  expect(isValidMcpFormContent(bounded, { tags: ["a"] })).toBe(true);
  expect(isValidMcpFormContent(bounded, { tags: [] })).toBe(false);
  expect(isValidMcpFormContent(bounded, { tags: ["a", "b", "c"] })).toBe(false);
});

test("choice shapes the card cannot collect are still refused", () => {
  for (const field of [
    { type: "array", items: { type: "number", enum: [1, 2] } },
    { type: "array", items: { anyOf: [{ const: 1, title: "One" }] } },
    { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } },
    { type: "array", items: { anyOf: [{ const: "a" }, { const: "a" }] } },
    { type: "array", items: { anyOf: [] } },
    { type: "array", items: { enum: ["a"], anyOf: [{ const: "b" }] } },
    { type: "array", items: { anyOf: [{ const: "a", extra: true }] } },
    { type: "array", items: { type: "string", enum: ["a"] }, uniqueItems: true },
    { type: "array", items: { type: "string", enum: ["a"] }, minItems: 2 },
    { type: "array", items: { type: "string", enum: ["a", "b"] }, minItems: 2, maxItems: 1 },
    { type: "array", items: { type: "string", enum: ["a"] }, default: ["z"] },
    { type: "array", items: { type: "object" } },
    { type: "number", oneOf: [{ const: "1" }] },
    { type: "string", oneOf: [{ const: "1" }], enum: ["1"] },
    { type: "string", oneOf: [{ const: 1, title: "One" }] },
    {
      type: "string",
      oneOf: Array.from({ length: 33 }, (_, index) => ({ const: String(index) })),
    },
  ]) {
    expect(isSupportedMcpForm({ type: "object", properties: { value: field } }, choiceForms)).toBe(
      false,
    );
  }
});

test("labelled choices must contain a value within the string length bounds", () => {
  const field = { ...deployTarget, minLength: 3, oneOf: [{ const: "a" }, { const: "b" }] };
  const schema = { type: "object", properties: { q2: field }, required: ["q2"] };
  expect(isSupportedMcpForm(schema, choiceForms)).toBe(false);

  const mixed = {
    ...field,
    maxLength: 3,
    oneOf: [...field.oneOf, { const: "a界b" }, { const: "long" }],
  };
  const collectable = { ...schema, properties: { q2: mixed } };
  expect(isSupportedMcpForm(collectable, choiceForms)).toBe(true);
  expect(mcpFormFieldChoices(mixed)?.map(({ value }) => value)).toEqual(["a界b"]);
  expect(isValidMcpFormContent(collectable, { q2: "a界b" })).toBe(true);
  expect(isValidMcpFormContent(collectable, { q2: "a" })).toBe(false);
});

test("numbered questions are ordered by number and Other folds into its choice", () => {
  const entries = orderedMcpFormEntries(agyForm);
  expect(entries.map((entry) => [entry.key, entry.other?.key])).toEqual([
    ["q2", "q2_other"],
    ["q10", "q10_other"],
  ]);
  expect(mcpFormFieldChoices(entries[0]!.field)).toEqual([
    { value: "opt-a", label: "Staging" },
    { value: "opt-b", label: "Production" },
  ]);
});

test("forms without numbered fields keep their declared order, and enums stay selects", () => {
  const schema = {
    type: "object",
    properties: {
      zeta: { type: "string" },
      team: { type: "string", enum: ["core", "web"] },
      alpha: { type: "boolean" },
      team_other: { type: "string" },
    },
  };
  expect(orderedMcpFormEntries(schema).map((entry) => entry.key)).toEqual([
    "zeta",
    "team",
    "alpha",
    "team_other",
  ]);
  expect(mcpFormFieldChoices(schema.properties.team)).toBeUndefined();
  // A qN_other beside a plain field is an ordinary field of its own.
  expect(
    orderedMcpFormEntries({
      type: "object",
      properties: { q1: { type: "string" }, q1_other: other },
    }).map((entry) => [entry.key, entry.other?.key]),
  ).toEqual([
    ["q1", undefined],
    ["q1_other", undefined],
  ]);
});

test("the shared Antigravity ask_question fixture is collectable and ordered by number", () => {
  expect(isSupportedMcpForm(ANTIGRAVITY_QUESTION_FORM_SCHEMA, choiceForms)).toBe(true);
  expect(orderedMcpFormEntries(ANTIGRAVITY_QUESTION_FORM_SCHEMA).map((entry) => entry.key)).toEqual(
    ["q2", "q10"],
  );
});
