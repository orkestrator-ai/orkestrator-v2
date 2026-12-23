import { useCallback, useMemo, useState } from "react";
import {
  AUTOMATION_LIMITS,
  describeAutomationTrigger,
  normalizeAutomationTrigger,
  type AutomationChoice,
  type AutomationEventType,
} from "@orkestrator/protocol/automation-events";
import {
  fillAutomationTemplate,
  type AutomationTemplate,
  type AutomationTemplateInput,
  type AutomationTemplateUse,
} from "@orkestrator/protocol/automation-templates";
import type { ScheduleApi } from "@/components/settings/schedule-api";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Choice, FieldValues } from "./AutomationTriggerFields";
import { typeOf } from "./trigger-form";

/**
 * What a ready-made automation asks for, and in words what it will do. Every
 * template, input and sentence comes from the backend; what they become is
 * worked out by the same code that will create it.
 */

/** Input name to what was filled in; one entry unless it takes several. */
export type TemplateValues = Record<string, string[]>;

export function initialTemplateValues(template: AutomationTemplate): TemplateValues {
  return Object.fromEntries(
    template.inputs.flatMap((input) =>
      input.kind === "choice" && input.initial ? [[input.name, [input.initial]]] : [],
    ),
  );
}

/** Whether the project's own page has already answered `input`. */
function isScope(input: AutomationTemplateInput, types: readonly AutomationEventType[]): boolean {
  return (
    input.kind === "field" &&
    typeOf(types, input.event)?.fields.find(({ name }) => name === input.field)?.scope === "project"
  );
}

/** What the form asks the backend for. */
export function templateUse(
  template: AutomationTemplate,
  values: TemplateValues,
  types: readonly AutomationEventType[],
  projectId?: string,
): AutomationTemplateUse {
  const given = template.inputs.flatMap((input): Array<[string, string | string[]]> => {
    if (projectId && isScope(input, types)) return [[input.name, projectId]];
    const held = (values[input.name] ?? []).map((value) => value.trim()).filter(Boolean);
    if (held.length === 0) return [];
    return [[input.name, input.kind === "field" && input.many ? held : held[0]!]];
  });
  return { template: template.id, values: Object.fromEntries(given) };
}

/** The input that still has to be filled in, if any. */
export function missingTemplateInput(
  template: AutomationTemplate,
  use: AutomationTemplateUse,
): AutomationTemplateInput | undefined {
  const given = use.values ?? {};
  return template.inputs.find(
    (input) =>
      given[input.name] === undefined &&
      !input.optional &&
      !(input.unless && given[input.unless] !== undefined),
  );
}

export function AutomationTemplateFields({
  template,
  values,
  types,
  api,
  projectId,
  labels: known = {},
  onChange,
}: {
  template: AutomationTemplate;
  values: TemplateValues;
  types: AutomationEventType[];
  api: ScheduleApi;
  projectId?: string;
  /** Names already known, such as the project's own. */
  labels?: Readonly<Record<string, string>>;
  onChange: (values: TemplateValues) => void;
}) {
  const [found, setFound] = useState<Readonly<Record<string, string>>>({});
  const onLabels = useCallback(
    (choices: readonly AutomationChoice[]) =>
      setFound((held) => ({
        ...held,
        ...Object.fromEntries(choices.map(({ value, label }) => [value, label])),
      })),
    [],
  );
  const labels = { ...known, ...found };
  const timings = useMemo(() => {
    const events = template.inputs.flatMap((input) => (input.kind === "field" ? input.event : []));
    return [...new Set(events.flatMap((event) => typeOf(types, event)?.timing ?? []))];
  }, [template, types]);
  const context = { api, types, projectId, labels, onLabels };
  const inputs = template.inputs.filter((input) => !projectId || !isScope(input, types));
  return (
    <div className="space-y-4" data-testid="automation-template">
      <p className="text-xs text-muted-foreground">{template.description}</p>
      {inputs.map((input) => {
        const id = `automation-input-${input.name}`;
        const held = values[input.name] ?? [];
        const change = (next: string[]) => onChange({ ...values, [input.name]: next });
        return (
          <div key={input.name} className="space-y-1.5" title={input.description}>
            <Label htmlFor={id}>{input.label}</Label>
            {input.kind === "field" ? (
              <TemplateField input={input} values={held} context={context} onChange={change} />
            ) : input.kind === "choice" ? (
              <Choice
                label={input.label}
                value={held[0] ?? ""}
                options={input.choices.map(({ value, label }) => [value, label] as const)}
                onChange={(value) => change([value])}
              />
            ) : input.kind === "minutes" ? (
              <Input
                id={id}
                type="number"
                min={1}
                max={AUTOMATION_LIMITS.maxDeadlineMinutes}
                placeholder={input.empty}
                value={held[0] ?? ""}
                onChange={(event) => change([event.target.value])}
              />
            ) : (
              <Textarea
                id={id}
                rows={4}
                placeholder={input.empty}
                value={held[0] ?? ""}
                onChange={(event) => change([event.target.value])}
              />
            )}
          </div>
        );
      })}
      <TemplateSummary
        template={template}
        use={templateUse(template, values, types, projectId)}
        types={types}
        labels={labels}
      />
      {timings.map((timing) => (
        <p key={timing} className="text-xs text-muted-foreground">
          {timing}
        </p>
      ))}
    </div>
  );
}

function TemplateField({
  input,
  values,
  context,
  onChange,
}: {
  input: Extract<AutomationTemplateInput, { kind: "field" }>;
  values: string[];
  context: Parameters<typeof FieldValues>[0]["context"];
  onChange: (values: string[]) => void;
}) {
  const field = typeOf(context.types, input.event)?.fields.find(({ name }) => name === input.field);
  if (!field) return null;
  return (
    <FieldValues
      event={input.event}
      field={field}
      label={input.label}
      values={values}
      single={!input.many}
      empty={input.empty ?? "Choose"}
      optional={input.optional && input.empty !== undefined}
      context={context}
      onChange={onChange}
    />
  );
}

/** What it will wait for and when it stops, once everything is filled in. */
function TemplateSummary({
  template,
  use,
  types,
  labels,
}: {
  template: AutomationTemplate;
  use: AutomationTemplateUse;
  types: AutomationEventType[];
  labels: Readonly<Record<string, string>>;
}) {
  if (missingTemplateInput(template, use)) return null;
  let lines: string[];
  try {
    const trigger = normalizeAutomationTrigger(
      fillAutomationTemplate(template, use.values).on,
      types,
    );
    const { limits } = trigger;
    lines = [
      `Acts ${describeAutomationTrigger({ ...trigger, labels: { ...labels, ...trigger.labels } })}.`,
      ...(trigger.repeat
        ? [
            `Pauses and tells you why after ${limits.withoutProgress} times in a row without progress${
              limits.failedReads ? ` or ${limits.failedReads} failed checks in a row` : ""
            }.${
              limits.quietMinutes
                ? ` Tells you when nothing follows for ${limits.quietMinutes} minutes.`
                : ""
            }`,
          ]
        : []),
    ];
  } catch (error) {
    lines = [error instanceof Error ? error.message : String(error)];
  }
  return (
    <div className="space-y-1" data-testid="automation-summary">
      {lines.map((line) => (
        <p key={line} className="text-xs text-muted-foreground">
          {line}
        </p>
      ))}
    </div>
  );
}
