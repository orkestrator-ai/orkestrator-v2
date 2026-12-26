/** Fakes for the merge decision tests: no GitHub, no agent, no real repository. */
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import {
  newChangeTestState,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import type { ReviewValidationTestReport } from "@orkestrator/protocol/review-workflow";
import { FakeRepository, testList } from "../build-pipeline/test-step-test-support.js";
import type { Environment } from "../models.js";
import type { PersistedBuildPipeline } from "../storage/index.js";
import { createEnvironment } from "../storage/service.js";
import { MergeDecisionService, type MergeDecisionDependencies } from "./service.js";
import type { MergeCheckRecord } from "./record.js";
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

const NO_CHANGES: TargetChanges = {
  targetHead: sha("f"),
  mergeBase: sha("f"),
  changedFiles: [],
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
  };
  requireChecks: boolean | undefined = false;
  pipelines: BuildPipeline[] = [buildPipelineRecord()];
  checks = new Map<string, MergeCheckRecord>();
  repo = mergeRepository();
  changes: TargetChanges = NO_CHANGES;
  compareError: Error | null = null;
  /** The commit GitHub shows for the pull request. */
  monitored: string | null = sha("a");
  busy = false;
  /** What merging the target branch gives: a commit, or null for a conflict. */
  merged: string | null = sha("c");
  checkoutError: string | null = null;
  now = Date.parse("2026-12-26T10:00:00.000Z");
  readonly calls: string[] = [];
  readonly ended: string[] = [];
  readonly timers: Array<{ callback: () => void; delayMs: number }> = [];
  readonly changeListeners = new Set<(change: never) => void>();
  service = this.create();

  create(): MergeDecisionService {
    const storage = {
      addResourceChangeListener: (listener: (change: never) => void) => {
        this.changeListeners.add(listener);
        return () => this.changeListeners.delete(listener);
      },
      getEnvironment: async (id: string) => (id === this.environment.id ? this.environment : null),
      loadEnvironments: async () => [this.environment],
      loadConfig: async () => ({ global: { autoMergeRequireChecks: this.requireChecks } }),
      getRepositoryConfig: async () => ({ prBaseBranch: "main" }),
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
          if (this.checks.get(record.environmentId)?.status === "running") return false;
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
    return new MergeDecisionService({
      storage: storage as unknown as MergeDecisionDependencies["storage"],
      invoke: async <T>(command: string, args: Record<string, unknown>) => {
        this.calls.push(command);
        return this.repo.intercept(command, args) as T;
      },
      writeArtifact: async () => {},
      workspace: {
        ensureCommit: async () => {},
        fetch: async (_environment, branch) => {
          this.calls.push(`fetch ${branch}`);
          return sha("f");
        },
        checkoutHead: async (_environment, head) => {
          if (this.checkoutError) throw new MergeWorkspaceError(this.checkoutError);
          this.repo.head = head;
        },
        mergeTarget: async (_environment, _head, target, branch) => {
          this.calls.push(`merge ${branch} ${target.slice(0, 1)}`);
          if (this.merged) this.repo.head = this.merged;
          return this.merged;
        },
      },
      targetChanges: async () => {
        if (this.compareError) throw this.compareError;
        return this.changes;
      },
      workspaceBusy: async () => this.busy,
      monitoredHead: () => this.monitored,
      onMonitorChange: () => () => {},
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

  decide(headSha = sha("a")) {
    return this.service.decide({ environmentId: "env-1", prUrl: PR_URL, headSha });
  }

  /** Runs the started check to its end, as its timer would. */
  async finishCheck(): Promise<MergeCheckRecord> {
    for (let count = 0; count < 60 && this.check?.status === "running"; count += 1) {
      await this.service.pass("env-1");
    }
    if (this.check?.status !== "finished") throw new Error("The merge check did not end");
    return this.check;
  }
}
