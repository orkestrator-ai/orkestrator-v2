/** Fakes for the merge decision tests: no GitHub, no agent, no real repository. */
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import {
  newChangeTestState,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import type { CoordinatorWorkspace } from "@orkestrator/protocol/coordinator";
import type { ReviewValidationTestReport } from "@orkestrator/protocol/review-workflow";
import { FakeRepository, testList } from "../build-pipeline/test-step-test-support.js";
import { MergeRequestActivity } from "../merge-requests.js";
import type { Environment } from "../models.js";
import type { PersistedBuildPipeline } from "../storage/index.js";
import { createEnvironment } from "../storage/service.js";
import {
  MergeDecisionService,
  type MergeDecisionDependencies,
  type PullRequestReading,
} from "./service.js";
import type { GitHubChecksReading } from "./github-checks.js";
import { runningCheckStands, type MergeCheckRecord, type MergeOrigin } from "./record.js";
import type { TargetChanges } from "./target-changes.js";
import { MergeWorkspaceError } from "./workspace.js";

export const PR_URL = "https://github.com/acme/repo/pull/7";
export const sha = (digit: string): string => digit.repeat(40);

export function testItem(target: string, change: Partial<ChangeTestItem> = {}): ChangeTestItem {
  return {
    id: `item-${target}`,
    kind: "file",
    target,
    addedBy: "build",
    reason: "Covers the change.",
    status: "passed",
    headRef: sha("a"),
    ...change,
  };
}

export function finishedTests(
  items: ChangeTestItem[],
  change: Partial<ChangeTestState> = {},
): ChangeTestState {
  return {
    ...newChangeTestState(),
    status: "finished",
    headRef: sha("a"),
    items: [...items, testItem("bun run lint", { kind: "check" })],
    submission: testList(items.filter((item) => item.kind === "file").map((item) => item.target)),
    ...change,
  };
}

export function buildPipelineRecord(change: Partial<BuildPipeline> = {}): BuildPipeline {
  return {
    controller: "backend",
    id: "pipeline-1",
    taskId: "task-1",
    taskTitle: "Build it",
    taskSnapshot: {
      title: "Build it",
      description: "",
      acceptanceCriteria: "",
      comments: [],
      images: [],
    },
    projectId: "project",
    environmentId: "env-1",
    environmentType: "local",
    agentType: "claude",
    phase: "complete",
    sessions: [],
    iteration: 0,
    maxIterations: 3,
    backendRevision: 1,
    currentSessionIndex: -1,
    createdAt: "2026-12-01T00:00:00.000Z",
    testOrder: "after-fixes",
    changeTests: finishedTests([testItem("src/app.test.ts")]),
    ...change,
  } as BuildPipeline;
}

/** A repository whose failing tests can also say that the target branch passes them. */
export function mergeRepository() {
  const repo = Object.assign(new FakeRepository(), {
    /** Files whose failure the triage saw pass on the target branch. */
    passOnTarget: new Set<string>(),
    /** Outcomes of a file's next runs, before its standing one. */
    nextOutcomes: new Map<string, Array<"passed" | "failed">>(),
  });
  repo.head = sha("a");
  const { intercept } = repo;
  repo.intercept = (command, args) => {
    if (command === "start_review_validation") {
      for (const [file, queue] of repo.nextOutcomes) {
        const next = queue.shift();
        if (next) repo.outcomes.set(file, next);
      }
    }
    const answer = intercept(command, args);
    if (command !== "get_review_validation_tests") return answer;
    const report = answer as ReviewValidationTestReport;
    return {
      ...report,
      verdicts: report.verdicts?.map((verdict) =>
        verdict.file && repo.passOnTarget.has(verdict.file)
          ? { ...verdict, reasons: ["passed-on-merge-base" as const] }
          : verdict,
      ),
    };
  };
  return repo;
}

export const ENABLED_AT = "2026-12-26T09:00:00.000Z";
export const AUTO_MERGE: MergeOrigin = { kind: "auto-merge", enabledAt: ENABLED_AT };

const NO_CHANGES: TargetChanges = {
  targetHead: sha("f"),
  mergeBase: sha("f"),
  changedFiles: [],
  shared: [],
  mergesCleanly: true,
  used: null,
  config: { rules: null, scheduler: null },
  incomplete: false,
};

export class MergeHarness {
  environment: Environment = {
    ...createEnvironment("project", { name: "feature" }),
    id: "env-1",
    environmentType: "local",
    worktreePath: "/nowhere",
    status: "running",
    branch: "feature",
    prUrl: PR_URL,
    prState: "open",
    prBaseBranch: "main",
    autoMerge: true,
    autoMergeEnabledAt: ENABLED_AT,
    autoMergePrUrl: PR_URL,
  };
  requireChecks: boolean | undefined = false;
  pipelines: BuildPipeline[] = [buildPipelineRecord()];
  checks = new Map<string, MergeCheckRecord>();
  repo = mergeRepository();
  changes: TargetChanges = NO_CHANGES;
  compareError: Error | null = null;
  /** The pull request's own branch, where the environment recorded another one. */
  headBranch: string | undefined = undefined;
  /** The branches Git was told the environment is on. */
  readonly usedBranches = new Set<string>();
  /** The commit GitHub shows for the pull request. */
  monitored: string | null = sha("a");
  busy = false;
  /** Runs while the check asks whether the workspace is in use. */
  whileBusy: () => void | Promise<void> = () => {};
  /** What merging the target branch gives: a commit, or null for a conflict. */
  merged: string | null = sha("c");
  checkoutError: string | null = null;
  /** What Git says when the target branch cannot be merged in. */
  mergeError: string | null = null;
  /** The workspace is no longer as the tests found it when they ended. */
  movedError: string | null = null;
  /** The pull request's commit already has the target branch's. */
  upToDate = false;
  /** The target branch's newest commit, and which commits contain which others. */
  target = sha("f");
  readonly contained = new Set<string>();
  targetError: Error | null = null;
  /** What GitHub's checks say about a commit; the monitor can know it already. */
  githubChecks: (headSha: string) => GitHubChecksReading | Error = () => ({ state: "other" });
  monitoredPassed = false;
  readonly checkReads: string[] = [];
  /** The pull request branch's newest commit on the remote. */
  branchTip = sha("a");
  /** GitHub's own answer; null when it gives none. */
  pull: PullRequestReading | null = { url: PR_URL, state: "open", baseBranch: "main" };
  /** Runs between the merge commit and its push. */
  duringMerge: () => void = () => {};
  origin: MergeOrigin = AUTO_MERGE;
  authorizedMerge: "off" | "on-request" | "autonomous" = "off";
  /** The project's On request period (`CoordinatorMergeRequest.epoch`). */
  mergeRequestEpoch: string | undefined = undefined;
  coordinator: Pick<CoordinatorWorkspace, "projectId" | "lifecycleState" | "conversations"> | null =
    null;
  now = Date.parse("2026-12-26T10:00:00.000Z");
  readonly calls: string[] = [];
  readonly ended: string[] = [];
  readonly timers: Array<{ callback: () => void; delayMs: number }> = [];
  readonly monitorListeners = new Set<(environmentId: string) => void>();
  readonly changeListeners = new Set<(change: never) => void>();
  readonly storage = this.createStorage();
  service = this.create();

  private createStorage() {
    return {
      addResourceChangeListener: (listener: (change: never) => void) => {
        this.changeListeners.add(listener);
        return () => this.changeListeners.delete(listener);
      },
      getEnvironment: async (id: string) => (id === this.environment.id ? this.environment : null),
      loadEnvironments: async () => [this.environment],
      loadConfig: async () => ({
        global: { autoMergeRequireChecks: this.requireChecks, enabledAgentPlatforms: ["claude"] },
        repositories: {},
      }),
      getRepositoryConfig: async () => ({
        prBaseBranch: "main",
        authorizedMerge: this.authorizedMerge,
      }),
      mergeRequestEpoch: async () => this.mergeRequestEpoch,
      coordinators: {
        mergeActivity: new MergeRequestActivity(),
        getCoordinatorWorkspaceById: async () => this.coordinator,
      },
      getBuildPipeline: async (id: string) => this.persisted().find((entry) => entry.id === id),
      getMultiReviewWorkflow: async () => null,
      listMultiReviewWorkflows: async () => [],
      listBuildPipelinesForEnvironment: async () => this.persisted(),
      updateEnvironment: async (
        _id: string,
        updates: Partial<Environment>,
        predicate?: (environment: Environment) => boolean,
      ) => {
        if (!predicate || predicate(this.environment)) Object.assign(this.environment, updates);
        return this.environment;
      },
      mergeChecks: {
        getMergeCheck: (id: string) => structuredClone(this.checks.get(id) ?? null),
        listMergeChecks: async () => [...this.checks.values()],
        createMergeCheck: (record: MergeCheckRecord) => {
          const current = this.checks.get(record.environmentId);
          if (current && runningCheckStands(current, record)) return false;
          this.checks.set(record.environmentId, structuredClone(record));
          return true;
        },
        saveMergeCheck: (record: MergeCheckRecord) => {
          const stored = this.checks.get(record.environmentId);
          if (stored?.id !== record.id || stored.status !== "running") return false;
          this.checks.set(record.environmentId, structuredClone(record));
          return true;
        },
        deleteMergeCheck: (id: string) => void this.checks.delete(id),
      },
    };
  }

  create(): MergeDecisionService {
    return new MergeDecisionService({
      storage: this.storage as unknown as MergeDecisionDependencies["storage"],
      invoke: async <T>(command: string, args: Record<string, unknown>) => {
        this.calls.push(command);
        return this.repo.intercept(command, args) as T;
      },
      writeArtifact: async () => {},
      workspace: {
        ensureCommit: async () => {},
        fetch: async (environment, branch) => {
          this.calls.push(`fetch ${branch}`);
          this.usedBranches.add(environment.branch);
          if (branch === (this.headBranch ?? this.environment.branch)) return this.branchTip;
          if (this.targetError) throw this.targetError;
          return this.target;
        },
        contains: async (_environment, commit, ancestor) =>
          (this.upToDate && ancestor === this.target) ||
          commit === ancestor ||
          this.contained.has(`${commit} ${ancestor}`),
        assertAt: async () => {
          if (this.movedError) throw new MergeWorkspaceError(this.movedError);
        },
        undoMerge: async (environment, merged) => {
          this.calls.push(`undo ${merged.slice(0, 1)}`);
          this.usedBranches.add(environment.branch);
        },
        checkoutHead: async (environment, head) => {
          this.usedBranches.add(environment.branch);
          if (this.checkoutError) throw new MergeWorkspaceError(this.checkoutError);
          this.repo.head = head;
        },
        mergeTarget: async (environment, input) => {
          this.usedBranches.add(environment.branch);
          this.calls.push(`merge ${input.targetBranch} ${input.targetSha.slice(0, 1)}`);
          if (this.mergeError) throw new Error(this.mergeError);
          if (!this.merged) return null;
          this.duringMerge();
          await input.beforePush(this.merged);
          this.calls.push(`push ${this.merged.slice(0, 1)}`);
          this.repo.head = this.merged;
          this.branchTip = this.merged;
          this.contained.add(`${this.merged} ${input.targetSha}`);
          this.contained.add(`${this.merged} ${input.headSha}`);
          return this.merged;
        },
      },
      targetChanges: async () => {
        if (this.compareError) throw this.compareError;
        return this.changes;
      },
      workspaceBusy: async () => {
        await this.whileBusy();
        return this.busy;
      },
      readPullRequest: async () => this.pull,
      readChecks: async (_environment, headSha) => {
        this.checkReads.push(headSha);
        const answer = this.githubChecks(headSha);
        if (answer instanceof Error) throw answer;
        return answer;
      },
      monitoredChecksPassed: () => this.monitoredPassed,
      monitoredHead: () => this.monitored,
      onMonitorChange: (listener) => {
        this.monitorListeners.add(listener);
        return () => void this.monitorListeners.delete(listener);
      },
      onCheckEnded: (environmentId) => this.ended.push(environmentId),
      now: () => this.now,
      schedule: (callback, delayMs) => {
        const timer = { callback, delayMs };
        this.timers.push(timer);
        return timer;
      },
      cancel: (timer) => {
        const index = this.timers.indexOf(timer as (typeof this.timers)[number]);
        if (index >= 0) this.timers.splice(index, 1);
      },
    });
  }

  private persisted(): PersistedBuildPipeline[] {
    return this.pipelines.map(
      (snapshot) =>
        ({
          id: snapshot.id,
          environmentId: "env-1",
          snapshot,
        }) as unknown as PersistedBuildPipeline,
    );
  }

  get check(): MergeCheckRecord | undefined {
    return this.checks.get("env-1");
  }

  decide(headSha = sha("a"), baseRef?: string) {
    return this.service.decide({
      environmentId: "env-1",
      prUrl: PR_URL,
      headSha,
      ...(baseRef ? { baseRef } : {}),
      ...(this.headBranch ? { headBranch: this.headBranch } : {}),
      origin: this.origin,
    });
  }

  /** Runs the started check to its end, as its timer would. */
  async finishCheck(passes = 60): Promise<MergeCheckRecord> {
    for (let count = 0; count < passes && this.check?.status === "running"; count += 1) {
      await this.service.pass("env-1");
    }
    if (this.check?.status !== "finished") throw new Error("The merge check did not end");
    return this.check;
  }
}
