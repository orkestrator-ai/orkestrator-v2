import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { BackendRuntime } from "../backend-runtime.js";
import { EnvironmentLifecycleTaskTracker } from "../environments/lifecycle-tasks.js";
import type { CommandContext } from "../commands/context.js";
import type { StorageService } from "../storage/service.js";
import { PR_CHECK_SUMMARY_REFRESH_INTERVAL_MS, type PrMonitorEffects } from "./pr-monitor.js";
import * as shell from "../shell.js";
import {
  CONTAINER_PR_HOST_PROBE_MS,
  containerPrBatchGroup,
  detectEnvironmentPullRequest,
  runContainerGh,
} from "../commands/pr-monitor.js";
import {
  PR_BATCH_READING_MAX_AGE_MS,
  PR_BATCH_TIMEOUT_MS,
  PrMonitorBatchReader,
  type PrBatchGroup,
} from "../commands/pr-monitor-batch.js";
import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout.js";
import type { PrMonitorTarget } from "./index.js";

/**
 * Container PR reads through the batch reader (efficiency plan 3003, L-7).
 * `docker` is a stub at the `runCommand` seam: every call is one
 * `docker exec`. The host's `gh` is a stub runner. No GitHub, token or
 * container is touched; the real-token proof is recorded as open in the plan.
 */

const HEAD = "a".repeat(40);
const url = (number: number) => `https://github.com/acme/repo/pull/${number}`;
const PRS = [1, 2, 3];
afterEach(() => mock.restore());

function target(number: number): PrMonitorTarget {
  return {
    environmentId: `env-${number}`,
    kind: "container",
    containerId: "container-1",
    branch: `feature/${number}`,
    ready: true,
    prUrl: url(number),
    prState: "open",
    hasMergeConflicts: false,
  };
}

