/**
 * List-read result decode benchmark (plan item 3004, experiment PL-4).
 *
 * Times `decodeCommandResult` (`packages/protocol/src/contract/command.ts`)
 * in a production browser bundle running in headless Chromium, for the three
 * largest list reads the renderer makes and does not mark `hotPath`, so they
 * are decoded on every read in production:
 *
 * - `get_local_file_tree` at the backend's 5,000-node cap
 *   (`MAX_FILE_TREE_NODES`), in the conditional form the files panel reads
 *   (`{ unchanged: false, digest, value, view }`) and the bare form. The tree
 *   is a fixed synthetic workspace tree;
 * - `list_build_pipelines` for a project with 10 and 50 completed pipelines,
 *   synthetic records shaped like the stored envelope (transcript bodies
 *   stripped, as the handler answers) with one to three rounds each;
 * - `get_environments` and `get_environment_snapshots` (the renderer's
 *   frequent refresh) for 20 and 100 environments, a mix of plain local,
 *   pull-request, containerized and long-prompt rows.
 *
 * Every fixture is decoded once in Bun first and must succeed: a benchmark of
 * a failing decode measures the error path. The browser entry is bundled with
 * `Bun.build` (browser target, minified, `NODE_ENV=production`) into
 * `output/3004/`, loaded into an `about:blank` page, and handed each fixture
 * as its JSON wire text. Per case the page times `JSON.parse` of the text and
 * `decodeCommandResult` of the parsed value with `performance.now()`: the
 * first call in a shared page, then N warm iterations (each on a freshly
 * parsed value, parse timed separately). Because Effect builds and caches a
 * schema's parser on first use, and later cases in the shared page can reuse
 * sub-schemas compiled by earlier ones, the cold figure is also taken in a
 * fresh browser context per case (several samples).
 *
 * Synthetic content only. No backend, bridge or network is involved.
 *
 *   bun scripts/benchmark-list-decode.ts
 *   bun scripts/benchmark-list-decode.ts --iterations=50 --cold-pages=7
 *
 * Writes `output/3004/pl4-decode.json`. Single-machine timings are evidence
 * for this host only, not thresholds.
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MAX_FILE_TREE_NODES, type FileTreeNode } from "../apps/backend/src/core/commands/files";
import { decodeCommandResult, type AnyCommandDef } from "../packages/protocol/src/contract/command";
import { getLocalFileTreeCommand } from "../packages/protocol/src/contract/domains/files/commands";
import { listBuildPipelinesCommand } from "../packages/protocol/src/contract/domains/pipelines/commands";
import {
  getEnvironmentsCommand,
  getEnvironmentSnapshotsCommand,
} from "../packages/protocol/src/contract/domains/environments/commands";
import { CONTAINER_OPERATION_KINDS } from "../packages/protocol/src/container-lifecycle";
import { STARTUP_AGENT_TAB_ID } from "../packages/protocol/src/tab-initial-prompt";

const ROOT = path.resolve(import.meta.dir, "..");
const OUT_DIR = path.join(ROOT, "output", "3004");

function numberFlag(name: string, fallback: number): number {
  const arg = process.argv.find((value) => value.startsWith(`--${name}=`));
  const parsed = arg ? Number(arg.slice(name.length + 3)) : fallback;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const ITERATIONS = numberFlag("iterations", 30);
const COLD_PAGES = numberFlag("cold-pages", 5);
/** CPU slowdown factors (CDP `Emulation.setCPUThrottlingRate`); 1 is unthrottled. */
export function parseThrottleRates(args: readonly string[]): number[] {
  const flag = "--cpu-throttle";
  const argument = args.find((value) => value === flag || value.startsWith(`${flag}=`));
  const rates = (argument === undefined ? "1,4" : argument.slice(flag.length + 1))
    .split(",")
    .map(Number);
  if (rates.some((rate) => !Number.isFinite(rate) || rate < 1)) {
    throw new Error("--cpu-throttle expects comma-separated finite rates of at least 1, e.g. 1,4");
  }
  return rates;
}

// ------------------------------------------------------------------ text

