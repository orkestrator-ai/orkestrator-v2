import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { CommandFailedError } from "../shell.js";
import { describe, expect, spyOn, test } from "bun:test";
import type { PrMonitorEnvironmentState, PrMonitorEvent } from "@orkestrator/protocol/pr-monitor";
import type { PrTargetRepositorySettings } from "@orkestrator/protocol/git-workflow-prompts";
import {
  type PrAutoMergeOptions,
  decideAutoMerge,
  PR_AUTO_MERGE_RESOLVE_SETTLE_MS,
  PR_AUTO_MERGE_RETRY_BASE_MS,
  PR_AUTO_MERGE_RETRY_MAX_MS,
  PrAutoMergeController,
} from "./pr-auto-merge.js";
import { ChecksUnsettledError } from "./checks-settling.js";
import type { Environment } from "../models.js";
import { createEnvironment } from "../storage/service.js";

const PR_URL = "https://github.com/acme/repo/pull/7";

function environment(overrides: Partial<Environment> = {}): Environment {
  return {
    ...createEnvironment("project", { name: "feature" }),
    id: "env-1",
    environmentType: "local",
    worktreePath: "/tmp/feature",
    status: "running",
    setupPhase: "ready",
    prUrl: PR_URL,
    prState: "open",
    hasMergeConflicts: false,
    prMergeability: "clean",
    autoMerge: true,
    autoMergePrUrl: PR_URL,
    autoMergeEnabledAt: new Date(Date.now() - 1000).toISOString(),
    ...overrides,
  };
}

function monitor(
  env: Environment,
  overrides: Partial<PrMonitorEnvironmentState> = {},
): PrMonitorEnvironmentState {
  return {
    environmentId: env.id,
    mode: "normal",
    checkInProgress: false,
    consecutiveErrors: 0,
    lastCheckAt: new Date().toISOString(),
    lastSuccessfulCheckAt: new Date().toISOString(),
    lastSuccessfulCheckStartedAt: new Date().toISOString(),
    headSha: "a".repeat(40),
    prUrl: env.prUrl,
    prState: env.prState,
    hasMergeConflicts: env.hasMergeConflicts,
    mergeability: env.prMergeability,
    checkSummary: null,
    viewerCanMerge: true,
    ...overrides,
  };
}

describe("decideAutoMerge", () => {
  test("merges a fresh, clean, open PR", () => {
    const env = environment();
    expect(decideAutoMerge(env, monitor(env))).toEqual({ kind: "merge" });
  });

  test("does nothing while auto-merge is off", () => {
    const env = environment({ autoMerge: false });
    expect(decideAutoMerge(env, monitor(env))).toEqual({ kind: "wait", reason: "disabled" });
  });

  test("waits on a stale or missing monitor reading", () => {
    const env = environment();
    expect(decideAutoMerge(env, null)).toEqual({ kind: "wait", reason: "stale" });
    expect(decideAutoMerge(env, monitor(env, { consecutiveErrors: 1 }))).toEqual({
      kind: "wait",
      reason: "stale",
    });
  });

  test("waits while checks are pending or the PR is blocked when checks are required", () => {
    const env = environment();
    expect(
      decideAutoMerge(env, monitor(env, { checkSummary: { passed: 1, pending: 1, total: 2 } }), {
        requireChecks: true,
      }),
    ).toEqual({ kind: "wait", reason: "checks-pending" });
    const unstable = environment({ prMergeability: "unstable" });
    expect(decideAutoMerge(unstable, monitor(unstable), { requireChecks: true })).toEqual({
      kind: "wait",
      reason: "checks-not-passing",
    });
    const blocked = environment({ prMergeability: "blocked" });
    expect(decideAutoMerge(blocked, monitor(blocked), { requireChecks: true })).toEqual({
      kind: "wait",
      reason: "blocked",
    });
  });

  test("explicitly opting out merges past failing or pending checks GitHub does not require", () => {
    const unstable = environment({ prMergeability: "unstable" });
    expect(
      decideAutoMerge(
        unstable,
        monitor(unstable, { checkSummary: { passed: 1, pending: 1, total: 3 } }),
        { requireChecks: false },
      ),
    ).toEqual({ kind: "merge" });
    // Required checks surface as `blocked`, which GitHub would refuse anyway.
    const blocked = environment({ prMergeability: "blocked" });
    expect(decideAutoMerge(blocked, monitor(blocked))).toEqual({
      kind: "wait",
      reason: "blocked",
    });
  });

  test("waits while another lifecycle operation owns the environment", () => {
    const env = environment({ lifecycleOperation: "merging" });
    expect(decideAutoMerge(env, monitor(env))).toEqual({ kind: "wait", reason: "busy" });
  });

  test("resolves conflicts once per episode", () => {
    const env = environment({ hasMergeConflicts: true, prMergeability: "dirty" });
    expect(decideAutoMerge(env, monitor(env))).toEqual({ kind: "resolve" });
    const armed = { ...env, prRecheckAfterAgentCompletionArmedAt: "2026-10-31T00:00:00.000Z" };
    expect(decideAutoMerge(armed, monitor(armed))).toEqual({
      kind: "wait",
      reason: "resolve-pending",
    });
  });

  test("waits on a dirty merge state that GitHub has not reported as a conflict", () => {
    const env = environment({ hasMergeConflicts: false, prMergeability: "dirty" });
    expect(decideAutoMerge(env, monitor(env))).toEqual({ kind: "wait", reason: "conflicts" });
  });

  test("ignores a merged PR", () => {
    const env = environment({ prState: "merged" });
    expect(decideAutoMerge(env, monitor(env))).toEqual({ kind: "wait", reason: "not-open" });
  });
});

