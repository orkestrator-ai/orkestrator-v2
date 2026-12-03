// Whether a mid-turn message the bridge marks `isSynthetic: true` (a relayed
// agent-mail steer, `steerClaudeSession`'s `relayed` option) survives a
// rollout reload, on the real pinned Claude CLI.
//
// Credential-free: the CLI runs in a temporary home and configuration
// directory with non-essential traffic off, against a deterministic loopback
// model that asks for one Bash call that writes a file, so the CLI asks
// `canUseTool`. While it waits, the probe writes a mid-turn message into the
// turn, then denies the call so nothing runs. It does this twice, once plain and once `isSynthetic`, and
// reports what the SDK's `getSessionMessages` (the bridge's reload path) and
// the raw rollout hold for each.
//
// At 2.1.335 both reach the model, but the synthetic one is written with
// `isMeta: true` and `getSessionMessages` leaves it out, so a reload loses
// it; that is why the bridge's `relayed` option stays off for agent mail.
//
//   CLAUDE_CLI_PATH=<managed claude> bun src/services/claude-synthetic-steer.live-probe.ts
import {
  getSessionMessages,
  query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeExecutableOptions } from "./session-manager-core.js";

export const SYNTHETIC_STEER_RESULT_SENTINEL = "__CLAUDE_SYNTHETIC_STEER_RESULT__";

function modelResponse(toolUse: boolean, model: string): Response {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const block = toolUse
    ? { type: "tool_use", id: "toolu_fixture_0", name: "Bash", input: {} }
    : { type: "text", text: "" };
  const delta = toolUse
    ? { type: "input_json_delta", partial_json: JSON.stringify({ command: "touch fixture-file" }) }
    : { type: "text_delta", text: "done" };
  const events: Array<[string, unknown]> = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_fixture",
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage,
        },
      },
    ],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: block }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: toolUse ? "tool_use" : "end_turn", stop_sequence: null },
        usage,
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ];
  return new Response(
    events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

interface RunResult {
  synthetic: boolean;
  /** The steer text reached the model in a later request. */
  reachedModel: boolean;
  /** `getSessionMessages` returned a user message holding the steer text. */
  inSessionMessages: boolean;
  /** The raw rollout has a line holding the steer text. */
  inRollout: boolean;
  /** That line is marked `isMeta: true`. */
  rolloutIsMeta: boolean;
}

async function run(synthetic: boolean): Promise<RunResult> {
  const root = await mkdtemp(join(tmpdir(), "claude-synthetic-steer-"));
  const configDir = join(root, "config");
  const cwd = join(root, "project");
  await mkdir(configDir);
  await mkdir(cwd);
  await writeFile(
    join(configDir, ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: true }),
  );
  const steerText = `STEER-${synthetic ? "SYNTHETIC" : "PLAIN"}-${Date.now()}`;
  let reachedModel = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 4 * 1024 * 1024,
    async fetch(request) {
      if (new URL(request.url).pathname.endsWith("/count_tokens"))
        return Response.json({ input_tokens: 1 });
      const raw = await request.text();
      if (raw.includes(steerText)) reachedModel = true;
      const body = JSON.parse(raw) as {
        model: string;
        messages: Array<{ role: string; content: unknown }>;
      };
      const asked = body.messages.some(
        (message) =>
          message.role === "assistant" &&
          Array.isArray(message.content) &&
          message.content.some((block: { type?: string }) => block.type === "tool_use"),
      );
      return modelResponse(!asked, body.model);
    },
  });
  const queue: SDKUserMessage[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const push = (message: SDKUserMessage) => {
    queue.push(message);
    wake?.();
  };
  const prompt: AsyncIterable<SDKUserMessage> = {
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        const next = queue.shift();
        if (next) {
          yield next;
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
  let sessionId = "";
  let exited: Promise<void> = Promise.resolve();
  push({
    type: "user",
    message: { role: "user", content: "Run the fixture command." },
    parent_tool_use_id: null,
    session_id: "",
  });
  const control = query({
    prompt,
    options: {
      cwd,
      ...claudeExecutableOptions(),
      spawnClaudeCodeProcess: (options) => {
        const child = spawn(options.command, options.args, {
          cwd: options.cwd,
          env: options.env,
          signal: options.signal,
          stdio: ["pipe", "pipe", "ignore"],
        });
        exited = new Promise((resolve) => {
          child.once("exit", () => resolve());
          child.once("error", () => resolve());
        });
        return child;
      },
      settingSources: [],
      model: "claude-sonnet-4-6",
      maxTurns: 4,
      permissionMode: "default",
      canUseTool: async () => {
        // The turn is running: write the steer the way the bridge does.
        push({
          type: "user",
          message: { role: "user", content: [{ type: "text", text: steerText }] },
          parent_tool_use_id: null,
          priority: "now",
          uuid: crypto.randomUUID() as SDKUserMessage["uuid"],
          session_id: sessionId,
          ...(synthetic ? { isSynthetic: true } : {}),
        });
        await Bun.sleep(500);
        return { behavior: "deny", message: "Fixture: denied." };
      },
      env: {
        PATH: process.env.PATH,
        HOME: root,
        CLAUDE_CONFIG_DIR: configDir,
        ANTHROPIC_BASE_URL: server.url.origin,
        ANTHROPIC_API_KEY: "fixture-only",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_AUTOUPDATER: "1",
        ENABLE_CLAUDEAI_MCP_SERVERS: "false",
        ENABLE_TOOL_SEARCH: "false",
      },
    },
  });
  try {
    const deadline = Date.now() + 45_000;
    let results = 0;
    for await (const message of control as AsyncIterable<SDKMessage>) {
      if (message.type === "system" && message.subtype === "init") sessionId = message.session_id;
      if (message.type === "result") {
        results += 1;
        // The steer can ride the first turn or start its own.
        if (reachedModel || results >= 2 || Date.now() > deadline) break;
      }
    }
  } finally {
    closed = true;
    wake?.();
    control.close();
    await exited;
    await server.stop(true);
  }
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  let inSessionMessages = false;
  try {
    const messages = await getSessionMessages(sessionId, { dir: cwd });
    inSessionMessages = messages.some(
      (message) => message.type === "user" && JSON.stringify(message.message).includes(steerText),
    );
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
  let inRollout = false;
  let rolloutIsMeta = false;
  const projects = join(configDir, "projects");
  for (const project of await readdir(projects).catch(() => [] as string[])) {
    const file = join(projects, project, `${sessionId}.jsonl`);
    const text = await readFile(file, "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (!line.includes(steerText)) continue;
      inRollout = true;
      if (/"isMeta":\s*true/.test(line)) rolloutIsMeta = true;
    }
  }
  await rm(root, { recursive: true, force: true });
  return { synthetic, reachedModel, inSessionMessages, inRollout, rolloutIsMeta };
}

async function main(): Promise<void> {
  const plain = await run(false);
  const synthetic = await run(true);
  process.stdout.write(
    `${SYNTHETIC_STEER_RESULT_SENTINEL}${JSON.stringify({ plain, synthetic })}\n`,
  );
}

if (import.meta.main) {
  main().then(
    () => process.exit(0),
    (error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
      );
      process.exit(1);
    },
  );
}
