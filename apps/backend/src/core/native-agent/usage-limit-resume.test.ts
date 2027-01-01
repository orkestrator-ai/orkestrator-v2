import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { NativeAgentDispatchOutcome } from "@orkestrator/protocol/native-agent";
import {
  USAGE_LIMIT_RESUME_GRACE_MS,
  type UsageLimitStopView,
} from "@orkestrator/protocol/usage-limit-resume";
import type { NextTurnLimitReading, SessionLimitReading } from "../agent-accounts/index.js";
import type { PersistedNativeAgentSession } from "../models.js";
import type { StorageService } from "../storage/service.js";
import { withTemporaryStorage } from "../storage/test-support.js";
import {
  nativeAgentSessionStorageKey,
  type DispatchNativeAgentPromptInput,
} from "./service-shared.js";
import {
  NativeAgentUsageLimitResumes,
  USAGE_LIMIT_RESET_READ_MS,
  USAGE_LIMIT_RESUME_SEND_ATTEMPTS,
  USAGE_LIMIT_RESUME_SPACING_MS,
} from "./usage-limit-resume.js";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const HOUR = 60 * 60_000;
const RESET = NOW + 3 * HOUR;
const RESET_ISO = new Date(RESET).toISOString();
const DUE = RESET + USAGE_LIMIT_RESUME_GRACE_MS;
const LIMIT = "You've hit your limit · resets 3pm";
const ENVIRONMENT = "env-1";
const RESEND = "usage-limit-resend:1:request-1";

type Platform = "claude" | "codex";
type Send = "accept" | "refuse" | "lost" | "retire";

const running: NativeAgentUsageLimitResumes[] = [];
afterEach(() => {
  for (const resumes of running.splice(0)) resumes.stop();
});

/** Real storage and a fake clock; only the provider and the account are faked. */
class Bench {
  now = NOW;
  automatic = false;
  /** What the account the turn stopped on says. */
  stopped: SessionLimitReading = { status: "limited", resetsAt: RESET };
  /** What the account the next turn would run on says. */
  next: NextTurnLimitReading = { status: "room" };
  /** Replaced by tests that hold or fail one of the reads. */
  readNext: () => Promise<NextTurnLimitReading> = async () => this.next;
  readSetting: () => Promise<boolean> = async () => this.automatic;
  /** The login of the bridge a send would go to. */
  sendingLogin: string | undefined;
  outcome: { outcome: string; error?: string } = { outcome: "failed", error: LIMIT };
  observed: { providerSessionId: string; state: "idle" | "working" } | undefined;
  send: Send = "accept";
  /** Runs while a resume holds the session's lease, before the last question. */
  beforeSend: (() => void) | undefined;
  readonly attempts: DispatchNativeAgentPromptInput[] = [];
  /** What the provider was really handed. */
  readonly delivered: string[] = [];
  /** When each of those was handed over. */
  readonly deliveredAt: number[] = [];
  readonly nextReads: number[] = [];
  resumes: NativeAgentUsageLimitResumes;

  constructor(readonly storage: StorageService) {
    this.resumes = this.create();
  }

  create(): NativeAgentUsageLimitResumes {
    const resumes = new NativeAgentUsageLimitResumes({
      storage: this.storage,
      stops: () => ({
        stoppedTurnLimit: async () => this.stopped,
        nextTurnLimit: async () => {
          this.nextReads.push(this.now);
          return this.readNext();
        },
        sendingLogin: async () => this.sendingLogin,
      }),
      automatic: () => this.readSetting(),
      now: () => this.now,
      requestOutcome: async () => this.outcome,
      observedActivity: () => this.observed,
      dispatch: (input, prepare) => this.dispatch(input, prepare),
    });
    running.push(resumes);
    return resumes;
  }

  /** The prompt path's contract: ask under the lease, journal, ask once more, send. */
  private async dispatch(
    input: DispatchNativeAgentPromptInput,
    prepare: Parameters<
      ConstructorParameters<typeof NativeAgentUsageLimitResumes>[0]["dispatch"]
    >[1],
  ): Promise<NativeAgentDispatchOutcome> {
    this.attempts.push(input);
    const key = keyOf(input.logicalSessionKey, input.agent as Platform);
    let preparation: Awaited<ReturnType<typeof prepare>> = { dispatch: false };
    try {
      await this.storage.dispatchNativeAgentPromptOnce(
        key,
        input.requestId,
        async () => {
          if (!preparation.dispatch) return { dispatched: false };
          this.beforeSend?.();
          if (preparation.stillEligible && !preparation.stillEligible()) {
            return { dispatched: false };
          }
          if (this.send === "refuse") return { dispatched: false };
          this.delivered.push(input.requestId);
          this.deliveredAt.push(this.now);
          if (this.send !== "accept") throw new Error("connection lost");
          return { dispatched: true, ...(input.mode ? { mode: input.mode } : {}) };
        },
        { requestId: input.requestId, prompt: input.prompt, createdAt: this.iso() } as never,
        async (session) => {
          preparation = await prepare(session, {} as never);
          return preparation.dispatch ? undefined : "withheld";
        },
      );
    } catch {
      if (this.send === "retire") {
        await this.storage.retireNativeAgentDispatch(key, input.requestId);
        return { outcome: "rejected", requestIdRetired: true } as NativeAgentDispatchOutcome;
      }
      return { outcome: "unknown" } as NativeAgentDispatchOutcome;
    }
    return (
      this.send === "refuse" ? { outcome: "rejected" } : { outcome: "accepted" }
    ) as NativeAgentDispatchOutcome;
  }

