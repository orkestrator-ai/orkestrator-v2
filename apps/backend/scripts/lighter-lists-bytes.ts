/**
 * UI-performance item 2005 (lighter lists and polls): request and byte figures
 * for a first visit, two warm reloads, one Kanban ticket edit
 * and five idle minutes, before and after.
 *
 *   mise exec -- bun apps/backend/scripts/lighter-lists-bytes.ts [--projects 4] \
 *     [--environments 6] [--pipelines 5] [--tickets 761] [--json]
 *
 * "Before" is what a renderer without this item asks for: the same reads,
 * none of the new arguments. "After" is what this tree's renderer asks for.
 * Every argument is additive, so both are answered by this tree's own shaping
 * functions (`toEnvironmentListRow`, `omitBuildPipelineListDetail`,
 * `omitMultiReviewListDetail`) over one synthetic profile; the system usage
 * answer is read from this host with a temporary data directory.
 *
 * The profile is synthetic: content-free filler sized to measured proportions.
 * A pipeline record is about 150 KB with about 80 % detail (the 122–212 KB and
 * 75–85 % recorded in `packages/protocol/src/build-pipeline-detail.ts`); a
 * Kanban ticket is about 7.5 KB, and 761 sit on one board (the row-store
 * workload, `docs/development/efficiency-harness.md`, workload `r`). Bytes are
 * JSON body bytes before compression and transport framing, so they bound the
 * wire cost from above. Request counts come from the renderer's read
 * schedule: one read per list per project at boot, the usage poll's interval
 * while its popover is closed, and the pull-request polls while their views
 * are shown. Nothing here touches a real data directory, network or provider.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { omitBuildPipelineListDetail } from "@orkestrator/protocol/build-pipeline-detail";

import { toEnvironmentListRow, workflowListRow } from "../src/core/commands/terminal.js";
import { createSystemUsageReader, hostRamReader } from "../src/core/system-usage.js";
import type { Environment } from "../src/core/models.js";

function option(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? Number(process.argv[index + 1]) : fallback;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`--${name} must be a count`);
  return value;
}

const PROJECTS = option("projects", 4);
const ENVIRONMENTS = option("environments", 6);
const PIPELINES = option("pipelines", 5);
const TICKETS = option("tickets", 761);

/** Content-free filler of `bytes` characters. */
const filler = (bytes: number) => "x".repeat(bytes);
const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const GENERATION = "a".repeat(32);
const unchangedListAnswer = {
  status: "unchanged",
  generation: GENERATION,
  revision: "b".repeat(32),
};

function environment(projectId: string, index: number): Environment {
  return {
    id: `${projectId}-env-${index}`,
    projectId,
    name: `Environment ${index}`,
    branch: `feature/${index}`,
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    networkAccessMode: "restricted",
    order: index,
    environmentType: "local",
    worktreePath: `/worktrees/${projectId}/${index}`,
    setupScriptsComplete: true,
    // A launched environment's prompt: a ticket brief of a few kilobytes.
    initialPrompt: filler(4_000),
  } as Environment;
}

function pipeline(projectId: string, index: number) {
  return {
    version: 2,
    id: `${projectId}-pipeline-${index}`,
    projectId,
    environmentId: `${projectId}-env-${index}`,
    revision: 40,
    updatedAt: "2026-12-01T00:00:00.000Z",
    snapshot: {
      id: `${projectId}-pipeline-${index}`,
      phase: "complete",
      control: filler(26_000),
      taskSnapshot: { title: "Task", description: filler(4_000) },
      structuredReview: { summary: filler(52_000) },
      roundReviewReports: [{ report: filler(28_000) }],
      keyInformation: { summary: filler(10_000) },
      validationHistory: [{ output: filler(8_000) }],
      sessions: Array.from({ length: 6 }, (_, session) => ({
        sessionKey: `session-${session}`,
        messageRevision: 12,
        interactionPolicy: { mode: "unattended" },
        reviewReport: { verdict: filler(3_500) },
      })),
    },
  };
}

