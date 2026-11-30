import { PUBLIC_API_LIMITS, type PublicReceipt } from "@orkestrator/protocol/public-api";
import {
  isPublicTranscriptUnchanged,
  type PublicAgentOptions,
  type PublicInteraction,
  type PublicInteractionAnswerInput,
  type PublicInteractionHold,
  type PublicSessionCommandList,
  type PublicSessionSummary,
  type PublicTranscriptPage,
  type PublicTranscriptUnchanged,
} from "@orkestrator/protocol/public-api-resources";
import path from "node:path";
import { CliError } from "../errors.js";
import { keyValues, receiptLines, sessionLines, sessionRows, table } from "../format.js";
import { readBinaryFile, readPrompt, readTextSource } from "../inputs.js";
import type { CommandContext, CommandOutcome, CommandSpec, ParsedCommand } from "../spec.js";
import { observe, ObservationStopped, observationClock } from "../wait.js";
import {
  DEFAULT_WAIT_MS,
  isTerminalReceipt,
  oneOf,
  optionalBoolean,
  PROMPT_OPTIONS,
  receiptFailure,
  REQUEST_ID_OPTION,
  stringOption,
  submit,
  submitForWait,
  TIMEOUT_OPTION,
  waitForOperation,
} from "./common.js";

export const WAIT_OPTIONS = [
  { name: "wait", kind: "boolean" as const, description: "Observe this run until its turn ends." },
  TIMEOUT_OPTION,
  {
    name: "continue-on-interaction",
    kind: "boolean" as const,
    description:
      "While waiting, keep waiting when the run needs an answer (another client may answer).",
  },
];

const CONTROL_OPTIONS = [
  {
    name: "model",
    kind: "string" as const,
    valueName: "MODEL",
    description: "Model ID from `agent options`.",
  },
  {
    name: "reasoning",
    kind: "string" as const,
    valueName: "LEVEL",
    description: "Reasoning level.",
  },
  {
    name: "fast",
    kind: "boolean" as const,
    negatable: true,
    description: "Fast speed where supported.",
  },
  {
    name: "mode",
    kind: "string" as const,
    valueName: "plan|build",
    description: "Conversation mode.",
  },
];

const LITERAL_OPTION = {
  name: "literal",
  kind: "boolean" as const,
  description:
    "Send the prompt as plain text: a leading /name never runs a provider command (by default it does).",
};

const ENQUEUE_OPTION = {
  name: "enqueue",
  kind: "boolean" as const,
  description:
    "If the session is busy, queue this behind its current work (the backend sends it later) instead of refusing.",
};

const ATTACH_OPTION = {
  name: "attach",
  kind: "list" as const,
  valueName: "FILE",
  description: `Send a local file with the prompt (repeatable; at most ${PUBLIC_API_LIMITS.promptAttachmentsMaxItems} files, ${PUBLIC_API_LIMITS.promptAttachmentsMaxBytes / 1024} KiB in total).`,
};

/**
 * Read `--attach` files from the caller's machine, bounded in count and total
 * size, and encode them for the request. Only the file name travels; the
 * backend decides where in the workspace the bytes are written.
 */
async function readAttachments(
  context: CommandContext,
  options: Record<string, unknown>,
): Promise<Array<{ name: string; dataBase64: string }> | undefined> {
  const files = (options.attach as string[] | undefined) ?? [];
  if (files.length === 0) return undefined;
  if (files.length > PUBLIC_API_LIMITS.promptAttachmentsMaxItems) {
    throw new CliError(
      "input-too-large",
      `At most ${PUBLIC_API_LIMITS.promptAttachmentsMaxItems} attachments are allowed`,
    );
  }
  let remaining = PUBLIC_API_LIMITS.promptAttachmentsMaxBytes;
  const names = new Set<string>();
  const attachments: Array<{ name: string; dataBase64: string }> = [];
  for (const file of files) {
    const name = path.basename(file);
    if (names.has(name)) {
      throw new CliError("invalid-input", `Two attachments are both named ${name}`);
    }
    names.add(name);
    const bytes = await readBinaryFile(context.io, file, `Attachment ${name}`, remaining);
    remaining -= bytes.byteLength;
    attachments.push({ name, dataBase64: Buffer.from(bytes).toString("base64") });
  }
  return attachments;
}

function waitBudget(options: Record<string, unknown>): number {
  return (options.timeout as number | undefined) ?? DEFAULT_WAIT_MS;
}

/** Submit a run; with --wait, a lost response is recovered by request key. */
export async function submitRun<T>(
  context: CommandContext,
  action:
    | "session.start"
    | "session.prompt"
    | "session.command"
    | "pr.create"
    | "pr.resolve"
    | "pr.push"
    | "review.start",
  input: Record<string, unknown>,
  options: Record<string, unknown>,
) {
  const submitted =
    options.wait === true
      ? await submitForWait<T>(context, action, input, options, waitBudget(options))
      : await submit<T>(context, action, input, options);
  return {
    ...submitted,
    recoveryDeadline: "deadline" in submitted ? (submitted.deadline as number) : undefined,
  };
}