/** Deterministic pseudo-random source (mulberry32), so fixtures are stable. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = (
  "the renderer backend pipeline review stage session environment worktree branch commit " +
  "decode schema result command contract store snapshot revision cache read write test " +
  "validation failure retry address verify ship package token model agent transcript " +
  "panel tree file list index update change merge conflict container port setup prompt " +
  "keeps returns reads writes checks skips records sends opens closes moves waits runs"
).split(" ");

function prose(random: () => number, length: number): string {
  const words: string[] = [];
  let size = 0;
  while (size < length) {
    const word = WORDS[Math.floor(random() * WORDS.length)]!;
    words.push(word);
    size += word.length + 1;
  }
  return `${words.join(" ").slice(0, length - 1)}.`;
}

function hex(random: () => number, length: number): string {
  let out = "";
  while (out.length < length) out += Math.floor(random() * 16).toString(16);
  return out;
}

function uuid(random: () => number): string {
  const h = hex(random, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const BASE_TIME = Date.parse("2026-11-01T09:00:00.000Z");
function at(minutes: number): string {
  return new Date(BASE_TIME + minutes * 60_000).toISOString();
}

// ------------------------------------------------------------------ file tree

export function fileTreeFixtures() {
  const roots = 10;
  const packagesPerRoot = 8;
  const areas = ["components", "handlers", "services", "stores", "tests"];
  const leafDirectories = roots * packagesPerRoot * areas.length;
  const directoryCount = roots + roots * packagesPerRoot + leafDirectories;
  const files = MAX_FILE_TREE_NODES - directoryCount;
  const directory = (parent: string, name: string, children: (base: string) => FileTreeNode[]) => {
    const relativePath = parent ? `${parent}/${name}` : name;
    return { name, path: relativePath, isDirectory: true, children: children(relativePath) };
  };
  let leaf = 0;
  const tree = Array.from({ length: roots }, (_, root) =>
    directory("", `workspace-${root}`, (base) =>
      Array.from({ length: packagesPerRoot }, (_, pkg) =>
        directory(base, `package-${pkg}`, (pkgPath) =>
          areas.map((area) =>
            directory(pkgPath, area, (areaPath) => {
              const count =
                Math.floor(files / leafDirectories) + Number(leaf++ < files % leafDirectories);
              return Array.from({ length: count }, (_, index) => {
                const name = `environment-transcript-${String(index).padStart(2, "0")}.ts`;
                return { name, path: `${areaPath}/${name}`, isDirectory: false, extension: ".ts" };
              });
            }),
          ),
        ),
      ),
    ),
  );
  const countNodes = (level: FileTreeNode[]): number =>
    level.reduce((count, node) => count + 1 + countNodes(node.children ?? []), 0);
  const nodes = countNodes(tree);
  if (nodes !== MAX_FILE_TREE_NODES) {
    throw new Error(`File-tree fixture has ${nodes} nodes, expected ${MAX_FILE_TREE_NODES}`);
  }
  const digest = createHash("sha256").update(JSON.stringify(tree)).digest("hex");
  return {
    bare: tree,
    conditional: {
      unchanged: false,
      digest,
      value: tree,
      view: {
        generation: "a1b2c3d4-0000-4000-8000-000000000001",
        environmentId: "0f0e0d0c-0000-4000-8000-000000000002",
        targetGeneration: 3,
        revision: 41,
        freshness: "current",
        watched: true,
      },
    },
    nodes,
  };
}

// ------------------------------------------------------------------ pipelines

const PROJECT_ID = "5d1c8f0e-7a3b-4c2d-9e1f-0a2b3c4d5e6f";

function pipelineSession(
  random: () => number,
  phase: string,
  label: string,
  iteration: number,
  minute: number,
) {
  const sessionKey = `pipeline:${uuid(random)}:${phase}:${iteration}`;
  return {
    phase,
    agent: random() < 0.7 ? "claude" : "codex",
    modelSelectionResolved: true,
    model: random() < 0.5 ? "opus" : "gpt-5.5",
    reasoningEffort: "high",
    origin: { kind: "pipeline", pipelineStage: phase },
    interactionPolicy: {
      mode: "workflow",
      allowQuestions: false,
      allowPlanApproval: false,
      allowPermissionRequests: true,
      autoDecline: { questions: true, planApproval: true },
      resultTool: "submit_workflow_result",
      notes: prose(random, 140),
    },
    iteration,
    sessionKey,
    sdkSessionId: uuid(random),
    status: "idle",
    startedAt: at(minute),
    turnStartedAt: at(minute),
    completedAt: at(minute + 6 + Math.floor(random() * 30)),
    label,
    messageRevision: 10 + Math.floor(random() * 90),
    validationPlan: phase === "preparing-package",
    headAtStart: hex(random, 40),
    messagesPersistedAt: at(minute + 20),
    transcript: {
      storage: "manifest",
      sessionKey,
      count: 40 + Math.floor(random() * 400),
      revision: 12,
      bytes: 50_000 + Math.floor(random() * 400_000),
      fingerprint: hex(random, 40),
    },
    messagesFingerprint: hex(random, 40),
    tokenCount: {
      input: Math.floor(random() * 400_000),
      output: Math.floor(random() * 40_000),
      cacheRead: Math.floor(random() * 4_000_000),
    },
  };
}

function reviewReport(random: () => number, issues: number) {
  return {
    reviewScope: {
      baseRef: hex(random, 40),
      headRef: hex(random, 40),
      filesReviewed: Array.from({ length: 8 }, (_, i) => `apps/web/src/lib/module-${i}.ts`),
    },
    whatChanged: { summary: prose(random, 400), areas: ["renderer", "protocol", "backend"] },
    riskProfile: { level: "medium", rationale: prose(random, 300) },
    testResults: {
      ran: true,
      summary: prose(random, 200),
      commands: [
        { command: "mise run test", passed: true },
        { command: "mise run typecheck", passed: true },
      ],
    },
    strengths: Array.from({ length: 3 }, () => ({
      title: prose(random, 60),
      detail: prose(random, 200),
    })),
    issues: Array.from({ length: issues }, (_, i) => ({
      id: `issue-${i + 1}`,
      title: prose(random, 80),
      severity: ["major", "minor", "nit"][i % 3],
      file: `apps/web/src/components/panel-${i}.tsx`,
      line: 10 + i * 17,
      description: prose(random, 400),
      suggestion: prose(random, 200),
    })),
    testCoverageGaps: Array.from({ length: 2 }, (_, i) => ({
      id: `gap-${i + 1}`,
      description: prose(random, 200),
    })),
    verdict: { decision: issues > 0 ? "request-changes" : "approve", confidence: "high" },
    summaryOfChange: prose(random, 600),
    reviewSummary: prose(random, 800),
  };
}

function keyInformation(random: () => number, rounds: number, minute: number) {
  return {
    framing: "problem",
    summary: prose(random, 500),
    statement: prose(random, 400),
    context: prose(random, 900),
    solution: prose(random, 900),
    workDone: Array.from({ length: 8 }, () => prose(random, 180)),
    decisions: Array.from({ length: 3 }, () => ({
      decision: prose(random, 120),
      options: Array.from({ length: 2 }, () => ({
        option: prose(random, 80),
        pros: [prose(random, 90), prose(random, 90)],
        cons: [prose(random, 90)],
      })),
      chosen: prose(random, 80),
      rationale: prose(random, 300),
    })),
    notDone: [prose(random, 160), prose(random, 160)],
    tests: Array.from({ length: 6 }, (_, i) => ({
      name: `bun test apps/web/src/lib/case-${i}.test.ts`,
      result: "passed",
      details: prose(random, 100),
    })),
    issues: Array.from({ length: rounds * 4 }, (_, i) => ({
      round: Math.floor(i / 4),
      issue: prose(random, 200),
      severity: "minor",
      resolution: prose(random, 240),
      status: "resolved",
    })),
    verifications: Array.from({ length: rounds }, (_, round) => ({
      round,
      passed: round === rounds - 1,
      summary: prose(random, 240),
      checks: Array.from({ length: 5 }, () => ({
        check: prose(random, 100),
        passed: true,
        status: "passed",
      })),
    })),
    updatedAt: at(minute),
    updates: Array.from({ length: Math.min(30, rounds * 6) }, (_, i) => ({
      at: at(minute - 200 + i * 5),
      author: ["build", "review", "address", "verify", "backend"][i % 5],
      round: Math.floor(i / 6),
      sections: ["workDone", "tests"],
    })),
  };
}

/** One stored `PersistedBuildPipeline` for a completed pipeline, transcript bodies stripped. */
function completedPipelineRecord(index: number) {
  const random = rng(1_000 + index);
  const rounds = 1 + (index % 3);
  const id = uuid(random);
  const environmentId = uuid(random);
  const taskId = uuid(random);
  let minute = index * 600;
  const createdAt = at(minute);
  const sessions: unknown[] = [];
  for (let round = 0; round < rounds; round += 1) {
    sessions.push(
      pipelineSession(
        random,
        round === 0 ? "build" : "address",
        round === 0 ? "Build" : "Address",
        round,
        (minute += 30),
      ),
      pipelineSession(random, "preparing-package", "Prepare review package", round, (minute += 30)),
      pipelineSession(random, "review", "Review", round, (minute += 30)),
      pipelineSession(random, "verify", "Verify", round, (minute += 30)),
    );
  }
  sessions.push(pipelineSession(random, "ship", "Ship", rounds - 1, (minute += 30)));
  const step = (agent: string, model: string) => ({ agent, model, reasoningEffort: "high" });
  const report = reviewReport(random, 4);
  const snapshot = {
    id,
    coordinatorLaunchId: uuid(random),
    taskId,
    projectId: PROJECT_ID,
    environmentId,
    environmentType: "local",
    agentType: "claude",
    steps: {
      build: step("claude", "opus"),
      review: step("codex", "gpt-5.5"),
      address: step("claude", "opus"),
      verify: step("claude", "sonnet"),
      ship: step("claude", "sonnet"),
    },
    reviewers: [step("codex", "gpt-5.5"), step("claude", "opus"), step("cursor", "auto")],
    reviewPreparation: step("claude", "sonnet"),
    phase: "complete",
    sessions,
    currentSessionIndex: sessions.length - 1,
    iteration: rounds - 1,
    maxIterations: 3,
    verificationResult: "pass",
    verificationFeedback: prose(random, 400),
    structuredReview: report,
    reviewPackage: {
      id: uuid(random),
      iteration: rounds - 1,
      baseRef: hex(random, 40),
      headRef: hex(random, 40),
      mergeBase: hex(random, 40),
      files: Array.from({ length: 12 }, (_, i) => ({
        path: `packages/protocol/src/contract/file-${i}.ts`,
        additions: Math.floor(random() * 200),
        deletions: Math.floor(random() * 60),
      })),
      diffBytes: 40_000 + Math.floor(random() * 80_000),
      validation: { runId: uuid(random), status: "completed" },
      sealedAt: at(minute - 60),
    },
    roundReviewReports: Array.from({ length: rounds }, (_, iteration) => ({
      iteration,
      sessionKey: `pipeline:${id}:review:${iteration}`,
      report: reviewReport(random, iteration === rounds - 1 ? 1 : 4),
    })),
    validationHistory: Array.from({ length: rounds - 1 }, (_, iteration) => ({
      runId: uuid(random),
      iteration,
      status: "completed",
      headRef: hex(random, 40),
      startedAt: at(minute - 300 + iteration * 60),
      completedAt: at(minute - 290 + iteration * 60),
      commands: [
        "mise run lint",
        "mise run typecheck",
        "mise run test",
        "mise run contract:check",
      ].map((command, i) => ({
        id: `cmd-${i}`,
        command,
        status: "passed",
        exitCode: 0,
        durationMs: 4_000 + Math.floor(random() * 200_000),
      })),
    })),
    keyInformation: keyInformation(random, rounds, minute),
    interactionSummary: { questions: 0, planApprovals: 0, permissionRequests: 3, autoDeclined: 0 },
    deliveryPolicy: "open-pr",
    delivery: { policy: "open-pr", decidedAt: at(minute - 10), targetBranch: "main" },
    createdAt,
    taskTitle: prose(random, 60),
    taskSnapshot: {
      id: taskId,
      title: prose(random, 60),
      description: prose(random, 2_400),
      acceptanceCriteria: Array.from({ length: 6 }, (_, i) => ({
        id: `ac-${i}`,
        text: prose(random, 120),
      })),
      labels: ["performance", "renderer"],
      priority: "medium",
    },
    shippedPullRequestUrl: `https://github.com/example/repo/pull/${2000 + index}`,
    source: { kind: "kanban", taskId, boardId: uuid(random) },
    admissionKey: `kanban:${taskId}:${hex(random, 16)}`,
    sourceLinkedAt: createdAt,
    completionCommentStatus: "posted",
    completionCommentId: String(900_000 + index),
    completionCommentPostedAt: at(minute),
    completionRevision: 40 + rounds * 20,
    backendRevision: 40 + rounds * 20,
    controller: "backend",
  };
  return {
    version: 1,
    id,
    projectId: PROJECT_ID,
    environmentId,
    snapshot,
    updatedAt: at(minute),
    activityEndedAt: at(minute),
    revision: 40 + rounds * 20,
  };
}

