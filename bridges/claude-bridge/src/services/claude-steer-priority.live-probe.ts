// What a mid-turn message does to a command that is already running, on the
// real pinned Claude CLI. The bridge's steering (`claude-steer-delivery.ts`,
// `claude-steer-background.ts`) is built on these recordings.
//
// Credential-free: each scenario runs the CLI in a temporary home and
// configuration directory with non-essential traffic off, against a scripted
// loopback model. The model asks for a slow Bash call (or two), the probe
// writes a message into the turn while it runs, and the result says whether
// the command finished, what the model was sent, which result answered what,
// and what a reload of the conversation shows.
//
// Every step waits for what it depends on, never for a time counted from the
// start: the message for the command's own first line, the action for the CLI's
// `task_started` frame (before it, about 3 seconds in, the CLI refuses to move
// the command), the command's end for the step under test, and the end of the
// observation for the CLI to go quiet. A CLI that never gets there runs into
// one of the bounds below, and the outcome shows how far it came.
//
//   env -u CLAUDE_CLI_PATH bun src/services/claude-steer-priority.live-probe.ts
//   ... --write   records test-fixtures/claude-steer-priority.json again
//
// `claude-steer-priority.live.test.ts` runs it in the slow tier and compares
// with that fixture, so a CLI bump that changes any of this fails there.
import {
  getSessionMessages,
  query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refuseRealDataDirClaudeCli } from "./live-cli-guard.js";
import { claudeExecutableOptions } from "./session-manager-core.js";

export const STEER_PRIORITY_RESULT_SENTINEL = "__CLAUDE_STEER_PRIORITY_RESULT__";
export const STEER_PRIORITY_FIXTURE_PATH = join(
  import.meta.dir,
  "..",
  "..",
  "test-fixtures",
  "claude-steer-priority.json",
);

const PROMPT_UUID = "11111111-1111-4111-8111-111111111111";
const STEER_UUID = "22222222-2222-4222-8222-222222222222";
const STEER_TEXT = "STEER-MARK";
const EARLIER_UUID = "33333333-3333-4333-8333-333333333333";
const EARLIER_TEXT = "EARLIER-MARK";
const AGAIN_UUID = "44444444-4444-4444-8444-444444444444";
/** The command's shortest run. It then goes on until the probe lets it end. */
const COMMAND_SECONDS = 8;
/** How long the command has run when the message is written. */
const STEER_AFTER_MS = 1_000;
/** Silence after the last expected event, for whatever else the CLI may do. */
const QUIET_MS = 4_000;
// Bounds for a CLI that behaves differently. None is reached otherwise.
/** Act although the CLI never reported the command as a task. */
const ACT_BOUND_MS = 15_000;
/** Let the command end although the step under test never came. */
const RELEASE_BOUND_MS = 25_000;
/** Report what there is; inside the 90 seconds the test gives the whole probe. */
const SCENARIO_BOUND_MS = 75_000;

type Scenario = {
  /** Shell commands the scripted model asks for in one response. */
  batch: string[];
  priority: "now" | "next";
  /** What the probe does once the CLI can move the running first command. */
  act?:
    | "background"
    | "interrupt"
    | "interrupt-cancel-queued"
    // "Interrupt and send": the message is written once the interrupt is
    // answered. `withdraw` first takes back the message written before it.
    | "interrupt-then-send"
    | "withdraw-interrupt-then-send"
    // The same for a message that is already waiting: it and one written
    // before it are taken back together, and it is written again.
    | "take-back-interrupt-send-again"
    // The command is moved to the background, so the message is read, and is
    // then asked back.
    | "take-back-once-read";
  /**
   * The command runs in the continuation a finished background task starts,
   * which no message of the client asked for.
   */
  continuation?: true;
  disableBackgroundTasks?: true;
  /** Marked as the bridge marks agent mail, which the user did not write. */
  relayed?: true;
};

