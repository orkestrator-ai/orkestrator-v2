import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KEPT_ENTRY_NOTE_PREFIX,
  splitKeptEntryNotes,
} from "@orkestrator/protocol/fix-report-entries";
import { graphBuiltInType, validateGraphArtifactValue } from "@orkestrator/protocol/graphs/types";
import type { StructuredOutputResult } from "@orkestrator/protocol/structured-output";
import { WorkflowResultService } from "../workflows/index.js";
import { GraphAgentResults, type GraphAgentResultsInput } from "./agent-results.js";

const TYPE = "address-findings-result@2";
const LIMITATION = "Not tested on Windows.";
const KEPT = [`limitation: ${LIMITATION}`];

let dataDir: string;
let service: WorkflowResultService;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "ork-graph-fix-report-"));
  service = new WorkflowResultService(dataDir);
});

afterEach(async () => {
  service.closeStorage();
  await rm(dataDir, { recursive: true, force: true });
});

/** The slots of one Address Findings step, built again as every pass builds them. */
function step(runId: string, outputs = ["result"], activation = "fix"): GraphAgentResults {
  return new GraphAgentResults({
    run: { id: runId, environmentId: "env-1", projectId: "project-1", plan: { types: [] } },
    node: {
      id: "fix",
      kind: "agent",
      prompt: {},
      outputs: [
        ...outputs.map((name) => ({ name, type: TYPE, required: true })),
        { name: "description", type: "pr-description@1", required: false },
      ],
    },
    activation: { key: activation, nodeId: "fix" },
    service,
    sources: {},
  } as unknown as GraphAgentResultsInput);
}

const report = {
  complete: true,
  summary: "Fixed the regression.",
  filesChanged: [] as string[],
  commandsRun: [],
  notes: [] as string[],
  limitations: [] as string[],
};
const blocked = { ...report, limitations: [LIMITATION] };

function answer(value: object): StructuredOutputResult<unknown> {
  return {
    ok: true,
    provider: "claude",
    requestId: "request",
    value: { description: null, ...value },
  };
}

function accepted(results: GraphAgentResults, value: object): Record<string, typeof report> {
  const parsed = results.parse("structured-output-v1", answer(value));
  if (!parsed.success) throw new Error(JSON.stringify(parsed.error));
  return parsed.data as Record<string, typeof report>;
}

function refused(results: GraphAgentResults, value: object): string {
  const parsed = results.parse("structured-output-v1", answer(value));
  if (parsed.success) throw new Error("The answer was accepted");
  return parsed.error.issues.map(({ message }) => message).join("\n");
}

const kept = (value: typeof report) => splitKeptEntryNotes(value.notes).kept;

describe("structured-output Fix reports", () => {
  test("a repair that drops a refused entry keeps it, for that attempt of that run only", () => {
    const run = crypto.randomUUID();
    expect(refused(step(run), { result: blocked })).toContain(LIMITATION);
    // The backend restarts before the repair turn answers.
    service.closeStorage();
    service = new WorkflowResultService(dataDir);
    expect(kept(accepted(step(run), { result: report }).result!)).toEqual(KEPT);
    // Reading the same answer again gives the same report.
    expect(kept(accepted(step(run), { result: report }).result!)).toEqual(KEPT);
    expect(
      kept(accepted(step(run, ["result"], "fix#attempt=2"), { result: report }).result!),
    ).toEqual([]);
    expect(kept(accepted(step(crypto.randomUUID()), { result: report }).result!)).toEqual([]);
  });

  test("an answer refused for another output loses nothing from the report beside it", () => {
    const run = crypto.randomUUID();
    const two = ["first", "second"];
    // `second` is honest and fine by itself, and the repair sends both again.
    const honest = { ...blocked, complete: false };
    refused(step(run, two), { first: blocked, second: honest });
    const repaired = accepted(step(run, two), { first: report, second: report });
    expect(kept(repaired.first!)).toEqual(KEPT);
    expect(kept(repaired.second!)).toEqual(KEPT);
  });

  test.each([
    ["an unknown output", { result: blocked, extra: 1 }],
    ["no envelope", blocked],
  ])("an answer refused for %s before its outputs were read is remembered", (_name, value) => {
    const run = crypto.randomUUID();
    refused(step(run), value);
    expect(kept(accepted(step(run), { result: report }).result!)).toEqual(KEPT);
  });

  test("a report near the artifact's size limit keeps the entry and still fits", () => {
    const type = graphBuiltInType(TYPE)!;
    const run = crypto.randomUUID();
    refused(step(run), { result: blocked });
    const room = type.budgets.maxBytes - JSON.stringify(report).length - 20;
    const full = { ...report, notes: Array.from({ length: 4 }, () => "n".repeat(room / 4)) };
    expect(validateGraphArtifactValue(type, full)).toEqual([]);
    const stored = accepted(step(run), { result: full }).result!;
    expect(kept(stored)).toEqual(KEPT);
    expect(validateGraphArtifactValue(type, stored)).toEqual([]);
  });

  test("the agent's own note does not pass for one of Orkestrator's", () => {
    const notes = [`${KEPT_ENTRY_NOTE_PREFIX}limitation: made up`];
    const stored = accepted(step(crypto.randomUUID()), { result: { ...report, notes } }).result!;
    expect(kept(stored)).toEqual([]);
  });
});