function harness(
  initial: Environment,
  defaultLogging = false,
  resolveSettled?: (environmentId: string) => boolean,
  checks: Pick<PrAutoMergeOptions, "confirmConflict" | "resolveOutcome" | "gate"> = {},
) {
  let stored = initial;
  let monitorState: PrMonitorEnvironmentState | null = monitor(initial);
  const listeners = new Set<(event: PrMonitorEvent) => void>();
  const invocations: Array<{ command: string; args: Record<string, unknown> }> = [];
  const timers: Array<{ callback: () => void; delayMs: number; cancelled: boolean }> = [];
  let failNext: Error | null = null;
  let nextStatus: string | null = null;
  let onInvoke: ((command: string) => void) | null = null;
  let requireChecks: boolean | undefined;
  let repository: PrTargetRepositorySettings = { prBaseBranch: "develop" };
  const warnings: string[] = [];
  const storage = {
    getEnvironment: async (id: string) => (id === stored.id ? stored : null),
    loadEnvironments: async () => [stored],
    updateEnvironment: async (
      _id: string,
      updates: Record<string, unknown>,
      predicate?: (env: Environment) => boolean | Promise<boolean>,
    ) => {
      if (!predicate || (await predicate(stored))) stored = { ...stored, ...updates };
      return stored;
    },
    loadConfig: async () =>
      ({
        global: {
          enabledAgentPlatforms: ["claude"],
          ...(requireChecks === undefined ? {} : { autoMergeRequireChecks: requireChecks }),
        },
        repositories: {},
      }) as never,
    getRepositoryConfig: async () => repository as never,
  };
  const controller = new PrAutoMergeController({
    storage,
    invoke: async <T>(command: string, args: Record<string, unknown> = {}) => {
      invocations.push({ command, args });
      onInvoke?.(command);
      if (failNext) {
        const error = failNext;
        failNext = null;
        throw error;
      }
      const status = nextStatus ?? "accepted";
      nextStatus = null;
      return (command === "launch_native_agent_job" ? { status, error: "agent refused" } : {}) as T;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    monitorState: () => monitorState,
    ...checks,
    ...(resolveSettled
      ? { resolveSettled: async (environmentId: string) => resolveSettled(environmentId) }
      : {}),
    schedule: (callback, delayMs) => {
      const timer = { callback, delayMs, cancelled: false };
      timers.push(timer);
      return timer;
    },
    cancel: (timer) => {
      (timer as { cancelled: boolean }).cancelled = true;
    },
    ...(defaultLogging ? {} : { onWarning: (warning) => void warnings.push(warning.event) }),
  });
  return {
    controller,
    storage,
    get stored() {
      return stored;
    },
    setMonitor(state: PrMonitorEnvironmentState | null) {
      monitorState = state;
    },
    invocations,
    timers,
    listeners,
    warnings,
    set(next: Environment) {
      stored = next;
      monitorState = monitor(next);
    },
    nextStatus(status: string) {
      nextStatus = status;
    },
    requireChecks(value: boolean | undefined) {
      requireChecks = value;
    },
    setRepository(value: PrTargetRepositorySettings) {
      repository = value;
    },
    failNextInvoke(error: Error) {
      failNext = error;
    },
    /** Runs inside each command, as a launch that arms the re-check token does. */
    onInvoke(callback: (command: string) => void) {
      onInvoke = callback;
    },
    async announce() {
      const state = monitorState!;
      for (const listener of listeners) listener({ environmentId: stored.id, state });
      await controller.evaluate(stored.id);
    },
  };
}

describe("PrAutoMergeController", () => {
  test.each([null, "main"])(
    "holds a resumed intent with target pin %s until dev is approved",
    async (pin) => {
      const h = harness(
        environment({
          prBaseBranch: "dev",
          autoMergeBaseRef: pin,
          autoMergeTargetBranch: pin,
        }),
      );
      try {
        h.setRepository({ defaultBranch: "dev", prBaseBranch: "" });
        await h.controller.resume();
        expect(h.stored.autoMergeError).toContain("destination changed");
        expect(h.invocations).toEqual([]);

        h.set({ ...h.stored, autoMergeBaseRef: "dev", autoMergeTargetBranch: "dev" });
        await h.controller.evaluate("env-1");
        expect(h.invocations).toEqual([
          {
            command: "merge_environment_pr",
            args: expect.objectContaining({ expectedBaseRef: "dev", expectedTargetBranch: "dev" }),
          },
        ]);
      } finally {
        h.controller.dispose();
      }
    },
  );

  test("holds a retargeted PR even though its head is ready and unchanged", async () => {
    const h = harness(
      environment({
        prBaseBranch: "release",
        autoMergeBaseRef: "main",
        autoMergeTargetBranch: "main",
      }),
    );
    try {
      await h.controller.evaluate("env-1");
      expect(h.invocations).toEqual([]);
      expect(h.stored.autoMergeError).toContain("destination changed");
    } finally {
      h.controller.dispose();
    }
  });

  test("merges a ready PR when the monitor announces it", async () => {
    const env = environment();
    const h = harness(env);
    h.controller.start();
    await h.announce();
    expect(h.invocations).toEqual([
      {
        command: "merge_environment_pr",
        args: {
          environmentId: "env-1",
          method: "squash",
          deleteBranch: true,
          cleanupAfterMerge: false,
          expectedHeadSha: "a".repeat(40),
          expectedPrUrl: PR_URL,
          expectedBaseRef: "develop",
          expectedTargetBranch: "develop",
          autoMergeEnabledAt: env.autoMergeEnabledAt,
        },
      },
    ]);
  });

  // `merge_environment_pr` refuses a pinned merge whose effects differ from
  // the ones it would apply ("The pull request or merge effects changed").
  test("keeps the branch of a project's home checkout", async () => {
    const h = harness(environment({ projectHome: true }));
    await h.controller.evaluate("env-1");
    expect(h.invocations[0]?.args).toMatchObject({ deleteBranch: false, cleanupAfterMerge: false });
  });

  test("carries a cleanup the user already requested", async () => {
    const h = harness(environment({ cleanupAfterMergeRequestedAt: new Date().toISOString() }));
    await h.controller.evaluate("env-1");
    expect(h.invocations[0]?.args).toMatchObject({ deleteBranch: true, cleanupAfterMerge: true });
  });

  test("asks for cleanup when auto-merge was turned on with cleanup", async () => {
    const h = harness(environment({ autoMergeCleanup: true }));
    await h.controller.evaluate("env-1");
    expect(h.invocations[0]?.args).toMatchObject({ deleteBranch: true, cleanupAfterMerge: true });
  });

  test("completed cleanup neither records an error nor schedules another attempt", async () => {
    const logs = captureLogs();
    const h = harness(
      environment({ cleanupAfterMergeRequestedAt: new Date().toISOString() }),
      true,
    );
    const get = h.storage.getEnvironment;
    h.storage.getEnvironment = async (id) => (h.invocations.length ? null : get(id));
    const update = spyOn(h.storage, "updateEnvironment").mockImplementation(async () => {
      throw new Error("Environment not found");
    });
    try {
      await h.controller.evaluate("env-1");
      expect(h.invocations).toHaveLength(1);
      expect(update).not.toHaveBeenCalled();
      expect(h.timers).toHaveLength(0);
      expect(logs.records()).toHaveLength(0);
    } finally {
      update.mockRestore();
      logs.restore();
    }
  });

  for (const requested of [true, false]) {
    test(`uses latest cleanup intent after preparation: ${requested}`, async () => {
      const h = harness(
        environment({
          cleanupAfterMergeRequestedAt: requested ? undefined : new Date().toISOString(),
        }),
      );
      const load = h.storage.loadConfig;
      let reads = 0;
      h.storage.loadConfig = async () => {
        const config = await load();
        if (++reads === 2)
          h.set({
            ...h.stored,
            cleanupAfterMergeRequestedAt: requested ? new Date().toISOString() : undefined,
          });
        return config;
      };
      await h.controller.evaluate("env-1");
      expect(h.invocations[0]?.args).toMatchObject({ cleanupAfterMerge: requested });
    });
  }

  test("follows the machine's check requirement for an unstable PR", async () => {
    const required = harness(environment({ prMergeability: "unstable" }));
    required.requireChecks(true);
    required.controller.start();
    await required.announce();
    expect(required.invocations).toEqual([]);

    const unset = harness(environment({ prMergeability: "unstable" }));
    unset.storage.loadConfig = async () => ({ global: {}, repositories: {} }) as never;
    unset.setMonitor(monitor(unset.stored, { checkSummary: { passed: 1, pending: 1, total: 2 } }));
    unset.controller.start();
    await unset.announce();
    expect(unset.invocations).toEqual([]);

    const optedOut = harness(environment({ prMergeability: "unstable" }));
    optedOut.requireChecks(false);
    await optedOut.controller.evaluate("env-1");
    expect(optedOut.invocations.map((invocation) => invocation.command)).toEqual([
      "merge_environment_pr",
    ]);
  });

  test("launches Resolve in the background for a conflicting PR", async () => {
    const h = harness(environment({ hasMergeConflicts: true, prMergeability: "dirty" }));
    await h.controller.evaluate("env-1");
    expect(h.invocations).toHaveLength(1);
    const [launch] = h.invocations;
    expect(launch?.command).toBe("launch_native_agent_job");
    expect(launch?.args).toMatchObject({
      environmentId: "env-1",
      agent: "claude",
      title: "Resolve",
      conversationMode: "build",
      completionAction: "refresh-pr-after-agent-completion",
      tabReuse: "any-agent",
      activateTab: false,
    });
    expect(String(launch?.args.prompt)).toContain("develop");
  });

  test("does nothing for an environment with auto-merge off", async () => {
    const h = harness(environment({ autoMerge: false }));
    h.controller.start();
    await h.announce();
    expect(h.invocations).toEqual([]);
  });

  test("backs off after a failed merge and retries when the timer fires", async () => {
    const h = harness(environment());
    h.failNextInvoke(new Error("GitHub refused the merge"));
    await h.controller.evaluate("env-1");
    expect(h.invocations).toHaveLength(1);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]?.delayMs).toBe(PR_AUTO_MERGE_RETRY_BASE_MS);

    // A repeated reading during the back-off does not retry early.
    await h.controller.evaluate("env-1");
    expect(h.invocations).toHaveLength(1);

    h.timers[0]?.callback();
    await h.controller.evaluate("env-1");
    expect(h.invocations).toHaveLength(2);
  });

  test("dispose stops listening and cancels pending retries", async () => {
    const h = harness(environment());
    h.controller.start();
    h.failNextInvoke(new Error("transient"));
    await h.controller.evaluate("env-1");
    h.controller.dispose();
    expect(h.listeners.size).toBe(0);
    expect(h.timers[0]?.cancelled).toBe(true);
    await h.controller.evaluate("env-1");
    expect(h.invocations).toHaveLength(1);
  });
});