export type SteerPriorityOutcome = {
  /** The first command ran to its end (it writes a file last). */
  firstCommandFinished: boolean;
  /** What each command's tool result said, ids and paths removed. */
  toolResults: string[];
  /** The model was sent the message before the first command had ended. */
  steerReadBeforeCommandEnd: boolean;
  /** The message is written into a tool result, so it is read within the turn. */
  steerReadInsideToolResult: boolean;
  /** The most copies of the message any one model request held. */
  steerCopies: number;
  /** Each result: how it ended, and which of the two inputs it names. */
  results: Array<{ subtype: string; terminalReason: string | null; answers: string[] }>;
  /** The CLI's own record of the message, in order. */
  steerLifecycle: string[];
  /** With "send again": its record under the uuid it was sent again with. */
  againLifecycle?: string[];
  /** The control request's answer, or the error it threw. */
  act?: string;
  /** With `withdraw`: the CLI's record of the message written before the steer. */
  earlierLifecycle?: string[];
  /** With `withdraw`: the most copies of that message any one request held. */
  earlierCopies?: number;
  /** `getSessionMessages`, the bridge's reload path, returned the message. */
  reloadShowsSteer: boolean;
};

/** Written by the first command as it starts, in its working directory. */
const STARTED_FILE = "started";
/** While it exists, the first command does not end (for a minute at most). */
const HOLD_FILE = "hold";
/** The same for the background task that comes before a continuation. */
const HOLD_TASK_FILE = "hold-task";
const holdWhile = (file: string) =>
  `n=0; while [ -e ${file} ] && [ $n -lt 600 ]; do n=$((n+1)); sleep 0.1; done`;

const slow = `echo > ${STARTED_FILE}; sleep ${COMMAND_SECONDS}; ${holdWhile(HOLD_FILE)}; echo first > first; echo first-done`;

export const STEER_PRIORITY_SCENARIOS = {
  now: { batch: [slow], priority: "now" },
  "now, second call in the batch": { batch: [slow, "echo second-ran"], priority: "now" },
  next: { batch: [slow], priority: "next" },
  "next, command moved to the background": {
    batch: [slow],
    priority: "next",
    act: "background",
  },
  "next, moved while a later call needs its result": {
    batch: [slow, "cat first"],
    priority: "next",
    act: "background",
  },
  "next, background tasks disabled": {
    batch: [slow],
    priority: "next",
    act: "background",
    disableBackgroundTasks: true,
  },
  "next, relayed": { batch: [slow], priority: "next", relayed: true },
  "next, relayed, command moved to the background": {
    batch: [slow],
    priority: "next",
    act: "background",
    relayed: true,
  },
  "next, then interrupt": { batch: [slow], priority: "next", act: "interrupt" },
  "next, then interrupt and cancel queued": {
    batch: [slow],
    priority: "next",
    act: "interrupt-cancel-queued",
  },
  "interrupt, then next": { batch: [slow], priority: "next", act: "interrupt-then-send" },
  "earlier next withdrawn, interrupt, then next": {
    batch: [slow],
    priority: "next",
    act: "withdraw-interrupt-then-send",
  },
  "two waiting, both withdrawn, interrupt, then the second again": {
    batch: [slow],
    priority: "next",
    act: "take-back-interrupt-send-again",
  },
  "next, withdrawn once read": {
    batch: [slow],
    priority: "next",
    act: "take-back-once-read",
  },
  "continuation, interrupt, then next": {
    batch: [slow],
    priority: "next",
    act: "interrupt-then-send",
    continuation: true,
  },
} satisfies Record<string, Scenario>;

type Block = { type: string; [key: string]: unknown };