export async function finishRun(
  context: CommandContext,
  parsed: ParsedCommand,
  base: CommandOutcome,
  recoveryDeadline: number | undefined,
  /** For a recovered submission: the result and IDs, read from the final receipt. */
  fromReceipt?: (receipt: PublicReceipt) => Pick<CommandOutcome, "result" | "ids">,
): Promise<CommandOutcome> {
  if (parsed.options.wait !== true || !base.receipt) {
    return base;
  }
  const session = await context.session();
  const final = await waitForOperation(
    context,
    session,
    base.receipt,
    // Recovering a lost response spends part of the same budget.
    recoveryDeadline === undefined
      ? waitBudget(parsed.options)
      : Math.max(0, recoveryDeadline - Date.now()),
    { continueOnInteraction: parsed.options["continue-on-interaction"] === true },
  );
  const failure = receiptFailure(final);
  return {
    ...base,
    ...fromReceipt?.(final),
    receipt: final,
    human: receiptLines(final),
    ...(failure ? { failure } : {}),
  };
}

export function validateWaitOptions(options: Record<string, unknown>): void {
  if (options.timeout !== undefined && options.wait !== true) {
    throw new CliError("invalid-input", "--timeout needs --wait");
  }
  if (typeof options.timeout === "number" && options.timeout > PUBLIC_API_LIMITS.waitMaxMs) {
    throw new CliError("invalid-input", "--timeout may be at most 24h");
  }
}

function controlsInput(options: Record<string, unknown>): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  if (options.model !== undefined) input.model = options.model;
  if (options.reasoning !== undefined) input.reasoning = options.reasoning;
  const fast = optionalBoolean(options, "fast");
  if (fast !== undefined) input.fastMode = fast;
  if (options.mode !== undefined)
    input.mode = oneOf(options.mode, ["plan", "build"] as const, "--mode");
  return input;
}

/** How `interactions list` describes a countdown's pause state. */
function holdLabel(hold: PublicInteractionHold | undefined): string {
  if (!hold) return "";
  if (hold.heldAt !== undefined) {
    return `  (paused${hold.reason ? `, ${hold.reason}` : ""}; resume with interactions hold --resume)`;
  }
  if (hold.available) {
    return `  (pausable${hold.reason ? `, ${hold.reason}` : ""} with interactions hold)`;
  }
  return `  (not pausable${hold.reason ? `: ${hold.reason}` : ""})`;
}

function parseAnswers(options: Record<string, unknown>): PublicInteractionAnswerInput[] {
  const answers = new Map<string, PublicInteractionAnswerInput>();
  const entry = (questionId: string) => {
    const existing = answers.get(questionId) ?? { questionId };
    answers.set(questionId, existing);
    return existing;
  };
  for (const raw of (options.choose as string[] | undefined) ?? []) {
    const equals = raw.indexOf("=");
    if (equals <= 0)
      throw new CliError("invalid-input", "--choose expects QUESTION=OPTION[,OPTION]");
    const answer = entry(raw.slice(0, equals));
    answer.optionIds = [
      ...(answer.optionIds ?? []),
      ...raw
        .slice(equals + 1)
        .split(",")
        .filter(Boolean),
    ];
  }
  for (const raw of (options.text as string[] | undefined) ?? []) {
    const equals = raw.indexOf("=");
    if (equals <= 0) throw new CliError("invalid-input", "--text expects QUESTION=TEXT");
    const answer = entry(raw.slice(0, equals));
    if (answer.freeText !== undefined) {
      throw new CliError("invalid-input", "Each question takes at most one --text");
    }
    answer.freeText = raw.slice(equals + 1);
  }
  return [...answers.values()];
}

