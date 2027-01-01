/**
 * What a review panel runs again by itself after a provider stopped part of it
 * (`provider-recovery.ts`): only what the stop ended, and not before its time.
 */
import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import type { BuildPipelineAgent } from "@orkestrator/protocol/build-pipeline";
import type { StructuredReviewReport } from "@orkestrator/protocol/structured-review";
import { PromptRejectedError } from "./provider.js";
import type { StepSignIn } from "./provider-recovery.js";
import {
  reportFor,
  reviewerSessionCreates,
  startInput,
  withPipeline,
  type FanoutProvider,
} from "./review-fanout-test-support.js";

type Context = Parameters<Parameters<typeof withPipeline>[0]>[0];
type Failure = { error: string; failureReason?: string; retryAfterMs?: number };

const SIGNED_OUT: Failure = { error: "refused", failureReason: "authentication" };
const OVERLOADED: Failure = { error: "API Error: 529 Overloaded" };
const BILLING: Failure = { error: "no credit", failureReason: "billing" };
const CONSOLIDATION = "consolidation";

afterEach(() => setSystemTime());

/**
 * Answers a failure for the sessions of a model, or for `consolidation`, while
 * `failures` names one. Returns how often a model's reviewer was started.
 */
function failing(providers: Context["providers"], failures: Map<string, Failure | "missing">) {
  for (const provider of providers.values()) {
    const models = new Map<string, string | undefined>();
    const create = provider.createSession.bind(provider);
    provider.createSession = async (phase, label, options) => {
      const id = await create(phase, label, options);
      // A Build or Fix step may run on the same model.
      if (label.startsWith("Review ")) models.set(id, options?.model);
      return id;
    };
    spyOn(provider, "observeSession").mockImplementation(async (sessionId) => {
      const failure = failures.get(
        sessionId.includes(CONSOLIDATION) ? CONSOLIDATION : (models.get(sessionId) ?? ""),
      );
      if (failure === "missing") return { status: "missing" } as never;
      return failure
        ? ({ status: "error", ...failure } as never)
        : { status: await provider.status(sessionId) };
    });
  }
  return (model: string) =>
    [...providers.values()]
      .flatMap((provider) => reviewerSessionCreates(provider))
      .filter((entry) => entry.options?.model === model).length;
}

const consolidations = (provider: FanoutProvider) =>
  provider.created.filter(({ label }) => label === "Review · Consolidation").length;

async function start(context: Context, reviewers: Array<[BuildPipelineAgent, string]>) {
  const { service, read } = context;
  const { id } = await service.start(
    startInput(reviewers.map(([agent, model]) => ({ agent, model }))),
  );
  return {
    id,
    read: () => read(id),
    pass: async (count = 1) => {
      for (let done = 0; done < count; done += 1) await service.advanceNow(id);
      return read(id);
    },
    async until(predicate: (pipeline: Awaited<ReturnType<typeof read>>) => boolean) {
      let current = await read(id);
      for (let pass = 0; pass < 30 && !predicate(current); pass += 1) {
        await service.advanceNow(id);
        current = await read(id);
      }
      if (!predicate(current)) throw new Error(`Stuck in ${current.phase}: ${current.error}`);
      return current;
    },
  };
}

/**
 * Waits until the panel hands over, and leaves the consolidation running: one
 * that answers at once ends the review, and its record, in the same pass.
 */
function untilConsolidating(context: Context, build: Awaited<ReturnType<typeof start>>) {
  context.provider.runningConsolidation = true;
  return build.until(({ reviewFanout }) => reviewFanout?.consolidation?.state === "sent");
}

const waits = (pipeline: { providerRecovery?: { pending?: unknown } }) =>
  pipeline.providerRecovery?.pending !== undefined;

