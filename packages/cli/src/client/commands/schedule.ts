import { publicGraphTemplateRefText } from "@orkestrator/protocol/public-api-inputs-graph";
import {
  describeAutomationTrigger,
  type AutomationChoice,
  type AutomationEventType,
} from "@orkestrator/protocol/automation-events";
import type { AutomationTemplate } from "@orkestrator/protocol/automation-templates";
import type {
  ScheduleAction,
  ScheduledJob,
  ScheduledJobSummary,
  SchedulerStatus,
} from "@orkestrator/protocol/scheduled-jobs";
import {
  describeScheduleTrigger,
  schedulerPausedMessage,
} from "@orkestrator/protocol/scheduled-jobs";
import { CliError } from "../errors.js";
import { keyValues, table } from "../format.js";
import { readTextSource } from "../inputs.js";
import type { CommandContext, CommandSpec, OptionSpec } from "../spec.js";
import { oneOf, PROMPT_OPTIONS, REQUEST_ID_OPTION, stringOption, submit } from "./common.js";
import { GRAPH_LAUNCH_OPTIONS, graphLaunchInput, graphScheduleLaunchRequest } from "./graphs.js";

/**
 * `orkestrator schedule …`: automations owned by the operator, run at a time
 * or when an event happens. The backend owns when; these commands only create,
 * inspect and manage them. Which events exist is asked of the backend
 * (`schedule events`), never listed here.
 */

const SCHEDULE_ID = { name: "schedule", required: true, description: "Schedule ID (sch_...)." };

const EVENT_OPTIONS: OptionSpec[] = [
  {
    name: "on",
    kind: "list",
    valueName: "EVENT",
    description:
      'Fire when this event happens, instead of at a time: "EVENT field=value field=value". Repeat a field for several values, and --on for several events. `schedule events` lists them.',
  },
  {
    name: "wait",
    kind: "string",
    valueName: "WAIT",
    description: "With --on: any (default), all, or how many of what is listed.",
  },
  { name: "repeat", kind: "boolean", description: "With --on: fire every time, not once." },
  {
    name: "until",
    kind: "list",
    valueName: "EVENT",
    description: "With --on: end when this event happens (same form as --on).",
  },
  {
    name: "deadline",
    kind: "duration",
    valueName: "DURATION",
    description: "With --on: fire after this long anyway, saying what had not happened.",
  },
  {
    name: "per-hour",
    kind: "integer",
    valueName: "N",
    description: "With --on: pause after N firings in an hour (default 20).",
  },
  {
    name: "without-progress",
    kind: "integer",
    valueName: "N",
    description: "With --on: pause after N firings in a row without progress (default 10).",
  },
  {
    name: "failed-reads",
    kind: "integer",
    valueName: "N",
    description: "With --on: pause after N failed checks in a row (default: never).",
  },
  {
    name: "quiet",
    kind: "duration",
    valueName: "DURATION",
    description: "With --on and --repeat: say so when nothing follows a firing for this long.",
  },
];

/** Creation only: a template brings the event, the limits and the action. */
const TEMPLATE_OPTIONS: OptionSpec[] = [
  {
    name: "template",
    kind: "string",
    valueName: "ID",
    description:
      "Use a ready-made automation instead of --on and an action. `schedule events` lists them with their values.",
  },
  {
    name: "set",
    kind: "list",
    valueName: "NAME=VALUE",
    description: "With --template: one of its values. Repeat a name for several.",
  },
];

/** Every event or template flag fills the one `on` input property. */
const onFields = (options: readonly OptionSpec[]): Record<string, string> =>
  Object.fromEntries(options.map((option) => [option.name, "on"]));

