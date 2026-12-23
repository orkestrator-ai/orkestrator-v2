import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AutomationEventType } from "@orkestrator/protocol/automation-events";
import type { AutomationTemplate } from "@orkestrator/protocol/automation-templates";
import type { CoordinatorWorkspace } from "@orkestrator/protocol/coordinator";
import type { PublicActionResponse } from "@orkestrator/protocol/public-api";
import type { ScheduledJob, ScheduleOwner } from "@orkestrator/protocol/scheduled-jobs";
import {
  AutomationEventService,
  type EventReading,
  type EventSource,
  type ReadingEvent,
  type SourceReading,
} from "../automation-events/index.js";
import { StorageService } from "../storage/service.js";
import { ScheduledJobExecutor, type ScheduledJobRuntime } from "./executor.js";
import { ScheduledJobService, type ScheduledJobWarning } from "./service.js";

/**
 * Event automations over real storage, with a made-up event source the
 * product knows nothing about. That these tests pass is itself the check that
 * a new event type needs no change to the engine.
 */

export const OPERATOR: ScheduleOwner = { kind: "operator" };
export const AGENT: ScheduleOwner = {
  kind: "agent",
  projectId: "p1",
  environmentId: "env-1",
  tabId: "t1",
};

const field = { name: "kiln", label: "Kiln", description: "Which kiln", identifies: true } as const;
const project = {
  name: "project",
  label: "Project",
  description: "Which project",
  scope: "project",
} as const;
const base = {
  area: "kilns",
  areaLabel: "Kilns",
  about: "kiln",
  description: "Something about a kiln",
  check: "The kiln's last known state",
  targets: [{ role: "potter", label: "The potter", description: "Whoever lit it" }],
};
export const KILN_TYPES: AutomationEventType[] = [
  {
    ...base,
    name: "kiln.done",
    label: "Kiln finished",
    signal: "neutral",
    fields: [field, project],
  },
  {
    ...base,
    name: "kiln.cracked",
    label: "Pot cracked",
    signal: "problem",
    fields: [
      field,
      project,
      {
        name: "size",
        label: "Size",
        description: "How bad",
        choices: [
          { value: "small", label: "Small" },
          { value: "large", label: "Large" },
        ],
      },
    ],
  },
  { ...base, name: "kiln.mended", label: "Pot mended", signal: "progress", fields: [field] },
];

/** A template no build of the product has. */
export const KILN_TEMPLATES: AutomationTemplate[] = [
  {
    id: "mind-kilns",
    label: "Mind these kilns",
    description: "Tells the potter about a crack",
    name: "Mind kilns",
    inputs: [
      {
        kind: "field",
        name: "kilns",
        label: "Kilns",
        description: "Which kilns",
        event: "kiln.cracked",
        field: "kiln",
        many: true,
      },
      {
        kind: "field",
        name: "project",
        label: "Project",
        description: "Which project",
        event: "kiln.cracked",
        field: "project",
      },
      {
        kind: "minutes",
        name: "minutes",
        label: "Minutes",
        description: "At most",
        optional: true,
      },
    ],
    on: {
      events: [
        {
          event: "kiln.cracked",
          where: { kiln: { $input: "kilns" }, project: { $input: "project" } },
        },
      ],
      repeat: true,
      deadlineMinutes: { $input: "minutes" },
      limits: { withoutProgress: 4 },
    },
    action: { kind: "tell", to: { kind: "event", role: "potter" }, message: "Have a look." },
  },
];

/** A source whose state the test sets by hand. */
export class KilnSource implements EventSource {
  constructor(
    readonly id = "kilns",
    readonly types: readonly AutomationEventType[] = KILN_TYPES,
  ) {}

  readonly kilns = new Map<string, EventReading>();
  unreadable: string | undefined;
  detail: string | null = null;
  potter: { environmentId: string; tabId: string } | null = { environmentId: "env-9", tabId: "t9" };
  reads = 0;
  fail: Error | null = null;
  hang: Promise<void> | null = null;
  choices: EventSource["choices"];

