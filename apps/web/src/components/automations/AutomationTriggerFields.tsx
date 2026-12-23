import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronRight, Plus, X } from "lucide-react";
import {
  AUTOMATION_LIMITS,
  describeAutomationTrigger,
  normalizeAutomationTrigger,
  type AutomationChoice,
  type AutomationEventField,
  type AutomationEventType,
} from "@orkestrator/protocol/automation-events";
import type { AutomationTemplate } from "@orkestrator/protocol/automation-templates";
import type { ScheduleApi } from "@/components/settings/schedule-api";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Z_FULLSCREEN_DIALOG_POPOVER } from "@/constants/z-index";
import {
  conditionFor,
  emptyCondition,
  namesThings,
  offeredFields,
  triggerInput,
  typeOf,
  waitCount,
  type ConditionForm,
  type TriggerForm,
} from "./trigger-form";

/**
 * "When something happens": which events, which of them, how many, how often,
 * until when and how far it may go. Driven by the catalogue alone.
 */

export interface AutomationCatalogue {
  types: AutomationEventType[] | null;
  /** Ready-made automations to start from. */
  templates: AutomationTemplate[];
  error: string | null;
}

/** The backend's catalogue, read once it is needed. */
export function useAutomationCatalogue(api: ScheduleApi, needed: boolean): AutomationCatalogue {
  const [read, setRead] = useState<AutomationCatalogue>({
    types: null,
    templates: [],
    error: null,
  });
  useEffect(() => {
    if (!needed) return;
    let stopped = false;
    api.listAutomationEvents().then(
      ({ events, templates }) =>
        !stopped && setRead({ types: events, templates: templates ?? [], error: null }),
      (error: unknown) =>
        !stopped &&
        setRead((held) => ({
          ...held,
          error: error instanceof Error ? error.message : String(error),
        })),
    );
    return () => {
      stopped = true;
    };
  }, [api, needed]);
  return read;
}

interface Context {
  api: ScheduleApi;
  types: AutomationEventType[];
  projectId?: string;
  /** Names of values that were looked up, for the summary line. */
  labels: Readonly<Record<string, string>>;
  onLabels: (choices: readonly AutomationChoice[]) => void;
}

