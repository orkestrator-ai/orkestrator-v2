/**
 * A coordinator merges a pull request that no environment recorded: its branch
 * says which environment it is from, and that one's results decide. Real merge
 * decisions and real commands on each machine; GitHub and the links are fakes.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import type { CommandContext } from "../commands/context.js";
import { createCommandRegistry } from "../commands/registry.js";
import {
  buildPipelineRecord,
  MergeHarness,
  PR_URL,
  sha,
} from "../merge-decisions/merge-test-support.js";
import type { Environment } from "../models.js";
import { decideCoordinatorMerge } from "./merge-decision.js";

const caller = { projectId: "project", coordinatorId: "coord", conversationId: "main" };
const commands = createCommandRegistry();
const OTHER_PR = "https://github.com/acme/repo/pull/5";

let logs: ReturnType<typeof captureLogs>;
beforeEach(() => void (logs = captureLogs()));
afterEach(() => logs.restore());

/** A machine with the project, whose one environment recorded no pull request. */
class Machine {
  readonly harness = new MergeHarness();
  readonly environments: Environment[] = [this.harness.environment];
  readonly calls: string[] = [];
  /** Answers instead of the machine, or throws. */
  interfere: (command: string) => void = () => {};
  readonly context: CommandContext;

  constructor(change: Partial<Environment> = {}) {
    Object.assign(this.harness.environment, { prUrl: null, prState: null, ...change });
    this.harness.upToDate = true;
    this.context = {
      storage: Object.assign(this.harness.storage, {
        loadEnvironments: async () => this.environments,
        getEnvironment: async (id: string) =>
          this.environments.find((environment) => environment.id === id) ?? null,
        getEnvironmentsByProject: async () => this.environments,
        getProject: async () => ({ gitUrl: "git@github.com:acme/repo.git" }),
        listBuildPipelines: async () =>
          this.harness.pipelines.map((snapshot) => ({
            id: snapshot.id,
            projectId: "project",
            environmentId: snapshot.environmentId,
            snapshot,
          })),
        getAgentMailSummary: async () => ({ mailboxes: [] }),
      }),
      runtime: {
        prMonitor: {
          sync: async () => {},
          announcedStates: () => new Map(),
          relayedHealth: () => ({}),
        },
        dockerAvailability: { forSummary: async () => true },
      },
      mergeDecisions: this.harness.service,
      emit: () => undefined,
    } as unknown as CommandContext;
    Object.assign(this.harness.storage.coordinators, {
      listCoordinatorWorkflowAssociations: async () => [],
    });
  }

  get environment(): Environment {
    return this.harness.environment;
  }

  invoke(command: string, args: Record<string, unknown>) {
    this.calls.push(command);
    this.interfere(command);
    return commands.get(command)!(args, this.context);
  }
}

interface Link {
  machine: Machine;
  name: string;
  available?: boolean;
  /** What its summary last said, apart from what it says now. */
  rows?: Record<string, unknown>[];
  repository?: string;
  loadedAt?: number | null;
}

/** Connects machines to `here`, which becomes the one that directs them. */
function connect(here: Machine, links: Record<string, Link>): void {
  const unavailable: string[] = [];
  Object.assign(here.context, {
    coordinators: {
      noteNodeUnavailable: ({ nodeId }: { nodeId: string }) => unavailable.push(nodeId),
    },
    nodes: { status: async () => ({ nodeId: "bk_here", mode: "command" }), link: () => null },
    nodePortal: {
      summaries: async (ids?: string[]) => ({
        nodes: Object.entries(links)
          .filter(([nodeId]) => !ids || ids.includes(nodeId))
          .map(([nodeId, link]) => ({
            nodeId,
            available: link.available ?? true,
            loadedAt: link.loadedAt === undefined ? 1 : link.loadedAt,
            view: { displayName: link.name },
            projects:
              link.loadedAt === null
                ? []
                : [
                    {
                      ref: { projectId: "project" },
                      repositoryHint: link.repository ?? "github.com/acme/repo",
                    },
                  ],
            environments: link.rows ?? [],
          })),
      }),
      invokeOnNode: async (input: {
        nodeId: string;
        command: string;
        args: Record<string, unknown>;
      }) => ({
        outcome: "ok",
        result: await links[input.nodeId]!.machine.invoke(input.command, input.args),
      }),
    },
  });
}

/** GitHub's side: one open pull request from `feature`, whose checks may fail. */
function gitHub(options: { branch?: string; checksFail?: boolean } = {}): typeof fetch {
  const repo = { full_name: "acme/repo" };
  return (async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/pulls/7"))
      return Response.json({
        number: 7,
        state: "open",
        draft: false,
        mergeable: true,
        mergeable_state: options.checksFail ? "unstable" : "clean",
        user: { login: "viewer" },
        base: { repo, ref: "main" },
        head: { repo, ref: options.branch ?? "feature", sha: sha("a") },
      });
    if (path.endsWith("/reviews")) return Response.json([]);
    if (path.endsWith("/check-runs"))
      return Response.json({
        check_runs: options.checksFail
          ? [{ id: 1, name: "ci / slow", status: "completed", conclusion: "failure" }]
          : [],
      });
    if (path.endsWith("/status")) return Response.json({ statuses: [] });
    if (path === "/user") return Response.json({ login: "viewer" });
    return Response.json({ permissions: { push: true }, allow_squash_merge: true });
  }) as typeof fetch;
}