  iso(): string {
    return new Date(this.now).toISOString();
  }

  /** Let everything that is due run to its end. */
  async settle(): Promise<void> {
    for (let round = 0; round < 10; round += 1) {
      const tasks = this.resumes.pendingTasks();
      if (tasks.length === 0) return;
      await Promise.all(tasks);
    }
  }

  /** Look at what is due at `time`, without waiting for it: a read is being held. */
  begin(time: number): void {
    this.now = time;
    this.resumes.runDue();
  }

  async at(time: number): Promise<void> {
    this.now = time;
    this.resumes.runDue();
    await this.settle();
  }

  async stop(
    input: { requestId?: string; tab?: string; platform?: Platform; restored?: boolean } = {},
  ): Promise<void> {
    const key = keyOf(logicalKey(input.tab ?? "tab-1"), input.platform ?? "claude");
    this.resumes.noteStopped((await this.storage.getNativeAgentSession(key))!, {
      requestId: input.requestId ?? "request-1",
      ...(input.restored ? { restored: true } : {}),
    });
    await this.settle();
  }

  act(action: "schedule" | "now" | "cancel", tab = "tab-1", requestId = "request-1") {
    return this.resumes.act({
      environmentId: ENVIRONMENT,
      agent: "claude",
      logicalSessionKey: logicalKey(tab),
      requestId,
      action,
    });
  }

  async schedule(tab = "tab-1"): Promise<void> {
    await this.stop({ tab });
    await this.act("schedule", tab);
    await this.settle();
  }

  /** The user types a message of their own. */
  userMessage(requestId = "user-message") {
    return this.storage.dispatchNativeAgentPromptOnce(
      KEY,
      requestId,
      async () => ({ dispatched: true, mode: "build" }),
      { requestId, prompt: "Something else", createdAt: this.iso() } as never,
    );
  }

  /** The process ends and another one starts on the same data. */
  async restart(at: number): Promise<void> {
    this.resumes.stop();
    this.now = at;
    this.resumes = this.create();
    await this.resumes.start();
    this.resumes.runDue();
    await this.settle();
    // The first look after a start waits a little for bridges and the network.
    await this.at(this.now + 10_000);
  }

  session(tab = "tab-1"): Promise<PersistedNativeAgentSession> {
    return this.storage.getNativeAgentSession(keyOf(logicalKey(tab), "claude")) as never;
  }

  async record(tab = "tab-1"): Promise<UsageLimitStopView | undefined> {
    return (await this.session(tab)).usageLimitStop as UsageLimitStopView | undefined;
  }
}

async function until(done: () => boolean): Promise<void> {
  for (let look = 0; look < 1_000 && !done(); look += 1) await Bun.sleep(1);
  expect(done()).toBe(true);
}

function logicalKey(tab: string): string {
  return `env-${ENVIRONMENT}:${tab}`;
}

function keyOf(logical: string, platform: Platform): string {
  return nativeAgentSessionStorageKey(ENVIRONMENT, platform, logical);
}

const KEY = keyOf(logicalKey("tab-1"), "claude");

async function withBench(
  run: (bench: Bench) => Promise<void>,
  options: {
    requestId?: string;
    tabs?: string[];
    platform?: Platform;
    mode?: "plan" | "build";
    /** What the stopped turn's record says about who sent it. */
    turn?: { preventPlanMode?: boolean; userInteraction?: boolean };
    environment?: Record<string, unknown>;
  } = {},
): Promise<void> {
  await withTemporaryStorage(async (storage) => {
    await storage.addEnvironment({
      id: ENVIRONMENT,
      projectId: "project-1",
      name: "Environment",
      branch: "main",
      containerId: null,
      status: "running",
      setupPhase: "ready",
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      createdAt: new Date(0).toISOString(),
      networkAccessMode: "restricted",
      order: 0,
      environmentType: "local",
      ...options.environment,
    } as never);
    const agent = options.platform ?? "claude";
    for (const tab of options.tabs ?? ["tab-1"]) {
      const key = keyOf(logicalKey(tab), agent);
      await storage.getOrCreateNativeAgentSession(
        {
          key,
          environmentId: ENVIRONMENT,
          agent,
          logicalSessionKey: logicalKey(tab),
          origin: "interactive-native",
        },
        async () => `provider-${tab}`,
      );
      await storage.dispatchNativeAgentPromptOnce(
        key,
        options.requestId ?? "request-1",
        async () => ({
          dispatched: true,
          mode: options.mode ?? "plan",
          ...options.turn,
        }),
      );
    }
    const bench = new Bench(storage);
    try {
      await run(bench);
    } finally {
      bench.resumes.stop();
      await bench.settle();
    }
  });
}

