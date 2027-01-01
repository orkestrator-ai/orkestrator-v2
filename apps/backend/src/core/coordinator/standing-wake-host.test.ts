import { describe, expect, test } from "bun:test";
import { standingWakeHost, type StandingWakeHostDependencies } from "./standing-wake-host.js";

const session = {
  environmentId: "coordinator:c:main",
  agent: "claude" as const,
  logicalSessionKey: "env-coordinator:c:main",
};

function host(
  options: {
    stored?: Record<string, unknown> | null;
    outcome?: Record<string, unknown>;
    turn?: string;
    activity?: string;
    limit?: Record<string, unknown> | Error;
    signIn?: string | Error;
  } = {},
) {
  const asked: unknown[] = [];
  const answer = <T>(value: T | Error) =>
    value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
  const deps = {
    readSession: async () => options.stored ?? null,
    nativeAgents: {
      mailInjectPresence: async () => "idle",
      sessionTurnActivitySnapshot: () => options.turn ?? "idle",
      sessionActivitySnapshot: () => options.activity ?? "idle",
      sessionTurnOutcome: async (input: unknown) => {
        asked.push(input);
        return options.outcome ?? { outcome: "completed" };
      },
    },
    runningSuborks: () => 0,
    providerAllowed: async () => true,
    limits: { nextTurnLimit: () => answer(options.limit ?? { status: "room" }) },
    signInState: () => answer(options.signIn ?? "signed-in"),
  } as unknown as StandingWakeHostDependencies;
  return { host: standingWakeHost(deps), asked };
}

describe("how the newest turn ended", () => {
  const stored = { dispatchedRequestIds: ["r1", "r2"] };
  const end = async (options: Parameters<typeof host>[0]) =>
    (await host({ stored, ...options }).host.turnEnd(session)).end;

  test("reads the newest request, and a session without one has simply ended", async () => {
    const read = host({ stored });
    expect(await read.host.turnEnd(session)).toEqual({
      end: "ended",
      backgroundWork: false,
      goalRunning: false,
    });
    expect(read.asked).toEqual([{ ...session, requestId: "r2" }]);
    expect(await end({ stored: null })).toBe("ended");
  });

  test("tells a stop, a turn still open, a limit and a sign-in apart from other failures", async () => {
    expect(await end({ stored: { ...stored, interruptedRequestIds: ["r2"] } })).toBe("interrupted");
    expect(await end({ stored: { ...stored, interruptedRequestIds: ["r1"] } })).toBe("ended");
    expect(await end({ outcome: { outcome: "pending" } })).toBe("pending");
    const failed = (fields: Record<string, unknown>) =>
      end({ outcome: { outcome: "failed", ...fields } });
    expect(await failed({ failureKind: "usage-limit", error: "limit" })).toBe("usage-limit");
    expect(await failed({ error: "API Error: 401 authentication_error: invalid token" })).toBe(
      "signed-out",
    );
    expect(await failed({ error: "The tool crashed" })).toBe("ended");
  });

  test("one request's own end is read, whatever was dispatched after it", async () => {
    const read = host({
      stored: { ...stored, interruptedRequestIds: ["r2"] },
      outcome: { outcome: "failed", failureKind: "usage-limit", error: "limit" },
    });
    expect(await read.host.requestEnd(session, "r1")).toBe("usage-limit");
    expect(read.asked).toEqual([{ ...session, requestId: "r1" }]);
    expect(await read.host.requestEnd(session, "r2")).toBe("interrupted");
    expect(await host({ outcome: { outcome: "unknown" } }).host.requestEnd(session, "r0")).toBe(
      "ended",
    );
  });

  test("background work is a session at work whose turn is over", async () => {
    const background = async (turn: string, activity: string) =>
      (await host({ turn, activity }).host.turnEnd(session)).backgroundWork;
    expect(await background("idle", "working")).toBe(true);
    expect(await background("working", "working")).toBe(false);
    expect(await background("idle", "idle")).toBe(false);
  });
});

describe("whether the next turn could run", () => {
  const capacity = (options: Parameters<typeof host>[0], agent: string = session.agent) =>
    host(options).host.capacity({ ...session, agent } as never);

  test("room and a sign-in are ready, and what cannot be read is unknown", async () => {
    expect(await capacity({})).toEqual({ state: "ready" });
    expect(await capacity({ signIn: new Error("x") })).toEqual({ state: "unknown" });
    expect(await capacity({ limit: new Error("x") })).toEqual({ state: "unknown" });
    // A platform without managed accounts has no limit to read.
    expect(await capacity({}, "opencode")).toEqual({ state: "unknown" });
  });

  test("a limit, with its reset when known, a turn that would cost extra, and a sign-out hold", async () => {
    expect(await capacity({ limit: { status: "limited", resetsAt: 5 } })).toEqual({
      state: "limited",
      resetsAt: 5,
    });
    expect(await capacity({ limit: { status: "limited" } })).toEqual({ state: "limited" });
    expect(await capacity({ limit: { status: "would-pay" } })).toEqual({ state: "limited" });
    for (const signIn of ["signed-out", "needs-auth", "expired"])
      expect(await capacity({ signIn })).toEqual({ state: "signed-out" });
  });
});