const TIMING_OPTIONS: OptionSpec[] = [
  {
    name: "at",
    kind: "string",
    valueName: "TIME",
    description:
      "Once: HH:MM (next occurrence), YYYY-MM-DDTHH:MM, an ISO time with an offset, or +15m.",
  },
  {
    name: "cron",
    kind: "string",
    valueName: "EXPR",
    description: 'Recurring: five-field cron, e.g. "0 9 * * 1-5", or @daily.',
  },
  {
    name: "every",
    kind: "duration",
    valueName: "DURATION",
    description: "Recurring: a fixed interval (at least 1m).",
  },
  {
    name: "start-at",
    kind: "string",
    valueName: "TIME",
    description: "With --every: the first fire.",
  },
  {
    name: "time-zone",
    kind: "string",
    valueName: "ZONE",
    description: "IANA zone for --at and --cron, e.g. Europe/London. Default: the backend host's.",
  },
  {
    name: "catch-up-minutes",
    kind: "integer",
    valueName: "N",
    description:
      "Run a fire missed while the backend was down if at most N minutes late (default 15).",
  },
  { name: "name", kind: "string", valueName: "TEXT", description: "Label shown in lists." },
];

const ACTION_OPTIONS: OptionSpec[] = [
  {
    name: "tell",
    kind: "string",
    valueName: "WHO",
    description:
      "Action, with --on: tell someone about the event, with --body. A role of the event (see `schedule events`), ENV:TAB, or owner for the alerts pane. If the tab is gone it goes to the alerts pane, or give --launch-project to launch an environment then.",
  },
  {
    name: "mail",
    kind: "string",
    valueName: "ENV:TAB",
    description: "Action: send agent mail (mail.send) to this mailbox.",
  },
  { name: "subject", kind: "string", valueName: "TEXT", description: "With --mail: subject." },
  {
    name: "body",
    kind: "string",
    valueName: "TEXT",
    description: "With --mail or --tell: message text.",
  },
  {
    name: "body-file",
    kind: "string",
    valueName: "PATH",
    description: "With --mail or --tell: read the text from a file.",
  },
  {
    name: "session",
    kind: "string",
    valueName: "SESSION",
    description:
      "Action: prompt this idle session (session.prompt); give the prompt with --prompt…",
  },
  {
    name: "launch-project",
    kind: "string",
    valueName: "PROJECT_ID",
    description: "Action: launch an environment in this project (environment.launch).",
  },
  {
    name: "agent",
    kind: "string",
    valueName: "AGENT",
    description: "With --launch-project: agent platform.",
  },
  {
    name: "type",
    kind: "string",
    valueName: "TYPE",
    description: "With --launch-project: local (default) or container.",
  },
  {
    name: "model",
    kind: "string",
    valueName: "MODEL",
    description: "With --launch-project: model ID.",
  },
  {
    name: "base-branch",
    kind: "string",
    valueName: "BRANCH",
    description: "With --launch-project: base branch.",
  },
  {
    name: "base-commit",
    kind: "string",
    valueName: "SHA",
    description:
      "With --launch-project: pin this commit; omitted, the branch's newest commit at fire time.",
  },
  {
    name: "mode",
    kind: "string",
    valueName: "MODE",
    description: "With --session or --launch-project: plan or build.",
  },
  {
    name: "action",
    kind: "string",
    valueName: "ACTION",
    description: "Action: any public mutation by name (e.g. ticket.comment) with --input-json.",
  },
  {
    name: "input-json",
    kind: "string",
    valueName: "JSON",
    description: "With --action: its input object.",
  },
  {
    name: "graph",
    kind: "string",
    valueName: "TEMPLATE",
    description:
      "Action: launch this saved graph template (builtin:ID, user:ID or project:FILE) with --project and one of --environment, --new-worktree, --new-container.",
  },
  {
    name: "project",
    kind: "string",
    valueName: "PROJECT_ID",
    description: "With --graph: the project the run belongs to.",
  },
  ...GRAPH_LAUNCH_OPTIONS.map((option) => ({
    ...option,
    description: `With --graph: ${option.description.charAt(0).toLowerCase()}${option.description.slice(1)}`,
  })),
  ...PROMPT_OPTIONS,
];