for (const change of ["disable", "dispose", "replace", "manual"] as const) {
  test(`Resolve preparation is fenced by ${change}`, async () => {
    const h = harness(environment({ hasMergeConflicts: true, prMergeability: "dirty" }));
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    h.storage.getRepositoryConfig = async () => {
      entered();
      await gate;
      return {} as never;
    };
    const running = h.controller.evaluate("env-1");
    await started;
    if (change === "dispose") h.controller.dispose();
    else
      h.set({
        ...h.stored,
        ...(change === "disable"
          ? { autoMerge: false }
          : change === "replace"
            ? { prUrl: PR_URL + "1" }
            : { prRecheckAfterAgentCompletionArmedAt: "manual" }),
      });
    release();
    await running;
    expect(h.invocations).toHaveLength(0);
    expect(h.timers).toHaveLength(0);
  });
}

test("stopped and unprepared Resolve environments wait without retries, then run when ready", async () => {
  const h = harness(
    environment({ status: "stopped", hasMergeConflicts: true, prMergeability: "dirty" }),
  );
  await h.controller.evaluate("env-1");
  expect(h.invocations).toHaveLength(0);
  expect(h.timers).toHaveLength(0);
  h.set({ ...h.stored, status: "running", setupPhase: "pending" });
  await h.controller.evaluate("env-1");
  expect(h.invocations).toHaveLength(0);
  h.set({ ...h.stored, setupPhase: "ready" });
  await h.controller.evaluate("env-1");
  expect(h.invocations).toHaveLength(1);
});

test("cached, old, unbound, and different-head readings cannot authorize a merge", async () => {
  const h = harness(environment());
  h.setMonitor(
    monitor(h.stored, { lastSuccessfulCheckStartedAt: new Date(Date.now() - 2000).toISOString() }),
  );
  await h.controller.evaluate("env-1");
  h.setMonitor(monitor(h.stored, { headSha: null }));
  await h.controller.evaluate("env-1");
  h.setMonitor(
    monitor(h.stored, {
      lastSuccessfulCheckStartedAt: new Date(Date.now() - 120000).toISOString(),
    }),
  );
  await h.controller.evaluate("env-1");
  h.set({ ...h.stored, prUrl: PR_URL + "1" });
  await h.controller.evaluate("env-1");
  expect(h.invocations).toHaveLength(0);
});

test("success holds a pending merge, and armed Resolve stays held after its timer", async () => {
  const h = harness(environment());
  await h.controller.evaluate("env-1");
  await h.controller.evaluate("env-1");
  expect(h.invocations).toHaveLength(1);
  h.timers.at(-1)!.callback();
  await h.controller.evaluate("env-1");
  expect(h.invocations).toHaveLength(2);
  const r = harness(environment({ hasMergeConflicts: true, prMergeability: "dirty" }));
  await r.controller.evaluate("env-1");
  r.set({ ...r.stored, prRecheckAfterAgentCompletionArmedAt: "owned" });
  r.timers.at(-1)!.callback();
  await r.controller.evaluate("env-1");
  expect(r.invocations).toHaveLength(1);
});

test("failure backoff reaches its ceiling, exposes an error, and recovery clears it", async () => {
  const h = harness(environment());
  h.failNextInvoke(new Error("refused"));
  await h.controller.evaluate("env-1");
  for (let attempt = 0; attempt < 7; attempt++) {
    expect(h.timers.at(-1)!.delayMs).toBe(
      Math.min(PR_AUTO_MERGE_RETRY_BASE_MS * 2 ** attempt, PR_AUTO_MERGE_RETRY_MAX_MS),
    );
    expect(h.stored.autoMergeError).toBe("refused");
    if (attempt < 6) h.failNextInvoke(new Error("refused"));
    h.timers.at(-1)!.callback();
    await h.controller.evaluate("env-1");
    // Drain the coalesced pass before firing another timer.
    await h.controller.evaluate("env-1");
  }
  expect(h.stored.autoMergeError).toBeNull();
});

for (const reason of ["disabled", "terminal", "removed"] as const) {
  test(`${reason} cancels retries`, async () => {
    const h = harness(environment());
    h.controller.start();
    await h.controller.evaluate("env-1");
    if (reason === "removed") {
      for (const listener of h.listeners) listener({ environmentId: "env-1", removed: true });
    } else {
      h.set({
        ...h.stored,
        ...(reason === "disabled" ? { autoMerge: false } : { prState: "closed" }),
      });
      await h.controller.evaluate("env-1");
    }
    expect(h.timers[0]!.cancelled).toBe(true);
  });
}