// ------------------------------------------------------------------ environments

/**
 * One `ClientEnvironment`. Rows cycle through four kinds: plain local (most
 * rows, about the size of the stored rows on a working machine), with a pull
 * request and unread state, containerized with its lifecycle snapshot and
 * ports, and with a long initial prompt.
 */
function environment(index: number, snapshotRow: boolean) {
  const random = rng(50_000 + index);
  const kind =
    index % 20 === 19
      ? "prompt"
      : index % 10 === 3
        ? "container"
        : index % 4 === 1
          ? "pr"
          : "plain";
  const id = uuid(random);
  const branch = `feature/${prose(random, 30)
    .replace(/[^a-z]+/g, "-")
    .replace(/-+$/, "")}-${index}`;
  const base: Record<string, unknown> = {
    id,
    projectId: PROJECT_ID,
    name: prose(random, 28).replace(/\.$/, ""),
    branch,
    containerId: null,
    status: index % 7 === 0 ? "stopped" : "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: at(index * 40),
    lastActivityAt: at(index * 40 + 30),
    agentActivityState: "idle",
    agentActivityUpdatedAt: at(index * 40 + 30),
    agentSessionCompletedAt: at(index * 40 + 29),
    networkAccessMode: "full",
    order: index,
    environmentType: "local",
    agentSettings: { defaultAgent: "claude", platforms: { claude: { mode: "native" } } },
    setupScriptsComplete: true,
    setupPhase: "ready",
    setupOverride: false,
    pendingAgentLaunch: false,
    worktreePath: `/Users/dev/orkestrator/workspaces/project-20261101-${String(index).padStart(6, "0")}`,
    worktreeBaseDir: "/Users/dev/orkestrator/workspaces",
    createdFromCommit: hex(random, 40),
    worktreeBaseBranch: "main",
    lifecycleError: null,
    diffBaseOverride: null,
    setupSessionId: `setup-${uuid(random)}`,
    setupStartedAt: at(index * 40 + 1),
    setupCompletedAt: at(index * 40 + 2),
    localClaudePort: 41_000 + index,
    unreadRevision: index,
  };
  if (kind === "pr" || kind === "container") {
    Object.assign(base, {
      prUrl: `https://github.com/example/repo/pull/${3000 + index}`,
      prState: "open",
      prBaseBranch: "main",
      hasMergeConflicts: false,
      prMergeability: "clean",
      hasUnreadWork: true,
      unreadReason: "agent_finished",
      unreadSessionKeys: [`native:${uuid(random)}`],
      unreadSessionEntries: [
        {
          sessionKey: `native:${uuid(random)}`,
          reason: "agent_finished",
          activityAt: at(index * 40 + 29),
        },
      ],
      agentAttentionKeys: Array.from({ length: 4 }, () => `attention:${hex(random, 32)}`),
      diffBaseline: { createdFromCommit: hex(random, 40), commit: hex(random, 40) },
    });
  }
  if (kind === "container") {
    Object.assign(base, {
      environmentType: "containerized",
      containerId: hex(random, 64),
      worktreePath: undefined,
      worktreeBaseDir: undefined,
      localClaudePort: undefined,
      networkAccessMode: "restricted",
      allowedDomains: ["github.com", "api.anthropic.com", "registry.npmjs.org", "pypi.org"],
      portMappings: [
        { containerPort: 3000, hostPort: 53_000 + index, protocol: "tcp" },
        { containerPort: 5173, hostPort: 54_000 + index, protocol: "tcp", hostPortMode: "auto" },
      ],
      entryPort: 3000,
      hostEntryPort: 53_000 + index,
      containerResourceLimits: { cpus: 4, memoryMiB: 8192, pids: null },
      containerLifecycle: {
        revision: 12,
        supported: true,
        runtimeGeneration: 3,
        imageId: `sha256:${hex(random, 64)}`,
        storageFormat: "volume-v1",
        workspaceGeneration: 1,
        operation: null,
        lastOutcome: {
          operationId: uuid(random),
          kind: CONTAINER_OPERATION_KINDS[0],
          status: "succeeded",
          completedAt: at(index * 40 + 3),
          durationMs: 18_000,
          phases: [
            { phase: "image", ms: 2_000 },
            { phase: "create", ms: 6_000 },
            { phase: "start", ms: 10_000 },
          ],
        },
        bootPhase: "ready",
      },
      startupAgentSession: {
        tabId: STARTUP_AGENT_TAB_ID,
        agent: "claude",
        style: "native",
        model: "opus",
        status: "running",
        startedAt: at(index * 40 + 4),
      },
    });
  }
  if (kind === "prompt") {
    Object.assign(base, {
      initialPrompt: prose(random, 4_000 + Math.floor(random() * 2_400)),
      interactionMode: "task",
      initialAgentPlatform: "claude",
      initialAgentModel: "opus",
      initialReasoningEffort: "high",
    });
  }
  if (snapshotRow && kind !== "plain") {
    Object.assign(base, {
      prMonitorConfirmed: true,
      prViewerCanMerge: true,
      prCheckSummary: { passed: 14, total: 16, pending: 2 },
      buildPipeline: true,
      agentMailUnread: 1,
    });
  }
  // The wire drops `undefined` fields, as JSON does.
  return JSON.parse(JSON.stringify(base)) as unknown;
}