/** Flags that only describe a `--graph` launch. */
const GRAPH_ONLY_OPTIONS = ["project", ...GRAPH_LAUNCH_OPTIONS.map((option) => option.name)];

/** Every action-building flag fills the one `action` input property. */
const ACTION_INPUT_FIELDS: Record<string, string> = Object.fromEntries(
  ACTION_OPTIONS.map((option) => [option.name, "action"]),
);

/** `EVENT field=value field=value` as a condition. */
function conditionOf(text: string, flag: string): Record<string, unknown> {
  const [event, ...pairs] = text.trim().split(/\s+/);
  if (!event) throw new CliError("invalid-input", `${flag} needs an event name`);
  const where: Record<string, string[]> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at <= 0 || at === pair.length - 1) {
      throw new CliError("invalid-input", `${flag}: "${pair}" must be field=value`);
    }
    (where[pair.slice(0, at)] ??= []).push(pair.slice(at + 1));
  }
  return { event, ...(pairs.length > 0 ? { where } : {}) };
}

/** The template the flags name, or undefined when none was given. */
function templateInput(options: Record<string, unknown>): Record<string, unknown> | undefined {
  const template = stringOption(options, "template");
  const pairs = (options.set as string[] | undefined) ?? [];
  if (template === undefined) {
    if (pairs.length > 0) throw new CliError("invalid-input", "--set needs --template");
    return undefined;
  }
  const stray = EVENT_OPTIONS.find((option) => isGiven(options[option.name]));
  if (stray) {
    throw new CliError("invalid-input", `--${stray.name} and --template are mutually exclusive`);
  }
  const values: Record<string, string[]> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at <= 0) throw new CliError("invalid-input", "--set must be NAME=VALUE");
    (values[pair.slice(0, at)] ??= []).push(pair.slice(at + 1));
  }
  return { template, ...(pairs.length > 0 ? { values } : {}) };
}

function wholeMinutes(value: unknown, flag: string): number | undefined {
  if (typeof value !== "number") return undefined;
  if (value % 60_000 !== 0) throw new CliError("invalid-input", `${flag} must be whole minutes`);
  return value / 60_000;
}

/** The event trigger the flags describe, or undefined when none was given. */
function eventInput(options: Record<string, unknown>): Record<string, unknown> | undefined {
  const on = (options.on as string[] | undefined) ?? [];
  if (on.length === 0) {
    const stray = EVENT_OPTIONS.find((option) => isGiven(options[option.name]));
    if (stray) throw new CliError("invalid-input", `--${stray.name} needs --on`);
    return undefined;
  }
  const until = (options.until as string[] | undefined) ?? [];
  const wait = stringOption(options, "wait");
  if (wait !== undefined && wait !== "any" && wait !== "all" && !/^[1-9]\d*$/.test(wait)) {
    throw new CliError("invalid-input", "--wait must be any, all or a whole number");
  }
  const deadlineMinutes = wholeMinutes(options.deadline, "--deadline");
  const quietMinutes = wholeMinutes(options.quiet, "--quiet");
  const limits = {
    ...(options["per-hour"] !== undefined ? { perHour: options["per-hour"] } : {}),
    ...(options["without-progress"] !== undefined
      ? { withoutProgress: options["without-progress"] }
      : {}),
    ...(options["failed-reads"] !== undefined ? { failedReads: options["failed-reads"] } : {}),
    ...(quietMinutes !== undefined ? { quietMinutes } : {}),
  };
  return {
    events: on.map((item) => conditionOf(item, "--on")),
    ...(wait !== undefined ? { wait: wait === "any" || wait === "all" ? wait : Number(wait) } : {}),
    ...(options.repeat === true ? { repeat: true } : {}),
    ...(until.length > 0 ? { until: until.map((item) => conditionOf(item, "--until")) } : {}),
    ...(deadlineMinutes !== undefined ? { deadlineMinutes } : {}),
    ...(Object.keys(limits).length > 0 ? { limits } : {}),
  };
}