/** A `gh api graphql` answer for every alias the arguments name; `answer(n)` null leaves one out. */
function graphqlAnswer(
  args: readonly string[],
  answer: (number: number) => boolean,
  failing = false,
): string {
  const data: Record<string, unknown> = {};
  for (let index = 0; ; index++) {
    const number = args.find((arg) => arg.startsWith(`n${index}=`))?.slice(`n${index}=`.length);
    if (number === undefined) break;
    data[`p${index}`] = answer(Number(number))
      ? {
          pullRequest: {
            url: url(Number(number)),
            state: "OPEN",
            headRefOid: HEAD,
            baseRefName: "main",
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            isDraft: false,
            updatedAt: "2026-12-06T00:00:00Z",
            autoMergeRequest: null,
            commits: {
              nodes: [
                {
                  commit: {
                    oid: HEAD,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "ci",
                            status: "COMPLETED",
                            conclusion: failing ? "FAILURE" : "SUCCESS",
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        }
      : null;
  }
  return JSON.stringify({ data });
}

/** The shell words of a container `gh` script, unquoted. */
function containerGhArgs(script: string): string[] {
  return [...script.matchAll(/'((?:[^']|'\\'')*)'/g)].map((match) =>
    match[1]!.replaceAll(`'\\''`, "'"),
  );
}

function harness(options: {
  hostEntitled: boolean;
  hostRateLimited?: boolean;
  hostRun?: (args: string[]) => Promise<string>;
  containerPending?: boolean;
}) {
  const hostQueries: string[][] = [];
  let clock = 1_000;
  const reader = new PrMonitorBatchReader({
    now: () => clock,
    run: async (group: PrBatchGroup, args) => {
      if (group.containerId) return runContainerGh(group.containerId, args, PR_BATCH_TIMEOUT_MS);
      hostQueries.push(args);
      if (options.hostRun) return options.hostRun(args);
      if (options.hostRateLimited) {
        throw Object.assign(new Error("rate limited"), { retryAfterMs: 60_000 });
      }
      const stdout = graphqlAnswer(args, () => options.hostEntitled);
      if (options.hostEntitled) return stdout;
      // `gh api` exits non-zero when an alias errs, and still prints the rest.
      throw new shell.CommandFailedError("GraphQL: Could not resolve to a Repository", { stdout });
    },
  });
  const dockerScripts: string[] = [];
  const run = spyOn(shell, "runCommand").mockImplementation(async (name, args) => {
    expect(name).toBe("docker");
    const script = args!.at(-1)!;
    dockerScripts.push(script);
    const words = containerGhArgs(script);
    if (words[1] === "api" && words[2] === "graphql") {
      const stdout = graphqlAnswer(words, () => true);
      return {
        stdout: options.containerPending
          ? stdout.replaceAll('"COMPLETED"', '"IN_PROGRESS"')
          : stdout,
        stderr: "",
        exitCode: 0,
      };
    }
    throw new Error(`unexpected container command: ${words.slice(0, 3).join(" ")}`);
  });
  const pollAll = () =>
    Promise.all(
      PRS.map((number) =>
        detectEnvironmentPullRequest(target(number), {
          batch: reader,
          includeCheckSummary: true,
        }),
      ),
    );
  // A poll round later: past the age a background poll accepts a reading.
  const nextRound = () => {
    clock += PR_BATCH_READING_MAX_AGE_MS + 1;
  };
  // A rollup round later: past the monitor's rollup interval, so every
  // member's rollup is due again and rides along in a shared query.
  const rollupRound = () => {
    clock += PR_CHECK_SUMMARY_REFRESH_INTERVAL_MS;
  };
  return { reader, run, hostQueries, dockerScripts, pollAll, nextRound, rollupRound };
}

test("a container's open PRs cost one in-container read per poll, rollups included", async () => {
  const h = harness({ hostEntitled: false });
  // The first round introduces each PR to its group.
  for (const number of PRS) {
    await detectEnvironmentPullRequest(target(number), {
      batch: h.reader,
      includeCheckSummary: true,
    });
  }
  h.dockerScripts.length = 0;
  h.hostQueries.length = 0;
  h.rollupRound();

  const detections = await h.pollAll();
  for (const detection of detections) {
    expect(detection).toMatchObject({
      state: "open",
      headSha: HEAD,
      checkSummaryStatus: "succeeded",
      checkSummary: { passed: 1, pending: 0, total: 1 },
    });
  }
  // One `docker exec` for all three PRs and their check rollups...
  expect(h.dockerScripts).toHaveLength(1);
  const words = containerGhArgs(h.dockerScripts[0]!);
  expect(words.slice(0, 3)).toEqual(["gh", "api", "graphql"]);
  // ...and the host, which could not read the repository, is not asked again.
  expect(h.hostQueries).toHaveLength(0);
});

test("staggered container entries make one background batch per normal scheduler round", async () => {
  let now = 1_000;
  let timerId = 0;
  const timers = new Map<number, { due: number; callback: () => void }>();
  const runtime = new BackendRuntime({
    emit: () => undefined,
    prMonitor: {
      timing: {
        monotonicNow: () => now,
        random: () => 0.5,
        schedule: (callback, delay) => {
          timers.set(++timerId, { due: now + delay, callback });
          return timerId;
        },
        cancel: (id) => timers.delete(id as number),
      },
    },
  });
  const advance = async (end: number) => {
    for (;;) {
      const next = [...timers].sort(([, a], [, b]) => a.due - b.due)[0];
      if (!next || next[1].due > end) break;
      const [id, { callback, due }] = next;
      now = due;
      timers.delete(id);
      callback();
      await new Promise((resolve) => setImmediate(resolve));
    }
    now = end;
  };
  const rounds: number[][] = [];
  let hostQueries = 0;
  spyOn(shell, "runCommand").mockImplementation(async (name, args) => {
    if (name !== "docker") {
      hostQueries++;
      throw Object.assign(new Error("rate limited"), { retryAfterMs: 120_000 });
    }
    const words = containerGhArgs(args!.at(-1)!);
    if (words.includes(".permissions")) return { stdout: '{"push":true}', stderr: "", exitCode: 0 };
    expect(words[2]).toBe("graphql");
    rounds.push(
      words
        .filter((word) => /^n\d+=/.test(word))
        .map((word) => Number(word.split("=")[1]))
        .sort(),
    );
    return { stdout: graphqlAnswer(words, () => true), stderr: "", exitCode: 0 };
  });
  try {
    await runtime.prMonitor.sync({
      runtime,
      storage: {
        loadEnvironments: async () => [],
        loadConfig: async () => ({}),
        updateEnvironment: async () => undefined,
        getEnvironment: async (id: string) => ({ id, projectId: "project" }),
        listBuildPipelinesForEnvironment: async () => [],
        listNativeAgentSessions: async () => [],
        buildPipelineStoreRevision: () => 1,
        kanban: {
          kanbanStoreRevision: () => 1,
          findKanbanTaskForEnvironment: async () => null,
        },
      } as unknown as StorageService,
      emit: () => undefined,
      appRoot: "",
      resourceRoot: "",
      environmentLifecycleTasks: new EnvironmentLifecycleTaskTracker(),
    } as CommandContext);
    const service = runtime.prMonitor.service;
    for (const [index, number] of PRS.entries()) {
      await advance(1_000 + index * 7_000);
      service.sync(PRS.slice(0, number).map(target));
    }
    // Give the group one observation cycle to discover all three members.
    await advance(40_000);
    rounds.length = 0;
    await advance(100_000);
    expect(rounds).toEqual(Array.from({ length: 3 }, () => [1, 2, 3]));
    const after = service.snapshot();
    expect(after).toHaveLength(3);
    expect(
      after.every((state) => state.consecutiveErrors === 0 && state.lastSuccessfulCheckAt),
    ).toBe(true);
    // A direct user wake before the next slot bypasses the cached reading.
    service.requestCheck("env-2");
    await advance(now);
    expect(rounds).toHaveLength(4);
    expect(hostQueries).toBe(1);
  } finally {
    runtime.shutdown();
  }
});

test("a host credential entitled to the repository reads a container's PRs with no docker exec", async () => {
  const h = harness({ hostEntitled: true });
  for (const number of PRS) {
    await detectEnvironmentPullRequest(target(number), {
      batch: h.reader,
      includeCheckSummary: true,
    });
  }
  h.dockerScripts.length = 0;
  h.hostQueries.length = 0;
  h.rollupRound();

  const detections = await h.pollAll();
  expect(detections.every((detection) => detection?.checkSummaryStatus === "succeeded")).toBe(true);
  expect(h.dockerScripts).toHaveLength(0);
  expect(h.hostQueries).toHaveLength(1);
});

test("a rate-limited host credential cools down while container batches continue", async () => {
  const h = harness({ hostEntitled: true, hostRateLimited: true });
  const poll = () =>
    detectEnvironmentPullRequest(target(1), {
      batch: h.reader,
      includeCheckSummary: true,
    });
  expect((await poll())?.state).toBe("open");
  expect(h.hostQueries).toHaveLength(1);
  for (let round = 0; round < 3; round++) {
    h.nextRound();
    expect((await poll())?.checkSummaryStatus).toBe("succeeded");
  }
  expect(h.hostQueries).toHaveLength(1);
  expect(h.dockerScripts).toHaveLength(4);
  for (let round = 0; round < 3; round++) h.nextRound();
  expect((await poll())?.state).toBe("open");
  expect(h.hostQueries).toHaveLength(2);
});

test("rejected host settings still allow container PR and check reads", async () => {
  const h = harness({ hostEntitled: true });
  const storage = {
    loadConfig: async () => {
      throw new Error("host settings unavailable");
    },
  } as unknown as StorageService;
  expect(
    await detectEnvironmentPullRequest(target(1), {
      batch: h.reader,
      storage,
      includeCheckSummary: true,
    }),
  ).toMatchObject({ state: "open", checkSummary: { passed: 1, total: 1 } });
  expect(h.hostQueries).toHaveLength(0);
  expect(h.dockerScripts).toHaveLength(1);
});

test.each([false, true])("a stalled host yields to the container (fresh: %s)", async (fresh) => {
  const timer = installControlledTimeout(CONTAINER_PR_HOST_PROBE_MS);
  const hostStarted = Promise.withResolvers<void>();
  const hostAnswer = Promise.withResolvers<string>();
  const h = harness({
    hostEntitled: true,
    hostRun: () => {
      hostStarted.resolve();
      return hostAnswer.promise;
    },
  });
  try {
    const detection = detectEnvironmentPullRequest(target(1), {
      batch: h.reader,
      includeCheckSummary: true,
      fresh,
    });
    await hostStarted.promise;
    expect(h.dockerScripts).toHaveLength(0);
    expect(timer.advance()).toBe(1);
    expect(await detection).toMatchObject({ state: "open", checkSummary: { passed: 1, total: 1 } });
    expect(h.dockerScripts).toHaveLength(1);
    timer.assertDrained();
  } finally {
    hostAnswer.resolve(graphqlAnswer(["n0=1"], () => true));
    timer.restore();
  }
});

test("a partial host rollup error publishes the container's pending check", async () => {
  const h = harness({
    hostEntitled: true,
    containerPending: true,
    hostRun: async (args) => {
      const { data } = JSON.parse(graphqlAnswer(args, () => true));
      data.p0.pullRequest.commits.nodes[0].commit.statusCheckRollup = null;
      throw new shell.CommandFailedError("GraphQL field failed", {
        stdout: JSON.stringify({
          data,
          errors: [
            { path: ["p0", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup"] },
          ],
        }),
      });
    },
  });
  expect(
    await detectEnvironmentPullRequest(target(1), {
      batch: h.reader,
      includeCheckSummary: true,
    }),
  ).toMatchObject({ checkSummaryStatus: "succeeded", checkSummary: { pending: 1, total: 1 } });
  expect(h.hostQueries).toHaveLength(1);
  expect(h.dockerScripts).toHaveLength(1);
});

test("a host per-PR fallback shares its rate limit with opportunistic container reads", async () => {
  const h = harness({ hostEntitled: false });
  const run = h.run;
  const docker = run.getMockImplementation()!;
  run.mockImplementation(async (name, args, options) => {
    if (name === "docker") return docker(name, args, options);
    throw Object.assign(new Error("rate limited"), { retryAfterMs: 60_000 });
  });
  await expect(
    detectEnvironmentPullRequest(
      {
        ...target(1),
        kind: "local",
        worktreePath: "/fixture",
      },
      { batch: h.reader },
    ),
  ).rejects.toThrow("rate limited");

  // Use a different alias, so a skip requires the credential hold.
  expect(
    await detectEnvironmentPullRequest(target(2), {
      batch: h.reader,
      fresh: true,
    }),
  ).toMatchObject({ state: "open" });
  expect(h.hostQueries).toHaveLength(1);
  expect(h.dockerScripts).toHaveLength(1);
});

test("the runtime invalidates container batch readings and exclusions on credential rotation", async () => {
  const runtime = new BackendRuntime({ emit: () => undefined });
  const scripts: string[] = [];
  let rotated = false;
  const command = spyOn(shell, "runCommand").mockImplementation(async (name, args) => {
    if (name !== "docker") throw new Error("host credential unavailable");
    const words = containerGhArgs(args!.at(-1)!);
    const required = words.some((word) => word.includes("isRequired(pullRequestNumber"));
    scripts.push(required ? "required" : (words[2] ?? "per-pr"));
    if (words.includes(".permissions")) {
      return { stdout: JSON.stringify({ push: rotated }), stderr: "", exitCode: 0 };
    }
    if (required) {
      const { data } = JSON.parse(graphqlAnswer(["n0=1"], () => true, true));
      const pullRequest = data.p0.pullRequest;
      pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.nodes[0].isRequired = true;
      return {
        stdout: JSON.stringify({ data: { repository: { pullRequest } } }),
        stderr: "",
        exitCode: 0,
      };
    }
    if (words[2] === "graphql") {
      return {
        stdout: graphqlAnswer(words, (number) => rotated || number === 1, !rotated),
        stderr: "",
        exitCode: 0,
      };
    }
    // The initially excluded alias falls back to a per-PR view.
    return {
      stdout: JSON.stringify({
        url: url(2),
        state: "OPEN",
        headRefOid: HEAD,
        mergeable: "MERGEABLE",
      }),
      stderr: "",
      exitCode: 0,
    };
  });
  try {
    await runtime.prMonitor.sync({
      runtime,
      storage: {
        loadEnvironments: async () => [],
        loadConfig: async () => ({}),
      } as unknown as StorageService,
      emit: () => undefined,
      appRoot: "",
      resourceRoot: "",
      environmentLifecycleTasks: new EnvironmentLifecycleTaskTracker(),
    } as CommandContext);
    const { effects } = (
      runtime.prMonitor.service as unknown as {
        options: { effects: PrMonitorEffects };
      }
    ).options;
    const detect = (number: number, checks = false) =>
      effects.detect(target(number), {
        includeCheckSummary: checks,
      });
    expect(await detect(1, true)).toMatchObject({
      viewerCanMerge: false,
      checkSummaryStatus: "succeeded",
      checkSummary: { total: 1, requiredFailed: 1 },
    });
    expect(scripts).toEqual(["graphql", "--hostname", "required"]);
    expect(await detect(1, true)).toMatchObject({ checkSummary: { requiredFailed: 1 } });
    expect(scripts).toHaveLength(3);
    expect(await detect(2)).toMatchObject({ viewerCanMerge: false });
    expect(scripts.slice(3)).toEqual(["graphql", "per-pr"]);

    await runtime.prMonitor.viewerPermissions.rotateScope("container:container-1", async () => {
      rotated = true;
    });
    scripts.length = 0;
    expect(await detect(1, true)).toMatchObject({
      viewerCanMerge: true,
      checkSummaryStatus: "succeeded",
    });
    expect(await detect(2, true)).toMatchObject({
      viewerCanMerge: true,
      checkSummaryStatus: "succeeded",
    });
    expect(scripts).toEqual(["graphql", "--hostname", "graphql"]);
  } finally {
    runtime.shutdown();
    command.mockRestore();
  }
});

test("without a batch reader a container keeps its per-PR reads", async () => {
  const scripts: string[] = [];
  spyOn(shell, "runCommand").mockImplementation(async (_name, args) => {
    const script = args!.at(-1)!;
    scripts.push(script);
    return {
      stdout: script.includes("statusCheckRollup,headRefOid")
        ? JSON.stringify({ headRefOid: HEAD, statusCheckRollup: [] })
        : JSON.stringify({ url: url(1), state: "OPEN", headRefOid: HEAD, mergeable: "MERGEABLE" }),
      stderr: "",
      exitCode: 0,
    };
  });
  await detectEnvironmentPullRequest(target(1), { includeCheckSummary: true });
  // The PR, then its rollup: two login-shell execs.
  expect(scripts).toHaveLength(2);
});

test("container groups name their container and never share one with the host or another container", () => {
  const one = containerPrBatchGroup("container-1", url(1))!;
  const two = containerPrBatchGroup("container-2", url(1))!;
  expect(one).toEqual({
    key: "container:container-1:github.com",
    host: "github.com",
    containerId: "container-1",
  });
  expect(one.key).not.toBe(two.key);
  expect(
    containerPrBatchGroup("container-1", "https://example.invalid/acme/repo/pull/1"),
  ).toBeNull();
});

test("container groups are bounded apart from host groups", async () => {
  const reader = new PrMonitorBatchReader({
    run: async (_group, args) => graphqlAnswer(args, () => true),
  });
  await reader.read({ key: "local-gh:github.com:host-cli", host: "github.com" }, url(1));
  for (let index = 0; index < 100; index++) {
    await reader.read(containerPrBatchGroup(`container-${index}`, url(1))!, url(1));
  }
  expect(reader.groupCount("container")).toBe(64);
  // The host group survived a hundred containers.
  expect(reader.groupCount("host")).toBe(1);
  expect(reader.memberCount("local-gh:github.com:host-cli")).toBe(1);
});