// ------------------------------------------------------------------ cases

interface Case {
  name: string;
  command: string;
  def: AnyCommandDef;
  count: string;
  wire: string;
}

function assertDecodes(name: string, def: AnyCommandDef, value: unknown): void {
  const decoded = decodeCommandResult(def, value);
  if (decoded._tag !== "Success") {
    throw new Error(`Fixture ${name} does not decode: ${decoded.failure.message}`);
  }
}

function buildCases(tree: ReturnType<typeof fileTreeFixtures>): Case[] {
  const pipelines = (count: number) =>
    Array.from({ length: count }, (_, i) => completedPipelineRecord(i));
  const environments = (count: number, snapshotRow: boolean) =>
    Array.from({ length: count }, (_, i) => environment(i, snapshotRow));
  const cases: Array<Omit<Case, "wire"> & { value: unknown }> = [
    {
      name: "tree-conditional",
      command: getLocalFileTreeCommand.name,
      def: getLocalFileTreeCommand,
      count: `${tree.nodes} nodes (conditional)`,
      value: tree.conditional,
    },
    {
      name: "tree-bare",
      command: getLocalFileTreeCommand.name,
      def: getLocalFileTreeCommand,
      count: `${tree.nodes} nodes (bare)`,
      value: tree.bare,
    },
    {
      name: "pipelines-10",
      command: listBuildPipelinesCommand.name,
      def: listBuildPipelinesCommand,
      count: "10 completed",
      value: pipelines(10),
    },
    {
      name: "pipelines-50",
      command: listBuildPipelinesCommand.name,
      def: listBuildPipelinesCommand,
      count: "50 completed",
      value: pipelines(50),
    },
    {
      name: "environments-20",
      command: getEnvironmentsCommand.name,
      def: getEnvironmentsCommand,
      count: "20 envs",
      value: environments(20, false),
    },
    {
      name: "environments-100",
      command: getEnvironmentsCommand.name,
      def: getEnvironmentsCommand,
      count: "100 envs",
      value: environments(100, false),
    },
    {
      name: "env-snapshots-20",
      command: getEnvironmentSnapshotsCommand.name,
      def: getEnvironmentSnapshotsCommand,
      count: "20 envs",
      value: environments(20, true),
    },
    {
      name: "env-snapshots-100",
      command: getEnvironmentSnapshotsCommand.name,
      def: getEnvironmentSnapshotsCommand,
      count: "100 envs",
      value: environments(100, true),
    },
  ];
  return cases.map(({ value, ...rest }) => {
    assertDecodes(rest.name, rest.def, value);
    return { ...rest, wire: JSON.stringify(value) };
  });
}

