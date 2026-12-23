import {
  AUTOMATION_LIMITS,
  AutomationInputError,
  type AutomationChoice,
  type AutomationEventType,
  type AutomationTriggerInput,
} from "./automation-events.js";

/**
 * Ready-made automations, as data.
 *
 * A template is an ordinary trigger and an ordinary action with places left
 * open for a few inputs. Filling it in gives exactly what a person could have
 * put together by hand, which is then checked, stored and fired like any
 * other automation: nothing in the engine knows a template was used. Which
 * templates exist is the backend's data
 * (`apps/backend/src/core/automation-events/templates/`); this module names
 * none. See "Adding a template" in `docs/architecture/automations.md`.
 */

export const AUTOMATION_TEMPLATE_LIMITS = Object.freeze({
  /** One text input, such as a prompt. */
  textMaxChars: 20_000,
});

interface TemplateInputBase {
  name: string;
  label: string;
  description: string;
  /** May be left out. */
  optional?: true;
  /** May be left out when that other input is given. */
  unless?: string;
  /** What leaving it out means, shown in its place. */
  empty?: string;
}

/** Something the person fills in. */
export type AutomationTemplateInput = TemplateInputBase &
  (
    | {
        /** A value of one field of an event, chosen as that field's filter is. */
        kind: "field";
        event: string;
        field: string;
        /** Several values. */
        many?: true;
      }
    | { kind: "text" }
    | { kind: "minutes" }
    | { kind: "choice"; choices: AutomationChoice[]; initial?: string }
  );

/**
 * JSON with two additions: `{$input: "name"}` stands for that input's value,
 * and an object with `$if: "name"` is left out when that input was not given.
 * A place whose input was not given disappears together with its key.
 */
export type AutomationTemplateJson =
  string | number | boolean | AutomationTemplateJson[] | { [key: string]: AutomationTemplateJson };

export interface AutomationTemplate {
  /** Stable: stored on the automations made from it. */
  id: string;
  label: string;
  description: string;
  /** What an automation made from it is called, before what it is about. */
  name: string;
  inputs: AutomationTemplateInput[];
  /** `AutomationTriggerInput` with places for inputs. */
  on: { [key: string]: AutomationTemplateJson };
  /** `ScheduleAction` with places for inputs. */
  action: { [key: string]: AutomationTemplateJson };
}

/** Everything a surface offers to make an automation from. */
export interface AutomationCatalogueListing {
  events: AutomationEventType[];
  templates: AutomationTemplate[];
}

/** What callers pass as `on` to use a template. */
export interface AutomationTemplateUse {
  template: string;
  values?: Record<string, string | number | string[]>;
}

export function isAutomationTemplateUse(on: unknown): on is AutomationTemplateUse {
  return typeof on === "object" && on !== null && "template" in on;
}

type Filled = string | number | string[];

function fillInput(input: AutomationTemplateInput, given: unknown): Filled | undefined {
  if (given === undefined || given === null || given === "") return undefined;
  const values = Array.isArray(given) ? (given as unknown[]) : [given];
  if (values.length === 0) return undefined;
  if (input.kind === "field" && input.many) {
    if (values.length > AUTOMATION_LIMITS.maxFieldValues) {
      throw new AutomationInputError(
        `${input.name} can list at most ${AUTOMATION_LIMITS.maxFieldValues} values`,
      );
    }
    return values.map((value) => textOf(input, value, AUTOMATION_LIMITS.fieldValueMaxChars));
  }
  if (values.length > 1) throw new AutomationInputError(`${input.name} takes one value`);
  const [value] = values;
  switch (input.kind) {
    case "field":
      return textOf(input, value, AUTOMATION_LIMITS.fieldValueMaxChars);
    case "text":
      return textOf(input, value, AUTOMATION_TEMPLATE_LIMITS.textMaxChars);
    case "minutes": {
      const minutes = typeof value === "string" && value.trim() ? Number(value) : value;
      if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1) {
        throw new AutomationInputError(`${input.name} must be a whole number of minutes`);
      }
      return minutes;
    }
    case "choice":
      if (!input.choices.some((choice) => choice.value === value)) {
        throw new AutomationInputError(
          `${input.name} must be one of ${input.choices.map((choice) => choice.value).join(", ")}`,
        );
      }
      return value as string;
  }
}

function textOf(input: AutomationTemplateInput, value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new AutomationInputError(`${input.name} must be text of at most ${max} characters`);
  }
  return value.trim();
}

function fillIn(node: AutomationTemplateJson, values: Readonly<Record<string, Filled>>): unknown {
  if (Array.isArray(node)) {
    const items = node.map((item) => fillIn(item, values)).filter((item) => item !== undefined);
    return items.length > 0 ? items : undefined;
  }
  if (typeof node !== "object") return node;
  if (typeof node.$input === "string") return values[node.$input];
  if (typeof node.$if === "string" && values[node.$if] === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(node).flatMap(([key, item]) => {
      if (key === "$if") return [];
      const filled = fillIn(item, values);
      return filled === undefined ? [] : [[key, filled]];
    }),
  );
}

/**
 * The trigger and action `template` stands for with these values. Checks only
 * the values; what comes out is checked like anything a caller wrote.
 */
export function fillAutomationTemplate(
  template: AutomationTemplate,
  given: AutomationTemplateUse["values"] = {},
): { on: AutomationTriggerInput; action: Record<string, unknown>; subject?: string } {
  const unknown = Object.keys(given).find(
    (name) => !template.inputs.some((input) => input.name === name),
  );
  if (unknown !== undefined) {
    throw new AutomationInputError(
      `${template.id} has no "${unknown.slice(0, 100)}"; it takes ${template.inputs.map((input) => input.name).join(", ")}`,
    );
  }
  const values: Record<string, Filled> = {};
  for (const input of template.inputs) {
    const filled =
      fillInput(input, given[input.name]) ?? (input.kind === "choice" ? input.initial : undefined);
    if (filled !== undefined) values[input.name] = filled;
  }
  for (const input of template.inputs) {
    if (values[input.name] !== undefined || input.optional) continue;
    if (input.unless && values[input.unless] !== undefined) continue;
    throw new AutomationInputError(
      `${input.name} is required${input.unless ? ` unless ${input.unless} is given` : ""}: ${input.description}`,
    );
  }
  const about = template.inputs.find(
    (input) => input.kind === "field" && values[input.name] !== undefined,
  );
  const subject = about ? [values[about.name]!].flat()[0] : undefined;
  return {
    on: fillIn(template.on, values) as AutomationTriggerInput,
    action: fillIn(template.action, values) as Record<string, unknown>,
    ...(subject !== undefined ? { subject: String(subject) } : {}),
  };
}
