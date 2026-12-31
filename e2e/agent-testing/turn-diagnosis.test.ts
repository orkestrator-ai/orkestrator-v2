import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  describeUnansweredTurn,
  newTurnReads,
  recordRead,
  watchInteractionAnswers,
  type TurnReport,
} from "./turn-diagnosis";

const NOW = 1_000_000;

function report(overrides: Partial<TurnReport> = {}): TurnReport {
  return {
    label: "Pi",
    now: NOW,
    waitedMs: 90_000,
    reads: { answered: 40, failed: 0, slowestMs: 300, lastAnsweredAt: NOW - 900 },
    turn: {
      turn: { phase: "blocked" },
      messages: [
        { id: "old", role: "assistant", content: "an earlier reply" },
        { id: "prompt", role: "user", content: "BASH: touch /tmp/marker", parts: [] },
        {
          id: "call",
          role: "assistant",
          content: "",
          parts: [{ type: "tool-invocation", toolName: "bash", toolState: "pending" }],
        },
      ],
      interactions: [
        { id: "approval", kind: "command-approval", state: "pending", expiresAt: NOW + 210_000 },
      ],
    },
    previous: new Set(["old"]),
    showText: true,
    ...overrides,
  };
}

describe("a turn that did not answer", () => {
  test("a refused approval shows as still pending, with the answer refused and nothing run", () => {
    const text = describeUnansweredTurn(
      report({
        answers: [
          { sentAt: NOW - 90_000, action: "answer", answeredAt: NOW - 89_850, outcome: "rejected" },
        ],
        command: "not run",
        clock: "4000 ms ahead of this machine (within 20 ms)",
        screen: '1 interaction card(s), alerts ["The agent rejected that response."]',
      }),
    );
    expect(text.split("\n")).toEqual([
      "Pi turn after 90 s:",
      "turn phase: blocked",
      "approval still pending: yes (command-approval, expires in 210 s)",
      "new messages: 2",
      '  user: "BASH: touch /tmp/marker"',
      '  assistant [bash:pending]: ""',
      'approval answer: "answer" sent 90000 ms ago, rejected after 150 ms',
      "command: not run",
      "container clock: 4000 ms ahead of this machine (within 20 ms)",
      'on screen: 1 interaction card(s), alerts ["The agent rejected that response."]',
      "reads: 40 answered, 0 failed, slowest 300 ms, last 900 ms ago",
    ]);
  });

  test("a turn that stalled after its approval reads differently from a lost click", () => {
    const stalled = describeUnansweredTurn(
      report({
        turn: { turn: { phase: "running" }, messages: [], interactions: [] },
        answers: [
          { sentAt: NOW - 500, action: "answer", answeredAt: NOW - 400, outcome: "applied" },
        ],
        command: "ran",
      }),
    );
    expect(stalled).toContain("turn phase: running");
    expect(stalled).toContain("approval still pending: no");
    expect(stalled).toContain("applied after 100 ms");
    expect(stalled).toContain("command: ran");

    const lost = describeUnansweredTurn(report({ answers: [], command: "not run" }));
    expect(lost).toContain("approval answer: the page never sent one");
    const unanswered = describeUnansweredTurn(
      report({ answers: [{ sentAt: NOW - 500, action: "answer" }] }),
    );
    expect(unanswered).toContain("sent 500 ms ago, no reply yet");
  });

  test("a real conversation's text and error stay out of the report", () => {
    const base = report();
    const turn = base.turn as Exclude<TurnReport["turn"], null | { unreadable: string }>;
    const text = describeUnansweredTurn({
      ...base,
      showText: false,
      turn: { ...turn, turn: { phase: "error", error: "private failure" } },
    });
    expect(text).toContain("  user: 23 characters");
    expect(text).not.toContain("touch");
    expect(text).not.toContain("private failure");
  });

  test("a session that is gone or unreadable says so, and long transcripts are bounded", () => {
    expect(describeUnansweredTurn(report({ turn: null }))).toContain("holds no such session");
    expect(describeUnansweredTurn(report({ turn: { unreadable: "timed out" } }))).toContain(
      "could not be read (timed out)",
    );
    const messages = Array.from({ length: 50 }, (_, index) => ({
      id: `m${index}`,
      role: "assistant",
      content: "x".repeat(5_000),
    }));
    const text = describeUnansweredTurn(
      report({ turn: { turn: { phase: "running" }, messages, interactions: [] } }),
    );
    expect(text).toContain("new messages: 50 (last 12 shown)");
    expect(text.length).toBeLessThan(4_000);
  });
});

describe("recorded reads", () => {
  test("counts answers and failures, passes both through, and shows one still out", async () => {
    const reads = newTurnReads();
    expect(await recordRead(reads, async () => "projection")).toBe("projection");
    await expect(
      recordRead(reads, async () => {
        throw new Error("gateway down");
      }),
    ).rejects.toThrow("gateway down");
    expect(reads).toMatchObject({ answered: 1, failed: 1 });
    const held = Promise.withResolvers<string>();
    const pending = recordRead(reads, () => held.promise);
    expect(reads.waitingSince).toBeNumber();
    held.resolve("late");
    await pending;
    expect(reads.waitingSince).toBeUndefined();
    expect(
      describeUnansweredTurn(report({ reads: { ...reads, waitingSince: NOW - 70 } })),
    ).toContain("one unanswered for 70 ms");
  });
});

describe("watched answers", () => {
  const request = (command: string, body: Record<string, unknown> = {}) => ({
    url: () => "http://127.0.0.1:1/__orkestrator/invoke",
    postDataBuffer: () => Buffer.from(JSON.stringify({ command, args: body })),
    failure: () => ({ errorText: "net::ERR_FAILED" }),
  });
  const answered = (source: unknown, reply: unknown) => ({
    request: () => source,
    status: () => 200,
    json: async () => reply,
  });

  test("keeps what the backend made of each answer, and nothing after it stops", async () => {
    const page = new EventEmitter();
    const watch = watchInteractionAnswers(
      page as unknown as Parameters<typeof watchInteractionAnswers>[0],
    );
    const refused = request("resolve_native_agent_interaction", {
      resolution: { action: "answer" },
    });
    const dropped = request("resolve_native_agent_interaction", { resolution: { action: "deny" } });
    page.emit("request", request("get_config"));
    page.emit("request", refused);
    page.emit("request", dropped);
    expect(watch.answers.map(({ action, outcome }) => ({ action, outcome }))).toEqual([
      { action: "answer", outcome: undefined },
      { action: "deny", outcome: undefined },
    ]);
    page.emit("response", answered(refused, { result: { result: "rejected" } }));
    page.emit("requestfailed", dropped);
    await Bun.sleep(0);
    expect(watch.answers.map((answer) => answer.outcome)).toEqual([
      "rejected",
      "request failed (net::ERR_FAILED)",
    ]);
    watch.stop();
    page.emit("request", refused);
    expect(watch.answers).toHaveLength(2);
    expect(page.eventNames()).toEqual([]);
  });
});