function timingInput(options: Record<string, unknown>): Record<string, unknown> {
  const every = options.every;
  if (typeof every === "number" && every % 1000 !== 0) {
    throw new CliError("invalid-input", "--every must be whole seconds");
  }
  const at = stringOption(options, "at");
  const cron = stringOption(options, "cron");
  const startAt = stringOption(options, "start-at");
  const timeZone = stringOption(options, "time-zone");
  const name = stringOption(options, "name");
  const on = templateInput(options) ?? eventInput(options);
  return {
    ...(on ? { on } : {}),
    ...(at !== undefined ? { at } : {}),
    ...(cron !== undefined ? { cron } : {}),
    ...(typeof every === "number" ? { everySeconds: every / 1000 } : {}),
    ...(startAt !== undefined ? { startAt } : {}),
    ...(timeZone !== undefined ? { timeZone } : {}),
    ...(typeof options["catch-up-minutes"] === "number"
      ? { catchUpMinutes: options["catch-up-minutes"] }
      : {}),
    ...(name !== undefined ? { name } : {}),
  };
}

async function actionInput(
  context: CommandContext,
  options: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  const io = context.io;
  const chosen = ["tell", "mail", "session", "launch-project", "action", "graph"].filter(
    // With --tell, --launch-project is what to do when the tab is gone.
    (name) =>
      options[name] !== undefined && !(name === "launch-project" && options.tell !== undefined),
  );
  if (chosen.length > 1) {
    throw new CliError("invalid-input", `--${chosen.join(", --")} are mutually exclusive`);
  }
  if (chosen[0] !== "graph") {
    const stray = GRAPH_ONLY_OPTIONS.find((name) => isGiven(options[name]));
    if (stray) throw new CliError("invalid-input", `--${stray} needs --graph`);
  }
  if (chosen.length === 0) return undefined;
  const prompt = () =>
    readTextSource(io, {
      file: options["prompt-file"],
      stdin: options["prompt-stdin"],
      inline: options.prompt,
      label: "Prompt",
      maxBytes: 400_000,
      names: { file: "--prompt-file", stdin: "--prompt-stdin", inline: "--prompt" },
      required: true,
    });
  const mode =
    options.mode !== undefined
      ? { mode: oneOf(options.mode, ["plan", "build"] as const, "--mode") }
      : {};
  const message = () =>
    readTextSource(io, {
      file: options["body-file"],
      inline: options.body,
      label: "Message",
      maxBytes: 32 * 1024,
      names: { file: "--body-file", stdin: "--body-stdin", inline: "--body" },
      required: true,
    });
  const launch = async () => {
    const agent = stringOption(options, "agent");
    if (!agent) throw new CliError("invalid-input", "--launch-project needs --agent");
    const type =
      options.type === undefined
        ? "local"
        : oneOf(options.type, ["local", "container"] as const, "--type");
    const model = stringOption(options, "model");
    const baseBranch = stringOption(options, "base-branch");
    const baseCommit = stringOption(options, "base-commit");
    return {
      kind: "launch",
      projectId: options["launch-project"],
      agent,
      type,
      prompt: await prompt(),
      ...mode,
      ...(model ? { model } : {}),
      ...(baseBranch ? { baseBranch } : {}),
      ...(baseCommit ? { baseCommit } : {}),
    };
  };
  switch (chosen[0]) {
    case "tell": {
      const who = String(options.tell);
      const [environmentId, tabId] = who.split(/:(.*)/s);
      return {
        kind: "tell",
        to:
          who === "owner"
            ? { kind: "owner" }
            : tabId
              ? { kind: "tab", environmentId, tabId }
              : { kind: "event", role: who },
        message: await message(),
        ...(options["launch-project"] !== undefined
          ? { ifGone: "launch", launch: await launch() }
          : {}),
      };
    }
    case "mail": {
      const [environmentId, tabId, extra] = String(options.mail).split(":");
      if (!environmentId || !tabId || extra !== undefined) {
        throw new CliError("invalid-input", "--mail expects ENVIRONMENT_ID:TAB_ID");
      }
      const body = await message();
      const subject = stringOption(options, "subject");
      return {
        kind: "action",
        action: "mail.send",
        input: {
          toEnvironmentId: environmentId,
          toTabId: tabId,
          body,
          ...(subject ? { subject } : {}),
        },
      };
    }
    case "session":
      return { kind: "prompt", sessionId: options.session, prompt: await prompt(), ...mode };
    case "graph": {
      // The same flags and checks as `graph launch`; the schedule stores the
      // launch request and each fire launches it (`requestedBy: "schedule"`).
      const launch = await graphLaunchInput(context, String(options.graph), options);
      return { kind: "graph", request: graphScheduleLaunchRequest(launch) };
    }
    case "launch-project":
      return launch();
    default: {
      let input: unknown = {};
      const raw = stringOption(options, "input-json");
      if (raw !== undefined) {
        try {
          input = JSON.parse(raw) as unknown;
        } catch {
          throw new CliError("invalid-input", "--input-json is not valid JSON");
        }
      }
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new CliError("invalid-input", "--input-json must be a JSON object");
      }
      return { kind: "action", action: options.action, input };
    }
  }
}