describe("reviewers that failed for different reasons", () => {
  test("only the overloaded one runs again; the unpaid one waits for Retry", async () => {
    await withPipeline(
      async (context) => {
        const failures = new Map<string, Failure>([
          ["opus", OVERLOADED],
          ["sonnet", BILLING],
        ]);
        const starts = failing(context.providers, failures);
        const build = await start(context, [
          ["claude", "sonnet"],
          ["claude", "opus"],
        ]);
        const waiting = await build.until(waits);
        expect(waiting.phase).toBe("reviewing");
        expect(waiting.providerRecovery?.pending?.cause).toBe("provider-unavailable");
        failures.delete("opus");
        const done = await untilConsolidating(context, build);
        expect(starts("opus")).toBe(2);
        expect(starts("sonnet")).toBe(1);
        expect(done.reviewFanout!.reviewers.map(({ status }) => status)).toEqual([
          "failed",
          "completed",
        ]);
        expect(done.error).toBeUndefined();
      },
      { providerRetryDelaysMs: [0] },
    );
  });

  test("an account of one provider starts that provider's reviewers only", async () => {
    const login: StepSignIn = { ranOn: "a", next: "a", signedIn: false, busy: false };
    await withPipeline(
      async (context) => {
        const failures = new Map<string, Failure>([
          ["opus", SIGNED_OUT],
          ["gpt", SIGNED_OUT],
        ]);
        const starts = failing(context.providers, failures);
        const build = await start(context, [
          ["claude", "opus"],
          ["codex", "gpt"],
        ]);
        const waiting = await build.until(({ phase }) => phase === "failed");
        expect(waiting.providerRecovery?.pending).toMatchObject({
          state: "account",
          agent: "claude",
        });
        Object.assign(login, { next: "b", signedIn: true });
        failures.delete("opus");
        await untilConsolidating(context, build);
        expect(starts("opus")).toBe(2);
        expect(starts("gpt")).toBe(1);
      },
      { stepSignIn: async () => ({ ...login }) },
    );
  });

  test("a package that cannot be verified stops the build instead of starting everyone", async () => {
    await withPipeline(
      async (context) => {
        const starts = failing(
          context.providers,
          new Map([
            ["opus", OVERLOADED],
            ["sonnet", BILLING],
          ]),
        );
        const build = await start(context, [
          ["claude", "opus"],
          ["claude", "sonnet"],
        ]);
        await build.until(waits);
        context.packageGeneration.failVerification = true;
        const stopped = await build.until(({ phase }) => phase === "failed");
        expect(stopped.error).toContain("Press Retry");
        expect(waits(stopped)).toBe(false);
        expect(starts("opus")).toBe(1);
        expect(starts("sonnet")).toBe(1);
      },
      { providerRetryDelaysMs: [0] },
    );
  });

  test("the longest wait a provider asked for holds for the whole panel", async () => {
    await withPipeline(
      async (context) => {
        const failures = new Map<string, Failure>([
          ["opus", OVERLOADED],
          ["sonnet", { ...OVERLOADED, retryAfterMs: 90_000 }],
        ]);
        const starts = failing(context.providers, failures);
        const build = await start(context, [
          ["claude", "opus"],
          ["claude", "sonnet"],
        ]);
        const waiting = await build.until(waits);
        const left = Date.parse(waiting.providerRecovery!.pending!.retryAt!) - Date.now();
        expect(left).toBeGreaterThan(60_000);
        expect(left).toBeLessThanOrEqual(90_000);
        await build.pass(2);
        expect(starts("sonnet")).toBe(1);
        setSystemTime(Date.now() + 91_000);
        failures.clear();
        await untilConsolidating(context, build);
        expect(starts("sonnet")).toBe(2);
        expect(starts("opus")).toBe(2);
      },
      { providerRetryDelaysMs: [0] },
    );
  });
});

describe("a stopped consolidation", () => {
  test("runs again alone: a reviewer that failed earlier keeps its failure", async () => {
    await withPipeline(
      async (context) => {
        const failures = new Map<string, Failure>([
          ["opus", OVERLOADED],
          [CONSOLIDATION, OVERLOADED],
        ]);
        const starts = failing(context.providers, failures);
        // The fake consolidation cites the first reviewer, so that one reports.
        const build = await start(context, [
          ["claude", "sonnet"],
          ["claude", "opus"],
        ]);
        await build.until(waits);
        failures.delete(CONSOLIDATION);
        await build.until(({ phase }) => phase === "addressing-findings");
        expect(consolidations(context.provider)).toBe(2);
        expect(starts("opus")).toBe(1);
        expect(starts("sonnet")).toBe(1);
      },
      { providerRetryDelaysMs: [0] },
    );
  });

  test("its own unknown error is not explained by a reviewer's", async () => {
    await withPipeline(
      async (context) => {
        failing(
          context.providers,
          new Map<string, Failure>([
            ["opus", OVERLOADED],
            [CONSOLIDATION, { error: "API Error: 400 invalid request" }],
          ]),
        );
        const build = await start(context, [
          ["claude", "opus"],
          ["claude", "sonnet"],
        ]);
        const failed = await build.until(({ phase }) => phase === "failed");
        expect(failed.error).toContain("400 invalid request");
        expect(waits(failed)).toBe(false);
        expect(consolidations(context.provider)).toBe(1);
      },
      { providerRetryDelaysMs: [0] },
    );
  });

  test("waits as long as its provider asks, and not for hours", async () => {
    await withPipeline(
      async (context) => {
        const failures = new Map<string, Failure>([
          [CONSOLIDATION, { ...OVERLOADED, retryAfterMs: 90_000 }],
        ]);
        failing(context.providers, failures);
        const build = await start(context, [
          ["claude", "opus"],
          ["claude", "sonnet"],
        ]);
        const waiting = await build.until(waits);
        expect(
          Date.parse(waiting.providerRecovery!.pending!.retryAt!) - Date.now(),
        ).toBeGreaterThan(60_000);
        failures.set(CONSOLIDATION, { ...OVERLOADED, retryAfterMs: 3 * 60 * 60_000 });
        setSystemTime(Date.now() + 91_000);
        const failed = await build.until(({ phase }) => phase === "failed");
        expect(failed.error).toContain("asked to wait 180 min");
        expect(consolidations(context.provider)).toBe(2);
      },
      { providerRetryDelaysMs: [0, 0] },
    );
  });

  test("a prompt refused for sign-in waits for an account, with the reports kept", async () => {
    const login: StepSignIn = { ranOn: "a", next: "a", signedIn: false, busy: false };
    await withPipeline(
      async (context) => {
        const { provider } = context;
        const starts = failing(context.providers, new Map());
        const send = provider.send.bind(provider);
        provider.send = async (sessionId, prompt, options) => {
          if (sessionId.includes(CONSOLIDATION) && !login.signedIn) {
            throw new PromptRejectedError("Claude isn't signed in. Run /login.", {
              signInRequired: true,
            });
          }
          return send(sessionId, prompt, options);
        };
        const build = await start(context, [
          ["claude", "opus"],
          ["claude", "sonnet"],
        ]);
        const failed = await build.until(({ phase }) => phase === "failed");
        expect(failed.error).toContain("the Claude account is signed out");
        expect(failed.providerRecovery?.pending).toMatchObject({ state: "account" });
        Object.assign(login, { next: "b", signedIn: true });
        await build.until(({ phase }) => phase === "addressing-findings");
        expect(starts("opus")).toBe(1);
        expect(starts("sonnet")).toBe(1);
        expect(
          provider.sent.filter(({ sessionId }) => sessionId.includes(CONSOLIDATION)),
        ).toHaveLength(1);
      },
      { stepSignIn: async () => ({ ...login }) },
    );
  });
});