describe("what a stopped turn offers", () => {
  test.each(["claude", "codex"] as const)(
    "%s: a known reset is offered, and nothing is set",
    async (platform) => {
      await withBench(
        async (bench) => {
          await bench.stop({ platform });
          const session = await bench.storage.getNativeAgentSession(
            keyOf(logicalKey("tab-1"), platform),
          );
          expect(session?.usageLimitStop).toMatchObject({
            requestId: "request-1",
            state: "available",
            resetsAt: RESET_ISO,
          });
          await bench.at(DUE + HOUR);
          expect(bench.attempts).toEqual([]);
        },
        { platform },
      );
    },
  );

  test.each([
    [{ status: "limited" } as const, "no-reset-time"],
    [{ status: "room" } as const, "other-limit"],
    [{ status: "own-login" } as const, "own-login"],
    [{ status: "unreadable" } as const, "usage-unreadable"],
  ])("an unknown reset is not offered: %o", async (reading, reason) => {
    await withBench(async (bench) => {
      bench.automatic = true;
      bench.stopped = reading;
      await bench.stop();
      const record = await bench.record();
      expect(record).toMatchObject({ state: "unavailable", reason });
      expect(record?.resetsAt).toBeUndefined();
      await expect(bench.act("schedule")).rejects.toThrow("cannot be resumed");
      expect(bench.attempts).toEqual([]);
    });
  });

  test("usage that could not be read at first is read again, then offered", async () => {
    await withBench(async (bench) => {
      bench.stopped = { status: "unreadable" };
      await bench.stop();
      expect(await bench.record()).toMatchObject({ reason: "usage-unreadable" });
      bench.stopped = { status: "limited", resetsAt: RESET };
      await bench.at(NOW + 60_000);
      const record = await bench.record();
      expect(record).toMatchObject({ state: "available", resetsAt: RESET_ISO });
      expect(record?.reason).toBeUndefined();
    });
  });

  test("usage that stays unreadable is given up on", async () => {
    await withBench(async (bench) => {
      bench.stopped = { status: "unreadable" };
      await bench.stop();
      await bench.at(NOW + USAGE_LIMIT_RESET_READ_MS);
      bench.stopped = { status: "limited", resetsAt: RESET };
      await bench.at(NOW + 2 * USAGE_LIMIT_RESET_READ_MS);
      expect(await bench.record()).toMatchObject({ reason: "usage-unreadable" });
    });
  });

  test("work already resent three times stays stopped and says why", async () => {
    await withBench(
      async (bench) => {
        bench.automatic = true;
        await bench.stop({ requestId: "usage-limit-resend:3:request-1" });
        expect(await bench.record()).toMatchObject({
          state: "unavailable",
          reason: "resend-limit",
        });
        await bench.at(DUE);
        expect(bench.attempts).toEqual([]);
      },
      { requestId: "usage-limit-resend:3:request-1" },
    );
  });

  test("a turn that ended for another reason records nothing", async () => {
    await withBench(async (bench) => {
      bench.automatic = true;
      for (const outcome of [
        { outcome: "failed", error: "The build failed" },
        { outcome: "completed" },
      ]) {
        bench.outcome = outcome;
        await bench.stop();
        expect(await bench.record()).toBeUndefined();
      }
    });
  });

  test("a stop found after a restart is offered, never set by itself", async () => {
    await withBench(async (bench) => {
      bench.automatic = true;
      await bench.stop({ restored: true });
      expect(await bench.record()).toBeUndefined();
      await bench.storage.recordNativeAgentTurnOutcome(KEY, "provider-tab-1", {
        requestId: "request-1",
        outcome: "failed",
        error: LIMIT,
        observedAt: bench.iso(),
      } as never);
      await bench.stop({ restored: true });
      expect(await bench.record()).toMatchObject({ state: "available", resetsAt: RESET_ISO });
    });
  });
});