// ------------------------------------------------------------------ browser bundle

const BROWSER_ENTRY = (protocol: string) => `
import { decodeCommandResult } from ${JSON.stringify(`${protocol}/contract/command.ts`)};
import { getLocalFileTreeCommand } from ${JSON.stringify(`${protocol}/contract/domains/files/commands.ts`)};
import { listBuildPipelinesCommand } from ${JSON.stringify(`${protocol}/contract/domains/pipelines/commands.ts`)};
import {
  getEnvironmentsCommand,
  getEnvironmentSnapshotsCommand,
} from ${JSON.stringify(`${protocol}/contract/domains/environments/commands.ts`)};

const COMMANDS = {
  get_local_file_tree: getLocalFileTreeCommand,
  list_build_pipelines: listBuildPipelinesCommand,
  get_environments: getEnvironmentsCommand,
  get_environment_snapshots: getEnvironmentSnapshotsCommand,
};

function run(command, wire, iterations) {
  const def = COMMANDS[command];
  const p0 = performance.now();
  const firstValue = JSON.parse(wire);
  const parseFirst = performance.now() - p0;
  const d0 = performance.now();
  const first = decodeCommandResult(def, firstValue);
  const decodeFirst = performance.now() - d0;
  if (first._tag !== "Success") return { error: String(first.failure && first.failure.message) };
  const decodedBytes = JSON.stringify(first.success).length;
  const parse = [];
  const decode = [];
  for (let i = 0; i < iterations; i += 1) {
    const a = performance.now();
    const value = JSON.parse(wire);
    const b = performance.now();
    const result = decodeCommandResult(def, value);
    const c = performance.now();
    if (result._tag !== "Success") return { error: "warm decode failed" };
    parse.push(b - a);
    decode.push(c - b);
  }
  // performance.now() is coarsened to 0.1 ms here, so also time the warm
  // decodes back to back in one span, on values parsed beforehand.
  const values = [];
  for (let i = 0; i < iterations; i += 1) values.push(JSON.parse(wire));
  const m0 = performance.now();
  for (const value of values) decodeCommandResult(def, value);
  const decodeBatchMean = (performance.now() - m0) / iterations;
  return { parseFirst, decodeFirst, parse, decode, decodeBatchMean, decodedBytes, wireBytes: wire.length };
}

globalThis.__pl4 = { run, hasHotPath: (command) => COMMANDS[command].hotPath === true };
`;

