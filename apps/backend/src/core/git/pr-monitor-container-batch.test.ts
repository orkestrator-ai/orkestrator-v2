import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as shell from "../shell.js";
import {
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
function graphqlAnswer(args: readonly string[], answer: (number: number) => boolean): string {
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
                            conclusion: "SUCCESS",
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

function harness(options: { hostEntitled: boolean }) {
  const hostQueries: string[][] = [];
  let clock = 1_000;
  const reader = new PrMonitorBatchReader({
    now: () => clock,
    run: async (group: PrBatchGroup, args) => {
      if (group.containerId) return runContainerGh(group.containerId, args, PR_BATCH_TIMEOUT_MS);
      hostQueries.push(args);
      const stdout = graphqlAnswer(args, () => options.hostEntitled);
      if (options.hostEntitled) return stdout;
      // `gh api` exits non-zero when an alias errs, and still prints the rest.
      throw new shell.CommandFailedError("GraphQL: Could not resolve to a Repository", { stdout });
    },
  });
  const dockerScripts: string[] = [];
  spyOn(shell, "runCommand").mockImplementation(async (name, args) => {
    expect(name).toBe("docker");
    const script = args!.at(-1)!;
    dockerScripts.push(script);
    const words = containerGhArgs(script);
    if (words[1] === "api" && words[2] === "graphql") {
      return { stdout: graphqlAnswer(words, () => true), stderr: "", exitCode: 0 };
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
  return { reader, hostQueries, dockerScripts, pollAll, nextRound };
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
  h.nextRound();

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
  h.nextRound();

  const detections = await h.pollAll();
  expect(detections.every((detection) => detection?.checkSummaryStatus === "succeeded")).toBe(true);
  expect(h.dockerScripts).toHaveLength(0);
  expect(h.hostQueries).toHaveLength(1);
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
    key: "container-gh:container-1:github.com",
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