describe("resuming at the reset", () => {
  test("the work continues once, in the same conversation and mode", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      expect(await bench.record()).toMatchObject({ state: "scheduled", resetsAt: RESET_ISO });
      await bench.at(RESET);
      expect(bench.attempts).toEqual([]);

      await bench.at(DUE);
      expect(bench.attempts).toHaveLength(1);
      expect(bench.attempts[0]).toMatchObject({
        requestId: RESEND,
        requireProviderSessionId: "provider-tab-1",
        mode: "plan",
        prompt: expect.stringContaining("Do not repeat work"),
      });
      expect(await bench.record()).toBeUndefined();
      await bench.at(DUE + 48 * HOUR);
      expect(bench.delivered).toEqual([RESEND]);
    });
  });

  test("choosing it twice sets one resume", async () => {
    await withBench(async (bench) => {
      await bench.stop();
      await Promise.all([bench.act("schedule"), bench.act("schedule")]);
      await bench.at(DUE);
      await bench.at(DUE + HOUR);
      expect(bench.delivered).toEqual([RESEND]);
    });
  });

  test("cancel, then nothing is sent, and it can be set again", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      expect(await bench.act("cancel")).toMatchObject({ state: "available" });
      await bench.at(DUE);
      expect(bench.attempts).toEqual([]);
      // The reset has passed, so the offer is to continue now.
      await expect(bench.act("schedule")).rejects.toThrow("already passed");
      expect(await bench.act("now")).toMatchObject({ state: "scheduled" });
      await bench.settle();
      expect(bench.delivered).toEqual([RESEND]);
    });
  });

  test("the user's own message cancels it", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      await bench.userMessage();
      await bench.at(DUE);
      expect(bench.attempts).toEqual([]);
      expect(await bench.record()).toBeUndefined();
    });
  });

  test("a message the provider refuses still cancels it, and leaves the offer", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      await bench.storage.dispatchNativeAgentPromptOnce(
        KEY,
        "user-message",
        async () => ({ dispatched: false }),
        { requestId: "user-message", prompt: "Hello", createdAt: bench.iso() } as never,
      );
      expect(await bench.record()).toMatchObject({ state: "available" });
      await bench.at(DUE);
      expect(bench.attempts).toEqual([]);
    });
  });

  test("Stop cancels it", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      await bench.resumes.userStop(KEY);
      expect(await bench.record()).toMatchObject({ state: "available" });
      await bench.at(DUE);
      expect(bench.attempts).toEqual([]);
    });
  });

  test("Stop pressed while the send is being prepared withdraws it", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      let stopping: Promise<void> | undefined;
      bench.beforeSend = () => {
        stopping = bench.resumes.userStop(KEY);
      };
      await bench.at(DUE);
      await stopping;
      expect(bench.delivered).toEqual([]);
      expect(await bench.record()).toMatchObject({ state: "available" });
      bench.beforeSend = undefined;
      await bench.at(DUE + HOUR);
      expect(bench.delivered).toEqual([]);
    });
  });

  test("a session that is already running again is left alone", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      bench.observed = { providerSessionId: "provider-tab-1", state: "working" };
      await bench.at(DUE);
      expect(bench.attempts).toEqual([]);
    });
  });

  test("tabs on one account that stopped together are spread out", async () => {
    await withBench(
      async (bench) => {
        for (const tab of ["tab-1", "tab-2", "tab-3"]) await bench.schedule(tab);
        await bench.at(DUE);
        expect(bench.delivered).toHaveLength(1);
        await bench.at(DUE + USAGE_LIMIT_RESUME_SPACING_MS);
        expect(bench.delivered).toHaveLength(2);
        await bench.at(DUE + 2 * USAGE_LIMIT_RESUME_SPACING_MS);
        expect(bench.delivered).toHaveLength(3);
        expect(new Set(bench.attempts.map((entry) => entry.logicalSessionKey)).size).toBe(3);
      },
      { tabs: ["tab-1", "tab-2", "tab-3"] },
    );
  });
});

describe("checks that take different times", () => {
  test("never end in two sends together", async () => {
    await withBench(
      async (bench) => {
        for (const tab of ["tab-1", "tab-2"]) await bench.schedule(tab);
        const reads = [
          Promise.withResolvers<NextTurnLimitReading>(),
          Promise.withResolvers<NextTurnLimitReading>(),
        ];
        bench.readNext = () => reads[bench.nextReads.length - 1]!.promise;
        bench.begin(DUE);
        await until(() => bench.nextReads.length === 1);
        // The first read is still out when the second tab's turn comes.
        bench.begin(DUE + USAGE_LIMIT_RESUME_SPACING_MS);
        await Bun.sleep(20);
        bench.now = DUE + USAGE_LIMIT_RESUME_SPACING_MS + 1_000;
        for (const read of reads) read.resolve({ status: "room" });
        await bench.settle();
        expect(bench.delivered).toHaveLength(1);
        for (let step = 1; step <= 6; step += 1) {
          await bench.at(bench.now + USAGE_LIMIT_RESUME_SPACING_MS / 2);
        }
        expect(bench.deliveredAt).toHaveLength(2);
        expect(bench.deliveredAt[1]! - bench.deliveredAt[0]!).toBeGreaterThanOrEqual(
          USAGE_LIMIT_RESUME_SPACING_MS,
        );
        // The second tab's room was read after the first tab had been sent.
        expect(bench.nextReads[1]).toBeGreaterThan(bench.deliveredAt[0]!);
      },
      { tabs: ["tab-1", "tab-2"] },
    );
  });
});

