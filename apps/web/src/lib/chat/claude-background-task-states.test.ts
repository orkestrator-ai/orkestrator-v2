/**
 * Settled rows split from the live tail (efficiency plan item 2004, U-7).
 *
 * The background-task decoration and the pinned-agent extraction each run on
 * every projection update. A settled row whose source object and inputs are
 * unchanged must keep last pass's result without its parts being read again,
 * while a row whose task changed, a replaced (`revisedMessages`) row and the
 * live row are still processed.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { ClaudeBackgroundTask } from "@/lib/claude-types";
import { applyClaudeBackgroundTaskStates } from "./claude-background-task-states";
import { pinNativeAgentParts } from "./native-agent-pinning";
import { normalizeNativeMessages } from "./native-message-adapters";
import type { NativeMessage } from "./native-message-types";
import { resetTranscriptPassCounters, transcriptPassCounters } from "./transcript-pass-counters";

const AT = "2026-12-05T10:00:00.000Z";
const SETTLED = "2026-12-05T10:01:00.000Z";
const LATER = "2026-12-05T10:05:00.000Z";

function user(id: string, content: string, createdAt = AT): NativeMessage {
  return { id, role: "user", content, createdAt, parts: [{ type: "text", content }] };
}

function live(text: string): NativeMessage {
  return {
    id: "live",
    role: "assistant",
    content: text,
    createdAt: LATER,
    parts: [{ type: "text", content: text }],
  };
}

function launchRow(id: string, toolUseId: string, description = "Review"): NativeMessage {
  return {
    id,
    role: "assistant",
    content: "",
    createdAt: AT,
    parts: [
      {
        type: "tool-invocation",
        content: "",
        toolName: "Bash",
        toolUseId,
        toolArgs: { command: "bun run dev", description, run_in_background: true },
        toolState: "success",
        createdAt: AT,
      },
    ],
  };
}

/** The snapshot, decoded afresh each time as a state poll does. */
function tasks(status: ClaudeBackgroundTask["status"]): Record<string, ClaudeBackgroundTask> {
  return {
    "task-1": {
      id: "task-1",
      toolUseId: "toolu-1",
      description: "Review",
      status,
      startedAt: Date.parse(AT),
      ...(status === "completed" ? { endedAt: Date.parse(SETTLED) } : {}),
    },
  };
}

beforeEach(resetTranscriptPassCounters);