export const sessionCommands: CommandSpec[] = [
  {
    path: ["agent", "options"],
    action: "agent.options",
    summary: "Enabled agents, model catalogs (with freshness), and supported controls.",
    description:
      "Reads the backend's cached catalogs; --refresh asks providers again, which can take a while. An `empty` catalog is a successful empty answer; `stale`/`unavailable` means the backend could not read it.",
    positionals: [],
    options: [
      {
        name: "environment",
        kind: "string",
        valueName: "ENVIRONMENT_ID",
        description: "Environment whose live catalog to read.",
      },
      {
        name: "project",
        kind: "string",
        valueName: "PROJECT_ID",
        description: "Project (cached catalog) when no environment is given.",
      },
      { name: "refresh", kind: "boolean", description: "Ask the providers for a fresh catalog." },
    ],
    async run(context, parsed) {
      const environmentId = stringOption(parsed.options, "environment");
      const projectId = stringOption(parsed.options, "project");
      if ((environmentId ? 1 : 0) + (projectId ? 1 : 0) !== 1) {
        throw new CliError("invalid-input", "Pass --environment or --project");
      }
      const session = await context.session();
      const options = await session.read<PublicAgentOptions>("agent.options", {
        ...(environmentId ? { environmentId } : { projectId }),
        ...(parsed.options.refresh === true ? { refresh: true } : {}),
      });
      return {
        action: "agent.options",
        result: options,
        connection: session.identity,
        human: table(
          ["AGENT", "ENABLED", "CATALOG", "MODELS", "COMPLETION"],
          options.agents.map((agent) => [
            agent.agent,
            agent.enabled ? "yes" : "no",
            `${agent.catalogue.state} (${agent.catalogue.source})`,
            agent.catalogue.models
              .map((model) => model.id)
              .slice(0, 6)
              .join(", "),
            agent.completion,
          ]),
        ),
      };
    },
  },
  {
    path: ["session", "list"],
    action: "session.list",
    summary: "List native-agent sessions of an environment (no transcripts are read).",
    positionals: [],
    options: [
      {
        name: "environment",
        kind: "string",
        valueName: "ENVIRONMENT_ID",
        description: "Environment.",
      },
    ],
    idOutput: "session IDs, one per line",
    async run(context, parsed) {
      const environmentId = stringOption(parsed.options, "environment");
      if (!environmentId) throw new CliError("invalid-input", "--environment is required");
      const session = await context.session();
      const sessions = await session.read<{ items: PublicSessionSummary[]; total: number }>(
        "session.list",
        { environmentId },
      );
      return {
        action: "session.list",
        result: sessions,
        connection: session.identity,
        ids: sessions.items.map((item) => item.id),
        human: sessionRows(sessions.items),
      };
    },
  },
  {
    path: ["session", "get"],
    action: "session.get",
    summary: "Show one session (activity, latest request, pending interactions).",
    positionals: [{ name: "session", required: true }],
    options: [],
    idOutput: "session ID",
    async run(context, parsed) {
      const session = await context.session();
      const summary = await session.read<PublicSessionSummary>("session.get", {
        sessionId: parsed.positionals.session,
      });
      return {
        action: "session.get",
        result: summary,
        connection: session.identity,
        ids: [summary.id],
        human: sessionLines(summary),
      };
    },
  },
  {
    path: ["session", "start"],
    action: "session.start",
    summary: "Start an independent conversation in a ready environment and send its first prompt.",
    description:
      "Creates a new agent tab without focusing it. The response is a submission receipt; add --wait (or run `run wait`) to observe the turn. Independent sessions in one environment share its files.",
    positionals: [],
    options: [
      {
        name: "environment",
        kind: "string",
        valueName: "ENVIRONMENT_ID",
        description: "Ready environment.",
      },
      {
        name: "agent",
        kind: "string",
        valueName: "AGENT",
        description: "claude, codex, cursor, grok, opencode or pi.",
      },
      { name: "title", kind: "string", valueName: "TITLE", description: "Tab title." },
      ...CONTROL_OPTIONS,
      ...PROMPT_OPTIONS,
      LITERAL_OPTION,
      ATTACH_OPTION,
      ...WAIT_OPTIONS,
      REQUEST_ID_OPTION,
    ],
    inputFields: { attach: "attachments" },
    idOutput: "session ID",
    async run(context, parsed) {
      const options = parsed.options;
      validateWaitOptions(options);
      const environmentId = stringOption(options, "environment");
      const agent = stringOption(options, "agent");
      if (!environmentId || !agent) {
        throw new CliError("invalid-input", "--environment and --agent are required");
      }
      const prompt = await readPrompt(context.io, options);
      const attachments = await readAttachments(context, options);
      const { session, result, receipt, warnings, recoveryDeadline } = await submitRun<{
        sessionId: string;
        tabId: string;
        runId: string;
      }>(
        context,
        "session.start",
        {
          environmentId,
          agent,
          prompt,
          ...(options.title !== undefined ? { title: options.title } : {}),
          ...controlsInput(options),
          ...(options.literal === true ? { literal: true } : {}),
          ...(attachments ? { attachments } : {}),
        },
        options,
      );
      // A recovered submission has only its receipt, which names the same
      // IDs once the backend has dispatched the run.
      const fromReceipt = (final: PublicReceipt) => ({
        result: {
          sessionId: final.resources.sessionId ?? null,
          tabId: final.resources.tabId ?? null,
          runId: final.operationId,
        },
        ids: final.resources.sessionId ? [final.resources.sessionId] : [],
      });
      return finishRun(
        context,
        parsed,
        {
          action: "session.start",
          ...(result ? { result, ids: [result.sessionId] } : fromReceipt(receipt!)),
          receipt,
          warnings,
          connection: session.identity,
          human: result
            ? keyValues([
                ["session", result.sessionId],
                ["run", result.runId],
              ])
            : [],
        },
        recoveryDeadline,
        result ? undefined : fromReceipt,
      );
    },
  },
  {
    path: ["session", "prompt"],
    action: "session.prompt",
    summary: "Send a follow-up prompt to an idle session, or queue it behind a busy one.",
    description:
      "Busy sessions are refused (exit 8) unless --enqueue puts the prompt in the backend's durable queue; use `session steer` to redirect an active turn. A leading /name runs that provider command unless --literal is given. The target must be the exact session: a vanished session is never replaced by a new one.",
    positionals: [{ name: "session", required: true }],
    options: [
      {
        name: "mode",
        kind: "string",
        valueName: "plan|build",
        description: "Conversation mode for this turn.",
      },
      ...PROMPT_OPTIONS,
      LITERAL_OPTION,
      ENQUEUE_OPTION,
      ATTACH_OPTION,
      ...WAIT_OPTIONS,
      REQUEST_ID_OPTION,
    ],
    inputFields: { attach: "attachments" },
    idOutput: "operation (run) ID",
    async run(context, parsed) {
      const options = parsed.options;
      validateWaitOptions(options);
      const prompt = await readPrompt(context.io, options);
      const attachments = await readAttachments(context, options);
      const { session, result, receipt, warnings, recoveryDeadline } = await submitRun<{
        runId: string;
      }>(
        context,
        "session.prompt",
        {
          sessionId: parsed.positionals.session,
          prompt,
          ...(options.mode !== undefined
            ? { mode: oneOf(options.mode, ["plan", "build"] as const, "--mode") }
            : {}),
          ...(options.literal === true ? { literal: true } : {}),
          ...(options.enqueue === true ? { enqueue: true } : {}),
          ...(attachments ? { attachments } : {}),
        },
        options,
      );
      const runId = result?.runId ?? receipt!.operationId;
      return finishRun(
        context,
        parsed,
        {
          action: "session.prompt",
          result: result ?? { runId },
          receipt,
          warnings,
          connection: session.identity,
          ids: [runId],
          human: receipt ? receiptLines(receipt) : [`run ${runId}`],
        },
        recoveryDeadline,
      );
    },
  },
  {
    path: ["session", "commands"],
    action: "session.commands",
    summary: "List the session's slash commands (ID, name, availability, argument policy).",
    description:
      "Reads the catalog the backend already holds; --refresh asks the provider again. Use an ID (or a unique name) with `session command`.",
    positionals: [{ name: "session", required: true }],
    options: [
      { name: "refresh", kind: "boolean", description: "Ask the provider for its list again." },
    ],
    idOutput: "command IDs, one per line",
    async run(context, parsed) {
      const session = await context.session();
      const list = await session.read<PublicSessionCommandList>("session.commands", {
        sessionId: parsed.positionals.session,
        ...(parsed.options.refresh === true ? { refresh: true } : {}),
      });
      return {
        action: "session.commands",
        result: list,
        connection: session.identity,
        ids: list.commands.map((command) => command.id),
        human: [
          `catalog ${list.catalogue.status}${list.catalogue.error ? ` (${list.catalogue.error})` : ""}`,
          ...table(
            ["NAME", "ID", "ARGS", "AVAILABLE", "DESCRIPTION"],
            list.commands.map((command) => [
              command.name,
              command.id,
              command.arguments,
              command.available ? "yes" : `no: ${command.unavailableReason ?? ""}`,
              (command.description ?? "").slice(0, 60),
            ]),
          ),
        ],
      };
    },
  },
  {
    path: ["session", "command"],
    action: "session.command",
    summary: "Run one selected slash command in a session.",
    description:
      "Pass the command's ID or unique name with --command and its arguments after `--`. The command is sent as a selection: if it is missing, ambiguous, unavailable or changed (--expected-binding-revision), the request fails (exit 3 or 8) and nothing is sent as text. Busy sessions are refused unless --enqueue.",
    positionals: [{ name: "session", required: true }],
    options: [
      {
        name: "command",
        kind: "string",
        valueName: "ID|NAME",
        description: "Command ID or name from `session commands`.",
      },
      {
        name: "expected-binding-revision",
        kind: "string",
        valueName: "REV",
        description: "Refuse if the command changed since `session commands` listed this revision.",
      },
      ENQUEUE_OPTION,
      ...WAIT_OPTIONS,
      REQUEST_ID_OPTION,
    ],
    acceptsRest: true,
    idOutput: "operation (run) ID",
    examples: [
      "orkestrator session command ses_… --command /review -- the open diff",
      "orkestrator session command ses_… --command /compact --wait",
    ],
    async run(context, parsed) {
      const options = parsed.options;
      validateWaitOptions(options);
      const command = stringOption(options, "command");
      if (!command) throw new CliError("invalid-input", "--command is required");
      const args = parsed.rest.join(" ");
      if (Buffer.byteLength(args) > PUBLIC_API_LIMITS.commandArgumentsMaxBytes) {
        throw new CliError("input-too-large", "Command arguments are too large");
      }
      const { session, result, receipt, warnings, recoveryDeadline } = await submitRun<{
        runId: string;
      }>(
        context,
        "session.command",
        {
          sessionId: parsed.positionals.session,
          command,
          ...(args.trim() ? { arguments: args } : {}),
          ...(options["expected-binding-revision"] !== undefined
            ? { expectedBindingRevision: options["expected-binding-revision"] }
            : {}),
          ...(options.enqueue === true ? { enqueue: true } : {}),
        },
        options,
      );
      const runId = result?.runId ?? receipt!.operationId;
      return finishRun(
        context,
        parsed,
        {
          action: "session.command",
          result: result ?? { runId },
          receipt,
          warnings,
          connection: session.identity,
          ids: [runId],
          human: receipt ? receiptLines(receipt) : [`run ${runId}`],
        },
        recoveryDeadline,
      );
    },
  },
  {
    path: ["session", "stop"],
    action: "session.stop",
    summary: "Stop the session's current turn (not the environment).",
    description:
      "--expect-run binds the stop to that run: if a different turn is now active the stop is refused (exit 8). Success requires the provider to confirm the turn ended; otherwise the result is unknown (exit 7).",
    positionals: [{ name: "session", required: true }],
    options: [
      {
        name: "expect-run",
        kind: "string",
        valueName: "OPERATION_ID",
        description: "Only stop if this run's turn is the active one.",
      },
      REQUEST_ID_OPTION,
    ],
    idOutput: "operation ID",
    async run(context, parsed) {
      const { session, result, receipt, warnings } = await submit(
        context,
        "session.stop",
        {
          sessionId: parsed.positionals.session,
          ...(parsed.options["expect-run"] !== undefined
            ? { expectedOperationId: parsed.options["expect-run"] }
            : {}),
        },
        parsed.options,
      );
      return {
        action: "session.stop",
        result,
        receipt,
        warnings,
        connection: session.identity,
        ids: receipt ? [receipt.operationId] : [],
        human: receipt ? receiptLines(receipt) : ["stopped"],
      };
    },
  },
  {
    path: ["session", "steer"],
    action: "session.steer",
    summary: "Redirect the active turn (providers that support steering only).",
    positionals: [{ name: "session", required: true }],
    options: [
      {
        name: "text-file",
        kind: "string",
        valueName: "PATH",
        description: "Read the steering text from a file.",
      },
      { name: "text-stdin", kind: "boolean", description: "Read the steering text from stdin." },
      { name: "text", kind: "string", valueName: "TEXT", description: "Inline steering text." },
      {
        name: "expect-run",
        kind: "string",
        valueName: "OPERATION_ID",
        description: "Only steer if this run's turn is active.",
      },
      REQUEST_ID_OPTION,
    ],
    idOutput: "operation ID",
    async run(context, parsed) {
      const text = await readTextSource(context.io, {
        file: parsed.options["text-file"],
        stdin: parsed.options["text-stdin"],
        inline: parsed.options.text,
        label: "Steering text",
        maxBytes: PUBLIC_API_LIMITS.steerMaxBytes,
        names: { file: "--text-file", stdin: "--text-stdin", inline: "--text" },
        required: true,
      });
      const { session, result, receipt, warnings } = await submit<{ deliveredAs?: string }>(
        context,
        "session.steer",
        {
          sessionId: parsed.positionals.session,
          text,
          ...(parsed.options["expect-run"] !== undefined
            ? { expectedOperationId: parsed.options["expect-run"] }
            : {}),
        },
        parsed.options,
      );
      return {
        action: "session.steer",
        result,
        receipt,
        warnings,
        connection: session.identity,
        ids: receipt ? [receipt.operationId] : [],
        human: [
          ...(receipt ? receiptLines(receipt) : ["steered"]),
          // A steer that missed its turn is delivered as the next one instead.
          ...(result?.deliveredAs === "new-turn"
            ? ["The turn had ended, so the text was sent as a new turn."]
            : result?.deliveredAs === "queued"
              ? ["The turn had moved on, so the text was queued as the next turn."]
              : []),
        ],
      };
    },
  },
  {
    path: ["session", "config", "get"],
    action: "session.config.get",
    summary: "Show the live session's effective controls.",
    positionals: [{ name: "session", required: true }],
    options: [],
    async run(context, parsed) {
      const session = await context.session();
      const controls = await session.read<Record<string, unknown>>("session.config.get", {
        sessionId: parsed.positionals.session,
      });
      return {
        action: "session.config.get",
        result: controls,
        connection: session.identity,
        human: keyValues(Object.entries(controls)),
      };
    },
  },
  {
    path: ["session", "config", "set"],
    action: "session.config.set",
    summary: "Change the live session's controls (not environment defaults).",
    description:
      "Applies to this conversation now, as validated by its provider; the response shows the values actually in force (a provider may clamp them). To change defaults for future sessions use `environment config set`.",
    positionals: [{ name: "session", required: true }],
    options: [...CONTROL_OPTIONS, REQUEST_ID_OPTION],
    async run(context, parsed) {
      const controls = controlsInput(parsed.options);
      if (Object.keys(controls).length === 0)
        throw new CliError("invalid-input", "Nothing to change");
      const { session, result, receipt, warnings } = await submit<Record<string, unknown>>(
        context,
        "session.config.set",
        { sessionId: parsed.positionals.session, ...controls },
        parsed.options,
      );
      return {
        action: "session.config.set",
        result,
        receipt,
        warnings,
        connection: session.identity,
        human: keyValues(Object.entries(result)),
      };
    },
  },
  {
    path: ["session", "history"],
    action: "session.history",
    summary: "List earlier provider conversations this session can resume.",
    positionals: [{ name: "session", required: true }],
    options: [],
    async run(context, parsed) {
      const session = await context.session();
      const history = await session.read<{ items: Array<Record<string, unknown>> }>(
        "session.history",
        {
          sessionId: parsed.positionals.session,
        },
      );
      return {
        action: "session.history",
        result: history,
        connection: session.identity,
        human: table(
          ["HISTORY ID", "TITLE", "UPDATED"],
          history.items.map((item) => [
            String(item.id),
            String(item.title ?? ""),
            String(item.updatedAt ?? ""),
          ]),
        ),
      };
    },
  },
  {
    path: ["session", "resume"],
    action: "session.resume",
    summary: "Rebind the session to an earlier conversation from `session history`.",
    description:
      "The current conversation's history is kept; nothing is deleted. A conversation another session already has open is not bound a second time: the session is left as it is and the result names the session that holds it (`alreadyOpen`).",
    positionals: [
      { name: "session", required: true },
      { name: "history-id", required: true },
    ],
    options: [REQUEST_ID_OPTION],
    async run(context, parsed) {
      const { session, result, receipt, warnings } = await submit<{
        sessionId?: string;
        resumed?: string;
        alreadyOpen?: boolean;
      }>(
        context,
        "session.resume",
        { sessionId: parsed.positionals.session, historyId: parsed.positionals["history-id"] },
        parsed.options,
      );
      const human =
        result?.alreadyOpen === true && typeof result.sessionId === "string"
          ? [`already open in ${result.sessionId}`]
          : typeof result?.sessionId === "string"
            ? [`resumed in ${result.sessionId}`]
            : undefined;
      return {
        action: "session.resume",
        result,
        receipt,
        warnings,
        connection: session.identity,
        ...(human ? { human } : {}),
      };
    },
  },
  {
    path: ["session", "fork"],
    action: "session.fork",
    inputFields: { message: "messageId" },
    summary: "Fork the conversation into a new session (optionally at a message).",
    positionals: [{ name: "session", required: true }],
    options: [
      {
        name: "message",
        kind: "string",
        valueName: "MESSAGE_ID",
        description: "Fork point from the transcript.",
      },
      REQUEST_ID_OPTION,
    ],
    idOutput: "new session ID",
    async run(context, parsed) {
      const { session, result, receipt, warnings } = await submit<{ sessionId: string }>(
        context,
        "session.fork",
        {
          sessionId: parsed.positionals.session,
          ...(parsed.options.message !== undefined ? { messageId: parsed.options.message } : {}),
        },
        parsed.options,
      );
      return {
        action: "session.fork",
        result,
        receipt,
        warnings,
        connection: session.identity,
        ids: [result.sessionId],
        human: [`forked into ${result.sessionId}`],
      };
    },
  },
  {
    path: ["session", "rewind"],
    action: "session.rewind",
    inputFields: { message: "messageId" },
    summary: "Rewind the conversation to before one of its prompts (Codex, Pi, Cursor).",
    description:
      "Removes that prompt, its response and every later turn from the conversation. Files are not reverted. Codex and Cursor cannot bring the turns back; Pi keeps them as a branch (`session branches`).",
    positionals: [{ name: "session", required: true }],
    options: [
      {
        name: "message",
        kind: "string",
        valueName: "MESSAGE_ID",
        description: "Required. A prompt (user message) ID from `session transcript`.",
      },
      REQUEST_ID_OPTION,
    ],
    async run(context, parsed) {
      if (typeof parsed.options.message !== "string" || !parsed.options.message) {
        throw new CliError("invalid-input", "--message is required");
      }
      const { session, result, receipt, warnings } = await submit<Record<string, unknown>>(
        context,
        "session.rewind",
        { sessionId: parsed.positionals.session, messageId: parsed.options.message },
        parsed.options,
      );
      return {
        action: "session.rewind",
        result,
        receipt,
        warnings,
        connection: session.identity,
        human: [`rewound to before ${String(parsed.options.message)}`],
      };
    },
  },
  {
    path: ["session", "branches"],
    action: "session.branches",
    summary: "List the conversation's other branches, such as turns a rewind removed (Pi).",
    positionals: [{ name: "session", required: true }],
    options: [],
    idOutput: "branch entry IDs, one per line",
    async run(context, parsed) {
      const session = await context.session();
      const branches = await session.read<{
        activeEntryId: string | null;
        items: Array<{ id: string; prompt: string; entries: number; updatedAt: string | null }>;
        truncated: boolean;
      }>("session.branches", { sessionId: parsed.positionals.session });
      return {
        action: "session.branches",
        result: branches,
        connection: session.identity,
        ids: branches.items.map((item) => item.id),
        human: table(
          ["ENTRY ID", "PROMPT", "ENTRIES", "UPDATED"],
          branches.items.map((item) => [
            item.id,
            item.prompt,
            String(item.entries),
            String(item.updatedAt ?? ""),
          ]),
        ),
      };
    },
  },
  {
    path: ["session", "branch"],
    action: "session.branch",
    summary: "Switch the conversation to another branch from `session branches` (Pi).",
    description:
      "The branch being left is kept and listed by `session branches`. --summarize also keeps Pi's summary of it in the conversation, which costs one model call.",
    positionals: [
      { name: "session", required: true },
      { name: "entry-id", required: true },
    ],
    options: [
      {
        name: "summarize",
        kind: "boolean",
        description:
          "Ask Pi to summarize the branch being left (one model call) and keep the summary.",
      },
      REQUEST_ID_OPTION,
    ],
    async run(context, parsed) {
      const summarize = parsed.options.summarize === true;
      const entryId = parsed.positionals["entry-id"];
      const input = {
        sessionId: parsed.positionals.session,
        entryId,
        ...(summarize ? { summarize: true } : {}),
      };
      const submitted = summarize
        ? await submitForWait<Record<string, unknown>>(
            context,
            "session.branch",
            input,
            parsed.options,
            DEFAULT_WAIT_MS,
          )
        : await submit<Record<string, unknown>>(context, "session.branch", input, parsed.options);
      const { session, warnings } = submitted;
      let { result, receipt } = submitted;
      if (summarize && receipt) {
        if (!isTerminalReceipt(receipt)) {
          const remaining =
            "deadline" in submitted && submitted.deadline !== undefined
              ? Math.max(0, submitted.deadline - Date.now())
              : DEFAULT_WAIT_MS;
          receipt = await waitForOperation(context, session, receipt, remaining);
        }
        const failure = receiptFailure(receipt);
        if (failure) throw failure;
        result = receipt.result ?? result;
      }
      return {
        action: "session.branch",
        result,
        receipt,
        warnings,
        connection: session.identity,
        human: [
          !summarize
            ? `switched to branch ${entryId}`
            : result?.summarized === true
              ? `switched to branch ${entryId}, keeping a summary of the branch left`
              : `switched to branch ${entryId}; Pi kept no summary of the branch left`,
        ],
      };
    },
  },
  {
    path: ["session", "interactions", "list"],
    action: "session.interactions",
    summary: "List pending questions and approvals with their permitted answers.",
    positionals: [{ name: "session", required: true }],
    options: [],
    idOutput: "interaction IDs, one per line",
    async run(context, parsed) {
      const session = await context.session();
      const interactions = await session.read<{ items: PublicInteraction[] }>(
        "session.interactions",
        {
          sessionId: parsed.positionals.session,
        },
      );
      return {
        action: "session.interactions",
        result: interactions,
        connection: session.identity,
        ids: interactions.items.map((item) => item.id),
        human: interactions.items.length
          ? interactions.items.flatMap((item) => [
              `${item.id}  ${item.kind}  revision ${item.revision}  ${item.title}`,
              ...(item.expiresAt !== undefined
                ? [`  expires ${new Date(item.expiresAt).toISOString()}${holdLabel(item.hold)}`]
                : []),
              ...item.questions.map(
                (question) =>
                  `  ${question.id}: ${question.prompt} [${question.options.map((option) => option.id).join(", ")}]${question.allowFreeText ? " (free text)" : ""}`,
              ),
              `  actions: ${item.actions.join(", ")}`,
            ])
          : ["(no pending interactions)"],
      };
    },
  },
  {
    path: ["session", "interactions", "resolve"],
    action: "session.interaction.resolve",
    inputFields: { revision: "expectedRevision", choose: "answers", text: "answers" },
    summary: "Answer one pending interaction at its current revision.",
    description:
      "--revision must match the interaction's current revision; a replaced or expired interaction is refused (exit 8), never answered. Nothing is approved implicitly. --action answer without --choose or --text approves an approval that has no questions; the backend refuses it for an interaction with a required question (exit 2).",
    positionals: [
      { name: "session", required: true },
      { name: "interaction", required: true },
    ],
    options: [
      {
        name: "revision",
        kind: "integer",
        valueName: "N",
        description: "Expected interaction revision (from `interactions list`).",
      },
      {
        name: "action",
        kind: "string",
        valueName: "ACTION",
        description: "answer, approve-for-session, decline, deny or cancel.",
      },
      {
        name: "choose",
        kind: "list",
        valueName: "QUESTION=OPTION[,OPTION]",
        description: "Select option(s) for a question (repeatable).",
      },
      {
        name: "text",
        kind: "list",
        valueName: "QUESTION=TEXT",
        description: "Free-text answer for a question (repeatable).",
      },
      {
        name: "feedback",
        kind: "string",
        valueName: "TEXT",
        description: "Plan feedback when declining a plan.",
      },
      REQUEST_ID_OPTION,
    ],
    async run(context, parsed) {
      const options = parsed.options;
      if (typeof options.revision !== "number")
        throw new CliError("invalid-input", "--revision is required");
      const action = oneOf(
        options.action,
        ["answer", "approve-for-session", "decline", "deny", "cancel"] as const,
        "--action",
      );
      const answers = parseAnswers(options);
      // An `answer` with no answers is how an approval with no questions is
      // approved (7202 (retired)). Whether an empty answer suits this interaction is the
      // backend's call: it knows the questions and refuses a required one.
      if (action !== "answer" && answers.length > 0) {
        throw new CliError("invalid-input", "--choose/--text only apply to --action answer");
      }
      const { session, result, receipt, warnings } = await submit(
        context,
        "session.interaction.resolve",
        {
          sessionId: parsed.positionals.session,
          interactionId: parsed.positionals.interaction,
          expectedRevision: options.revision,
          action,
          ...(answers.length > 0 ? { answers } : {}),
          ...(options.feedback !== undefined ? { feedback: options.feedback } : {}),
        },
        options,
      );
      return {
        action: "session.interaction.resolve",
        result,
        receipt,
        warnings,
        connection: session.identity,
        human: receipt ? receiptLines(receipt) : ["resolved"],
      };
    },
  },
  {
    path: ["session", "interactions", "hold"],
    action: "session.interaction.hold",
    inputFields: { resume: "held" },
    summary: "Pause one pending interaction's countdown; --resume restarts a fresh window.",
    description:
      "The pause is enforced by the provider bridge: a paused request still ends at the 24-hour hold ceiling or the provider's own sooner limit (the moved expiresAt). An interaction with no countdown, or whose bridge predates pausing, is refused (exit 8). Nothing is answered.",
    positionals: [
      { name: "session", required: true },
      { name: "interaction", required: true },
    ],
    options: [
      {
        name: "resume",
        kind: "boolean",
        description: "Resume the countdown instead of pausing it.",
      },
      REQUEST_ID_OPTION,
    ],
    async run(context, parsed) {
      const held = parsed.options.resume !== true;
      const { session, result, receipt, warnings } = await submit(
        context,
        "session.interaction.hold",
        {
          sessionId: parsed.positionals.session,
          interactionId: parsed.positionals.interaction,
          held,
        },
        parsed.options,
      );
      return {
        action: "session.interaction.hold",
        result,
        receipt,
        warnings,
        connection: session.identity,
        human: receipt ? receiptLines(receipt) : [held ? "paused" : "resumed"],
      };
    },
  },
  {
    path: ["session", "transcript"],
    action: "session.transcript",
    summary: "Read a bounded transcript page; --follow polls for new messages.",
    description:
      "Pages are oldest-first and hold at most --limit messages (max 100). Pass the returned olderCursor as --before for earlier history. --follow --jsonl streams one record per new message by polling snapshots (a backend that supports it answers an unchanged transcript without resending it); it stops at --timeout or Ctrl+C and never affects the session.",
    positionals: [{ name: "session", required: true }],
    options: [
      {
        name: "limit",
        kind: "integer",
        valueName: "N",
        description: "Messages per page (default 30, max 100).",
      },
      {
        name: "before",
        kind: "string",
        valueName: "CURSOR",
        description: "Older page cursor from a previous read.",
      },
      {
        name: "follow",
        kind: "boolean",
        description: "Keep polling and print new messages (use --jsonl for machines).",
      },
      TIMEOUT_OPTION,
    ],
    jsonl: true,
    async run(context, parsed) {
      const session = await context.session();
      const input: Record<string, unknown> = { sessionId: parsed.positionals.session };
      if (parsed.options.limit !== undefined) input.limit = parsed.options.limit;
      if (parsed.options.before !== undefined) input.before = parsed.options.before;
      if (parsed.options.follow !== true) {
        if (context.global.output === "jsonl") {
          throw new CliError("invalid-input", "--jsonl needs --follow");
        }
        const page = await session.read<PublicTranscriptPage>("session.transcript", input);
        return {
          action: "session.transcript",
          result: page,
          connection: session.identity,
          human: [
            ...page.messages.flatMap((message) => [
              `[${message.role}] ${message.createdAt ?? ""} ${message.id}`,
              ...message.text.split("\n").map((line) => `  ${line}`),
              ...message.parts.map(
                (part) =>
                  `  <${part.type}${part.toolName ? ` ${part.toolName}` : ""}${part.status ? ` ${part.status}` : ""}>`,
              ),
            ]),
            ...(page.olderCursor ? [`older: --before ${page.olderCursor}`] : []),
          ],
        };
      }
      if (parsed.options.before !== undefined) {
        throw new CliError("invalid-input", "--follow reads the newest messages; drop --before");
      }
      const seen = new Set<string>();
      let lastToken: string | null = null;
      let emitted = 0;
      const emit = (record: Record<string, unknown>) => {
        if (context.global.output === "jsonl") context.io.stdout(`${JSON.stringify(record)}\n`);
        else if (context.global.output === "human" && record.type === "message") {
          const message = record.message as PublicTranscriptPage["messages"][number];
          context.io.stdout(`[${message.role}] ${message.text}\n`);
        }
      };
      try {
        await observe<never>(
          async () => {
            const answer = await session.read<PublicTranscriptPage | PublicTranscriptUnchanged>(
              "session.transcript",
              {
                ...input,
                limit: PUBLIC_API_LIMITS.transcriptMaxMessages,
                ...(lastToken !== null ? { knownToken: lastToken } : {}),
              },
            );
            if (isPublicTranscriptUnchanged(answer)) return { done: false };
            const page = answer;
            if (page.token !== null && page.token === lastToken) return { done: false };
            if (
              lastToken !== null &&
              page.messages.length > 0 &&
              !page.messages.some((m) => seen.has(m.id))
            ) {
              // Everything in the window is new: messages between polls may be
              // beyond the window. Say so instead of silently skipping them.
              emit({
                type: "gap",
                reason: "more new messages than one page; read history with --before",
              });
            }
            lastToken = page.token;
            for (const message of page.messages) {
              if (seen.has(message.id)) continue;
              seen.add(message.id);
              emitted += 1;
              emit({ type: "message", sessionId: page.sessionId, message });
            }
            if (seen.size > 10_000) seen.clear();
            return { done: false };
          },
          {
            timeoutMs: (parsed.options.timeout as number | undefined) ?? DEFAULT_WAIT_MS,
            signal: context.signal,
            ...observationClock(context.io),
          },
        );
      } catch (error) {
        if (!(error instanceof ObservationStopped)) throw error;
      }
      return {
        action: "session.transcript",
        result: { followed: true, emitted },
        connection: session.identity,
        human: [],
      };
    },
  },
];

export type { PublicReceipt };