/** A flag the parser filled: a value, a true boolean or a non-empty list. */
function isGiven(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return value !== undefined && value !== false;
}

function actionText(action: ScheduleAction): string {
  if (action.kind === "action") return action.action;
  if (action.kind === "graph") return `graph ${publicGraphTemplateRefText(action.request.ref)}`;
  return action.kind;
}

function lastOutcome(job: ScheduledJobSummary): string {
  const fire = job.activeFire ?? job.lastFire;
  if (!fire) return "-";
  return fire.error ? `${fire.state}: ${fire.error.code}` : fire.state;
}

function templateLines(template: AutomationTemplate): string[] {
  return [
    `--template ${template.id}  ${template.label}`,
    `  ${template.description}`,
    ...template.inputs.map((input) => {
      const notes = [
        ...(input.kind === "field" ? [`${input.field} of ${input.event}`] : []),
        ...(input.kind === "field" && input.many ? ["repeat for several"] : []),
        ...(input.kind === "choice"
          ? [input.choices.map((choice) => choice.value).join(", ")]
          : []),
        ...(input.optional || (input.kind === "choice" && input.initial) ? ["optional"] : []),
        ...(input.unless ? [`not needed with ${input.unless}`] : []),
      ];
      return `  --set ${input.name}=…  ${input.description}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`;
    }),
    "",
  ];
}

/** What an event automation adds to its schedule's lines. */
function watchRows(job: ScheduledJob): Array<[string, string]> {
  const { trigger, watch } = job;
  if (trigger.kind !== "event" || !watch) return [];
  return [
    ["check", watch.health.state === "ok" ? "ok" : `cannot be checked: ${watch.health.message}`],
    ...(trigger.wait === "any"
      ? []
      : ([["happened so far", String(watch.done.length)]] as Array<[string, string]>)),
    ...(watch.deadlineAt ? ([["deadline", watch.deadlineAt]] as Array<[string, string]>) : []),
    ...watch.notices.map((notice): [string, string] => [
      "notice",
      `${notice.title}: ${notice.body}`,
    ]),
  ];
}