describe("a request that is not the resume's own", () => {
  test.each(["refused", "lost"] as const)(
    "a queued prompt whose send is %s has cancelled the resume",
    async (result) => {
      await withBench(async (bench) => {
        await bench.schedule();
        // The queue journals its own item, so this records no pending dispatch.
        const send = bench.storage.dispatchNativeAgentPromptOnce(KEY, "queued-1", async () => {
          expect(await bench.record()).toMatchObject({ state: "available" });
          if (result === "refused") return { dispatched: false };
          throw new Error("connection lost");
        });
        if (result === "lost") await expect(send).rejects.toThrow("connection lost");
        else await send;
        expect(await bench.record()).toMatchObject({ state: "available", resetsAt: RESET_ISO });
        await bench.at(DUE);
        expect(bench.attempts).toEqual([]);
      });
    },
  );

  test("one that is held back before it is sent leaves the resume as it was", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      await bench.storage.dispatchNativeAgentPromptOnce(
        KEY,
        "queued-1",
        async () => ({ dispatched: false }),
        undefined,
        async () => "withheld",
      );
      expect(await bench.record()).toMatchObject({ state: "scheduled" });
      await bench.at(DUE);
      expect(bench.delivered).toEqual([RESEND]);
    });
  });
});

test.each([
  ["an automated turn keeps its guard", { preventPlanMode: true }, { preventPlanMode: true }],
  ["a person's turn stays theirs", { userInteraction: true }, { queuedByPerson: true }],
] as const)("after the reset, %s", async (_name, turn, expected) => {
  await withBench(
    async (bench) => {
      await bench.schedule();
      await bench.at(DUE);
      expect(bench.attempts).toHaveLength(1);
      const { preventPlanMode, queuedByPerson } = bench.attempts[0]!;
      expect({
        ...(preventPlanMode === undefined ? {} : { preventPlanMode }),
        ...(queuedByPerson === undefined ? {} : { queuedByPerson }),
      }).toEqual(expected);
    },
    { mode: "build", turn },
  );
});

describe("a steer the agent had not read when the limit stopped its turn", () => {
  async function withWaitingSteer(run: (bench: Bench) => Promise<void>): Promise<void> {
    await withBench(async (bench) => {
      // The steer waits, so it is the session's newest request when the turn ends.
      await bench.storage.dispatchNativeAgentSteerOnce(
        KEY,
        {
          requestId: "steer-1",
          text: "Use bun instead",
          inputDigest: "a".repeat(64),
          expectedRunId: "run-1",
          state: "prepared",
          createdAt: bench.iso(),
        },
        async () => ({ outcome: "applied", reading: "waiting" }),
      );
      bench.automatic = true;
      await bench.stop({ requestId: "steer-1" });
      expect(await bench.record()).toMatchObject({ requestId: "steer-1", state: "scheduled" });
      await run(bench);
    });
  }
  const settle = (bench: Bench, status: "absent" | "dispatched") =>
    bench.storage.settleWaitingNativeAgentSteers(KEY, [
      { requestId: "steer-1", expectedRunId: "run-1", status },
    ]);

  test("holds the resume until it is settled, and one that was read lets it go", async () => {
    await withWaitingSteer(async (bench) => {
      await bench.at(DUE);
      expect(bench.attempts).toEqual([]);
      expect(await settle(bench, "dispatched")).toEqual({ settled: true, remaining: 0 });
      await bench.at(DUE + 60_000);
      expect(bench.delivered).toEqual(["usage-limit-resend:1:steer-1"]);
    });
  });

  test("goes back to the queue and withdraws the resume, but the offer stays", async () => {
    await withWaitingSteer(async (bench) => {
      const before = (await bench.record())!.revision!;
      expect(await settle(bench, "absent")).toEqual({ settled: true, remaining: 0 });
      expect(await bench.record()).toEqual(
        expect.objectContaining({
          requestId: "request-1",
          state: "available",
          resetsAt: RESET_ISO,
          revision: before + 1,
        }),
      );
      await bench.at(DUE);
      expect(bench.attempts).toEqual([]);
      await bench.act("now");
      await bench.settle();
      expect(bench.delivered).toEqual([RESEND]);
    });
  });

  test("cannot be passed by a resume set while it waits", async () => {
    await withWaitingSteer(async (bench) => {
      await bench.act("cancel", "tab-1", "steer-1");
      await expect(bench.act("schedule", "tab-1", "steer-1")).rejects.toThrow(
        "still being confirmed",
      );
      expect(await bench.record()).toMatchObject({ state: "available" });
    });
  });
});

