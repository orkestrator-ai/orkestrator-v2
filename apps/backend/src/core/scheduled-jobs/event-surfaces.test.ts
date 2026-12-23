import { afterEach, describe, expect, test } from "bun:test";
import type { AutomationTriggerInput } from "@orkestrator/protocol/automation-events";
import type { ScheduledJob } from "@orkestrator/protocol/scheduled-jobs";
import type { CommandContext } from "../commands/context.js";
import { registrarFrom } from "../commands/registry-contracts.js";
import {
  registerScheduledJobCommands,
  SCHEDULING_DISABLED_MESSAGE,
} from "../commands/registry-scheduled-jobs.js";
import { AGENT, OPERATOR, useBenches, type Bench } from "./events-test-support.js";
import { registerScheduleTools, type ScheduleToolSurface } from "./tools.js";

/**
 * The app's commands and the agents' tools over an event the product does not
 * declare: whatever a source adds to the catalogue can be found, filtered on
 * and acted on through each of them.
 */

const benches = useBenches();
afterEach(() => benches.cleanup());

type Result = { structuredContent: Record<string, unknown> };

function toolsOver(bench: Bench, surface: ScheduleToolSurface) {
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<Result>>();
  const owner = surface === "agent" ? AGENT : OPERATOR;
  registerScheduleTools(
    {
      registerTool: (name: string, _config: unknown, run: never) => handlers.set(name, run),
    } as never,
    surface,
    () => ({
      create: async (input, requestId) => {
        const { job, replayed } = await bench.service.create(owner, input, requestId);
        return { schedule: job, replayed };
      },
      list: async () => bench.service.list(owner),
      catalogue: async () => bench.service.catalogue(),
      cancel: async (id) => bench.service.delete(owner, id),
      get: async (id) => bench.service.get(owner, id),
      pause: async (id) => bench.service.pause(owner, id),
      resume: async (id) => bench.service.resume(owner, id),
      update: async (id, input) => bench.service.update(owner, id, input),
    }),
  );
  return async (name: string, args: Record<string, unknown> = {}) =>
    (await handlers.get(name)!(args)).structuredContent;
}

describe("the agents' tools", () => {
  test("list_schedules names the events, and create_schedule waits for one", async () => {
    const bench = await benches.open();
    const call = toolsOver(bench, "agent");
    const listed = (await call("list_schedules", { events: true })) as {
      events: Array<Record<string, unknown>>;
    };
    expect(listed.events[1]).toMatchObject({
      event: "kiln.cracked",
      fields: { kiln: "Which kiln", size: ["small", "large"] },
      roles: { potter: "Whoever lit it" },
    });

    const created = await call("create_schedule", {
      requestId: "r1",
      on: { events: [{ event: "kiln.cracked", where: { size: "large" } }], repeat: true },
      action: { type: "tell", role: "potter", body: "Have a look." },
    });
    expect(created).toMatchObject({ state: "active", when: "whenever Pot cracked (Large)" });
    expect(created).not.toHaveProperty("nextFireAt");
    expect(created).not.toHaveProperty("timeZoneUsed");
    await bench.step();
    bench.source.set("k1", "kiln.cracked", "a", { eventFacts: { size: "large" } });
    await bench.step();
    // As the agent itself, through its own send_message.
    expect(bench.tools).toHaveLength(1);
    expect(bench.tools[0]).toMatchObject({
      tool: "send_message",
      args: { toEnvironmentId: "env-9", toTabId: "t9" },
    });

    bench.source.unreadable = "The shed is locked";
    await bench.step();
    const after = (await call("list_schedules")) as { schedules: Array<Record<string, unknown>> };
    expect(after.schedules[0]).toMatchObject({
      cannotBeChecked: "Kilns: The shed is locked",
      lastOutcome: { state: "succeeded" },
    });
  });

  test("tell names a role, one tab or its owner, and a mistake says what is allowed", async () => {
    const bench = await benches.open();
    const call = toolsOver(bench, "agent");
    const on = { events: [{ event: "kiln.done" }] };
    const make = (requestId: string, action: Record<string, unknown>, event: unknown = on) =>
      call("create_schedule", {
        requestId,
        on: event,
        action: { type: "tell", body: "x", ...action },
      });
    const target = async (id: unknown) => bench.job(String(id)).action;
    expect(await target((await make("a", {})).scheduleId)).toMatchObject({ to: { kind: "owner" } });
    expect(
      await target((await make("b", { toEnvironmentId: "env-9", toTabId: "t9" })).scheduleId),
    ).toMatchObject({ to: { kind: "tab", environmentId: "env-9", tabId: "t9" } });
    await expect(make("c", { toEnvironmentId: "env-9" })).rejects.toThrow("action.toTabId");
    await expect(make("d", { role: "glazer" })).rejects.toThrow("potter");
    await expect(make("e", {}, { events: [{ event: "kiln.lost" }] })).rejects.toThrow(
      "Events: kiln.done, kiln.cracked, kiln.mended",
    );
  });

  test("a coordinator's update_schedule changes the event, but never turns one into a time", async () => {
    const bench = await benches.open();
    const call = toolsOver(bench, "coordinator");
    const { scheduleId } = await call("create_schedule", {
      requestId: "r1",
      on: { events: [{ event: "kiln.done" }] },
      action: { type: "tell", body: "Look" },
    });
    const moved = await call("update_schedule", {
      scheduleId,
      on: { events: [{ event: "kiln.done", where: { kiln: "k1" } }], repeat: true },
    });
    expect(moved.when).toBe("whenever Kiln finished (Kiln 1)");
    await expect(call("update_schedule", { scheduleId, everyMinutes: 30 })).rejects.toThrow(
      "create a new one instead",
    );
  });
});