function scheduleLines(job: ScheduledJob): string[] {
  const onEvent = job.trigger.kind === "event";
  return [
    ...keyValues([
      ["id", job.id],
      ["name", job.name],
      ["owner", job.ownerLabel],
      ["state", job.pausedReason ? `${job.state} (${job.pausedReason})` : job.state],
      ["when", describeScheduleTrigger(job.trigger, job.timeZone)],
      ...(onEvent
        ? watchRows(job)
        : ([
            ["time zone", job.timeZone],
            ["next fire", job.nextFireAt ?? "-"],
            ["catch-up", `${job.catchUpMinutes} min`],
          ] as Array<[string, string]>)),
      ["action", actionText(job.action)],
    ]),
    "",
    ...table(
      ["FIRE", "SLOT", "STATE", "ERROR"],
      [...job.fires]
        .reverse()
        .map((fire) => [
          fire.fireId,
          fire.scheduledFor,
          fire.state,
          fire.error ? `${fire.error.code}: ${fire.error.message}` : "",
        ]),
    ),
  ];
}

function simpleMutation(verb: "pause" | "resume" | "run" | "delete", summary: string): CommandSpec {
  const action = `schedule.${verb}` as const;
  return {
    path: ["schedule", verb],
    action,
    summary,
    positionals: [SCHEDULE_ID],
    options: [REQUEST_ID_OPTION],
    inputFields: { schedule: "scheduleId" },
    idOutput: "schedule ID",
    async run(context, parsed) {
      const { session, result, receipt, warnings } = await submit<Record<string, unknown>>(
        context,
        action,
        { scheduleId: parsed.positionals.schedule },
        parsed.options,
      );
      return {
        action,
        result,
        receipt,
        warnings,
        connection: session.identity,
        ids: [String(parsed.positionals.schedule)],
        human: keyValues(Object.entries(result)),
      };
    },
  };
}

/**
 * The notice for a backend that lists schedules but does not fire them, in
 * Settings → Automations' words. It rides as a warning: stderr in the human and
 * ID modes, the envelope's `warnings` in JSON, beside the result's own
 * `scheduler`. No status (a backend that released its lease cleanly) is not
 * evidence of a pause, so it prints nothing.
 */
export function schedulerNotice(scheduler: SchedulerStatus | undefined): string | undefined {
  if (!scheduler || scheduler.firing) return undefined;
  // A reason this client does not know yet is still a pause.
  return schedulerPausedMessage(scheduler.reason) ?? "Automations do not fire on this backend.";
}

