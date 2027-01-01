/**
 * A coordinator merges a pull request that no environment recorded: its branch
 * says which environment it is from, and that one's results decide. Real merge
 * decisions, real turns and real commands on each machine; GitHub and the links
 * are fakes.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import type { CommandContext } from "../commands/context.js";
import { createCommandRegistry } from "../commands/registry.js";
import { git, TemporaryRepositories } from "../merge-decisions/git-test-support.js";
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
const machines: Machine[] = [];
beforeEach(() => void (logs = captureLogs()));
afterEach(() => {
  for (const machine of machines.splice(0)) machine.harness.service.stop();
  logs.restore();
});

const repositories = new TemporaryRepositories();
afterAll(() => repositories.removeAll());
/** A checkout that is on `branch`, whatever branch its environment recorded. */
const checkoutOn = (branch: string): string => {
  const root = repositories.folder();
  git(root, "init", "-q", "-b", branch);
  return root;
};

/** A machine with the project, whose one environment recorded no pull request. */
class Machine {
  readonly harness = new MergeHarness();
  readonly environments: Environment[] = [this.harness.environment];
  readonly calls: string[] = [];
  /** Runs before the machine answers, and may throw. */
  interfere: (command: string) => void = () => {};
  /** Its version does not say which branch a checkout is on. */
  older = false;
  /** Each environment's own builds, where it has more than one environment. */
  private readonly builds = new Map<string, BuildPipeline[]>();
  readonly context: CommandContext;