const decide = (
  here: Machine,
  options: Parameters<typeof gitHub>[0] = {},
  assertOwned?: () => void,
) =>
  decideCoordinatorMerge(here.context, caller, {
    url: PR_URL,
    mode: "autonomous",
    token: "fixture-only",
    options: { fetchImpl: gitHub(options), cache: null },
    sleep: async () => {},
    ...(assertOwned ? { assertOwned } : {}),
  });

const empty = (machine = new Machine()) => {
  machine.environments.length = 0;
  return machine;
};
/** The pull request step stopped after the review and the tests passed. */
const withoutPullRequest = () =>
  buildPipelineRecord({
    phase: "failed",
    failureContext: { phase: "creating-pr", kind: "stage-transition" },
  });
const failedBuild = () =>
  buildPipelineRecord({
    phase: "failed",
    failureContext: { phase: "reviewing", kind: "stage-transition" },
  });

const NOTHING_FOUND = "no pipeline or Multi Review results were found";

describe("an environment here is on the pull request's branch", () => {
  test("its good results allow the merge, past a failed check, and it records the pull request", async () => {
    const here = new Machine();
    here.harness.pipelines = [withoutPullRequest()];
    const decision = await decide(here, { checksFail: true });
    expect(decision).toMatchObject({ requireChecks: false, environmentId: "env-1" });
    expect(decision.report?.join(" ")).not.toContain(NOTHING_FOUND);
    expect(here.environment).toMatchObject({ prUrl: PR_URL, prState: "open" });
  });

  test("a failed or running pipeline holds the merge with its reason", async () => {
    const failed = new Machine();
    failed.harness.pipelines = [failedBuild()];
    await expect(decide(failed)).rejects.toThrow("Its build pipeline did not end successfully.");
    const running = new Machine();
    running.harness.pipelines = [buildPipelineRecord({ phase: "creating-pr" })];
    await expect(decide(running)).rejects.toThrow("Its build pipeline is still working.");
    // The pipeline records its own pull request once it checked it.
    expect(running.environment.prUrl).toBeNull();
  });

  test("only the same branch counts, and never one that is being deleted", async () => {
    for (const change of [
      { branch: "feature-2" },
      { branch: "Feature" },
      { deletionRequestedAt: "2026-12-26T10:00:00.000Z" },
    ]) {
      const here = new Machine({ worktreePath: undefined, ...change });
      here.harness.pipelines = [failedBuild()];
      expect((await decide(here)).report?.join(" ")).toContain(NOTHING_FOUND);
      expect(here.environment.prUrl).toBeNull();
    }
  });

  test("another open pull request of the environment is not replaced", async () => {
    const here = new Machine({ prUrl: OTHER_PR, prState: "open" });
    await expect(decide(here)).rejects.toThrow(OTHER_PR);
    expect(here.environment.prUrl).toBe(OTHER_PR);
    Object.assign(here.environment, { prState: "closed" });
    expect((await decide(here)).requireChecks).toBe(false);
    expect(here.environment.prUrl).toBe(PR_URL);
  });

  test("nothing is recorded for a pull request this coordinator may not merge", async () => {
    const here = new Machine();
    await expect(
      decide(here, {}, () => {
        throw new Error("Not yours.");
      }),
    ).rejects.toThrow("Not yours.");
    expect(here.environment.prUrl).toBeNull();
  });

  test("two on the branch must both allow it", async () => {
    const here = new Machine();
    here.environments.push({ ...here.environment, id: "env-2" });
    const byEnvironment = {
      "env-1": [buildPipelineRecord()],
      "env-2": [failedBuild()],
    } as Record<string, ReturnType<typeof buildPipelineRecord>[]>;
    Object.assign(here.context.storage, {
      listBuildPipelinesForEnvironment: async (_projectId: string, id: string) =>
        byEnvironment[id]!.map((snapshot) => ({ id: snapshot.id, updatedAt: "", snapshot })),
      updateEnvironment: async (id: string, change: Partial<Environment>) =>
        Object.assign(
          here.environments.find((item) => item.id === id)!,
          change,
        ),
    });
    await expect(decide(here)).rejects.toThrow("did not end successfully");
    byEnvironment["env-2"] = [];
    // What one environment tested is not "untested" because the other tested nothing.
    expect((await decide(here)).report).toEqual([]);
  });
});