async function bundle(): Promise<{ code: string; bytes: number }> {
  await mkdir(OUT_DIR, { recursive: true });
  const entry = path.join(OUT_DIR, "pl4-entry.js");
  await writeFile(entry, BROWSER_ENTRY(path.join(ROOT, "packages", "protocol", "src")));
  const built = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "iife",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    outdir: path.join(OUT_DIR, "pl4-bundle"),
  });
  if (!built.success) {
    throw new Error(`Bundle failed: ${built.logs.map((log) => log.message).join("; ")}`);
  }
  const code = await built.outputs[0]!.text();
  return { code, bytes: code.length };
}

// ------------------------------------------------------------------ stats

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return Number.NaN;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index]!;
}

function summary(samples: readonly number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    median: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    max: sorted[sorted.length - 1] ?? Number.NaN,
  };
}

const ms = (value: number) => (Number.isFinite(value) ? value.toFixed(2) : "-");
const kib = (bytes: number) => `${(bytes / 1024).toFixed(0)} KiB`;

// ------------------------------------------------------------------ main

interface RunResult {
  error?: string;
  parseFirst: number;
  decodeFirst: number;
  parse: number[];
  decode: number[];
  decodeBatchMean: number;
  decodedBytes: number;
  wireBytes: number;
}

type Page = import("playwright").Page;