for (const status of ["rejected", "unknown"]) {
  test(`Resolve ${status} status is visible and does not count as a successful launch`, async () => {
    const h = harness(environment({ hasMergeConflicts: true, prMergeability: "dirty" }));
    h.nextStatus(status);
    await h.controller.evaluate("env-1");
    expect(h.stored.autoMergeError).toContain(
      status === "rejected" ? "agent refused" : "unconfirmed",
    );
    expect(h.timers[0]!.delayMs).toBe(PR_AUTO_MERGE_RETRY_BASE_MS);
  });
}

for (const change of ["disable", "dispose", "intent", "head", "readiness", "policy"] as const) {
  test(`final policy loading fences merge after ${change}`, async () => {
    const h = harness(environment({ prMergeability: "unstable" }));
    h.requireChecks(false);
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const loadConfig = h.storage.loadConfig;
    let reads = 0;
    h.storage.loadConfig = async () => {
      if (++reads === 2) {
        entered();
        await gate;
      }
      return loadConfig();
    };
    const running = h.controller.evaluate("env-1");
    await started;
    switch (change) {
      case "disable":
        h.set({ ...h.stored, autoMerge: false });
        break;
      case "dispose":
        h.controller.dispose();
        break;
      case "intent":
        h.set({ ...h.stored, autoMergeEnabledAt: new Date().toISOString() });
        break;
      case "head":
        // Even a ready replacement must not substitute an unauthorized head.
        h.setMonitor(monitor(h.stored, { headSha: "b".repeat(40) }));
        break;
      case "readiness":
        h.setMonitor(monitor(h.stored, { viewerCanMerge: false }));
        break;
      case "policy":
        h.requireChecks(true);
        break;
    }
    release();
    await running;
    expect(h.invocations).toEqual([]);
    expect(h.timers).toEqual([]);
  });
}

test.each(["merge", "resolve"] as const)(
  "default %s failure logging classifies GitHub errors",
  async (kind) => {
    const h = harness(
      environment(kind === "resolve" ? { hasMergeConflicts: true, prMergeability: "dirty" } : {}),
      true,
    );
    const logs = captureLogs();
    try {
      h.failNextInvoke(
        new CommandFailedError("gh auth login: private command output", { exitCode: 4 }),
      );
      await h.controller.evaluate("env-1");
      expect(logs.records()).toMatchObject([
        {
          area: "pull-request",
          level: "warn",
          event: `auto-merge.${kind}-failed`,
          fields: {
            environmentId: "env-1",
            reason: "auth-failed",
            exitCode: 4,
            signal: null,
            error: { name: "CommandFailedError", outputOmitted: true, exitCode: 4 },
          },
        },
      ]);
      expect(logs.lines.join("\n")).not.toContain("private command output");
      expect(logs.records()[0]?.fields).not.toHaveProperty("detail");
    } finally {
      h.controller.dispose();
      logs.restore();
    }
  },
);

test("a conflict-free reading ends the Resolve hold and backoff, so the next conflict launches at once", async () => {
  const h = harness(environment({ hasMergeConflicts: true, prMergeability: "dirty" }));
  h.failNextInvoke(new Error("agent unavailable"));
  await h.controller.evaluate("env-1");
  expect(h.invocations).toHaveLength(1);
  const backoff = h.timers.at(-1)!;
  // Still conflicting: the failed launch waits for its backoff.
  await h.controller.evaluate("env-1");
  expect(h.invocations).toHaveLength(1);

  h.set({ ...h.stored, hasMergeConflicts: false, prMergeability: "blocked" });
  await h.controller.evaluate("env-1");
  expect(backoff.cancelled).toBe(true);
  h.set({ ...h.stored, hasMergeConflicts: true, prMergeability: "dirty" });
  await h.controller.evaluate("env-1");
  expect(h.invocations).toHaveLength(2);
  expect(h.invocations[1]?.args).toMatchObject({ tabReuse: "any-agent" });
});

test("a conflict-free reading does not lift a pending merge's hold", async () => {
  const h = harness(environment());
  await h.controller.evaluate("env-1");
  expect(h.invocations).toHaveLength(1);
  await h.controller.evaluate("env-1");
  expect(h.invocations).toHaveLength(1);
  expect(h.timers.at(-1)!.cancelled).toBe(false);
});

/** An armed, conflicting environment whose monitor readings are all fresh. */
function resolvingEnvironment(overrides: Partial<Environment> = {}): Environment {
  return environment({
    autoMergeEnabledAt: new Date(Date.now() - 55_000).toISOString(),
    hasMergeConflicts: true,
    prMergeability: "dirty",
    prRecheckAfterAgentCompletionArmedAt: new Date(Date.now() - 54_000).toISOString(),
    ...overrides,
  });
}

