import { mock } from "bun:test";
import {
  newAutomationWatchState,
  normalizeAutomationTrigger,
  type AutomationEventType,
  type AutomationTriggerInput,
  type AutomationWatchState,
} from "@orkestrator/protocol/automation-events";
import type { AutomationTemplate } from "@orkestrator/protocol/automation-templates";
import {
  summarizeScheduledJob,
  type ScheduleFire,
  type ScheduledJob,
} from "@orkestrator/protocol/scheduled-jobs";
import type { ScheduleApi } from "@/components/settings/schedule-api";

/**
 * An event no source declares, so a test that passes with it proves the
 * screens need nothing but the catalogue (test-only).
 */
export const KILN_EVENTS: AutomationEventType[] = [
  {
    name: "kiln.fired",
    area: "kiln",
    areaLabel: "Kilns",
    label: "Kiln finished",
    description: "A kiln reached its temperature and cooled down",
    about: "kiln",
    fields: [
      {
        name: "kiln",
        label: "Kiln",
        description: "One kiln",
        lookup: true,
        identifies: true,
      },
      {
        name: "glaze",
        label: "Glaze",
        description: "What was in it",
        choices: [
          { value: "ash", label: "Ash glaze" },
          { value: "salt", label: "Salt glaze" },
        ],
      },
      {
        name: "studio",
        label: "Studio",
        description: "The project it belongs to",
        lookup: true,
        scope: "project",
      },
    ],
    targets: [{ role: "potter", label: "The potter", description: "Whoever loaded the kiln" }],
    signal: "neutral",
    check: "The kiln is cold",
    timing: "Kilns are looked at once a minute.",
  },
  {
    name: "kiln.cracked",
    area: "kiln",
    areaLabel: "Kilns",
    label: "Kiln cracked",
    description: "A kiln cannot be used any more",
    about: "kiln",
    fields: [],
    targets: [],
    signal: "problem",
    check: "The kiln is marked as cracked",
  },
];

/** A template the product does not have, to show the form is built from data. */
export const KILN_TEMPLATES: AutomationTemplate[] = [
  {
    id: "unload-kilns",
    label: "Unload these kilns",
    description: "Tells the potter each time.",
    name: "Unload kilns",
    inputs: [
      {
        kind: "field",
        name: "which",
        label: "Which kilns",
        description: "The kilns to unload",
        event: "kiln.fired",
        field: "kiln",
        many: true,
      },
      {
        kind: "field",
        name: "studio",
        label: "Studio",
        description: "Where they are",
        event: "kiln.fired",
        field: "studio",
      },
      {
        kind: "minutes",
        name: "minutes",
        label: "Wait at most (minutes)",
        description: "Minutes",
        optional: true,
        empty: "Forever",
      },
      {
        kind: "choice",
        name: "agent",
        label: "Agent",
        description: "Who",
        choices: [
          { value: "a", label: "Agent A" },
          { value: "b", label: "Agent B" },
        ],
        initial: "a",
      },
      { kind: "text", name: "prompt", label: "Prompt", description: "What to do" },
    ],
    on: {
      events: [
        { event: "kiln.fired", where: { kiln: { $input: "which" }, studio: { $input: "studio" } } },
      ],
      repeat: true,
      deadlineMinutes: { $input: "minutes" },
      limits: { withoutProgress: 4, quietMinutes: 15 },
    },
    action: {
      kind: "launch",
      projectId: { $input: "studio" },
      agent: { $input: "agent" },
      prompt: { $input: "prompt" },
    },
  },
];

export function kilnJob(
  input: AutomationTriggerInput,
  overrides: Omit<Partial<ScheduledJob>, "watch"> & { watch?: Partial<AutomationWatchState> } = {},
): ScheduledJob {
  const { watch, ...rest } = overrides;
  return {
    version: 2,
    id: "sch_kiln",
    name: "Kiln watch",
    owner: { kind: "operator" },
    ownerKey: "operator",
    ownerLabel: "You",
    trigger: normalizeAutomationTrigger(input, KILN_EVENTS),
    timeZone: "Europe/London",
    action: { kind: "tell", to: { kind: "owner" }, message: "Unload it" },
    catchUpMinutes: 15,
    state: "active",
    nextFireAt: null,
    fires: [],
    fireCount: 0,
    revision: 1,
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-20T10:00:00.000Z",
    watch: { ...newAutomationWatchState(), armedAt: "2026-12-20T10:00:00.000Z", ...watch },
    ...rest,
  } as ScheduledJob;
}

export function kilnFire(overrides: Partial<ScheduleFire> = {}): ScheduleFire {
  return {
    fireId: "sch_kiln@event-1",
    kind: "event",
    scheduledFor: "2026-12-20T11:00:00.000Z",
    state: "succeeded",
    attempts: 1,
    ...overrides,
  } as ScheduleFire;
}

/** A schedule API over `jobs`, for the list and dialog without a backend. */
export function kilnApi(jobs: ScheduledJob[]) {
  const find = async (id: string) => jobs.find((job) => job.id === id)!;
  const calls = {
    listScheduledJobs: mock(async () => ({ schedules: jobs.map(summarizeScheduledJob) })),
    getScheduledJob: mock(find),
    createScheduledJob: mock(async (_input: unknown) => ({ schedule: jobs[0]!, replayed: false })),
    updateScheduledJob: mock(async (id: string, _input: unknown) => find(id)),
    pauseScheduledJob: mock(find),
    resumeScheduledJob: mock(find),
    runScheduledJob: mock(async (id: string) => ({ job: await find(id), fire: kilnFire() })),
    deleteScheduledJob: mock(async (scheduleId: string) => ({ scheduleId, deleted: true })),
    listAgentMailboxes: mock(async () => ({ mailboxes: [], total: 0, offset: 0, limit: 200 })),
    listAutomationEvents: mock(async () => ({ events: KILN_EVENTS, templates: KILN_TEMPLATES })),
    listAutomationEventChoices: mock(async (_input: unknown) => ({
      choices: [
        { value: "k1", label: "North kiln", detail: "Shed" },
        { value: "k2", label: "South kiln" },
      ],
    })),
    dismissAutomationNotice: mock(async (id: string, noticeId: string) => {
      const job = structuredClone(await find(id));
      job.watch!.notices = job.watch!.notices.filter((notice) => notice.id !== noticeId);
      return job;
    }),
  };
  return { api: calls as unknown as ScheduleApi, calls };
}