const values = { kilns: ["k1", "k2"], project: "p1", minutes: 60 };

describe("a template", () => {
  test("is listed for agents and used without an action, in their own project", async () => {
    const bench = await benches.open();
    const call = toolsOver(bench, "agent");
    const listed = (await call("list_schedules", { events: true })) as {
      templates: Array<Record<string, unknown>>;
    };
    expect(listed.templates).toEqual([
      {
        template: "mind-kilns",
        does: "Tells the potter about a crack",
        values: {
          kilns: "Which kilns (kiln of kiln.cracked, one or more)",
          project: "Which project (project of kiln.cracked)",
          minutes: "At most. Optional",
        },
      },
    ]);
    const { scheduleId } = await call("create_schedule", {
      requestId: "r1",
      on: { template: "mind-kilns", values: { kilns: ["k1", "k2"] } },
    });
    expect(bench.job(String(scheduleId))).toMatchObject({
      name: "Mind kilns: Kiln 1",
      template: "mind-kilns",
      owner: AGENT,
      trigger: {
        on: [{ event: "kiln.cracked", where: { kiln: ["k1", "k2"], project: ["p1"] } }],
        limits: { withoutProgress: 4 },
      },
      action: { kind: "tell", to: { kind: "event", role: "potter" } },
    });
    await expect(
      call("create_schedule", { requestId: "r2", on: { events: [{ event: "kiln.done" }] } }),
    ).rejects.toThrow("action is required");
    await expect(
      call("create_schedule", { requestId: "r3", on: { template: "mind-cats" } }),
    ).rejects.toThrow("Templates: mind-kilns");
  });

  test("answers a repeated request with the first automation, and a changed one with a conflict", async () => {
    const bench = await benches.open();
    const make = (minutes: number) =>
      bench.service.create(
        OPERATOR,
        { on: { template: "mind-kilns", values: { ...values, minutes } } },
        "key",
      );
    const first = await make(60);
    expect(await make(60)).toMatchObject({ replayed: true, job: { id: first.job.id } });
    await expect(make(61)).rejects.toThrow("already used");
  });

  test("may be given another action, but no trigger of its own, and never changes one", async () => {
    const bench = await benches.open();
    const action = { kind: "tell", to: { kind: "owner" }, message: "Mine" } as const;
    const { job } = await bench.service.create(OPERATOR, {
      name: "My kilns",
      on: { template: "mind-kilns", values },
      action,
    });
    expect(job).toMatchObject({ name: "My kilns", action });
    await expect(
      bench.service.create(OPERATOR, {
        on: { template: "mind-kilns", values, repeat: false } as never,
      }),
    ).rejects.toThrow("A template takes only values");
    await expect(
      bench.service.update(OPERATOR, job.id, { on: { template: "mind-kilns", values } as never }),
    ).rejects.toThrow("A template is for a new automation");
  });

  test("grants nothing: an owner who may not do its action is refused", async () => {
    const bench = await benches.open({
      templates: [
        {
          id: "burn",
          label: "Burn",
          description: "",
          name: "Burn",
          inputs: [],
          on: { events: [{ event: "kiln.done" }] },
          action: { kind: "action", action: "environment.delete", input: { environmentId: "e" } },
        },
      ],
    });
    for (const owner of [OPERATOR, AGENT]) {
      await expect(bench.service.create(owner, { on: { template: "burn" } })).rejects.toThrow();
    }
    expect(bench.service.list(OPERATOR)).toEqual([]);
  });
});

