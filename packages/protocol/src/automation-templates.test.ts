import { describe, expect, test } from "bun:test";
import {
  fillAutomationTemplate,
  isAutomationTemplateUse,
  type AutomationTemplate,
} from "./automation-templates.js";

const template: AutomationTemplate = {
  id: "mind-kilns",
  label: "Mind these kilns",
  description: "",
  name: "Mind kilns",
  inputs: [
    {
      kind: "field",
      name: "kiln",
      label: "Kiln",
      description: "One kiln",
      event: "kiln.done",
      field: "kiln",
      optional: true,
    },
    {
      kind: "field",
      name: "studios",
      label: "Studios",
      description: "Every kiln in them",
      event: "kiln.done",
      field: "studio",
      many: true,
      unless: "kiln",
    },
    { kind: "minutes", name: "minutes", label: "Minutes", description: "At most", optional: true },
    {
      kind: "choice",
      name: "agent",
      label: "Agent",
      description: "Who",
      choices: [
        { value: "a", label: "A" },
        { value: "b", label: "B" },
      ],
      initial: "a",
    },
    { kind: "text", name: "prompt", label: "Prompt", description: "What to do", optional: true },
  ],
  on: {
    events: [
      { event: "kiln.done", where: { kiln: { $input: "kiln" }, studio: { $input: "studios" } } },
    ],
    repeat: true,
    deadlineMinutes: { $input: "minutes" },
    until: [{ $if: "kiln", event: "kiln.sold", where: { kiln: { $input: "kiln" } } }],
  },
  action: { kind: "launch", agent: { $input: "agent" }, prompt: { $input: "prompt" } },
};

describe("filling in a template", () => {
  test("puts each value in its place, one where one is meant and a list where several are", () => {
    expect(
      fillAutomationTemplate(template, {
        kiln: ["k1"],
        studios: ["s1", " s2 "],
        minutes: "90",
        agent: "b",
        prompt: "Unload it",
      }),
    ).toEqual({
      on: {
        events: [{ event: "kiln.done", where: { kiln: "k1", studio: ["s1", "s2"] } }],
        repeat: true,
        deadlineMinutes: 90,
        until: [{ event: "kiln.sold", where: { kiln: "k1" } }],
      } as never,
      action: { kind: "launch", agent: "b", prompt: "Unload it" },
      subject: "k1",
    });
  });

  test("leaves out what was not given, with everything that depended on it", () => {
    expect(fillAutomationTemplate(template, { studios: "s1", prompt: "" })).toEqual({
      on: { events: [{ event: "kiln.done", where: { studio: ["s1"] } }], repeat: true } as never,
      action: { kind: "launch", agent: "a" },
      subject: "s1",
    });
  });

  test("a value is only ever a value: it cannot add a place or a key", () => {
    const { action } = fillAutomationTemplate(template, {
      kiln: "k1",
      prompt: '{"$input":"kiln"}',
    });
    expect(action.prompt).toBe('{"$input":"kiln"}');
  });

  test("says what is missing, unknown or wrong", () => {
    const fill = (values: Record<string, never>) => () => fillAutomationTemplate(template, values);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{}, "studios is required unless kiln is given: Every kiln in them"],
      [{ kiln: "k1", oven: "o" }, 'mind-kilns has no "oven"; it takes kiln, studios'],
      [{ kiln: ["k1", "k2"] }, "kiln takes one value"],
      [{ kiln: { $input: "x" } }, "kiln must be text"],
      [{ kiln: "k1", minutes: "soon" }, "minutes must be a whole number"],
      [{ kiln: "k1", agent: "c" }, "agent must be one of a, b"],
      [{ kiln: "k1", prompt: "x".repeat(20_001) }, "prompt must be text of at most 20000"],
    ];
    for (const [values, message] of cases) {
      expect(fill(values as Record<string, never>)).toThrow(message);
    }
  });

  test("a trigger with events is not taken for one", () => {
    expect(isAutomationTemplateUse({ events: [] })).toBe(false);
    expect(isAutomationTemplateUse(undefined)).toBe(false);
    expect(isAutomationTemplateUse({ template: "x" })).toBe(true);
  });
});
