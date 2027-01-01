import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readProfileStatus } from "./profile-status";
import {
  describeUnansweredTurn,
  diagnoseTurn,
  newTurnReads,
  recordRead,
  watchInteractionAnswers,
  type DiagnosedTurn,
  type TurnReport,
  type TurnWait,
} from "./turn-diagnosis";

const NOW = 1_000_000;

type Turn = NonNullable<DiagnosedTurn>;

/** Blocked on an approval, with the prompt and the held call as new messages. */
const BLOCKED: Turn = {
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
};

/** A report whose wait and later read both saw `turn`. */
function both(turn: Turn): Pick<TurnReport, "reads" | "later"> {
  return {
    reads: {
      answered: 40,
      failed: 0,
      slowestMs: 300,
      lastAnsweredAt: NOW - 900,
      lastTurn: { at: NOW - 900, turn },
    },
    later: { at: NOW + 150, turn },
  };
}

function report(overrides: Partial<TurnReport> = {}): TurnReport {
  return {
    label: "Pi",
    now: NOW,
    waitedMs: 90_000,
    ...both(BLOCKED),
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
      "last seen 900 ms before the wait ended:",
      "  turn phase: blocked",
      "  approval still pending: yes (command-approval, expires in 210 s)",
      "  new messages: 2",
      '    user: "BASH: touch /tmp/marker"',
      '    assistant [bash:pending]: ""',
      "read again 150 ms after the wait ended: no change",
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
        ...both({ turn: { phase: "running" }, messages: [], interactions: [] }),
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
    const late = describeUnansweredTurn(
      report({
        answers: [
          { sentAt: NOW - 500, action: "answer", answeredAt: NOW + 200, outcome: "rejected" },
        ],
      }),
    );
    expect(late).toContain("sent 500 ms ago, no reply until 200 ms after the wait: rejected");
  });

  test("a real conversation's text and error stay out of the report", () => {
    const text = describeUnansweredTurn(
      report({
        ...both({ ...BLOCKED, turn: { phase: "error", error: "private failure" } }),
        showText: false,
      }),
    );
    expect(text).toContain("  user: 23 characters");
    expect(text).not.toContain("touch");
    expect(text).not.toContain("private failure");
  });

  test("a session that is gone or unreadable says so, and long transcripts are bounded", () => {
    const nothing = { answered: 40, failed: 0, slowestMs: 300 };
    const gone = describeUnansweredTurn(
      report({ reads: nothing, later: { at: NOW + 150, turn: null } }),
    );
    expect(gone).toContain("during the wait: the backend held no such session");
    expect(gone).toContain("the backend holds no such session");
    const unreadable = describeUnansweredTurn(
      report({ reads: newTurnReads(), later: { unreadable: "timed out" } }),
    );
    expect(unreadable).toContain("during the wait: no read came back");
    expect(unreadable).toContain("read again after the wait: could not be read (timed out)");
    const messages = Array.from({ length: 50 }, (_, index) => ({
      id: `m${index}`,
      role: "assistant",
      content: "x".repeat(5_000),
    }));
    const text = describeUnansweredTurn(
      report(both({ turn: { phase: "running" }, messages, interactions: [] })),
    );
    expect(text).toContain("new messages: 50 (last 12 shown)");
    expect(text.length).toBeLessThan(4_000);
  });
});

describe("diagnosing a wait that gave up", () => {
  const FINISHED: Turn = {
    turn: { phase: "completed" },
    messages: [...BLOCKED.messages, { id: "reply", role: "assistant", content: "approved" }],
    interactions: [],
  };
  const BLOCKED_LINES = [
    "  turn phase: blocked",
    "  approval still pending: yes (command-approval",
    '    user: "BASH: touch /tmp/marker"',
    "    assistant [bash:pending]",
  ];

  /** A wait whose last read saw the turn blocked. */
  async function blockedWait(): Promise<TurnWait> {
    const reads = newTurnReads();
    await recordRead(reads, async () => BLOCKED);
    return {
      label: "Pi",
      startedAt: Date.now() - 90_000,
      reads,
      previous: new Set(["old"]),
      showText: true,
    };
  }

  test("a last read that fails leaves what the wait saw", async () => {
    const text = await diagnoseTurn(await blockedWait(), {
      turn: async () => {
        throw new Error("gateway down\nwith a stack");
      },
      command: () => "not run",
    });
    expect(text).toMatch(/last seen \d+ ms before the wait ended:/);
    for (const line of BLOCKED_LINES) expect(text).toContain(line);
    expect(text).toContain("read again after the wait: could not be read (gateway down)");
    expect(text).toContain("command: not run");
  });

  test("a turn that finished after the wait is reported beside what the wait saw", async () => {
    const text = await diagnoseTurn(await blockedWait(), { turn: async () => FINISHED });
    const [during, after] = text.split(/read again \d+ ms after the wait ended:/);
    for (const line of BLOCKED_LINES) expect(during).toContain(line);
    expect(during).not.toContain("completed");
    expect(after).toContain("  turn phase: completed");
    expect(after).toContain("  approval still pending: no");
    expect(after).toContain('assistant: "approved"');
  });

  test("a read that never answers does not hold up the rest", async () => {
    const text = await diagnoseTurn(
      await blockedWait(),
      { turn: () => new Promise(() => undefined), command: () => "ran" },
      5,
    );
    expect(text).toContain("could not be read (no answer in 5 ms)");
    expect(text).toContain("command: ran");
  });

  test("a profile lookup that hangs is stopped, and the marker is still read", async () => {
    const text = await diagnoseTurn(await blockedWait(), {
      // As the real read does: the lookup blocks this process before the request.
      turn: async () => readProfileStatus<Turn>(["sleep", "600"], { timeoutMs: 50 }),
      command: () => "not run",
    });
    expect(text).toContain("could not be read (the profile lookup did not finish in 50 ms)");
    expect(text).toContain("  turn phase: blocked");
    expect(text).toContain("command: not run");
  });

  test("a profile lookup returns the status, or says why there is none", () => {
    expect(readProfileStatus<unknown>(["echo", '{"browserUrl":"http://127.0.0.1:1"}'])).toEqual({
      browserUrl: "http://127.0.0.1:1",
    });
    expect(() => readProfileStatus(["true"])).toThrow("dev:status returned no manifest");
  });
});

describe("recorded reads", () => {
  test("counts answers and failures, passes both through, and shows one still out", async () => {
    const reads = newTurnReads();
    expect(await recordRead(reads, async () => BLOCKED)).toBe(BLOCKED);
    await expect(
      recordRead(reads, async () => {
        throw new Error("gateway down");
      }),
    ).rejects.toThrow("gateway down");
    // Neither a failed read nor a session that is gone erases the last turn.
    expect(await recordRead(reads, async () => null)).toBeNull();
    expect(reads).toMatchObject({ answered: 2, failed: 1 });
    expect(reads.lastTurn?.turn).toBe(BLOCKED);
    const held = Promise.withResolvers<DiagnosedTurn>();
    const pending = recordRead(reads, () => held.promise);
    expect(reads.waitingSince).toBeNumber();
    held.resolve(null);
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
