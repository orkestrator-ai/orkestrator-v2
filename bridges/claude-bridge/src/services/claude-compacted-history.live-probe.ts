// Whether a conversation the real CLI compacted still pages back to its
// first prompt through the bridge's own reader (`earlier-history.ts`).
//
// The reader depends on how the CLI writes a compaction: which record the
// boundary names as its logical parent, which kept messages it lists, and
// which of those reach the rollout. None of that is documented, and rollouts
// written by a test only repeat what the test believes. At 2.1.341 and
// 2.1.354 the logical parent of a compaction in the middle of a turn is a
// hook outcome, which the CLI holds in memory and never records.
//
// Credential-free and free of charge: the CLI runs in a temporary home and
// configuration directory with non-essential traffic off, against a
// deterministic loopback model. That model asks for Bash calls and reports a
// nearly full context after some of them, so the CLI compacts mid-turn; a
// `/compact` between turns follows. The output counts records and names no
// content.
//
// The same compactions show that the project notes the bridge's hooks answer
// with (`compaction-notes.ts`) reach the next request whole. Claude Code cuts
// one hook's text at an undocumented length, so they are longer than that.
//
// A `CLAUDE_CLI_PATH` inside the real data directory is refused
// (`live-cli-guard.ts`), so point it at a throwaway install:
//
//   CLAUDE_CLI_PATH=<throwaway claude> bun src/services/claude-compacted-history.live-probe.ts
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionState } from "../types/index.js";
import { compactionNotes } from "@orkestrator/protocol/compaction-notes";
import { setClaudeHomeForTesting } from "./claude-home.js";
import { compactionNotes as heldNotes, compactionNotesHooks } from "./compaction-notes.js";
import { earlierHistoryFor, noteHydratedTranscriptStart } from "./earlier-history.js";
import { refuseRealDataDirClaudeCli } from "./live-cli-guard.js";
import { claudeExecutableOptions } from "./session-manager-core.js";
import { readPersistedSessionMessages } from "./session-manager-persistence.js";
import { resetTranscriptEpoch } from "./transcript-revision.js";

export const COMPACTED_HISTORY_RESULT_SENTINEL = "__CLAUDE_COMPACTED_HISTORY_RESULT__";

export interface CompactedHistoryResult {
  compactions: Array<{
    trigger: string;
    logicalParentRecorded: boolean;
    keptMessagesListed: number;
    keptMessagesRecorded: number;
  }>;
  /** Rows each earlier block served, newest block first. */
  blocks: number[];
  /** The last block read is the start of the conversation. */
  reachedStart: boolean;
  /** Prompts and tool calls the probe sent that no loaded row holds. */
  missing: string[];
  /** Row ids served more than once. */
  duplicateRows: number;
  /** Requests after the first compaction, and how many held every line of the notes. */
  notes: { requests: number; whole: number; linesPerRequest: number[] };
  /** Whether any frame the CLI sent carried the notes. */
  notesInFrames: boolean;
}

interface RolloutRecord {
  uuid?: string;
  subtype?: string;
  logicalParentUuid?: string;
  compactMetadata?: { trigger?: string; preservedMessages?: { allUuids?: string[] } };
}

const FIRST_PROMPT = "PROBE-PROMPT-ONE run the fixture commands.";
const SECOND_PROMPT = "PROBE-PROMPT-TWO answer briefly.";
/** Tool calls of the first turn; the context is reported full after these ones. */
const TOOL_CALLS = 6;
/** More than any model's context window, so the CLI compacts at once. */
const FULL_CONTEXT_TOKENS = 990_000;
const FULL_AFTER = new Set([2, 4]);
const WAIT_MS = 60_000;
/** Longer than one hook's text may be, so it takes several. */
const NOTE_LINES = 900;
const NOTES = compactionNotes({
  content: Array.from({ length: NOTE_LINES }, (_, line) => `PROBE-NOTE ${line} of the notes.`).join(
    "\n",
  ),
  revision: 1,
})!;

