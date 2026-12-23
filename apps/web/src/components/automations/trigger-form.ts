import {
  AUTOMATION_LIMITS,
  automationWaitItems,
  type AutomationCondition,
  type AutomationEventField,
  type AutomationEventTarget,
  type AutomationEventTrigger,
  type AutomationEventType,
  type AutomationTriggerInput,
} from "@orkestrator/protocol/automation-events";

/**
 * The form state of "when something happens". Every event, field, value and
 * person to tell comes from the backend's catalogue, so an event added there
 * can be chosen here without a change to this directory.
 */
export interface ConditionForm {
  /** Empty until one is chosen. */
  event: string;
  where: Record<string, string[]>;
}

export interface TriggerForm {
  events: ConditionForm[];
  wait: "any" | "all" | "count";
  count: string;
  repeat: boolean;
  deadlineMinutes: string;
  until: ConditionForm[];
  perHour: string;
  withoutProgress: string;
  failedReads: string;
  quietMinutes: string;
}

export const emptyCondition = (): ConditionForm => ({ event: "", where: {} });

export function initialTriggerForm(trigger?: AutomationEventTrigger): TriggerForm {
  const copy = ({ event, where = {} }: AutomationCondition): ConditionForm => ({
    event,
    where: { ...where },
  });
  const text = (value: number | undefined) => (value === undefined ? "" : String(value));
  const wait = trigger?.wait ?? "any";
  return {
    events: trigger ? trigger.on.map(copy) : [emptyCondition()],
    wait: typeof wait === "number" ? "count" : wait,
    count: typeof wait === "number" ? String(wait) : "2",
    repeat: trigger?.repeat ?? false,
    deadlineMinutes: text(trigger?.deadlineMinutes),
    until: trigger?.until?.map(copy) ?? [],
    perHour: text(trigger?.limits.perHour ?? AUTOMATION_LIMITS.defaultFiresPerHour),
    withoutProgress: text(
      trigger?.limits.withoutProgress ?? AUTOMATION_LIMITS.defaultWithoutProgress,
    ),
    failedReads: text(trigger?.limits.failedReads),
    quietMinutes: text(trigger?.limits.quietMinutes),
  };
}

function conditionInput({ event, where }: ConditionForm): AutomationCondition {
  const filters = Object.fromEntries(Object.entries(where).filter(([, values]) => values.length));
  return { event, ...(Object.keys(filters).length > 0 ? { where: filters } : {}) };
}

/** What the form asks for, in the shape the backend checks. */
export function triggerInput(form: TriggerForm): AutomationTriggerInput {
  const number = (text: string) => (text.trim() ? Number(text) : undefined);
  const limits = Object.fromEntries(
    Object.entries({
      perHour: number(form.perHour),
      withoutProgress: number(form.withoutProgress),
      failedReads: number(form.failedReads),
      quietMinutes: form.repeat ? number(form.quietMinutes) : undefined,
    }).filter(([, value]) => value !== undefined),
  );
  const deadlineMinutes = number(form.deadlineMinutes);
  return {
    events: form.events.map(conditionInput),
    wait: form.wait === "count" ? Number(form.count) : form.wait,
    repeat: form.repeat,
    ...(deadlineMinutes !== undefined ? { deadlineMinutes } : {}),
    ...(form.until.length > 0 ? { until: form.until.map(conditionInput) } : {}),
    limits,
  };
}

export const typeOf = (types: readonly AutomationEventType[], event: string) =>
  types.find((type) => type.name === event);

/** Who every chosen event can name when it fires. */
export function sharedTargets(
  form: TriggerForm,
  types: readonly AutomationEventType[],
): AutomationEventTarget[] {
  const chosen = form.events.flatMap(({ event }) => typeOf(types, event) ?? []);
  const [first, ...others] = chosen;
  return (first?.targets ?? []).filter(({ role }) =>
    others.every((type) => type.targets.some((target) => target.role === role)),
  );
}

/** How many things the form waits for: listed values that name one, or whole conditions. */
export function waitCount(form: TriggerForm, types: readonly AutomationEventType[]): number {
  return automationWaitItems({ on: form.events.map(conditionInput) }, types).length;
}

/** Whether it names particular things, so a one-time automation is checked at once. */
export function namesThings(form: TriggerForm, types: readonly AutomationEventType[]): boolean {
  return automationWaitItems({ on: form.events.map(conditionInput) }, types).some(
    (item) => item.value !== undefined,
  );
}

/** A condition for `event`, inside `projectId` when the dialog belongs to one. */
export function conditionFor(type: AutomationEventType, projectId?: string): ConditionForm {
  const scope = projectId ? type.fields.find((field) => field.scope === "project") : undefined;
  return { event: type.name, where: scope ? { [scope.name]: [projectId!] } : {} };
}

/** The fields to offer: a project's own page has already chosen the project. */
export function offeredFields(type: AutomationEventType, projectId?: string) {
  return type.fields.filter((field: AutomationEventField) => !projectId || !field.scope);
}