describe("a report the result tool already has", () => {
  const strict = (value: unknown) => {
    const report = value as StructuredReviewReport;
    return {
      ...report,
      issues: report.issues.map((issue) => ({ ...issue, alternativeFixes: [] })),
    };
  };
  const scope = { environmentId: "env-1", projectId: "project-1" };

  test.each([
    ["an overloaded provider", OVERLOADED] as const,
    ["a lost session", "missing"] as const,
  ])(
    "a reviewer that handed it in before %s is done, and is not asked twice",
    async (_name, failure) => {
      await withPipeline(
        async (context) => {
          const { provider, workflowResults } = context;
          const failures = new Map<string, Failure | "missing">();
          const starts = failing(context.providers, failures);
          provider.runningModels.add("opus");
          const build = await start(context, [
            ["claude", "opus"],
            ["claude", "sonnet"],
          ]);
          const opus = (pipeline: Awaited<ReturnType<typeof build.read>>) =>
            pipeline.reviewFanout?.reviewers.find(({ model }) => model === "opus");
          const running = await build.until((pipeline) => opus(pipeline)?.dispatchState === "sent");
          const { providerSessionId, requestId } = opus(running)!;
          expect(
            await workflowResults!.submit(scope, requestId!, reportFor("Handed in")),
          ).toMatchObject({ ok: true });
          failures.set("opus", failure);
          const settled = await build.until(
            (pipeline) => !["pending", "running"].includes(opus(pipeline)?.status ?? "pending"),
          );
          expect(opus(settled)).toMatchObject({ status: "completed" });
          expect(opus(settled)!.error).toBeUndefined();
          expect(starts("opus")).toBe(1);
          expect(
            provider.sent.filter(({ sessionId }) => sessionId === providerSessionId),
          ).toHaveLength(1);
        },
        { toolMode: true, toolKinds: ["review-report"], providerRetryDelaysMs: [0] },
      );
    },
  );

  test("a consolidation whose session is gone is finished from it", async () => {
    await withPipeline(
      async (context) => {
        const { provider, workflowResults } = context;
        const failures = new Map<string, Failure | "missing">();
        failing(context.providers, failures);
        provider.runningConsolidation = true;
        const build = await start(context, [
          ["claude", "opus"],
          ["claude", "sonnet"],
        ]);
        const running = await build.until(
          ({ reviewFanout }) => reviewFanout?.consolidation?.state === "sent",
        );
        const { providerSessionId, requestId } = running.reviewFanout!.consolidation!;
        const report = await provider.structured<unknown>(providerSessionId, requestId);
        expect(
          await workflowResults!.submit(
            scope,
            requestId,
            strict(report?.ok ? report.value : undefined),
          ),
        ).toMatchObject({ ok: true });
        failures.set(CONSOLIDATION, "missing");
        await build.until(({ phase }) => phase === "addressing-findings");
        expect(consolidations(provider)).toBe(1);
      },
      { toolMode: true },
    );
  });
});