function modelResponse(model: string, id: string, toolCall: number | undefined, full: boolean) {
  const usage = { input_tokens: full ? FULL_CONTEXT_TOKENS : 1_000, output_tokens: 10 };
  const block =
    toolCall === undefined
      ? { type: "text", text: "" }
      : { type: "tool_use", id: `toolu_probe_${toolCall}`, name: "Bash", input: {} };
  const delta =
    toolCall === undefined
      ? { type: "text_delta", text: "done" }
      : {
          type: "input_json_delta",
          partial_json: JSON.stringify({ command: `echo probe-${toolCall}` }),
        };
  const events: Array<[string, unknown]> = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id,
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
        delta: {
          stop_reason: toolCall === undefined ? "end_turn" : "tool_use",
          stop_sequence: null,
        },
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

const userMessage = (content: string): SDKUserMessage => ({
  type: "user",
  message: { role: "user", content: [{ type: "text", text: content }] },
  parent_tool_use_id: null,
  session_id: "",
});

async function main(): Promise<void> {
  refuseRealDataDirClaudeCli();
  const root = await mkdtemp(join(tmpdir(), "claude-compacted-history-"));
  const configDir = join(root, "config");
  const cwd = join(root, "project");
  await mkdir(configDir);
  await mkdir(cwd);
  await writeFile(
    join(configDir, ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: true }),
  );
  let issued = 0;
  let responses = 0;
  let compacted = false;
  let notesInFrames = false;
  const linesPerRequest: number[] = [];
  const probeSession = { id: "probe" };
  heldNotes.hold(probeSession.id, NOTES);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 16 * 1024 * 1024,
    async fetch(request) {
      if (new URL(request.url).pathname.endsWith("/count_tokens"))
        return Response.json({ input_tokens: 1_000 });
      const body = (await request.json()) as {
        model: string;
        stream?: boolean;
        tools?: unknown[];
        messages: Array<{ role: string; content: unknown }>;
      };
      const id = `msg_probe_${(responses += 1)}`;
      const last = JSON.stringify(body.messages.at(-1)?.content ?? "");
      if (!body.stream) {
        return Response.json({
          id,
          type: "message",
          role: "assistant",
          model: body.model,
          content: [{ type: "text", text: "summary" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1_000, output_tokens: 1 },
        });
      }
      // The CLI's own request for a compaction summary is answered with text.
      const summarizing = /<summary>|CRITICAL: Respond with TEXT/i.test(last);
      if (summarizing) compacted = true;
      else if (compacted && body.tools?.length) {
        const lines = JSON.stringify(body.messages).match(/PROBE-NOTE \d+ of the notes/g) ?? [];
        linesPerRequest.push(new Set(lines).size);
      }
      if (summarizing || issued >= TOOL_CALLS || !body.tools?.length)
        return modelResponse(body.model, id, undefined, false);
      issued += 1;
      return modelResponse(body.model, id, issued, FULL_AFTER.has(issued));
    },
  });
  const environment = {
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
  };
  let turnEnded = Promise.withResolvers<void>();
  let exited: Promise<void> = Promise.resolve();
  let sessionId = "";
  const prompt: AsyncIterable<SDKUserMessage> = {
    async *[Symbol.asyncIterator]() {
      for (const text of [FIRST_PROMPT, "/compact", SECOND_PROMPT]) {
        turnEnded = Promise.withResolvers<void>();
        yield userMessage(text);
        await turnEnded.promise;
      }
    },
  };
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
      model: "claude-opus-5-6",
      permissionMode: "default",
      allowedTools: ["Bash"],
      // The bridge registers hooks around every tool call; without one, the
      // logical parent happens to be recorded and the probe proves less.
      hooks: {
        PreToolUse: [{ hooks: [async () => ({})] }],
        PostToolUse: [{ hooks: [async () => ({})] }],
        SessionStart: [{ matcher: "compact", hooks: compactionNotesHooks(probeSession) }],
      },
      env: environment,
    },
  });
  const timer = setTimeout(() => control.close(), WAIT_MS);
  process.once("SIGTERM", () => {
    control.close();
    process.exit(143);
  });
  try {
    let turns = 0;
    for await (const message of control) {
      if ("session_id" in message && message.session_id) sessionId = message.session_id;
      if (JSON.stringify(message).includes("PROBE-NOTE")) notesInFrames = true;
      if (message.type === "result") {
        turns += 1;
        turnEnded.resolve();
      }
    }
    await exited;
    if (turns < 3) throw new Error(`Only ${turns} of 3 turns ended`);

    // The same reads a hydrated session makes, on the rollout just written.
    process.env.CLAUDE_CONFIG_DIR = configDir;
    process.env.CWD = cwd;
    setClaudeHomeForTesting(root);
    const session = {
      id: "probe",
      sdkSessionId: sessionId,
      status: "idle",
      messages: [],
      createdAt: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
    } as unknown as SessionState;
    const read = await readPersistedSessionMessages(session);
    if (!read) throw new Error("The rollout did not hydrate");
    session.messages = read.messages;
    resetTranscriptEpoch(session);
    noteHydratedTranscriptStart(session, read.firstRecord);
    const rows = [...session.messages];
    const blocks: number[] = [];
    let reachedStart = false;
    const earlier = earlierHistoryFor(session, session.transcriptEpoch!);
    for (let ordinal = 1; earlier; ordinal += 1) {
      const block = await earlier.read(ordinal);
      if (!block) break;
      blocks.push(block.messages.length);
      rows.unshift(...(block.messages as typeof rows));
      if (block.hasEarlier) continue;
      reachedStart = true;
      break;
    }
    const loaded = JSON.stringify(rows);
    const sent = [
      "PROBE-PROMPT-ONE",
      ...Array.from({ length: TOOL_CALLS }, (_, index) => `toolu_probe_${index + 1}`),
      "PROBE-PROMPT-TWO",
    ];
    const projects = join(configDir, "projects");
    const file = (await readdir(projects, { recursive: true })).find((name) =>
      name.endsWith(`${sessionId}.jsonl`),
    )!;
    const records = (await readFile(join(projects, file), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RolloutRecord);
    const recorded = new Set(records.map((record) => record.uuid));
    const result: CompactedHistoryResult = {
      compactions: records
        .filter((record) => record.subtype === "compact_boundary")
        .map((record) => {
          const kept = record.compactMetadata?.preservedMessages?.allUuids ?? [];
          return {
            trigger: String(record.compactMetadata?.trigger),
            logicalParentRecorded: recorded.has(record.logicalParentUuid),
            keptMessagesListed: kept.length,
            keptMessagesRecorded: kept.filter((uuid) => recorded.has(uuid)).length,
          };
        }),
      blocks,
      reachedStart,
      missing: sent.filter((marker) => !loaded.includes(marker)),
      duplicateRows: rows.length - new Set(rows.map((row) => row.id)).size,
      notes: {
        requests: linesPerRequest.length,
        whole: linesPerRequest.filter((lines) => lines === NOTE_LINES).length,
        linesPerRequest,
      },
      notesInFrames,
    };
    process.stdout.write(`${COMPACTED_HISTORY_RESULT_SENTINEL}${JSON.stringify(result)}\n`);
  } finally {
    clearTimeout(timer);
    control.close();
    await exited;
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

// Only as a script: the test imports the sentinel from this module.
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