describe("the environment is on a connected machine", () => {
  const worker = (change?: (machine: Machine) => void) => {
    const here = empty();
    const there = new Machine();
    change?.(there);
    connect(here, { bk_worker: { machine: there, name: "Build box" } });
    return { here, there };
  };

  test("its results allow the merge there, and it records the pull request", async () => {
    const { here, there } = worker((machine) => {
      machine.harness.pipelines = [withoutPullRequest()];
    });
    const decision = await decide(here, { checksFail: true });
    expect(decision).toMatchObject({ requireChecks: false });
    expect(decision.report?.join(" ")).not.toContain(NOTHING_FOUND);
    expect(there.environment).toMatchObject({ prUrl: PR_URL, prState: "open" });
    await decision.release?.();
    expect(there.calls).toEqual([
      "get_environment_snapshots",
      "set_environment_pr",
      "prepare_controller_merge",
      "finish_controller_merge",
    ]);
  });

  test("its failed or running pipeline holds the merge, also while checks decide here", async () => {
    for (const requireChecks of [false, true]) {
      const failed = worker((machine) => void (machine.harness.pipelines = [failedBuild()]));
      failed.here.harness.requireChecks = requireChecks;
      await expect(decide(failed.here)).rejects.toThrow("did not end successfully");
      const running = worker((machine) => {
        machine.harness.pipelines = [buildPipelineRecord({ phase: "reviewing" })];
      });
      running.here.harness.requireChecks = requireChecks;
      await expect(decide(running.here)).rejects.toThrow("Its build pipeline is still working.");
      expect(running.there.environment.prUrl).toBeNull();
    }
  });

  test("one that recorded the pull request without a follow here is asked as it is", async () => {
    const { here, there } = worker((machine) => {
      Object.assign(machine.environment, { prUrl: PR_URL, prState: "open", branch: "renamed" });
      machine.harness.pipelines = [failedBuild()];
    });
    await expect(decide(here)).rejects.toThrow("did not end successfully");
    expect(there.calls).not.toContain("set_environment_pr");
  });

  test("an older machine that does not know the question leaves it to GitHub's checks", async () => {
    const { here, there } = worker((machine) => {
      machine.interfere = (command) => {
        if (command === "prepare_controller_merge")
          throw new Error(unknownBackendCommandMessage(command));
      };
    });
    expect(await decide(here)).toMatchObject({ requireChecks: true });
    await expect(decide(here, { checksFail: true })).rejects.toThrow("failing or pending");
    expect(there.environment.prUrl).toBe(PR_URL);
  });

  test("the same branch of another repository, and a similar name, do not count", async () => {
    const here = empty();
    const fork = new Machine();
    const similar = new Machine({ branch: "feature-2" });
    connect(here, {
      bk_fork: { machine: fork, name: "Fork box", repository: "github.com/other/repo" },
      bk_similar: { machine: similar, name: "Similar box" },
    });
    expect((await decide(here)).report?.join(" ")).toContain(NOTHING_FOUND);
    expect(fork.calls).toEqual([]);
    expect([fork.environment.prUrl, similar.environment.prUrl]).toEqual([null, null]);
  });
});

describe("a machine with the project cannot be asked", () => {
  const offline = (link: Partial<Link> = {}) => {
    const here = empty();
    const there = new Machine();
    connect(here, {
      bk_away: { machine: there, name: "Travel laptop", available: false, ...link },
    });
    return { here, there };
  };

  test("GitHub's checks decide, and the answer names the machine", async () => {
    const silent = offline({ available: true });
    silent.there.interfere = () => {
      throw new Error("connection lost");
    };
    for (const { here } of [offline(), silent, offline({ available: true, loadedAt: null })]) {
      const decision = await decide(here);
      expect(decision.requireChecks).toBe(true);
      expect(decision.report?.join(" ")).toContain("Travel laptop could not be asked");
      expect(decision.report?.join(" ")).not.toContain(NOTHING_FOUND);
      await expect(decide(here, { checksFail: true })).rejects.toThrow(
        /failing or pending.* Travel laptop could not be asked/,
      );
    }
  });

  test("an environment it last had on the branch holds the merge", async () => {
    const row = {
      ref: { environmentId: "env-1" },
      projectId: "project",
      branch: "feature",
      deleting: false,
      isProjectHome: false,
    };
    await expect(decide(offline({ rows: [row] }).here)).rejects.toThrow(
      "Not merged yet: an environment on Travel laptop is on this pull request's branch",
    );
    const other = offline({
      rows: [
        { ...row, branch: "feature-2" },
        { ...row, deleting: true },
      ],
    });
    expect((await decide(other.here)).requireChecks).toBe(true);
  });

  test("results found elsewhere decide without it", async () => {
    const here = new Machine();
    connect(here, { bk_away: { machine: new Machine(), name: "Travel laptop", available: false } });
    const decision = await decide(here, { checksFail: true });
    expect(decision.requireChecks).toBe(false);
    expect(decision.report?.join(" ")).not.toContain("Travel laptop");
  });
});

test("an environment that is really gone still merges on the setting alone, and the report says so", async () => {
  const here = empty();
  connect(here, { bk_worker: { machine: empty(), name: "Build box" } });
  expect(await decide(here)).toMatchObject({
    requireChecks: false,
    report: [expect.stringContaining(NOTHING_FOUND)],
  });
});