function workflow(environmentId: string, projectId: string, index: number) {
  const reviewer = (id: string) => ({
    id,
    status: "completed",
    report: { summary: filler(6_000) },
    continuationPrompt: filler(3_000),
  });
  return {
    version: 1,
    id: `${environmentId}-review-${index}`,
    environmentId,
    projectId,
    revision: 9,
    updatedAt: "2026-12-01T00:00:00.000Z",
    snapshot: {
      id: `${environmentId}-review-${index}`,
      phase: "completed",
      consolidatedReport: { summary: filler(8_000) },
      reviewers: [reviewer("r1"), reviewer("r2"), reviewer("r3")],
      validationRun: { output: filler(12_000) },
      stepRuntimes: { consolidate: { ms: 1 }, filler: filler(1_000) },
      reviewPackagePaths: Array.from({ length: 40 }, (_, file) => `src/file-${file}.ts`),
      consolidationOverlap: { positions: filler(2_000) },
    },
  };
}

const projects = Array.from({ length: PROJECTS }, (_, index) => ({
  id: `project-${index}`,
  name: `Project ${index}`,
  gitUrl: `https://github.com/acme/project-${index}.git`,
  localPath: `/srv/project-${index}`,
  addedAt: "2026-12-01T00:00:00.000Z",
  order: index,
}));
const environmentsByProject = projects.map(({ id }) =>
  Array.from({ length: ENVIRONMENTS }, (_, index) => environment(id, index)),
);
const pipelinesByProject = projects.map(({ id }) =>
  Array.from({ length: PIPELINES }, (_, index) => pipeline(id, index)),
);
// One finished review on each environment that ran one, as the hydration
// batch lists them.
const workflows = environmentsByProject
  .flat()
  .filter((_, index) => index % 2 === 0)
  .map(({ id, projectId }) => workflow(id, projectId, 0));
const ticket = (index: number) => ({
  id: `task-${index}`,
  title: `Ticket ${index}`,
  column: "backlog",
  description: filler(7_300),
});

interface Figure {
  requests: number;
  bytes: number;
}
const sum = (figures: Figure[]): Figure => ({
  requests: figures.reduce((total, { requests }) => total + requests, 0),
  bytes: figures.reduce((total, { bytes }) => total + bytes, 0),
});

function workflowBatch(omitDetail: boolean) {
  const byEnvironment = new Map(workflows.map((row) => [row.environmentId, row]));
  return {
    environments: environmentsByProject.flat().map(({ id }) => {
      const row = byEnvironment.get(id);
      return {
        environmentId: id,
        promptQueues: { status: "ok", records: [] },
        multiReviewWorkflows: {
          status: "ok",
          records: row ? [workflowListRow(row, omitDetail)] : [],
        },
      };
    }),
  };
}

const reloadBefore = sum([
  { requests: 1, bytes: bytesOf(projects) },
  ...environmentsByProject.map((rows) => ({
    requests: 1,
    bytes: bytesOf(rows.map((row) => toEnvironmentListRow(row, false))),
  })),
  ...pipelinesByProject.map((rows) => ({ requests: 1, bytes: bytesOf(rows) })),
  { requests: 1, bytes: bytesOf(workflowBatch(false)) },
]);
// The boot callers always supply the manifest fields, even on a first visit.
const changedListAnswer = (snapshot: unknown) => ({
  ...unchangedListAnswer,
  status: "changed",
  snapshot,
});
const pipelineListAnswer = (rows: ReturnType<typeof pipeline>[], known: Record<string, number>) =>
  changedListAnswer({
    ids: rows.map(({ id }) => id),
    records: rows
      .filter((row) => known[row.id] !== row.revision)
      .map((row) => ({
        ...row,
        snapshot: omitBuildPipelineListDetail(row.snapshot),
        detailOmitted: true,
        detailFingerprint: "f".repeat(64),
      })),
  });

const workflowSummaries = workflowBatch(true);
const listCacheKeyAnswer = { key: "k".repeat(43) };
const figure = (value: unknown): Figure => ({ requests: 1, bytes: bytesOf(value) });