/** Lets the controller's unawaited follow-up pass run. */
async function flush(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

function isoAgo(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

test("completed resolution retries only after a reading past the settle window, then stops at three", async () => {
  const completed = isoAgo(PR_AUTO_MERGE_RESOLVE_SETTLE_MS + 10_000);
  const h = harness(resolvingEnvironment({ autoMergeResolveCompletedAt: completed }));
  // A reading from inside the settle window may still show the old conflict.
  h.setMonitor(monitor(h.stored, { lastSuccessfulCheckStartedAt: isoAgo(15_000) }));
  await h.controller.evaluate("env-1");
  expect(h.invocations).toHaveLength(0);
  expect(h.stored.autoMergeResolveAttempts ?? 0).toBe(0);
  h.setMonitor(monitor(h.stored));
  await h.controller.evaluate("env-1");
  await flush();
  expect(h.stored.autoMergeResolveAttempts).toBe(1);
  expect(h.stored.prRecheckAfterAgentCompletionArmedAt).toBeUndefined();
  // The prompt goes back to the open Resolve tab without waiting for another reading.
  expect(h.invocations).toHaveLength(1);
  expect(h.invocations[0]).toMatchObject({
    command: "launch_native_agent_job",
    args: { title: "Resolve", tabReuse: "any-agent" },
  });
  h.set({
    ...h.stored,
    autoMergeResolveAttempts: 2,
    prRecheckAfterAgentCompletionArmedAt: completed,
    autoMergeResolveCompletedAt: completed,
  });
  await h.controller.evaluate("env-1");
  await flush();
  expect(h.stored.autoMerge).toBe(false);
  expect(h.stored.autoMergeError).toContain("three attempts");
  expect(h.invocations).toHaveLength(1);
  h.controller.dispose();
});

test("a second Resolve can clear conflicts and continue to merge with cleanup", async () => {
  const completed = isoAgo(PR_AUTO_MERGE_RESOLVE_SETTLE_MS + 10_000);
  const h = harness(
    resolvingEnvironment({ autoMergeCleanup: true, autoMergeResolveCompletedAt: completed }),
  );
  await h.controller.evaluate("env-1");
  await flush();
  expect(h.invocations[0]?.command).toBe("launch_native_agent_job");
  h.set({
    ...h.stored,
    hasMergeConflicts: false,
    prMergeability: "clean",
    prRecheckAfterAgentCompletionArmedAt: undefined,
  });
  await h.controller.evaluate("env-1");
  expect(h.invocations[1]).toMatchObject({
    command: "merge_environment_pr",
    args: { cleanupAfterMerge: true },
  });
  h.controller.dispose();
});

test("a settled manual Resolve records its completion and is sent again after the settle window", async () => {
  let settled = false;
  // Armed by a manual press: no automatic request id, no completion time.
  const h = harness(resolvingEnvironment(), false, () => settled);
  await h.controller.evaluate("env-1");
  expect(h.stored.autoMergeResolveCompletedAt).toBeUndefined();
  expect(h.invocations).toHaveLength(0);

  settled = true;
  await h.controller.evaluate("env-1");
  const completedAt = Date.parse(h.stored.autoMergeResolveCompletedAt ?? "");
  expect(Number.isFinite(completedAt)).toBe(true);
  // The reading that noticed the settle started before it; nothing is sent yet.
  await h.controller.evaluate("env-1");
  expect(h.invocations).toHaveLength(0);
  expect(h.stored.prRecheckAfterAgentCompletionArmedAt).toBeDefined();

  h.set({ ...h.stored, autoMergeResolveCompletedAt: isoAgo(PR_AUTO_MERGE_RESOLVE_SETTLE_MS) });
  await h.controller.evaluate("env-1");
  await flush();
  expect(h.stored.autoMergeResolveAttempts).toBe(1);
  expect(h.invocations).toHaveLength(1);
  expect(h.invocations[0]).toMatchObject({
    command: "launch_native_agent_job",
    args: { tabReuse: "any-agent", completionAction: "refresh-pr-after-agent-completion" },
  });
  h.controller.dispose();
});

test("a Resolve working again restarts the settle window instead of counting an attempt", async () => {
  let settled = false;
  const h = harness(
    resolvingEnvironment({
      autoMergeResolveCompletedAt: isoAgo(PR_AUTO_MERGE_RESOLVE_SETTLE_MS + 10_000),
    }),
    false,
    () => settled,
  );
  await h.controller.evaluate("env-1");
  await flush();
  expect(h.stored.autoMergeResolveCompletedAt).toBeUndefined();
  expect(h.stored.prRecheckAfterAgentCompletionArmedAt).toBeDefined();
  expect(h.stored.autoMergeResolveAttempts ?? 0).toBe(0);
  expect(h.invocations).toHaveLength(0);

  settled = true;
  await h.controller.evaluate("env-1");
  expect(h.stored.autoMergeResolveCompletedAt).toBeDefined();
  expect(h.invocations).toHaveLength(0);
  h.controller.dispose();
});

test("a conflict-free reading after Resolve merges without sending the prompt again", async () => {
  const h = harness(
    resolvingEnvironment({
      autoMergeResolveCompletedAt: isoAgo(PR_AUTO_MERGE_RESOLVE_SETTLE_MS + 10_000),
      hasMergeConflicts: false,
      prMergeability: "clean",
      prRecheckAfterAgentCompletionArmedAt: undefined,
    }),
    false,
    () => true,
  );
  await h.controller.evaluate("env-1");
  await flush();
  expect(h.invocations.map((invocation) => invocation.command)).toEqual(["merge_environment_pr"]);
  h.controller.dispose();
});

test("a consumption that loses to a concurrent attempt count does not undercount the cap", async () => {
  let calls = 0;
  const h = harness(
    resolvingEnvironment({
      autoMergeResolveCompletedAt: isoAgo(PR_AUTO_MERGE_RESOLVE_SETTLE_MS + 10_000),
    }),
    false,
    () => {
      // Another writer counts two attempts after this pass read its snapshot.
      if ((calls += 1) === 1) h.set({ ...h.stored, autoMergeResolveAttempts: 2 });
      return true;
    },
  );
  await h.controller.evaluate("env-1");
  await flush();
  // The stale write (0 + 1) was refused; the follow-up pass counted from 2.
  expect(h.stored.autoMergeResolveAttempts).toBe(3);
  expect(h.stored.autoMerge).toBe(false);
  expect(h.stored.autoMergeError).toContain("three attempts");
  expect(h.invocations).toHaveLength(0);
  h.controller.dispose();
});

test("a consumption that loses to a re-armed token launches nothing", async () => {
  let calls = 0;
  const rearmedAt = isoAgo(1_000);
  const h = harness(
    resolvingEnvironment({
      autoMergeResolveCompletedAt: isoAgo(PR_AUTO_MERGE_RESOLVE_SETTLE_MS + 10_000),
    }),
    false,
    () => {
      // A Resolve pressed by hand re-arms the token and is still working.
      if ((calls += 1) > 1) return false;
      h.set({
        ...h.stored,
        prRecheckAfterAgentCompletionArmedAt: rearmedAt,
        autoMergeResolveCompletedAt: undefined,
      });
      return true;
    },
  );
  await h.controller.evaluate("env-1");
  await flush();
  expect(calls).toBe(2);
  expect(h.stored.prRecheckAfterAgentCompletionArmedAt).toBe(rearmedAt);
  expect(h.stored.autoMergeResolveCompletedAt).toBeUndefined();
  expect(h.stored.autoMergeResolveAttempts ?? 0).toBe(0);
  expect(h.stored.autoMerge).toBe(true);
  expect(h.invocations).toHaveLength(0);
  h.controller.dispose();
});

test("a failing settled check leaves the Resolve armed and the next reading retries", async () => {
  let fail = true;
  const h = harness(
    resolvingEnvironment({
      autoMergeResolveCompletedAt: isoAgo(PR_AUTO_MERGE_RESOLVE_SETTLE_MS + 10_000),
    }),
    false,
    () => {
      if (fail) throw new Error("storage unavailable");
      return true;
    },
  );
  await h.controller.evaluate("env-1");
  await flush();
  expect(h.warnings).toEqual(["auto-merge.evaluation-failed"]);
  expect(h.stored.prRecheckAfterAgentCompletionArmedAt).toBeDefined();
  expect(h.stored.autoMergeResolveAttempts ?? 0).toBe(0);
  expect(h.invocations).toHaveLength(0);

  fail = false;
  await h.controller.evaluate("env-1");
  await flush();
  expect(h.stored.autoMergeResolveAttempts).toBe(1);
  expect(h.invocations).toHaveLength(1);
  h.controller.dispose();
});

test("a failing consumption write counts nothing and sends nothing", async () => {
  const h = harness(
    resolvingEnvironment({
      autoMergeResolveCompletedAt: isoAgo(PR_AUTO_MERGE_RESOLVE_SETTLE_MS + 10_000),
    }),
    false,
    () => true,
  );
  const update = h.storage.updateEnvironment;
  h.storage.updateEnvironment = async () => {
    throw new Error("database is locked");
  };
  await h.controller.evaluate("env-1");
  await flush();
  expect(h.warnings).toEqual(["auto-merge.evaluation-failed"]);
  expect(h.stored.prRecheckAfterAgentCompletionArmedAt).toBeDefined();
  expect(h.stored.autoMergeResolveAttempts ?? 0).toBe(0);
  expect(h.invocations).toHaveLength(0);

  h.storage.updateEnvironment = update;
  await h.controller.evaluate("env-1");
  await flush();
  expect(h.stored.autoMergeResolveAttempts).toBe(1);
  expect(h.invocations).toHaveLength(1);
  h.controller.dispose();
});

const HEAD_BEFORE = "b".repeat(40);
const HEAD_AFTER = "a".repeat(40);

test("a Resolve that moved the head does not count, so new conflicts are resolved again", async () => {
  const completed = isoAgo(PR_AUTO_MERGE_RESOLVE_SETTLE_MS + 10_000);
  // Two attempts already counted; this one pushed (the head moved) but the
  // base moved again, so GitHub still reports conflicts.
  const h = harness(
    resolvingEnvironment({
      autoMergeResolveCompletedAt: completed,
      autoMergeResolveAttempts: 2,
      autoMergeResolveHeadSha: HEAD_BEFORE,
    }),
  );
  h.setMonitor(monitor(h.stored, { headSha: HEAD_AFTER }));
  await h.controller.evaluate("env-1");
  await flush();
  expect(h.stored.autoMerge).toBe(true);
  expect(h.stored.autoMergeError ?? null).toBeNull();
  expect(h.stored.autoMergeResolveAttempts).toBe(0);
  expect(h.stored.autoMergeResolveHeadSha).toBeUndefined();
  expect(h.invocations).toHaveLength(1);
  expect(h.invocations[0]).toMatchObject({
    command: "launch_native_agent_job",
    args: { tabReuse: "any-agent", completionAction: "refresh-pr-after-agent-completion" },
  });
  h.controller.dispose();
});

test("a Resolve that left the head where it was still counts toward the limit", async () => {
  const completed = isoAgo(PR_AUTO_MERGE_RESOLVE_SETTLE_MS + 10_000);
  const h = harness(
    resolvingEnvironment({
      autoMergeResolveCompletedAt: completed,
      autoMergeResolveAttempts: 2,
      autoMergeResolveHeadSha: HEAD_AFTER,
    }),
  );
  await h.controller.evaluate("env-1");
  await flush();
  expect(h.stored.autoMerge).toBe(false);
  expect(h.stored.autoMergeError).toContain("did not change the pull request");
  expect(h.invocations).toHaveLength(0);
  h.controller.dispose();
});

test("an automatic Resolve records the head it starts from", async () => {
  const h = harness(environment({ hasMergeConflicts: true, prMergeability: "dirty" }));
  h.setMonitor(monitor(h.stored, { headSha: HEAD_BEFORE }));
  // The launch arms the re-check token, as `launch_native_agent_job` does.
  h.onInvoke((command) => {
    if (command === "launch_native_agent_job")
      void h.storage.updateEnvironment("env-1", {
        autoMergeResolveRequestId: "automatic",
        prRecheckAfterAgentCompletionArmedAt: new Date().toISOString(),
      });
  });
  await h.controller.evaluate("env-1");
  expect(h.invocations.map((invocation) => invocation.command)).toEqual([
    "launch_native_agent_job",
  ]);
  expect(h.stored.autoMergeResolveHeadSha).toBe(HEAD_BEFORE);
  h.controller.dispose();
});

test("a Resolve started by hand records the head while it is still working", async () => {
  let settled = false;
  const h = harness(resolvingEnvironment(), false, () => settled);
  h.setMonitor(monitor(h.stored, { headSha: HEAD_BEFORE }));
  await h.controller.evaluate("env-1");
  expect(h.stored.autoMergeResolveHeadSha).toBe(HEAD_BEFORE);
  // A later head (the Resolve's own push) never replaces the starting one.
  h.setMonitor(monitor(h.stored, { headSha: HEAD_AFTER }));
  await h.controller.evaluate("env-1");
  expect(h.stored.autoMergeResolveHeadSha).toBe(HEAD_BEFORE);
  settled = true;
  await h.controller.evaluate("env-1");
  expect(h.stored.autoMergeResolveCompletedAt).toBeDefined();
  expect(h.stored.autoMergeResolveHeadSha).toBe(HEAD_BEFORE);
  h.controller.dispose();
});

test("a merge refused because the base moved is retried without an error, and its conflicts resolved at once", async () => {
  const h = harness(environment());
  h.failNextInvoke(
    new Error("gh: Base branch was modified. Review and try the merge again. (HTTP 405)"),
  );
  await h.controller.evaluate("env-1");
  expect(h.invocations.map((invocation) => invocation.command)).toEqual(["merge_environment_pr"]);
  expect(h.stored.autoMergeError ?? null).toBeNull();
  expect(h.warnings).toEqual(["auto-merge.merge-failed"]);
  expect(h.timers.at(-1)?.delayMs).toBe(PR_AUTO_MERGE_RETRY_BASE_MS);

  // The moved base brought conflicts: Resolve is not held back by the merge's hold.
  h.set({ ...h.stored, hasMergeConflicts: true, prMergeability: "dirty" });
  await h.controller.evaluate("env-1");
  expect(h.invocations.map((invocation) => invocation.command)).toEqual([
    "merge_environment_pr",
    "launch_native_agent_job",
  ]);
  h.controller.dispose();
});

test("a merge held for a check that may still appear is tried again by itself, without an error", async () => {
  const h = harness(environment());
  h.failNextInvoke(new ChecksUnsettledError());
  await h.controller.evaluate("env-1");
  expect(h.invocations).toHaveLength(1);
  expect(h.stored.autoMergeError ?? null).toBeNull();
  expect(h.stored.autoMerge).toBe(true);
  expect(h.warnings).toEqual([]);
  expect(h.timers.at(-1)?.delayMs).toBe(PR_AUTO_MERGE_RETRY_BASE_MS);

  h.setMonitor(monitor(h.stored));
  h.timers.at(-1)?.callback();
  await h.controller.evaluate("env-1");
  expect(h.invocations.map((invocation) => invocation.command)).toEqual([
    "merge_environment_pr",
    "merge_environment_pr",
  ]);
  h.controller.dispose();
});

// Progress cannot prove that a Resolve fixed the conflicts.
test("pushing Resolves stop at the durable consecutive-episode ceiling", async () => {
  const h = harness(resolvingEnvironment());
  for (let episode = 1; episode <= 10; episode++) {
    h.set({
      ...h.stored,
      prRecheckAfterAgentCompletionArmedAt: new Date().toISOString(),
      autoMergeResolveCompletedAt: isoAgo(PR_AUTO_MERGE_RESOLVE_SETTLE_MS + 10_000),
      autoMergeResolveHeadSha: HEAD_BEFORE,
    });
    h.setMonitor(monitor(h.stored, { headSha: HEAD_AFTER }));
    await h.controller.evaluate("env-1");
    await flush();
    expect(h.stored.autoMergeResolveAttempts).toBe(0);
    expect(h.stored.autoMergeResolveEpisodes).toBe(episode);
    expect(h.stored.autoMerge).toBe(episode < 10);
  }
  expect(h.stored.autoMergeError).toContain("ten episodes");
  expect(h.invocations).toHaveLength(9);
  h.controller.dispose();
});

for (const previousError of [null, "Earlier merge failure"]) {
  test(`head-branch merge race preserves the existing error: ${previousError}`, async () => {
    const h = harness(environment({ autoMergeError: previousError }));
    h.failNextInvoke(new Error("Head branch was modified. Review and try the merge again."));
    await h.controller.evaluate("env-1");
    expect(h.stored.autoMergeError ?? null).toBe(previousError);
    expect(h.timers.at(-1)?.delayMs).toBe(PR_AUTO_MERGE_RETRY_BASE_MS);
    h.controller.dispose();
  });
}

const base = "d".repeat(40);
const previous = resolvingEnvironment({
  autoMergeResolveCompletedAt: isoAgo(PR_AUTO_MERGE_RESOLVE_SETTLE_MS + 10_000),
  autoMergeResolveRequestId: "resolve-1",
  autoMergeResolveHeadSha: HEAD_BEFORE,
  autoMergeResolveBaseSha: base,
  prBaseBranch: "develop",
});

test.each(["interrupted", "failed", "unknown"] as const)(
  "pauses a %s Resolve before another dispatch",
  async (outcome) => {
    const h = harness(previous, false, () => true, { resolveOutcome: async () => outcome });
    try {
      await h.controller.evaluate("env-1");
      expect(h.stored.autoMerge).toBe(false);
      expect(h.stored.autoMergeError).toContain("Inspect the Resolve tab");
      expect(h.invocations).toHaveLength(0);
    } finally {
      h.controller.dispose();
    }
  },
);

test.each([
  ["unchanged", HEAD_BEFORE, base, 1],
  ["head", HEAD_AFTER, base, 1],
  ["base", HEAD_AFTER, "e".repeat(40), 0],
] as const)(
  "confirms both commits before retrying (%s)",
  async (reason, headSha, baseSha, attempts) => {
    let confirmed = false;
    const h = harness(previous, false, () => true, {
      resolveOutcome: async () => "completed",
      confirmConflict: async () => ({
        url: PR_URL,
        state: "open",
        headSha,
        baseSha: confirmed ? baseSha : "f".repeat(40),
        baseBranch: "develop",
        hasMergeConflicts: true,
        checkSummary: null,
        checkSummaryStatus: "skipped",
      }),
    });
    try {
      h.setMonitor(monitor(previous, { headSha, baseSha }));
      await h.controller.evaluate("env-1");
      expect(h.stored.prRecheckAfterAgentCompletionArmedAt).toBeTruthy();
      expect(h.invocations).toHaveLength(0);
      confirmed = true;
      await h.controller.evaluate("env-1");
      await flush();
      expect(h.invocations).toHaveLength(1);
      expect(h.stored.autoMergeResolveRetryReason).toBe(reason);
      expect(h.stored.autoMergeResolveAttempts).toBe(attempts);
    } finally {
      h.controller.dispose();
    }
  },
);

test("two unchanged attempts stop early", async () => {
  const h = harness({
    ...previous,
    autoMergeResolveRetryReason: "unchanged",
    autoMergeResolveEpisodes: 1,
    autoMergeResolveAttempts: 1,
  });
  try {
    h.setMonitor(monitor(previous, { headSha: HEAD_BEFORE, baseSha: base }));
    await h.controller.evaluate("env-1");
    expect(h.stored.autoMerge).toBe(false);
    expect(h.stored.autoMergeError).toContain("both branches unchanged");
    expect(h.invocations).toHaveLength(0);
  } finally {
    h.controller.dispose();
  }
});

function confirmedPair(headSha: string, baseSha: string) {
  return async () => ({
    url: PR_URL,
    state: "open" as const,
    headSha,
    baseSha,
    baseBranch: "develop",
    hasMergeConflicts: true,
    checkSummary: null,
    checkSummaryStatus: "skipped" as const,
  });
}

test("a Resolve whose outcome is still being read keeps its token and auto-merge", async () => {
  const h = harness(previous, false, () => true, { resolveOutcome: async () => "pending" });
  try {
    h.setMonitor(monitor(previous, { headSha: HEAD_AFTER, baseSha: base }));
    await h.controller.evaluate("env-1");
    await flush();
    expect(h.stored.autoMerge).toBe(true);
    expect(h.stored.autoMergeError ?? null).toBeNull();
    expect(h.stored.prRecheckAfterAgentCompletionArmedAt).toBe(
      previous.prRecheckAfterAgentCompletionArmedAt,
    );
    expect(h.invocations).toHaveLength(0);
  } finally {
    h.controller.dispose();
  }
});

test("the armed turn's outcome is read from its own request after auto-merge was restated", async () => {
  const asked: string[] = [];
  // Turning auto-merge off and on cleared the reusable launch identity.
  const restated = { ...previous, autoMergeResolveRequestId: undefined };
  const h = harness({ ...restated, resolveOutcomeRequestId: "turn-1" }, false, () => true, {
    resolveOutcome: async (_id, requestId) => {
      asked.push(requestId);
      return "completed";
    },
    confirmConflict: confirmedPair(HEAD_AFTER, base),
  });
  try {
    h.setMonitor(monitor(previous, { headSha: HEAD_AFTER, baseSha: base }));
    await h.controller.evaluate("env-1");
    await flush();
    expect(asked[0]).toBe("turn-1");
    expect(h.stored.autoMerge).toBe(true);
    expect(h.stored.autoMergeResolveEpisodes).toBe(1);
    expect(h.stored.autoMergeResolveLastRequestId).toBe("turn-1");
    expect(h.invocations).toHaveLength(1);
  } finally {
    h.controller.dispose();
  }
});

test("a token armed without a request (an older client) retries on settled tabs alone", async () => {
  const asked: string[] = [];
  const h = harness({ ...previous, autoMergeResolveRequestId: undefined }, false, () => true, {
    resolveOutcome: async (_id, requestId) => {
      asked.push(requestId);
      return "unknown";
    },
    confirmConflict: confirmedPair(HEAD_AFTER, base),
  });
  try {
    h.setMonitor(monitor(previous, { headSha: HEAD_AFTER, baseSha: base }));
    await h.controller.evaluate("env-1");
    await flush();
    expect(asked).toEqual([]);
    expect(h.stored.autoMerge).toBe(true);
    expect(h.invocations).toHaveLength(1);
  } finally {
    h.controller.dispose();
  }
});

test("a reading that changes during the final settle check needs its own confirmation", async () => {
  let settledCalls = 0;
  const newer = monitor(previous, {
    headSha: "c".repeat(40),
    baseSha: base,
    lastSuccessfulCheckStartedAt: new Date(Date.now() + 1_000).toISOString(),
  });
  const h = harness(
    previous,
    false,
    () => {
      settledCalls += 1;
      // The monitor publishes a new conflicting head while the last check runs.
      if (settledCalls === 2) h.setMonitor(newer);
      return true;
    },
    {
      resolveOutcome: async () => "completed",
      // GitHub confirms only the pair the controller first saw.
      confirmConflict: confirmedPair(HEAD_AFTER, base),
    },
  );
  try {
    h.setMonitor(monitor(previous, { headSha: HEAD_AFTER, baseSha: base }));
    await h.controller.evaluate("env-1");
    await flush();
    expect(settledCalls).toBeGreaterThanOrEqual(2);
    expect(h.stored.autoMergeResolveAttempts ?? 0).toBe(0);
    expect(h.stored.autoMergeResolveEpisodes ?? 0).toBe(0);
    expect(h.stored.prRecheckAfterAgentCompletionArmedAt).toBe(
      previous.prRecheckAfterAgentCompletionArmedAt,
    );
    expect(h.invocations).toHaveLength(0);
  } finally {
    h.controller.dispose();
  }
});

test("a reading without a rollup-confirmed head still retries from the detected pair", async () => {
  const h = harness(previous, false, () => true, {
    resolveOutcome: async () => "completed",
    confirmConflict: confirmedPair(HEAD_AFTER, base),
  });
  try {
    // A throttled or failed rollup read withholds `headSha`, not the detection's head.
    h.setMonitor(monitor(previous, { headSha: null, detectedHeadSha: HEAD_AFTER, baseSha: base }));
    await h.controller.evaluate("env-1");
    await flush();
    expect(h.stored.autoMergeResolveRetryReason).toBe("head");
    expect(h.invocations).toHaveLength(1);
  } finally {
    h.controller.dispose();
  }
});

test("a reading with neither commit says why the retry waits instead of stalling silently", async () => {
  const h = harness(previous, false, () => true, {
    resolveOutcome: async () => "completed",
    confirmConflict: confirmedPair(HEAD_AFTER, base),
  });
  try {
    h.setMonitor(monitor(previous, { headSha: null, detectedHeadSha: null, baseSha: null }));
    await h.controller.evaluate("env-1");
    await flush();
    expect(h.stored.autoMerge).toBe(true);
    expect(h.stored.autoMergeError).toContain("head and base commits");
    expect(h.stored.prRecheckAfterAgentCompletionArmedAt).toBeTruthy();
    expect(h.invocations).toHaveLength(0);
    // Once both commits are reported, the retry proceeds and the notice goes.
    h.setMonitor(monitor(previous, { headSha: HEAD_AFTER, baseSha: base }));
    await h.controller.evaluate("env-1");
    await flush();
    expect(h.invocations).toHaveLength(1);
    expect(h.stored.autoMergeError ?? null).toBeNull();
  } finally {
    h.controller.dispose();
  }
});

describe("a merge the pipeline's results decide", () => {
  type Gate = NonNullable<PrAutoMergeOptions["gate"]>;
  type Decision = Awaited<ReturnType<Gate["decide"]>>;
  function gated(decision: Decision, env: Partial<Environment> = {}) {
    const asked: unknown[] = [];
    const lanes: string[] = [];
    const reports: Array<string[] | null> = [];
    let current = decision;
    /** Runs while the merge waits for its turn. */
    const waiting: { before?: () => void } = {};
    const h = harness(
      environment({ prMergeability: "unstable", prBaseBranch: "develop", ...env }),
      false,
      undefined,
      {
        gate: {
          decide: async (input) => {
            asked.push(input);
            return current;
          },
          lanes: {
            run: async (repository, work) => {
              lanes.push(repository);
              waiting.before?.();
              return work();
            },
          },
          reports: {
            write: async (_id, _url, report) => void reports.push(report),
            drop: async () => void reports.push(null),
          },
        },
      },
    );
    h.requireChecks(false);
    h.setMonitor(
      monitor(h.stored, { checkSummary: { passed: 1, total: 3, pending: 1, requiredFailed: 0 } }),
    );
    return {
      h,
      asked,
      lanes,
      reports,
      waiting,
      decide: (next: Decision) => void (current = next),
    };
  }

  test("a ready one merges past failing and pending checks, in its repository's turn", async () => {
    const { h, asked, lanes, reports } = gated({
      kind: "ready",
      report: ["Test gap: The installer."],
    });
    await h.controller.evaluate("env-1");
    expect(asked).toEqual([
      {
        environmentId: "env-1",
        prUrl: PR_URL,
        headSha: "a".repeat(40),
        baseRef: "develop",
        origin: { kind: "auto-merge", enabledAt: h.stored.autoMergeEnabledAt! },
      },
    ]);
    expect(lanes).toEqual(["acme/repo"]);
    expect(h.invocations.map(({ command }) => command)).toEqual(["merge_environment_pr"]);
    expect(reports).toEqual([
      ["Test gap: The installer.", "1 GitHub check failed. It did not hold the merge."],
    ]);
    h.controller.dispose();
  });

  test("a merge that is refused leaves no report behind", async () => {
    const { h, reports } = gated({ kind: "ready", report: ["Test gap: One."] });
    h.failNextInvoke(new Error("Refused"));
    await h.controller.evaluate("env-1");
    expect(reports).toHaveLength(2);
    expect(reports.at(-1)).toBeNull();
    expect(h.stored.autoMergeError).toBe("Refused");
    h.controller.dispose();
  });

  test("a request that ended while it waited for its turn starts nothing", async () => {
    const other = new Date().toISOString();
    for (const change of [
      { autoMerge: false },
      { autoMergeEnabledAt: other },
      { prState: "closed" },
      { prBaseBranch: "release" },
    ] as Partial<Environment>[]) {
      const { h, asked, reports, waiting } = gated({ kind: "ready", report: [] });
      waiting.before = () => h.set({ ...h.stored, ...change });
      await h.controller.evaluate("env-1");
      expect({ change, asked, reports }).toEqual({ change, asked: [], reports: [] });
      expect(h.invocations).toEqual([]);
      h.controller.dispose();
    }
  });

  test("tests that run first hold it without an error, and their end merges it", async () => {
    const { h, decide } = gated({ kind: "testing", reason: "The tests are running." });
    await h.controller.evaluate("env-1");
    expect(h.invocations).toEqual([]);
    expect(h.stored.autoMergeError ?? null).toBeNull();
    decide({ kind: "ready", report: [] });
    await h.controller.evaluate("env-1");
    expect(h.invocations).toHaveLength(1);
    h.controller.dispose();
  });

  test("a refusal is shown, and a failed or working pipeline is not even asked", async () => {
    const { h } = gated({ kind: "refused", reason: "A test fails each time." });
    await h.controller.evaluate("env-1");
    expect(h.stored.autoMergeError).toBe("A test fails each time.");
    expect(h.invocations).toEqual([]);
    h.controller.dispose();
    for (const [status, reason] of [
      ["failed", "pipeline-failed"],
      ["running", "pipeline-running"],
    ] as const) {
      const env = environment({
        prPipelineResult: { status, prUrl: PR_URL, source: "build-pipeline" },
      });
      expect(decideAutoMerge(env, monitor(env), { requireChecks: false })).toEqual({
        kind: "wait",
        reason,
      });
      // While checks are required, they decide as before.
      expect(decideAutoMerge(env, monitor(env))).toEqual({ kind: "merge" });
    }
  });

  test("with checks required, a failing or pending check still holds it", async () => {
    const { h, asked } = gated({ kind: "ready", report: [] });
    h.requireChecks(true);
    await h.controller.evaluate("env-1");
    expect(asked).toEqual([]);
    expect(h.invocations).toEqual([]);
    h.controller.dispose();
  });
});