export function AutomationTriggerFields({
  form,
  api,
  catalogue,
  projectId,
  labels: savedLabels = {},
  onChange,
}: {
  form: TriggerForm;
  api: ScheduleApi;
  catalogue: AutomationCatalogue;
  projectId?: string;
  /** Names already known: the project's own, and those a saved automation holds. */
  labels?: Readonly<Record<string, string>>;
  onChange: (form: TriggerForm) => void;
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
  const labels = useMemo(() => ({ ...savedLabels, ...found }), [savedLabels, found]);
  const { types } = catalogue;
  if (!types) {
    return catalogue.error ? (
      <p role="alert" className="text-sm text-failure">
        Could not read the events: {catalogue.error}
      </p>
    ) : (
      <div role="status" aria-label="Loading events" className="space-y-2">
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    );
  }
  const context: Context = { api, types, projectId, labels, onLabels };
  const patch = (change: Partial<TriggerForm>) => onChange({ ...form, ...change });
  const count = waitCount(form, types);
  const timings = [
    ...new Set(form.events.flatMap(({ event }) => typeOf(types, event)?.timing ?? [])),
  ];
  return (
    <div className="space-y-4" data-testid="automation-trigger">
      <Conditions
        label="Event"
        conditions={form.events}
        context={context}
        onChange={(events) => patch({ events })}
      />
      {count > 1 || form.wait !== "any" ? (
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label>Wait for</Label>
            <Choice
              label="Wait for"
              value={form.wait}
              options={[
                ["any", "Any one of them"],
                ["all", "All of them"],
                ["count", "This many of them"],
              ]}
              onChange={(wait) => patch({ wait })}
            />
          </div>
          {form.wait === "count" ? (
            <NumberField
              id="automation-count"
              label="How many"
              value={form.count}
              max={AUTOMATION_LIMITS.maxWaitItems}
              onChange={(value) => patch({ count: value })}
            />
          ) : null}
        </div>
      ) : null}
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label>How often</Label>
          <Choice
            label="How often"
            value={form.repeat ? "repeat" : "once"}
            options={[
              ["once", "Once, then it is finished"],
              ["repeat", "Every time"],
            ]}
            onChange={(value) => patch({ repeat: value === "repeat" })}
          />
        </div>
        <NumberField
          id="automation-deadline"
          label="Act anyway after (minutes)"
          placeholder="Keep waiting"
          value={form.deadlineMinutes}
          max={AUTOMATION_LIMITS.maxDeadlineMinutes}
          onChange={(value) => patch({ deadlineMinutes: value })}
        />
      </div>
      {form.until.length > 0 ? (
        <Conditions
          label="Stop when"
          conditions={form.until}
          optional
          context={context}
          onChange={(until) => patch({ until })}
        />
      ) : (
        <Button
          size="sm"
          variant="outline"
          onClick={() => patch({ until: [emptyCondition()] })}
          disabled={form.events.every(({ event }) => !event)}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Stop when something else happens
        </Button>
      )}
      <Limits form={form} patch={patch} />
      <Summary form={form} types={types} labels={labels} />
      {timings.map((timing) => (
        <p key={timing} className="text-xs text-muted-foreground">
          {timing}
        </p>
      ))}
    </div>
  );
}

function Summary({
  form,
  types,
  labels,
}: Pick<Context, "types" | "labels"> & { form: TriggerForm }) {
  if (form.events.some(({ event }) => !event)) return null;
  let text: string;
  try {
    const trigger = normalizeAutomationTrigger(triggerInput(form), types);
    text = describeAutomationTrigger({ ...trigger, labels: { ...labels, ...trigger.labels } });
  } catch (error) {
    text = error instanceof Error ? error.message : String(error);
  }
  return (
    <p className="text-xs text-muted-foreground" data-testid="automation-summary">
      {text}
      {!form.repeat && namesThings(form, types)
        ? ". If that is already so, it acts as soon as you save."
        : ""}
    </p>
  );
}

export function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<readonly [T, string]>;
  onChange: (value: T) => void;
}) {
  return (
    <Select value={value} onValueChange={(next) => onChange(next as T)}>
      <SelectTrigger aria-label={label} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent className={Z_FULLSCREEN_DIALOG_POPOVER}>
        {options.map(([option, text]) => (
          <SelectItem key={option} value={option}>
            {text}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function NumberField({
  id,
  label,
  value,
  max,
  placeholder,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  max: number;
  placeholder?: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="number"
        min={1}
        max={max}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

function Limits({
  form,
  patch,
}: {
  form: TriggerForm;
  patch: (change: Partial<TriggerForm>) => void;
}) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="focus-hairline group flex items-center gap-1 rounded text-sm font-medium">
        <ChevronRight
          className="h-3.5 w-3.5 transition-transform group-data-[state=open]:rotate-90"
          aria-hidden="true"
        />
        Limits
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-3 pt-3">
        <p className="text-xs text-muted-foreground">
          At a limit the automation pauses and says why. Without progress means it keeps acting on
          the same thing and the problem does not go away.
        </p>
        <div className="grid grid-cols-2 gap-3">
          <NumberField
            id="automation-per-hour"
            label="Times an hour"
            value={form.perHour}
            max={AUTOMATION_LIMITS.maxFiresPerHour}
            onChange={(perHour) => patch({ perHour })}
          />
          <NumberField
            id="automation-without-progress"
            label="Times in a row without progress"
            value={form.withoutProgress}
            max={AUTOMATION_LIMITS.maxWithoutProgress}
            onChange={(withoutProgress) => patch({ withoutProgress })}
          />
          <NumberField
            id="automation-failed-reads"
            label="Failed checks in a row"
            placeholder="Keep trying"
            value={form.failedReads}
            max={AUTOMATION_LIMITS.maxFailedReads}
            onChange={(failedReads) => patch({ failedReads })}
          />
          {form.repeat ? (
            <NumberField
              id="automation-quiet"
              label="Tell me if nothing follows for (minutes)"
              placeholder="Never"
              value={form.quietMinutes}
              max={AUTOMATION_LIMITS.maxQuietMinutes}
              onChange={(quietMinutes) => patch({ quietMinutes })}
            />
          ) : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function Conditions({
  label,
  conditions,
  optional = false,
  context,
  onChange,
}: {
  label: string;
  conditions: ConditionForm[];
  /** The last one may be removed too. */
  optional?: boolean;
  context: Context;
  onChange: (conditions: ConditionForm[]) => void;
}) {
  const { types, projectId } = context;
  const areas = [...new Set(types.map((type) => type.areaLabel))];
  const replace = (index: number, next: ConditionForm) =>
    onChange(conditions.map((condition, at) => (at === index ? next : condition)));
  return (
    <div className="space-y-2">
      <Label>{label}</Label>
      {conditions.map((condition, index) => {
        const type = typeOf(types, condition.event);
        const name = conditions.length > 1 ? `${label} ${index + 1}` : label;
        return (
          <div
            // Rows have no id of their own; the fields inside hold no state that outlives a value.
            key={`${index}:${condition.event}`}
            className="space-y-2 rounded-md border border-zinc-800 p-3"
            data-testid="automation-condition"
          >
            <div className="flex items-center gap-2">
              <Select
                value={condition.event}
                onValueChange={(event) => {
                  const chosen = typeOf(types, event);
                  if (chosen) replace(index, conditionFor(chosen, projectId));
                }}
              >
                <SelectTrigger aria-label={name} className="min-w-0 flex-1">
                  <SelectValue placeholder="Choose what happens" />
                </SelectTrigger>
                <SelectContent className={Z_FULLSCREEN_DIALOG_POPOVER}>
                  {areas.map((area) => (
                    <SelectGroup key={area}>
                      <SelectLabel>{area}</SelectLabel>
                      {types
                        .filter((candidate) => candidate.areaLabel === area)
                        .map((candidate) => (
                          <SelectItem key={candidate.name} value={candidate.name}>
                            {candidate.label}
                          </SelectItem>
                        ))}
                    </SelectGroup>
                  ))}
                </SelectContent>
              </Select>
              {optional || conditions.length > 1 ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-8 w-8 p-0"
                  aria-label={`Remove ${name}`}
                  onClick={() => onChange(conditions.filter((_, at) => at !== index))}
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              ) : null}
            </div>
            {type ? (
              <>
                <p className="text-xs text-muted-foreground">{type.description}</p>
                {offeredFields(type, projectId).map((field) => (
                  <FieldFilter
                    key={field.name}
                    event={type.name}
                    field={field}
                    values={condition.where[field.name] ?? []}
                    context={context}
                    onChange={(values) =>
                      replace(index, {
                        ...condition,
                        where: { ...condition.where, [field.name]: values },
                      })
                    }
                  />
                ))}
              </>
            ) : null}
          </div>
        );
      })}
      {conditions.length < AUTOMATION_LIMITS.maxConditions && conditions.at(-1)?.event ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => onChange([...conditions, emptyCondition()])}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Add another event
        </Button>
      ) : null}
    </div>
  );
}

/** One field of an event: any value, or the ones chosen here. */
function FieldFilter(props: {
  event: string;
  field: AutomationEventField;
  values: string[];
  context: Context;
  onChange: (values: string[]) => void;
}) {
  return (
    <div className="grid grid-cols-[7rem_1fr] items-start gap-2">
      <Label className="pt-2 text-xs text-muted-foreground" title={props.field.description}>
        {props.field.label}
      </Label>
      <FieldValues {...props} label={props.field.label} size="sm" empty="Any" />
    </div>
  );
}

/** Chooses values of a field from what the catalogue declares or the backend finds now. */
export function FieldValues({
  event,
  field,
  label,
  values,
  single = false,
  empty,
  optional = false,
  size,
  context,
  onChange,
}: {
  event: string;
  field: AutomationEventField;
  label: string;
  values: string[];
  /** Choosing another replaces the one chosen. */
  single?: boolean;
  /** Shown while nothing is chosen. */
  empty: string;
  /** Leaving it empty means something, so it says so even with nothing to choose. */
  optional?: boolean;
  size?: "sm";
  context: Context;
  onChange: (values: string[]) => void;
}) {
  const { api, projectId, labels, onLabels } = context;
  const [looked, setLooked] = useState<{ choices?: AutomationChoice[]; failed?: true }>({});
  const lookup = field.lookup === true && !field.choices;
  useEffect(() => {
    if (!lookup) return;
    let stopped = false;
    api
      .listAutomationEventChoices({
        event,
        field: field.name,
        ...(projectId ? { projectId } : {}),
      })
      .then(
        ({ choices }) => {
          if (stopped) return;
          setLooked({ choices });
          onLabels(choices);
        },
        () => !stopped && setLooked({ failed: true }),
      );
    return () => {
      stopped = true;
    };
  }, [api, event, field.name, lookup, projectId, onLabels]);
  const choices = field.choices ?? looked.choices;
  const left = (choices ?? []).filter(({ value }) => !values.includes(value));
  const nameOf = (value: string) =>
    choices?.find((choice) => choice.value === value)?.label ?? labels[value] ?? value;
  const placeholder = looked.failed
    ? "Could not be listed"
    : !choices
      ? "Loading…"
      : left.length === 0
        ? values.length > 0
          ? "No others"
          : optional
            ? empty
            : "None right now"
        : values.length > 0
          ? single
            ? "Choose another"
            : "Add another"
          : empty;
  return (
    <div className="min-w-0 space-y-1.5">
      {values.length > 0 ? (
        <ul className="flex flex-wrap gap-1">
          {values.map((value) => (
            <li
              key={value}
              className="flex max-w-full items-center gap-1 rounded bg-zinc-800 py-0.5 pl-2 pr-0.5 text-xs"
            >
              <span className="truncate">{nameOf(value)}</span>
              <button
                type="button"
                className="focus-hairline rounded p-0.5 hover:bg-white/10"
                aria-label={`Remove ${nameOf(value)}`}
                onClick={() => onChange(values.filter((held) => held !== value))}
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {/* Keyed so it returns to its placeholder after each choice. */}
      <Select
        key={values.join("\n")}
        value=""
        disabled={left.length === 0}
        onValueChange={(value) => onChange(single ? [value] : [...values, value])}
      >
        <SelectTrigger size={size} aria-label={label} className="w-full">
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent className={Z_FULLSCREEN_DIALOG_POPOVER}>
          {left.map((choice) => (
            <SelectItem key={choice.value} value={choice.value} textValue={choice.label}>
              {choice.label}
              {choice.detail ? (
                <span className="text-muted-foreground"> · {choice.detail}</span>
              ) : null}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