  async read(): Promise<SourceReading> {
    this.reads += 1;
    if (this.hang) await this.hang;
    if (this.fail) throw this.fail;
    return {
      readings: [...this.kilns.values()],
      ...(this.unreadable ? { unreadable: this.unreadable } : {}),
    };
  }

  /** Puts `kiln` in a state in which `type` is true, or in which nothing is. */
  set(
    kiln: string,
    type: string | null,
    key = "1",
    more: Partial<EventReading> &
      Pick<ReadingEvent, "causes" | "occurredAt" | "kept"> & {
        eventFacts?: Record<string, string>;
      } = {},
  ): void {
    const { eventFacts, causes, occurredAt, kept, ...reading } = more;
    const projectId = reading.projectId ?? "p1";
    this.kilns.set(kiln, {
      subject: kiln,
      projectId,
      facts: { kiln, project: projectId },
      state: `${type}:${key}`,
      events: type
        ? [
            {
              type,
              key,
              summary: `${type} in ${kiln}`,
              ...(eventFacts ? { facts: eventFacts } : {}),
              ...(causes ? { causes } : {}),
              ...(occurredAt ? { occurredAt } : {}),
              ...(kept ? { kept } : {}),
            },
          ]
        : [],
      ...reading,
    });
  }

  /** Kilns only one project may know of; the others are everybody's. */
  readonly owned = new Map<string, string>();

  private hidden(value: string, filter?: { projectId?: string }): boolean {
    const project = this.owned.get(value);
    return project !== undefined && !!filter?.projectId && filter.projectId !== project;
  }

  async exists(_field: string, value: string, filter?: { projectId?: string }): Promise<boolean> {
    return !value.startsWith("gone") && !this.hidden(value, filter);
  }

  async label(
    _field: string,
    value: string,
    filter?: { projectId?: string },
  ): Promise<string | null> {
    return value.startsWith("k") && !this.hidden(value, filter) ? `Kiln ${value.slice(1)}` : null;
  }

  async resolveTarget() {
    return this.potter;
  }

  async details() {
    return this.detail === null ? null : { title: "Potter's notes", text: this.detail };
  }
}

export interface SentMail {
  requestId: string;
  toEnvironmentId: string;
  toTabId: string;
  subject?: string;
  body: string;
  source: string;
}

export interface Bench {
  storage: StorageService;
  service: ScheduledJobService;
  events: AutomationEventService;
  source: KilnSource;
  executor: ScheduledJobExecutor;
  runtime: ScheduledJobRuntime;
  mail: SentMail[];
  calls: Array<{ action: string; input: Record<string, unknown>; requestId: string }>;
  tools: Array<{ tool: string; args: Record<string, unknown> }>;
  openTabs: Set<string>;
  warnings: ScheduledJobWarning[];
  flags: { enabled: boolean; writer: boolean; agentTools: string[] };
  /** One sweep over the sources and everything that follows from it. */
  step(): Promise<void>;
  job(id: string): ScheduledJob;
}

export const T0 = Date.parse("2026-12-23T10:00:00Z");