function modelResponse(blocks: Block[], model: string, call: number): Response {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const events: Array<{ type: string; [key: string]: unknown }> = [
    {
      type: "message_start",
      message: {
        id: `msg_fixture_${call}`,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    },
  ];
  blocks.forEach((block, index) => {
    const tool = block.type === "tool_use";
    events.push(
      {
        type: "content_block_start",
        index,
        content_block: tool ? { ...block, input: {} } : { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index,
        delta: tool
          ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
          : { type: "text_delta", text: block.text },
      },
      { type: "content_block_stop", index },
    );
  });
  const stop = blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn";
  events.push(
    { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage },
    { type: "message_stop" },
  );
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function contentBlocks(content: unknown): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? (content as Block[]) : [];
}

/** Only the newest message counts: a request repeats the whole conversation. */
function newestMessageHolds(messages: Array<{ content: unknown }>, text: string): boolean {
  return JSON.stringify(messages.at(-1)?.content ?? "").includes(text);
}

function normalizedToolResult(content: unknown): string {
  return (
    contentBlocks(content)
      .map((block) => String(block.text ?? ""))
      .join("\n")
      // The CLI appends its own reminders; a folded steer is one of them.
      .replace(/<system-reminder>[\s\S]*/, "")
      .trim()
      .replace(/ID: \w+/g, "ID: <id>")
      .replace(/\S*\/tasks\/\S+/g, "<output file>")
      .slice(0, 120)
  );
}

async function runScenario(scenario: Scenario): Promise<SteerPriorityOutcome> {
  const root = await mkdtemp(join(tmpdir(), "orkestrator-steer-priority-"));
  const config = join(root, "config");
  const cwd = join(root, "project");
  await mkdir(config);
  await mkdir(cwd);
  await writeFile(join(config, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));

  const deadline = Date.now() + SCENARIO_BOUND_MS;
  await writeFile(join(cwd, HOLD_FILE), "");
  await writeFile(join(cwd, HOLD_TASK_FILE), "");
  const commandEnded = () => existsSync(join(cwd, "first"));

  let calls = 0;
  let sessionId = "";
  const outcome: SteerPriorityOutcome = {
    firstCommandFinished: false,
    toolResults: [],
    steerReadBeforeCommandEnd: false,
    steerReadInsideToolResult: false,
    steerCopies: 0,
    results: [],
    steerLifecycle: [],
    reloadShowsSteer: false,
    ...(scenario.act === "withdraw-interrupt-then-send"
      ? { earlierLifecycle: [], earlierCopies: 0 }
      : {}),
    ...(scenario.act === "take-back-interrupt-send-again"
      ? { againLifecycle: [], earlierLifecycle: [], earlierCopies: 0 }
      : {}),
  };
  let commandAsked = false;
  let backgroundAsked = false;
  const toolResults = new Map<string, string>();
  let steerSeen = false;
  /** The CLI has registered the first command, so it can be moved. */
  let commandRegistered = false;
  /** The model was told that the moved command has ended. */
  let commandReported = false;
  /** A model request the CLI has not yet ended with a result. */
  let turnOpen = false;
  let lastActivityAt = Date.now();
  /** The last state the CLI reported for each message written into the turn. */
  const messageStates = new Map<string, string>();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(request) {
      if (new URL(request.url).pathname.endsWith("/count_tokens")) {
        return Response.json({ input_tokens: 1 });
      }
      const body = (await request.json()) as {
        model: string;
        messages: Array<{ role: string; content: unknown }>;
      };
      calls += 1;
      turnOpen = true;
      lastActivityAt = Date.now();
      const blocks = body.messages.flatMap((message) => contentBlocks(message.content));
      for (const block of blocks) {
        if (block.type === "tool_result") {
          toolResults.set(String(block.tool_use_id), normalizedToolResult(block.content));
        }
      }
      const copies = blocks.filter((block) => JSON.stringify(block).includes(STEER_TEXT));
      outcome.steerCopies = Math.max(outcome.steerCopies, copies.length);
      if (outcome.earlierCopies !== undefined) {
        const earlier = blocks.filter((block) => JSON.stringify(block).includes(EARLIER_TEXT));
        outcome.earlierCopies = Math.max(outcome.earlierCopies, earlier.length);
      }
      if (copies.length > 0 && !steerSeen) {
        steerSeen = true;
        outcome.steerReadBeforeCommandEnd = !commandEnded();
        outcome.steerReadInsideToolResult = copies.every((block) => block.type === "tool_result");
      }
      // The task before a continuation is reported while the command has not ended.
      if (commandEnded() && newestMessageHolds(body.messages, "<task-notification>")) {
        commandReported = true;
      }
      if (scenario.continuation && !backgroundAsked) {
        backgroundAsked = true;
        return modelResponse(
          [
            {
              type: "tool_use",
              id: "toolu_fixture_background",
              name: "Bash",
              input: {
                command: `sleep 2; ${holdWhile(HOLD_TASK_FILE)}`,
                description: "fixture",
                run_in_background: true,
              },
            },
          ],
          body.model,
          calls,
        );
      }
      const askNow = scenario.continuation
        ? JSON.stringify(blocks).includes("<task-notification>")
        : true;
      if (askNow && !commandAsked) {
        commandAsked = true;
        return modelResponse(
          scenario.batch.map((command, index) => ({
            type: "tool_use",
            id: `toolu_fixture_${index}`,
            name: "Bash",
            input: { command, description: "fixture" },
          })),
          body.model,
          calls,
        );
      }
      return modelResponse([{ type: "text", text: `reply ${calls}` }], body.model, calls);
    },
  });

  const input: SDKUserMessage[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const push = (text: string, uuid: string, priority?: "now" | "next") => {
    input.push({
      type: "user",
      message: { role: "user", content: [{ type: "text", text }] },
      parent_tool_use_id: null,
      uuid: uuid as SDKUserMessage["uuid"],
      ...(priority ? { priority, session_id: sessionId } : {}),
      ...(priority && scenario.relayed ? { isSynthetic: true } : {}),
    });
    messageStates.set(uuid, "written");
    wake?.();
  };
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    while (!closed) {
      const next = input.shift();
      if (next) yield next;
      else await new Promise<void>((resolve) => (wake = resolve));
    }
  }
  push("go", PROMPT_UUID);

  const control = query({
    prompt: prompt(),
    options: {
      cwd,
      ...claudeExecutableOptions(),
      settingSources: [],
      model: "claude-sonnet-4-6",
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        CLAUDE_CONFIG_DIR: config,
        ANTHROPIC_BASE_URL: server.url.origin,
        ANTHROPIC_API_KEY: "fixture-only",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_AUTOUPDATER: "1",
        ENABLE_CLAUDEAI_MCP_SERVERS: "false",
        ENABLE_TOOL_SEARCH: "false",
        ...(scenario.disableBackgroundTasks ? { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" } : {}),
      },
    },
  });

  /** Waits for the message until `giveUpAt` only: the command is held meanwhile. */
  async function act(giveUpAt: number): Promise<void> {
    if (!scenario.act) return;
    try {
      if (scenario.act === "background") {
        outcome.act = String(await control.backgroundTasks("toolu_fixture_0"));
        return;
      }
      // In the SDK's runtime but not its declarations, like `cancelQueued`.
      const takeBack = (uuid: string): Promise<boolean> =>
        (
          control as unknown as { cancelAsyncMessage: (uuid: string) => Promise<boolean> }
        ).cancelAsyncMessage(uuid);
      if (scenario.act === "take-back-once-read") {
        // Not moved, the command keeps the message unread for as long as it is held.
        const moved = await control.backgroundTasks("toolu_fixture_0");
        while (moved && !steerSeen && Date.now() < giveUpAt) await Bun.sleep(5);
        if (!steerSeen) {
          outcome.act = `not read while the command ran; moved: ${String(moved)}`;
          return;
        }
        outcome.act = `withdrawn: ${String(await takeBack(STEER_UUID))}`;
        return;
      }
      let withdrawn = "";
      if (scenario.act === "withdraw-interrupt-then-send") {
        withdrawn = `withdrawn: ${String(await takeBack(EARLIER_UUID))}; `;
      } else if (scenario.act === "take-back-interrupt-send-again") {
        const both = await Promise.all([takeBack(STEER_UUID), takeBack(EARLIER_UUID)]);
        withdrawn = `withdrawn: ${both.join(",")}; `;
      }
      // `cancelQueued` is in the SDK's runtime but not its declarations.
      const interrupt = control.interrupt.bind(control) as (options?: {
        cancelQueued: boolean;
      }) => Promise<{ still_queued?: string[]; cancelled?: string[] } | undefined>;
      const receipt = await interrupt(
        scenario.act === "interrupt-cancel-queued" ? { cancelQueued: true } : undefined,
      );
      const names = (uuids?: string[]) => (uuids ?? []).map(inputName).join(",") || "none";
      if (scenario.act.endsWith("then-send")) push(STEER_TEXT, STEER_UUID, scenario.priority);
      if (scenario.act.endsWith("send-again")) push(STEER_TEXT, AGAIN_UUID, scenario.priority);
      outcome.act = `${withdrawn}still queued: ${names(receipt?.still_queued)}; cancelled: ${names(receipt?.cancelled)}`;
    } catch (error) {
      outcome.act = `threw: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  const until = async (reached: () => boolean, bound = deadline): Promise<void> => {
    while (!reached() && Date.now() < Math.min(bound, deadline)) await Bun.sleep(25);
  };
  const queued = (uuid: string) => (messageStates.get(uuid) ?? "written") !== "written";
  const settled = () =>
    Array.from(messageStates).every(
      // The prompt was not written into a running turn, so its state is not awaited.
      ([uuid, state]) => uuid === PROMPT_UUID || state === "completed" || state === "cancelled",
    );

  async function drive(): Promise<void> {
    await until(() => existsSync(join(cwd, STARTED_FILE)));
    const startedAt = Date.now();
    const releaseBy = startedAt + RELEASE_BOUND_MS;
    const sendsLater = scenario.act?.endsWith("then-send") === true;
    if (scenario.act === "take-back-interrupt-send-again") {
      await Bun.sleep(STEER_AFTER_MS / 2);
      push(EARLIER_TEXT, EARLIER_UUID, scenario.priority);
      await until(() => queued(EARLIER_UUID), startedAt + ACT_BOUND_MS);
    }
    await Bun.sleep(Math.max(0, startedAt + STEER_AFTER_MS - Date.now()));
    const writesFirst = !sendsLater || scenario.act === "withdraw-interrupt-then-send";
    const first = sendsLater ? EARLIER_UUID : STEER_UUID;
    if (writesFirst) {
      push(sendsLater ? EARLIER_TEXT : STEER_TEXT, first, scenario.priority);
      await until(() => queued(first), startedAt + ACT_BOUND_MS);
    }
    // With background tasks disabled the CLI reports none and refuses at any time.
    if (!scenario.disableBackgroundTasks) {
      await until(() => commandRegistered, startedAt + ACT_BOUND_MS);
    }
    // An action the CLI never answers must not keep the command from ending.
    if (scenario.act) await Promise.race([act(releaseBy), until(() => false, releaseBy)]);

    // The command may end once the step under test is over. Where nothing makes
    // the CLI read the message early, that is its shortest run.
    const readsEarly =
      scenario.act !== undefined &&
      scenario.act !== "interrupt-cancel-queued" &&
      !scenario.disableBackgroundTasks;
    // The turn that reads it ends first, so the report of a moved command starts
    // a turn of its own.
    await until(() => !readsEarly || (steerSeen && !turnOpen), releaseBy);
    await rm(join(cwd, HOLD_FILE), { force: true });

    // An interrupted command that survived would end by now, so look after it.
    await until(() => Date.now() >= startedAt + COMMAND_SECONDS * 1_000);
    const moved = () => /backgrounded/.test(toolResults.get("toolu_fixture_0") ?? "");
    await until(() => settled() && !turnOpen && (!moved() || commandReported));
    lastActivityAt = Date.now();
    await until(() => !turnOpen && Date.now() - lastActivityAt >= QUIET_MS);
  }

  const consume = async () => {
    for await (const message of control) {
      lastActivityAt = Date.now();
      const frame = message as SDKMessage | { type: "command_lifecycle"; [key: string]: unknown };
      if ("session_id" in frame && typeof frame.session_id === "string")
        sessionId = frame.session_id;
      if (
        frame.type === "system" &&
        frame.subtype === "task_started" &&
        frame.tool_use_id === "toolu_fixture_0"
      ) {
        commandRegistered = true;
      } else if (frame.type === "command_lifecycle") {
        messageStates.set(String(frame.command_uuid), String(frame.state));
        if (frame.command_uuid === STEER_UUID) outcome.steerLifecycle.push(String(frame.state));
        if (frame.command_uuid === AGAIN_UUID) outcome.againLifecycle?.push(String(frame.state));
        if (frame.command_uuid === EARLIER_UUID)
          outcome.earlierLifecycle?.push(String(frame.state));
      } else if (frame.type === "result") {
        turnOpen = false;
        // The task before a continuation ends only after the turn that started it.
        await rm(join(cwd, HOLD_TASK_FILE), { force: true });
        const result = frame as { terminal_reason?: string; user_message_uuids?: string[] };
        outcome.results.push({
          subtype: frame.subtype,
          terminalReason: result.terminal_reason ?? null,
          answers: (result.user_message_uuids ?? []).map(inputName),
        });
      }
    }
  };

  try {
    await Promise.race([drive(), consume()]);
    if (!existsSync(join(cwd, STARTED_FILE))) {
      throw new Error("The CLI never started the scripted command");
    }
    outcome.firstCommandFinished = commandEnded();
    outcome.toolResults = scenario.batch.map(
      (_, index) => toolResults.get(`toolu_fixture_${index}`) ?? "(none)",
    );
    process.env.CLAUDE_CONFIG_DIR = config;
    const sdkMessages = await getSessionMessages(sessionId, { dir: cwd });
    outcome.reloadShowsSteer = JSON.stringify(
      sdkMessages.filter((message) => message.type === "user"),
    ).includes(STEER_TEXT);
    return outcome;
  } finally {
    closed = true;
    wake?.();
    control.close();
    await server.stop(true);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function inputName(uuid: string): string {
  if (uuid === PROMPT_UUID) return "prompt";
  if (uuid === STEER_UUID) return "steer";
  if (uuid === AGAIN_UUID) return "steer again";
  return uuid === EARLIER_UUID ? "earlier" : "other";
}

export async function runSteerPriorityProbe(): Promise<{
  scenarios: Record<string, SteerPriorityOutcome>;
}> {
  // Each scenario mostly sleeps. `CLAUDE_CONFIG_DIR` is process-wide and only
  // the reload read uses it, so every scenario runs in its own process.
  const entries = await Promise.all(
    Object.keys(STEER_PRIORITY_SCENARIOS).map(async (name) => {
      const child = Bun.spawn([process.execPath, import.meta.path, "--scenario", name], {
        env: process.env,
        stdout: "pipe",
        stderr: "inherit",
      });
      const stdout = await new Response(child.stdout).text();
      if ((await child.exited) !== 0) throw new Error(`Scenario "${name}" failed`);
      const line = stdout.split("\n").find((item) => item.startsWith("{"));
      if (!line) throw new Error(`Scenario "${name}" printed no result`);
      return [name, JSON.parse(line) as SteerPriorityOutcome] as const;
    }),
  );
  return { scenarios: Object.fromEntries(entries) };
}

if (import.meta.main) {
  refuseRealDataDirClaudeCli();
  const only = process.argv.indexOf("--scenario");
  if (only !== -1) {
    const scenario = STEER_PRIORITY_SCENARIOS[
      process.argv[only + 1] as keyof typeof STEER_PRIORITY_SCENARIOS
    ] as Scenario | undefined;
    if (!scenario) throw new Error("Unknown scenario");
    console.log(JSON.stringify(await runScenario(scenario)));
    process.exit(0);
  }
  const result = await runSteerPriorityProbe();
  if (process.argv.includes("--write")) {
    const previous = existsSync(STEER_PRIORITY_FIXTURE_PATH)
      ? (JSON.parse(await readFile(STEER_PRIORITY_FIXTURE_PATH, "utf8")) as object)
      : {};
    await writeFile(
      STEER_PRIORITY_FIXTURE_PATH,
      `${JSON.stringify({ ...previous, ...result }, null, 2)}\n`,
    );
  }
  console.log(`${STEER_PRIORITY_RESULT_SENTINEL}${JSON.stringify(result)}`);
  process.exit(0);
}