  constructor(change: Partial<Environment> = {}) {
    Object.assign(this.harness.environment, { prUrl: null, prState: null, ...change });
    this.harness.upToDate = true;
    machines.push(this);
    this.context = {
      storage: Object.assign(this.harness.storage, {
        loadEnvironments: async () => this.environments,
        getEnvironment: async (id: string) =>
          this.environments.find((environment) => environment.id === id) ?? null,
        getEnvironmentsByProject: async () => this.environments,
        getProject: async () => ({ gitUrl: "git@github.com:acme/repo.git" }),
        listBuildPipelines: async () =>
          this.environments.flatMap(({ id }) =>
            this.buildsOf(id).map((snapshot) => ({
              id: snapshot.id,
              projectId: "project",
              environmentId: id,
              snapshot,
            })),
          ),
        listBuildPipelinesForEnvironment: async (_projectId: string, id: string) =>
          this.buildsOf(id).map((snapshot) => ({ id: snapshot.id, updatedAt: "", snapshot })),
        updateEnvironment: async (
          id: string,
          change: Partial<Environment>,
          predicate?: (environment: Environment) => boolean,
        ) => {
          const environment = this.environments.find((item) => item.id === id)!;
          return !predicate || predicate(environment)
            ? Object.assign(environment, change)
            : environment;
        },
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

  private buildsOf(id: string): BuildPipeline[] {
    return this.builds.get(id) ?? (id === this.environment.id ? this.harness.pipelines : []);
  }

  /** Another environment with its own builds, on the pull request's branch unless told otherwise. */
  add(id: string, builds: BuildPipeline[], change: Partial<Environment> = {}): Environment {
    const added = { ...this.environment, id, prUrl: null, prState: null, ...change };
    this.environments.push(added);
    this.builds.set(id, builds);
    return added;
  }

  async invoke(command: string, args: Record<string, unknown>) {
    this.calls.push(command);
    this.interfere(command);
    const answer = await commands.get(command)!(args, this.context);
    if (!this.older || command !== "get_environment_snapshots") return answer;
    return (answer as Record<string, unknown>[]).map(({ checkoutBranch: _unknown, ...row }) => row);
  }

  /** A merge of this machine's own in the same repository: whether it ran, and when it does. */
  ownMerge() {
    const state = { ran: false };
    const done = this.harness.service.lanes.run("acme/repo", async () => void (state.ran = true));
    return { state, done };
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
function gitHub(
  options: { branch?: string; checksFail?: boolean; fork?: boolean } = {},
): typeof fetch {
  const repo = { full_name: "acme/repo" };
  const from = options.fork ? { full_name: "someone/repo" } : repo;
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
        head: { repo: from, ref: options.branch ?? "feature", sha: sha("a") },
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
    const builds = [failedBuild()];
    here.add("env-2", builds);
    // Trying again changes nothing, although the first one recorded the pull request by now.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(decide(here)).rejects.toThrow("did not end successfully");
      expect(here.environment.prUrl).toBe(PR_URL);
    }
    builds.length = 0;
    // What one environment tested is not "untested" because the other tested nothing.
    expect((await decide(here)).report).toEqual([]);
  });

  test("one with another open pull request has no say once the right one is known", async () => {
    const here = new Machine({ prUrl: PR_URL, prState: "open" });
    const other = here.add("env-2", [failedBuild()], { prUrl: OTHER_PR, prState: "open" });
    expect((await decide(here)).requireChecks).toBe(false);
    expect(other.prUrl).toBe(OTHER_PR);
  });

  test("the branch its checkout is on counts, not the one it recorded", async () => {
    const swapped = () => {
      const here = new Machine({ branch: "old", worktreePath: checkoutOn("feature") });
      const left = here.add("env-2", [], { branch: "feature", worktreePath: checkoutOn("next") });
      return { here, left };
    };
    const failed = swapped();
    failed.here.harness.pipelines = [failedBuild()];
    await expect(decide(failed.here)).rejects.toThrow("did not end successfully");
    const passed = swapped();
    passed.here.harness.pipelines = [withoutPullRequest()];
    const decision = await decide(passed.here, { checksFail: true });
    expect(decision).toMatchObject({ requireChecks: false, environmentId: "env-1" });
    expect(decision.report?.join(" ")).not.toContain(NOTHING_FOUND);
    // Cleanup deletes the recorded branch, so the merge does not change it.
    expect(passed.here.environment).toMatchObject({ prUrl: PR_URL, branch: "old" });
    expect([failed.left.prUrl, passed.left.prUrl]).toEqual([null, null]);
  });
});

test("a fork's branch of the same name belongs to no environment", async () => {
  for (const requireChecks of [false, true]) {
    const here = new Machine();
    here.harness.requireChecks = requireChecks;
    const there = new Machine();
    connect(here, { bk_worker: { machine: there, name: "Build box" } });
    await expect(decide(here, { fork: true })).rejects.toThrow();
    expect([here.environment.prUrl, there.environment.prUrl]).toEqual([null, null]);
    expect(there.calls).not.toContain("set_environment_pr");
    expect(there.calls).not.toContain("prepare_controller_merge");
  }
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
      // Right before it is recorded, the machine says once more what it has.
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

  test("its veto stands when it is asked again, next to good results here", async () => {
    for (const [build, reason] of [
      [failedBuild(), "did not end successfully"],
      [buildPipelineRecord({ phase: "reviewing" }), "Its build pipeline is still working."],
    ] as const) {
      const here = new Machine();
      const there = new Machine();
      there.harness.pipelines = [build];
      connect(here, { bk_worker: { machine: there, name: "Build box" } });
      for (let attempt = 0; attempt < 2; attempt += 1)
        await expect(decide(here)).rejects.toThrow(reason);
      expect(here.environment.prUrl).toBe(PR_URL);
      there.harness.pipelines = [];
      const decision = await decide(here);
      expect(decision).toMatchObject({ requireChecks: false, report: [] });
      await decision.release?.();
    }
  });

  test("two of its environments share one turn, which ends with the merge", async () => {
    const { here, there } = worker((machine) => void machine.add("env-2", [buildPipelineRecord()]));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const decision = await decide(here);
      expect(decision).toMatchObject({ requireChecks: false, report: [] });
      const own = there.ownMerge();
      await Bun.sleep(0);
      expect(own.state.ran).toBe(false);
      await decision.release?.();
      await own.done;
      expect(own.state.ran).toBe(true);
    }
    expect(there.environments.map((environment) => environment.prUrl)).toEqual([PR_URL, PR_URL]);
  });

  test("one of two that objects gives the turn of the other back", async () => {
    const { here, there } = worker((machine) => void machine.add("env-2", [failedBuild()]));
    await expect(decide(here)).rejects.toThrow("did not end successfully");
    await there.ownMerge().done;
  });

  test("the branch its checkout is on counts there too", async () => {
    for (const older of [false, true]) {
      const { here, there } = worker((machine) => {
        Object.assign(machine.environment, {
          branch: "old",
          worktreePath: checkoutOn("feature"),
        });
        machine.harness.pipelines = [failedBuild()];
        machine.older = older;
      });
      if (!older) {
        await expect(decide(here)).rejects.toThrow("did not end successfully");
        continue;
      }
      // That version only says which branch it recorded, so nothing is known for sure.
      const decision = await decide(here);
      expect(decision.requireChecks).toBe(true);
      expect(decision.report?.join(" ")).toContain("Build box runs an older version");
      expect(decision.report?.join(" ")).not.toContain(NOTHING_FOUND);
      await expect(decide(here, { checksFail: true })).rejects.toThrow("failing or pending");
      expect(there.environment.prUrl).toBeNull();
    }
  });

  test("an older machine's recorded branch still finds its environment", async () => {
    const { here, there } = worker((machine) => {
      machine.older = true;
      machine.harness.pipelines = [withoutPullRequest()];
    });
    const decision = await decide(here, { checksFail: true });
    expect(decision.requireChecks).toBe(false);
    await decision.release?.();
    expect(there.environment.prUrl).toBe(PR_URL);
  });

  test("a last summary from before its next pull request replaces nothing", async () => {
    const here = empty();
    const there = new Machine({ prUrl: OTHER_PR, prState: "open" });
    let failures = 1;
    there.interfere = (command) => {
      if (command === "get_environment_snapshots" && failures-- > 0)
        throw new Error("connection lost");
    };
    const row = {
      ref: { environmentId: "env-1" },
      projectId: "project",
      branch: "feature",
      deleting: false,
      isProjectHome: false,
    };
    connect(here, { bk_worker: { machine: there, name: "Build box", rows: [row] } });
    await expect(decide(here)).rejects.toThrow(OTHER_PR);
    expect(there.environment.prUrl).toBe(OTHER_PR);
    expect(there.calls).not.toContain("set_environment_pr");
  });

  test("an answer that got lost is asked for again without recording again", async () => {
    for (const meanwhile of [null, OTHER_PR]) {
      let lost = false;
      const { here, there } = worker((machine) => {
        machine.interfere = (command) => {
          if (command !== "prepare_controller_merge" || lost) return;
          lost = true;
          if (meanwhile) Object.assign(machine.environment, { prUrl: meanwhile });
          throw new Error("connection lost");
        };
      });
      if (meanwhile) await expect(decide(here)).rejects.toThrow(meanwhile);
      else await (await decide(here)).release?.();
      expect(there.environment.prUrl).toBe(meanwhile ?? PR_URL);
      expect(there.calls.filter((call) => call === "set_environment_pr")).toHaveLength(1);
    }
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

describe("machines with another setting for who decides", () => {
  /** One leaves the merge to GitHub's checks; the other's results decide. */
  const mixed = (build: BuildPipeline, checksFirst: boolean, here = empty()) => {
    const checks = new Machine();
    checks.harness.requireChecks = true;
    const results = new Machine();
    results.harness.pipelines = [build];
    const links: [string, Link][] = [
      ["bk_checks", { machine: checks, name: "Strict box" }],
      ["bk_results", { machine: results, name: "Build box" }],
    ];
    connect(here, Object.fromEntries(checksFirst ? links : links.reverse()));
    return { here, results };
  };

  test("green checks never outvote results that object, in either order", async () => {
    for (const checksFirst of [true, false])
      for (const requireChecks of [false, true]) {
        const { here, results } = mixed(failedBuild(), checksFirst);
        here.harness.requireChecks = requireChecks;
        for (let attempt = 0; attempt < 2; attempt += 1)
          await expect(decide(here)).rejects.toThrow("did not end successfully");
        await results.ownMerge().done;
      }
  });

  test("an environment here whose checks decide does not hide a machine that objects", async () => {
    const here = new Machine();
    here.harness.requireChecks = true;
    await expect(decide(mixed(failedBuild(), true, here).here)).rejects.toThrow(
      "did not end successfully",
    );
    // The checks decide here, so nothing is recorded for the results.
    expect(here.environment.prUrl).toBeNull();
  });

  test("with good results the checks decide, and the turn ends with the merge", async () => {
    for (const checksFirst of [true, false]) {
      const { here, results } = mixed(buildPipelineRecord(), checksFirst);
      const decision = await decide(here);
      expect(decision.requireChecks).toBe(true);
      const own = results.ownMerge();
      await Bun.sleep(0);
      expect(own.state.ran).toBe(false);
      await decision.release?.();
      await own.done;
      await expect(decide(here, { checksFail: true })).rejects.toThrow("failing or pending");
      await results.ownMerge().done;
    }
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

  test("the answer names it too where checks decide anyway", async () => {
    const { here } = offline();
    here.harness.requireChecks = true;
    const decision = await decide(here);
    expect(decision.requireChecks).toBe(true);
    expect(decision.report?.join(" ")).toContain("Travel laptop could not be asked");
    await expect(decide(here, { checksFail: true })).rejects.toThrow(
      /failing or pending.* Travel laptop could not be asked/,
    );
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