/** Backends over temporary data directories; `cleanup` belongs in `afterEach`. */
export function useBenches() {
  const roots: string[] = [];
  const benches: Bench[] = [];

  async function open(
    options: {
      dir?: string;
      clock?: { now: number };
      source?: KilnSource;
      /** Real sources over a made-up machine, instead of `source`. */
      sources?: EventSource[];
      templates?: readonly AutomationTemplate[];
    } = {},
  ): Promise<Bench & { dir: string; clock: { now: number } }> {
    let { dir } = options;
    if (!dir) {
      dir = await mkdtemp(path.join(os.tmpdir(), "ork-automations-"));
      roots.push(dir);
    }
    const clock = options.clock ?? { now: T0 };
    const source = options.source ?? new KilnSource();
    const storage = new StorageService(dir);
    await storage.init();
    const flags = { enabled: true, writer: true, agentTools: ["send_message", "create_ticket"] };
    const mail: SentMail[] = [];
    const calls: Bench["calls"] = [];
    const tools: Bench["tools"] = [];
    const openTabs = new Set(["env-9/t9", "env-1/t1"]);
    const warnings: ScheduledJobWarning[] = [];
    const events = new AutomationEventService({
      ledger: storage.automationEventLedger(),
      sources: options.sources ?? [source],
      isWriter: () => flags.writer,
      enabled: () => flags.enabled,
      now: () => clock.now,
      readTimeoutMs: 50,
    });
    const listTools = async () => flags.agentTools.map((name) => ({ name, readOnly: false }));
    const runtime = {
      invoke: async (command: string, args: Record<string, unknown> = {}) => {
        if (command === "get_project_base_branch_tip") {
          return { branch: "main", commit: "a".repeat(40) };
        }
        const request = args as {
          action: string;
          input: Record<string, unknown>;
          request: { requestId: string };
        };
        calls.push({
          action: request.action,
          input: request.input,
          requestId: request.request.requestId,
        });
        return {
          ok: true,
          result: {
            environmentId: request.action === "environment.launch" ? "env-new" : undefined,
          },
          receipt: { operationId: `op-${calls.length}`, state: "accepted" },
        } as unknown as PublicActionResponse;
      },
      storage: {
        sendAgentMail: async (sender: { source: string }, input: Omit<SentMail, "source">) => {
          mail.push({ ...input, source: sender.source });
          return {
            id: `msg-${mail.length}`,
            toEnvironmentId: input.toEnvironmentId,
            toTabId: input.toTabId,
          };
        },
        coordinators: {
          getCoordinatorWorkspace: async (): Promise<CoordinatorWorkspace | null> => null,
        },
      },
      agentTools: {
        listTools,
        callTool: async (_scope: unknown, tool: string, args: Record<string, unknown>) => {
          tools.push({ tool, args });
          return {
            isError: false,
            text: "{}",
            structuredContent: { messageId: `tool-${tools.length}` },
          };
        },
      },
      events: {
        resolveTarget: (event, role) => events.resolveTarget(event, role),
        details: (event, max) => events.details(event, max),
        tabOpen: async (environmentId, tabId) => openTabs.has(`${environmentId}/${tabId}`),
        environmentCreatedAt: async (id) =>
          id === "env-new" ? new Date(clock.now).toISOString() : "2026-01-01T00:00:00.000Z",
        recordCauses: (causes, chain) => events.recordCauses(causes, chain),
      },
    } as ScheduledJobRuntime;
    const executor = new ScheduledJobExecutor(runtime);
    const service = new ScheduledJobService({
      store: storage.scheduledJobStore(),
      executor,
      events,
      templates: options.templates ?? KILN_TEMPLATES,
      now: () => clock.now,
      isWriter: () => flags.writer,
      enabled: () => flags.enabled,
      defaultTimeZone: () => "UTC",
      log: (warning) => warnings.push(warning),
    });
    const bench: Bench = {
      storage,
      service,
      events,
      source,
      executor,
      runtime,
      mail,
      calls,
      tools,
      openTabs,
      warnings,
      flags,
      async step() {
        await events.sweep();
        // Each tick starts at most one firing per automation.
        for (let round = 0; round < 12; round += 1) {
          await service.idle();
          await service.tick();
        }
        await service.idle();
      },
      job: (id) => service.get(OPERATOR, id),
    };
    benches.push(bench);
    return Object.assign(bench, { dir, clock });
  }

  return {
    open,
    async cleanup() {
      for (const bench of benches.splice(0)) {
        await bench.service.stop();
        bench.storage.close();
      }
      for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
    },
  };
}