describe("the app's commands", () => {
  test("list the events and their values, create on one and dismiss what it reported", async () => {
    const bench = await benches.open();
    bench.source.choices = async (field, filter) => [
      { value: "k1", label: `${field} in ${filter.projectId ?? "every project"}` },
    ];
    await setSwitch(bench, true);
    const run = commandsOver(bench);
    const { events, templates } = (await run("list_automation_events")) as {
      events: Array<{ name: string }>;
      templates: Array<{ id: string }>;
    };
    expect(templates.map(({ id }) => id)).toEqual(["mind-kilns"]);
    expect(events.map(({ name }) => name)).toEqual(["kiln.done", "kiln.cracked", "kiln.mended"]);
    expect(
      await run("list_automation_event_choices", { event: "kiln.cracked", field: "size" }),
    ).toMatchObject({ choices: [{ value: "small" }, { value: "large" }] });

    const on: AutomationTriggerInput = { events: [{ event: "kiln.done" }], repeat: true };
    const { schedule } = (await run("create_scheduled_job", {
      on,
      action: { kind: "tell", to: { kind: "event", role: "potter" }, message: "Unload it." },
    })) as { schedule: ScheduledJob };
    await bench.step();
    bench.source.potter = null;
    bench.source.set("k1", "kiln.done", "a");
    await bench.step();
    const notice = bench.job(schedule.id).watch!.notices[0]!;
    expect(notice).toMatchObject({ channel: "alerts", kind: "result" });
    const left = (await run("dismiss_automation_notice", {
      scheduleId: schedule.id,
      noticeId: notice.id,
    })) as ScheduledJob;
    expect(left.watch!.notices).toEqual([]);
  });

  test("are refused while automations are turned off", async () => {
    const bench = await benches.open();
    await setSwitch(bench, false);
    const run = commandsOver(bench);
    for (const [name, args] of [
      ["list_automation_events", {}],
      ["list_automation_event_choices", { event: "kiln.cracked", field: "size" }],
      ["dismiss_automation_notice", { scheduleId: "s", noticeId: "n" }],
      [
        "create_scheduled_job",
        {
          on: { events: [{ event: "kiln.done" }] },
          action: { kind: "tell", to: { kind: "owner" }, message: "x" },
        },
      ],
      ["create_scheduled_job", { on: { template: "mind-kilns", values } }],
    ] as const) {
      await expect(run(name, args)).rejects.toThrow(SCHEDULING_DISABLED_MESSAGE);
    }
    expect(bench.service.list(OPERATOR)).toEqual([]);
  });
});

async function setSwitch(bench: Bench, on: boolean) {
  await bench.storage.updateGlobalConfig({
    ...(await bench.storage.loadConfig()).global,
    experimentalScheduling: on,
  });
}

function commandsOver(bench: Bench) {
  const commands = new Map<
    string,
    (args: Record<string, unknown>, context: CommandContext) => Promise<unknown>
  >();
  registerScheduledJobCommands(
    registrarFrom((name, handler) => void commands.set(name, handler as never)),
  );
  const context = { storage: bench.storage, scheduledJobs: bench.service } as CommandContext;
  return async (name: string, args: Record<string, unknown> = {}) =>
    commands.get(name)!(args, context);
}