describe("an account switch and a pending resume", () => {
  test("work the switch continued is not sent again at the reset", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      // The switch resends under the identity the resume would have used.
      await bench.storage.dispatchNativeAgentPromptOnce(KEY, RESEND, async () => ({
        dispatched: true,
        mode: "plan",
      }));
      expect(await bench.record()).toBeUndefined();
      await bench.at(DUE);
      expect(bench.attempts).toEqual([]);
    });
  });

  test("a later move with room continues at once, and only once", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      bench.now = NOW + HOUR;
      bench.resumes.accountMoved("claude");
      await bench.settle();
      expect(bench.delivered).toEqual([RESEND]);
      await bench.at(DUE);
      expect(bench.delivered).toEqual([RESEND]);
    });
  });

  test("a move without room keeps the reset that was set", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      bench.next = { status: "limited", resetsAt: RESET + 40 * HOUR };
      bench.resumes.accountMoved("claude");
      await bench.settle();
      expect(await bench.record()).toMatchObject({ state: "scheduled", resetsAt: RESET_ISO });
      bench.next = { status: "room" };
      await bench.at(DUE);
      expect(bench.delivered).toEqual([RESEND]);
    });
  });

  test("sends refused before the reset cost nothing, and the reset still resumes", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      bench.send = "refuse";
      for (let move = 1; move <= USAGE_LIMIT_RESUME_SEND_ATTEMPTS + 1; move += 1) {
        bench.now = NOW + move * 10 * 60_000;
        bench.resumes.accountMoved("claude");
        await bench.settle();
        // One try per move: nothing retries before the reset.
        await bench.at(bench.now + 5 * 60_000);
        expect(bench.attempts).toHaveLength(move);
      }
      expect(await bench.record()).toMatchObject({ state: "scheduled", resetsAt: RESET_ISO });
      bench.send = "accept";
      await bench.at(DUE);
      expect(bench.nextReads.at(-1)).toBe(DUE);
      expect(bench.delivered).toEqual([RESEND]);
    });
  });

  test("room read on one login never sends on another", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      const read = Promise.withResolvers<NextTurnLimitReading>();
      bench.readNext = () => read.promise;
      bench.begin(DUE);
      await until(() => bench.nextReads.length === 1);
      // While A's usage is read, the machine moves to B, whose use would be paid for.
      bench.sendingLogin = "B";
      read.resolve({ status: "room", login: "A" });
      await bench.settle();
      expect(bench.attempts).toHaveLength(1);
      expect(bench.delivered).toEqual([]);
      expect(await bench.record()).toMatchObject({ state: "scheduled" });

      bench.readNext = async () => ({ status: "would-pay", login: "B" });
      await bench.at(DUE + USAGE_LIMIT_RESUME_SPACING_MS);
      expect(bench.delivered).toEqual([]);
      expect(await bench.record()).toMatchObject({ state: "unavailable", reason: "would-pay" });
    });
  });

  test("once the login that sends is the one that was read, it goes", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      bench.next = { status: "room", login: "A" };
      // Which login the bridge runs on cannot be told: that is no permission.
      await bench.at(DUE);
      expect(bench.delivered).toEqual([]);
      bench.sendingLogin = "A";
      await bench.at(DUE + USAGE_LIMIT_RESUME_SPACING_MS);
      expect(bench.delivered).toEqual([RESEND]);
    });
  });

  test("the other provider's move changes nothing", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      bench.resumes.accountMoved("codex");
      await bench.settle();
      expect(bench.nextReads).toEqual([]);
    });
  });
});