export const scheduleCommands: CommandSpec[] = [
  {
    path: ["schedule", "list"],
    action: "schedule.list",
    summary:
      "List scheduled jobs with their next fire, owner and last outcome; warns when this backend does not fire them.",
    positionals: [],
    options: [
      {
        name: "project",
        kind: "string",
        valueName: "PROJECT_ID",
        description: "Owned in or aimed at this project.",
      },
      {
        name: "state",
        kind: "string",
        valueName: "STATE",
        description: "active, paused or completed.",
      },
      {
        name: "owner-kind",
        kind: "string",
        valueName: "KIND",
        description: "operator, control-mcp, agent or coordinator.",
      },
      { name: "offset", kind: "integer", valueName: "N", description: "Rows to skip." },
      { name: "limit", kind: "integer", valueName: "N", description: "Rows (max 200)." },
    ],
    idOutput: "schedule IDs, one per line",
    async run(context, parsed) {
      const session = await context.session();
      const options = parsed.options;
      const page = await session.read<{
        schedules: ScheduledJobSummary[];
        total: number;
        scheduler?: SchedulerStatus;
      }>("schedule.list", {
        ...(options.project !== undefined ? { projectId: options.project } : {}),
        ...(options.state !== undefined ? { state: options.state } : {}),
        ...(options["owner-kind"] !== undefined ? { ownerKind: options["owner-kind"] } : {}),
        ...(options.offset !== undefined ? { offset: options.offset } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
      });
      const notice = schedulerNotice(page.scheduler);
      return {
        action: "schedule.list",
        result: page,
        ...(notice ? { warnings: [notice] } : {}),
        ids: page.schedules.map((job) => job.id),
        connection: session.identity,
        human: table(
          ["ID", "NAME", "STATE", "NEXT FIRE", "OWNER", "LAST"],
          page.schedules.map((job) => [
            job.id,
            job.name,
            job.state,
            job.watch && job.trigger.kind === "event"
              ? job.watch.health.state === "unreadable"
                ? "cannot be checked"
                : describeAutomationTrigger(job.trigger)
              : (job.nextFireAt ?? "-"),
            job.ownerLabel,
            lastOutcome(job),
          ]),
        ),
      };
    },
  },
  {
    path: ["schedule", "get"],
    action: "schedule.get",
    summary: "Show one scheduled job and its fire history.",
    positionals: [SCHEDULE_ID],
    options: [],
    inputFields: { schedule: "scheduleId" },
    async run(context, parsed) {
      const session = await context.session();
      const result = await session.read<{ schedule: ScheduledJob }>("schedule.get", {
        scheduleId: parsed.positionals.schedule,
      });
      return {
        action: "schedule.get",
        result,
        connection: session.identity,
        human: scheduleLines(result.schedule),
      };
    },
  },
  {
    path: ["schedule", "events"],
    action: "schedule.events",
    summary:
      "List the events an automation can wait for, with their fields and who can be told, and the ready-made templates; or the values of one field.",
    positionals: [{ name: "event", required: false, description: "Only this event." }],
    options: [
      {
        name: "field",
        kind: "string",
        valueName: "FIELD",
        description: "With an event: list this field's current values.",
      },
      {
        name: "project",
        kind: "string",
        valueName: "PROJECT_ID",
        description: "With --field: only this project's values.",
      },
    ],
    idOutput: "event names, or field values, one per line",
    examples: ["orkestrator schedule events", "orkestrator schedule events EVENT --field FIELD"],
    async run(context, parsed) {
      const session = await context.session();
      const { event } = parsed.positionals;
      const field = stringOption(parsed.options, "field");
      if (field && !event) throw new CliError("invalid-input", "--field needs an event");
      const result = await session.read<{
        events?: AutomationEventType[];
        templates?: AutomationTemplate[];
        choices?: AutomationChoice[];
      }>("schedule.events", {
        ...(event !== undefined ? { event } : {}),
        ...(field !== undefined ? { field } : {}),
        ...(parsed.options.project !== undefined ? { projectId: parsed.options.project } : {}),
      });
      const events = result.events ?? [];
      const human = result.choices
        ? table(
            ["VALUE", "NAME", ""],
            result.choices.map((choice) => [choice.value, choice.label, choice.detail ?? ""]),
          )
        : [
            ...events.flatMap((type) => [
              `${type.name}  ${type.description}`,
              ...type.fields.map(
                (item) =>
                  `  ${item.name}  ${item.description}${item.choices ? `: ${item.choices.map((choice) => choice.value).join(", ")}` : ""}`,
              ),
              ...type.targets.map((target) => `  --tell ${target.role}  ${target.description}`),
              ...(type.timing ? [`  ${type.timing}`] : []),
              "",
            ]),
            ...(result.templates ?? []).flatMap(templateLines),
          ];
      return {
        action: "schedule.events",
        result,
        connection: session.identity,
        ids: (result.choices ?? events).map((item) => ("value" in item ? item.value : item.name)),
        human,
      };
    },
  },
  {
    path: ["schedule", "create"],
    action: "schedule.create",
    summary:
      "Schedule mail, a prompt, an environment launch, a graph run or another action, at a time or when an event happens.",
    description:
      "Give one of --at, --cron, --every or --on, and one action: --tell WHO with --body (with --on), --mail ENV:TAB with --body, --session SES with --prompt, --launch-project P with --agent and --prompt, --graph TEMPLATE with --project and where it runs (the flags of `graph launch`), or --action NAME with --input-json. A graph template must be launchable when the schedule is created; roles and parameters left out take its saved launch defaults when it fires. Or give --template with --set, which brings its own event and action.",
    positionals: [],
    options: [
      ...TIMING_OPTIONS,
      ...EVENT_OPTIONS,
      ...TEMPLATE_OPTIONS,
      { name: "paused", kind: "boolean", description: "Create it paused." },
      ...ACTION_OPTIONS,
      REQUEST_ID_OPTION,
    ],
    inputFields: {
      ...ACTION_INPUT_FIELDS,
      ...onFields([...EVENT_OPTIONS, ...TEMPLATE_OPTIONS]),
      every: "everySeconds",
      "start-at": "startAt",
    },
    idOutput: "schedule ID",
    examples: [
      'orkestrator schedule create --at 03:12 --mail env-1:startup-agent --body "Resume the stalled workers."',
      'orkestrator schedule create --cron "0 9 * * 1-5" --session ses_... --prompt "Summarise CI failures."',
      'orkestrator schedule create --cron "0 2 * * *" --graph user:nightly-review --project p1 --new-worktree --role reviewer=claude,codex',
      'orkestrator schedule create --on "EVENT field=value" --tell owner --body "It happened."',
      "orkestrator schedule create --template TEMPLATE --set NAME=VALUE",
    ],
    async run(context, parsed) {
      const timing = timingInput(parsed.options);
      const action = await actionInput(context, parsed.options);
      if (!action && parsed.options.template === undefined)
        throw new CliError(
          "invalid-input",
          "Choose an action: --tell, --mail, --session, --launch-project, --graph or --action",
        );
      const { session, result, receipt, warnings } = await submit<{
        scheduleId: string;
        nextFireAt: string | null;
      }>(
        context,
        "schedule.create",
        {
          ...timing,
          ...(parsed.options.paused === true ? { paused: true } : {}),
          ...(action ? { action } : {}),
        },
        parsed.options,
      );
      return {
        action: "schedule.create",
        result,
        receipt,
        warnings,
        connection: session.identity,
        ids: [result.scheduleId],
        human: [
          parsed.options.on === undefined && parsed.options.template === undefined
            ? `scheduled ${result.scheduleId}; next fire ${result.nextFireAt ?? "none"}`
            : `created ${result.scheduleId}; it waits for its event`,
        ],
      };
    },
  },
  {
    path: ["schedule", "update"],
    action: "schedule.update",
    summary: "Change a schedule's time or event, zone, catch-up window, name or action.",
    positionals: [SCHEDULE_ID],
    options: [
      ...TIMING_OPTIONS,
      ...EVENT_OPTIONS,
      ...ACTION_OPTIONS,
      {
        name: "expected-revision",
        kind: "integer",
        valueName: "N",
        description: "Apply only at this revision.",
      },
      REQUEST_ID_OPTION,
    ],
    inputFields: {
      ...ACTION_INPUT_FIELDS,
      ...onFields(EVENT_OPTIONS),
      schedule: "scheduleId",
      every: "everySeconds",
      "start-at": "startAt",
    },
    idOutput: "schedule ID",
    async run(context, parsed) {
      const action = await actionInput(context, parsed.options);
      const { session, result, receipt, warnings } = await submit<Record<string, unknown>>(
        context,
        "schedule.update",
        {
          scheduleId: parsed.positionals.schedule,
          ...timingInput(parsed.options),
          ...(action ? { action } : {}),
          ...(typeof parsed.options["expected-revision"] === "number"
            ? { expectedRevision: parsed.options["expected-revision"] }
            : {}),
        },
        parsed.options,
      );
      return {
        action: "schedule.update",
        result,
        receipt,
        warnings,
        connection: session.identity,
        ids: [String(parsed.positionals.schedule)],
        human: keyValues(Object.entries(result)),
      };
    },
  },
  simpleMutation("pause", "Pause a schedule; nothing fires until it is resumed."),
  simpleMutation("resume", "Resume a paused schedule from its next future slot."),
  simpleMutation("run", "Fire a schedule once now, leaving its regular slots unchanged."),
  simpleMutation("delete", "Delete a schedule and its history."),
];