describe("background-task decoration of settled rows", () => {
  test("a settled row with an unchanged task is read and decorated once", () => {
    const launch = launchRow("launch", "toolu-1");
    const prompt = user("prompt", "Now summarise");
    const first = applyClaudeBackgroundTaskStates(
      [launch, prompt, live("one")],
      tasks("completed"),
    );
    expect(transcriptPassCounters).toEqual({
      taskRowsScanned: 3,
      taskRowsDecorated: 1,
      pinRowsExtracted: 0,
    });
    resetTranscriptPassCounters();

    let latest = first;
    for (const text of ["one two", "one two three", "one two three four"]) {
      latest = applyClaudeBackgroundTaskStates([launch, prompt, live(text)], tasks("completed"));
    }
    // Only the live row, a new object each time, is read; nothing is decorated.
    expect(transcriptPassCounters.taskRowsScanned).toBe(3);
    expect(transcriptPassCounters.taskRowsDecorated).toBe(0);
    expect(latest[0]).toBe(first[0]!);
    expect(latest[0]).not.toBe(launch);
    const part = latest[0]!.parts[0]!;
    expect(part.type === "tool-invocation" && part.backgroundTask?.status).toBe("completed");
  });

  test("a settled row whose task changed is decorated again", () => {
    const launch = launchRow("launch", "toolu-1");
    const running = applyClaudeBackgroundTaskStates([launch, live("one")], tasks("running"));
    resetTranscriptPassCounters();

    const settled = applyClaudeBackgroundTaskStates([launch, live("one two")], tasks("completed"));
    expect(transcriptPassCounters.taskRowsScanned).toBe(1);
    expect(transcriptPassCounters.taskRowsDecorated).toBe(1);
    expect(settled[0]).not.toBe(running[0]!);
    const part = settled[0]!.parts[0]!;
    expect(part.type === "tool-invocation" && part.agentState).toBe("finished");
    expect(part.type === "tool-invocation" && part.backgroundTask?.settledAt).toBe(SETTLED);
  });

  test("a replaced source row is read and decorated afresh", () => {
    const launch = launchRow("launch", "toolu-1");
    applyClaudeBackgroundTaskStates([launch, live("one")], tasks("completed"));
    resetTranscriptPassCounters();

    // A `revisedMessages` copy of the same row: a new object, new content.
    const revised = launchRow("launch", "toolu-1", "Review, revised");
    const next = applyClaudeBackgroundTaskStates([revised, live("one")], tasks("completed"));
    expect(transcriptPassCounters.taskRowsScanned).toBe(2);
    expect(transcriptPassCounters.taskRowsDecorated).toBe(1);
    const part = next[0]!.parts[0]!;
    expect(part.type === "tool-invocation" && part.toolArgs?.description).toBe("Review, revised");
  });

  test("a pending sub-agent launch follows the turn settling", () => {
    const launch: NativeMessage = {
      id: "agent",
      role: "assistant",
      content: "",
      createdAt: LATER,
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Task",
          toolUseId: "toolu-agent",
          toolArgs: { description: "Review" },
          toolState: "pending",
          createdAt: LATER,
        },
      ],
    };
    const agentState = (rows: NativeMessage[]) => {
      const part = rows[0]!.parts[0]!;
      return part.type === "tool-invocation" ? part.agentState : undefined;
    };
    const running = applyClaudeBackgroundTaskStates([launch], {}, { turnSettled: false });
    expect(agentState(running)).toBe("active");
    expect(agentState(applyClaudeBackgroundTaskStates([launch], {}, { turnSettled: false }))).toBe(
      "active",
    );
    expect(agentState(applyClaudeBackgroundTaskStates([launch], {}, { turnSettled: true }))).toBe(
      "ended",
    );
  });
});

describe("pinned-agent extraction of settled rows", () => {
  const derive = (rows: NativeMessage[]) =>
    pinNativeAgentParts(
      normalizeNativeMessages(applyClaudeBackgroundTaskStates(rows, tasks("completed"))),
    );

  test("a settled row's parts are extracted once while the live row streams", () => {
    const launch = launchRow("launch", "toolu-1");
    const prompt = user("prompt", "Now summarise", SETTLED);
    const first = derive([launch, prompt, live("one")]);
    expect(first.some((row) => row.id === "prompt:settled-agents")).toBe(true);
    resetTranscriptPassCounters();

    let latest = first;
    for (const text of ["one two", "one two three"]) {
      latest = derive([launch, prompt, live(text)]);
    }
    // Only the live row is extracted again.
    expect(transcriptPassCounters.pinRowsExtracted).toBe(2);
    const card = (rows: NativeMessage[]) => rows.find((row) => row.id === "prompt:settled-agents");
    expect(card(latest)).toBe(card(first)!);
  });

  test("a row is extracted again when its settle anchor moves", () => {
    const launch = launchRow("launch", "toolu-1");
    const prompt = user("prompt", "Now summarise", AT);
    const first = derive([launch, prompt, live("one")]);
    expect(first.some((row) => row.id === "prompt:settled-agents")).toBe(true);
    resetTranscriptPassCounters();

    // A row whose clock sits between the prompt and the settle stamp now
    // holds the position the card settled at.
    const between = user("between", "Meanwhile", SETTLED);
    const next = derive([launch, prompt, between, live("one")]);
    expect(next.some((row) => row.id === "between:settled-agents")).toBe(true);
    expect(next.some((row) => row.id === "prompt:settled-agents")).toBe(false);
    // The launch row (its anchor moved), the new row and the live row; the
    // prompt, which lifts nothing, is not read again.
    expect(transcriptPassCounters.pinRowsExtracted).toBe(3);
  });
});