describe("restarts and lateness", () => {
  test("a restart before the reset changes nothing", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      await bench.restart(NOW + HOUR);
      expect(bench.attempts).toEqual([]);
      await bench.at(DUE);
      expect(bench.delivered).toEqual([RESEND]);
    });
  });

  test("a failed read of the pending resumes is tried again without a restart", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      const read = spyOn(bench.storage, "readNativeAgentSessionsSnapshot");
      try {
        read.mockImplementationOnce(async () => {
          throw new Error("database is locked");
        });
        await bench.restart(NOW + HOUR);
        expect(read).toHaveBeenCalledTimes(1);
        await bench.at(NOW + HOUR + 60_000);
        expect(read).toHaveBeenCalledTimes(2);
        await bench.at(DUE);
        expect(bench.delivered).toEqual([RESEND]);
        await bench.at(DUE + HOUR);
        expect(read).toHaveBeenCalledTimes(2);
      } finally {
        read.mockRestore();
      }
    });
  });

  test("a read that finishes after the owner stopped it sets nothing going", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      bench.resumes.stop();
      bench.resumes = bench.create();
      const held = Promise.withResolvers<PersistedNativeAgentSession[]>();
      const read = spyOn(bench.storage, "readNativeAgentSessionsSnapshot").mockImplementation(
        () => held.promise,
      );
      try {
        const starting = bench.resumes.start();
        bench.resumes.stop();
        held.resolve([await bench.session()]);
        await starting;
        await bench.at(DUE);
        expect(bench.nextReads).toEqual([]);
      } finally {
        read.mockRestore();
      }
    });
  });

  test("usage that was unreadable before a restart is read again after it, then offered", async () => {
    await withBench(async (bench) => {
      bench.automatic = true;
      bench.stopped = { status: "unreadable" };
      await bench.stop();
      expect(await bench.record()).toMatchObject({ reason: "usage-unreadable" });
      bench.stopped = { status: "limited", resetsAt: RESET };
      await bench.restart(NOW + 2 * 60_000);
      // Offered, never set: this process did not see it stop.
      const record = await bench.record();
      expect(record).toMatchObject({ state: "available", resetsAt: RESET_ISO });
      expect(record?.reason).toBeUndefined();
    });
  });

  test("a restart does not extend the time an unreadable stop is read for", async () => {
    await withBench(async (bench) => {
      bench.stopped = { status: "unreadable" };
      await bench.stop();
      bench.stopped = { status: "limited", resetsAt: RESET };
      await bench.restart(NOW + USAGE_LIMIT_RESET_READ_MS);
      expect(await bench.record()).toMatchObject({ reason: "usage-unreadable" });
    });
  });

  test("a start less than a day after the reset resumes", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      await bench.restart(RESET + 23 * HOUR);
      expect(bench.delivered).toEqual([RESEND]);
    });
  });

  test("a start more than a day after the reset asks instead", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      await bench.restart(RESET + 24 * HOUR + 1);
      expect(bench.attempts).toEqual([]);
      expect(await bench.record()).toMatchObject({ state: "ask", reason: "late" });
      await bench.act("now");
      await bench.settle();
      expect(bench.delivered).toEqual([RESEND]);
    });
  });

  test("a crash between sending and recording never sends again", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      bench.send = "lost";
      await bench.at(DUE);
      expect(bench.delivered).toEqual([RESEND]);
      bench.send = "accept";
      await bench.restart(DUE + HOUR);
      await bench.at(DUE + 5 * HOUR);
      expect(bench.delivered).toEqual([RESEND]);
      const parked = await bench.session();
      expect(parked.pendingDispatch?.requestId).toBe(RESEND);
      await expect(bench.act("cancel")).resolves.toMatchObject({ state: "available" });
    });
  });

  test("a parked send the user discards is not sent by the timer", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      bench.send = "lost";
      await bench.at(DUE);
      bench.send = "accept";
      await bench.resumes.dispatchDiscarded(KEY, RESEND);
      await bench.storage.clearPendingNativeAgentDispatch(KEY, RESEND);
      await bench.at(DUE + 2 * HOUR);
      expect(bench.delivered).toEqual([RESEND]);
      expect(await bench.record()).toMatchObject({ state: "available" });
    });
  });

  test("nothing is sent after the owner stopped it", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      bench.resumes.stop();
      await bench.at(DUE);
      expect(bench.attempts).toEqual([]);
      expect(await bench.record()).toMatchObject({ state: "scheduled" });
    });
  });

  test("the timer itself resumes, with no one calling", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      bench.now = DUE;
      const sent = Promise.withResolvers<void>();
      bench.beforeSend = () => sent.resolve();
      await bench.resumes.start();
      await sent.promise;
      await bench.settle();
      expect(bench.delivered).toEqual([RESEND]);
    });
  });
});