function runIn(page: Page, testCase: Case, iterations: number): Promise<RunResult> {
  return page.evaluate(
    ([command, wire, n]) =>
      (
        globalThis as unknown as {
          __pl4: { run: (c: string, w: string, n: number) => RunResult };
        }
      ).__pl4.run(command, wire, n),
    [testCase.command, testCase.wire, iterations] as const,
  );
}

async function main(): Promise<void> {
  const throttleRates = parseThrottleRates(process.argv.slice(2));
  const tree = fileTreeFixtures();
  const cases = buildCases(tree);
  const { code, bytes: bundleBytes } = await bundle();
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true });
  try {
    const browserVersion = browser.version();
    const openPage = async (rate: number) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto("about:blank");
      await page.addScriptTag({ content: code });
      if (rate > 1) {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate });
      }
      return { context, page };
    };

    const hotPath: Record<string, boolean> = {};
    const rows = [];
    for (const rate of throttleRates) {
      // Shared page: first call, then warm iterations, cases in order.
      const shared = await openPage(rate);
      const sharedResults: Record<string, RunResult> = {};
      for (const testCase of cases) {
        hotPath[testCase.command] = await shared.page.evaluate(
          (command) =>
            (
              globalThis as unknown as { __pl4: { hasHotPath: (c: string) => boolean } }
            ).__pl4.hasHotPath(command),
          testCase.command,
        );
        const result = await runIn(shared.page, testCase, ITERATIONS);
        if (result.error) throw new Error(`${testCase.name} failed in Chromium: ${result.error}`);
        sharedResults[testCase.name] = result;
      }
      await shared.context.close();

      // Fresh context per sample: the first decode with nothing compiled yet.
      for (const testCase of cases) {
        const decode: number[] = [];
        const parse: number[] = [];
        const second: number[] = [];
        for (let sample = 0; sample < COLD_PAGES; sample += 1) {
          const fresh = await openPage(rate);
          const result = await runIn(fresh.page, testCase, 1);
          await fresh.context.close();
          if (result.error) throw new Error(`${testCase.name} failed cold: ${result.error}`);
          decode.push(result.decodeFirst);
          parse.push(result.parseFirst);
          second.push(result.decode[0]!);
        }
        const warm = sharedResults[testCase.name]!;
        rows.push({
          cpuThrottle: rate,
          case: testCase.name,
          command: testCase.command,
          hotPath: hotPath[testCase.command] ?? false,
          count: testCase.count,
          wireBytes: Buffer.byteLength(testCase.wire),
          decodedEqualsWire: warm.decodedBytes === warm.wireBytes,
          sharedPage: {
            parseFirstMs: warm.parseFirst,
            decodeFirstMs: warm.decodeFirst,
            warmParseMs: summary(warm.parse),
            warmDecodeMs: summary(warm.decode),
            warmDecodeBatchMeanMs: warm.decodeBatchMean,
          },
          freshPage: {
            samples: COLD_PAGES,
            coldDecodeMs: summary(decode),
            coldParseMs: summary(parse),
            secondDecodeMs: summary(second),
          },
        });
      }
    }

    const host = {
      platform: `${os.platform()} ${os.release()} ${os.arch()}`,
      cpu: os.cpus()[0]?.model ?? "unknown",
      cores: os.cpus().length,
      bun: Bun.version,
      chromium: browserVersion,
      headless: true,
    };

    const lines = [
      `PL-4 list decode, production bundle (${kib(bundleBytes)} minified), headless Chromium ${browserVersion}`,
      `${host.cpu}, ${host.cores} cores, ${host.platform}; warm N=${ITERATIONS}, fresh-page cold samples=${COLD_PAGES}`,
      "",
      "| cpu | case | command | hotPath | size | wire | parse warm med/p95 | decode 1st shared | decode cold fresh med/max | decode 2nd fresh med | decode warm med/p95/max | decode warm mean |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ...rows.map(
        (row) =>
          `| ${row.cpuThrottle}x | ${row.case} | ${row.command} | ${row.hotPath} | ${row.count} | ${kib(row.wireBytes)} | ` +
          `${ms(row.sharedPage.warmParseMs.median)}/${ms(row.sharedPage.warmParseMs.p95)} | ` +
          `${ms(row.sharedPage.decodeFirstMs)} | ` +
          `${ms(row.freshPage.coldDecodeMs.median)}/${ms(row.freshPage.coldDecodeMs.max)} | ` +
          `${ms(row.freshPage.secondDecodeMs.median)} | ` +
          `${ms(row.sharedPage.warmDecodeMs.median)}/${ms(row.sharedPage.warmDecodeMs.p95)}/${ms(row.sharedPage.warmDecodeMs.max)} | ` +
          `${row.sharedPage.warmDecodeBatchMeanMs.toFixed(3)} |`,
      ),
      "",
      "All times in ms. performance.now() is coarsened to 0.1 ms in this page; the last column",
      "times the warm decodes back to back in one span. cpu 4x is CDP CPU throttling, a",
      "stand-in for a slower machine, not a measurement of one.",
    ];
    console.log(lines.join("\n"));

    const outFile = path.join(OUT_DIR, "pl4-decode.json");
    await writeFile(
      outFile,
      `${JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          host,
          bundleBytes,
          iterations: ITERATIONS,
          coldPages: COLD_PAGES,
          cpuThrottleRates: throttleRates,
          fileTreeCap: MAX_FILE_TREE_NODES,
          fileTreeDigest: tree.conditional.digest,
          rows,
        },
        null,
        2,
      )}\n`,
    );
    console.log(`\nWrote ${path.relative(ROOT, outFile)}`);
  } finally {
    await browser.close();
  }
}

if (import.meta.main) await main();