const firstVisit = sum([
  figure(changedListAnswer(projects)),
  ...environmentsByProject.map((rows) =>
    figure(changedListAnswer(rows.map((row) => toEnvironmentListRow(row, true)))),
  ),
  ...pipelinesByProject.map((rows) => figure(pipelineListAnswer(rows, {}))),
  figure(workflowSummaries),
]);

function warmReload(pipelineChanged: boolean): Figure {
  return sum([
    figure(listCacheKeyAnswer),
    figure(unchangedListAnswer),
    ...environmentsByProject.map(() => figure(unchangedListAnswer)),
    ...pipelinesByProject.map((rows, projectIndex) =>
      pipelineChanged && PIPELINES > 0
        ? figure(
            pipelineListAnswer(
              rows,
              // The manifest revision belongs to the whole pipeline store.
              // All projects get a changed envelope, with records only
              // for revisions the renderer does not already hold.
              Object.fromEntries(
                rows.slice(projectIndex === 0 ? 1 : 0).map(({ id, revision }) => [id, revision]),
              ),
            ),
          )
        : figure(unchangedListAnswer),
    ),
    figure(workflowSummaries),
  ]);
}

const reloadAfter = warmReload(true);
const reloadUnchanged = warmReload(false);

// One ticket edit: the event names the ticket, so one ticket is read instead
// of the board.
const board = Array.from({ length: TICKETS }, (_, index) => ticket(index));
const kanbanBefore: Figure = { requests: 1, bytes: bytesOf(board) };
const kanbanAfter: Figure = { requests: 1, bytes: bytesOf(ticket(0)) };

// Five idle minutes with the usage popover closed and no pull-request view
// open (the pull-request polls run only while their views are shown).
const dataDir = await mkdtemp(path.join(os.tmpdir(), "ork-lighter-lists-"));
let usageBytes: number;
try {
  usageBytes = bytesOf(await createSystemUsageReader({ ramReader: hostRamReader })(dataDir));
} finally {
  await rm(dataDir, { recursive: true, force: true });
}
const IDLE_MS = 5 * 60_000;
const idleBefore: Figure = { requests: IDLE_MS / 5_000, bytes: (IDLE_MS / 5_000) * usageBytes };
const idleAfter: Figure = { requests: IDLE_MS / 30_000, bytes: (IDLE_MS / 30_000) * usageBytes };

// Five minutes with a pull-request list and one pull request open: the same
// polls, answered `unchanged` once the renderer holds a current copy.
const prUnchanged = bytesOf({ unchanged: true, fingerprint: "f".repeat(64) });
const prPolls = { list: Math.floor(IDLE_MS / 120_000), detail: Math.floor(IDLE_MS / 60_000) };

const result = {
  profile: {
    projects: PROJECTS,
    environments: ENVIRONMENTS,
    pipelines: PIPELINES,
    tickets: TICKETS,
  },
  firstVisit: { before: reloadBefore, after: firstVisit },
  reload: { before: reloadBefore, after: reloadAfter },
  reloadUnchanged: { before: reloadBefore, after: reloadUnchanged },
  kanbanEdit: { before: kanbanBefore, after: kanbanAfter },
  idleFiveMinutes: { before: idleBefore, after: idleAfter, usageAnswerBytes: usageBytes },
  pullRequestPollsFiveMinutes: {
    requests: prPolls.list + prPolls.detail,
    afterBytesWhenUnchanged: (prPolls.list + prPolls.detail) * prUnchanged,
  },
};

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const kib = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`;
  const row = (name: string, before: Figure, after: Figure) =>
    `| ${name} | ${before.requests} / ${kib(before.bytes)} | ${after.requests} / ${kib(after.bytes)} |`;
  console.log("| Scenario | Before (requests / body bytes) | After (requests / body bytes) |");
  console.log("| --- | --- | --- |");
  console.log(row("First visit", reloadBefore, firstVisit));
  console.log(row("Warm reload, one pipeline changed", reloadBefore, reloadAfter));
  console.log(row("Reload, unchanged node", reloadBefore, reloadUnchanged));
  console.log(row("One Kanban ticket edit", kanbanBefore, kanbanAfter));
  console.log(row("Five idle minutes", idleBefore, idleAfter));
}