describe("the check just before sending", () => {
  test("a limit still used up moves the resume to its new reset", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      const later = RESET + 5 * HOUR;
      bench.next = { status: "limited", resetsAt: later };
      await bench.at(DUE);
      expect(bench.attempts).toEqual([]);
      expect(await bench.record()).toMatchObject({
        state: "scheduled",
        resetsAt: new Date(later).toISOString(),
        waitingFor: "still-limited",
      });
      bench.next = { status: "room" };
      await bench.at(later + USAGE_LIMIT_RESUME_GRACE_MS);
      expect(bench.delivered).toEqual([RESEND]);
    });
  });

  test("usage that cannot be read holds the send and says so", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      bench.next = { status: "unreadable" };
      await bench.at(DUE);
      expect(bench.attempts).toEqual([]);
      expect(await bench.record()).toMatchObject({
        state: "scheduled",
        waitingFor: "usage-unreadable",
      });
      bench.next = { status: "room" };
      await bench.at(DUE + 60_000);
      expect(bench.delivered).toEqual([RESEND]);
    });
  });

  test("a turn that would be paid for is not sent", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      bench.next = { status: "would-pay" };
      await bench.at(DUE);
      expect(bench.attempts).toEqual([]);
      expect(await bench.record()).toMatchObject({ state: "unavailable", reason: "would-pay" });
    });
  });

  test("a stopped environment is waited for, and asked about after a day", async () => {
    await withBench(
      async (bench) => {
        await bench.schedule();
        await bench.at(DUE);
        expect(await bench.record()).toMatchObject({
          state: "scheduled",
          waitingFor: "environment",
        });
        await bench.at(RESET + 24 * HOUR + 1);
        expect(await bench.record()).toMatchObject({ state: "ask", reason: "late" });
        expect(bench.attempts).toEqual([]);
      },
      { environment: { status: "stopped" } },
    );
  });

  test("a send refused again and again ends in asking", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      bench.send = "refuse";
      let now = DUE;
      for (let attempt = 0; attempt < USAGE_LIMIT_RESUME_SEND_ATTEMPTS + 2; attempt += 1) {
        await bench.at(now);
        now += 5 * 60_000;
      }
      expect(bench.attempts).toHaveLength(USAGE_LIMIT_RESUME_SEND_ATTEMPTS);
      expect(bench.delivered).toEqual([]);
      expect(await bench.record()).toMatchObject({ state: "ask", reason: "not-sent" });
    });
  });

  test("a send the provider lost track of is never repeated", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      bench.send = "retire";
      await bench.at(DUE);
      bench.send = "accept";
      await bench.at(DUE + HOUR);
      expect(bench.delivered).toEqual([RESEND]);
      expect(await bench.record()).toMatchObject({
        state: "unavailable",
        reason: "send-unknown",
      });
    });
  });
});

describe("the automatic setting", () => {
  test("off, nothing is set", async () => {
    await withBench(async (bench) => {
      await bench.stop();
      await bench.at(DUE + HOUR);
      expect(bench.attempts).toEqual([]);
    });
  });

  test("on, a resume is set without a click and is sent at the reset", async () => {
    await withBench(async (bench) => {
      bench.automatic = true;
      await bench.stop();
      expect(await bench.record()).toMatchObject({
        state: "scheduled",
        automatic: true,
        resetsAt: RESET_ISO,
      });
      await bench.at(DUE);
      expect(bench.delivered).toEqual([RESEND]);
    });
  });

  test("on, it can still be cancelled and stays cancelled", async () => {
    await withBench(async (bench) => {
      bench.automatic = true;
      await bench.stop();
      await bench.act("cancel");
      await bench.stop();
      await bench.at(DUE);
      expect(bench.attempts).toEqual([]);
      expect(await bench.record()).toMatchObject({ state: "available" });
    });
  });

  test.each(["off", "unreadable"] as const)(
    "a setting that turns out to be %s once the reset is due sends nothing",
    async (answer) => {
      await withBench(async (bench) => {
        bench.automatic = true;
        await bench.stop();
        const setting = Promise.withResolvers<boolean>();
        let asked = 0;
        bench.readSetting = () => {
          asked += 1;
          return setting.promise;
        };
        bench.begin(DUE);
        await until(() => asked >= 2);
        expect(bench.nextReads).toEqual([]);
        if (answer === "off") setting.resolve(false);
        else setting.reject(new Error("config is locked"));
        await bench.settle();
        expect(bench.attempts).toEqual([]);
        expect(await bench.record()).toMatchObject({
          state: answer === "off" ? "available" : "scheduled",
        });
        // Once it can be read, and says on, what was only waiting goes.
        bench.readSetting = async () => true;
        await bench.at(DUE + 60_000);
        expect(bench.delivered).toEqual(answer === "off" ? [] : [RESEND]);
      });
    },
  );

  test("turned off while the account is read, nothing is sent", async () => {
    await withBench(async (bench) => {
      bench.automatic = true;
      await bench.stop();
      bench.readNext = async () => {
        bench.automatic = false;
        return { status: "room" };
      };
      await bench.at(DUE);
      expect(bench.delivered).toEqual([]);
      await bench.at(DUE + 60_000);
      expect(await bench.record()).toMatchObject({ state: "available" });
    });
  });

  test("what the user set does not depend on it, readable or not", async () => {
    await withBench(async (bench) => {
      await bench.schedule();
      bench.readSetting = async () => {
        throw new Error("config is locked");
      };
      await bench.at(DUE);
      expect(bench.delivered).toEqual([RESEND]);
    });
  });

  test("turned off, it drops what it set and keeps what the user set", async () => {
    await withBench(
      async (bench) => {
        await bench.schedule("tab-1");
        bench.automatic = true;
        await bench.stop({ tab: "tab-2" });
        bench.automatic = false;
        await bench.at(NOW + 60_000);
        expect(await bench.record("tab-1")).toMatchObject({ state: "scheduled" });
        expect(await bench.record("tab-2")).toMatchObject({ state: "available" });
      },
      { tabs: ["tab-1", "tab-2"] },
    );
  });
});
