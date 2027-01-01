import { describe, expect, test } from "bun:test";
import { splitKeptEntryNotes } from "@orkestrator/protocol/fix-report-entries";
import type { StructuredOutputResult } from "@orkestrator/protocol/structured-output";
import { GraphAgentResults, type GraphAgentResultsInput } from "./agent-results.js";

/** The slots of one Address Findings step, built again as every pass builds them. */
function step(runId: string): GraphAgentResults {
  return new GraphAgentResults({
    run: { id: runId, environmentId: "env-1", projectId: "project-1", plan: { types: [] } },
    node: {
      id: "fix",
      kind: "agent",
      prompt: {},
      outputs: [{ name: "result", type: "address-findings-result@2", required: true }],
    },
    activation: { key: "fix", nodeId: "fix" },
    service: undefined,
    sources: {},
  } as unknown as GraphAgentResultsInput);
}

const report = {
  complete: true,
  summary: "Fixed the regression.",
  filesChanged: [],
  commandsRun: [],
  notes: [],
  limitations: [] as string[],
};

function answer(value: object): StructuredOutputResult<unknown> {
  return { ok: true, provider: "claude", requestId: "request", value: { result: value } };
}

describe("structured-output Fix reports", () => {
  test("a repair that drops a refused entry keeps it, for that run only", () => {
    const run = crypto.randomUUID();
    const refused = step(run).parse(
      "structured-output-v1",
      answer({ ...report, limitations: ["Not tested on Windows."] }),
    );
    if (refused.success) throw new Error("The report was accepted");
    expect(refused.error.issues.map(({ message }) => message).join("\n")).toContain(
      "Not tested on Windows.",
    );

    const kept = (runId: string) => {
      const parsed = step(runId).parse("structured-output-v1", answer(report));
      if (!parsed.success) throw new Error("The report was refused");
      return splitKeptEntryNotes((parsed.data as { result: typeof report }).result.notes).kept;
    };
    expect(kept(run)).toEqual(["limitation: Not tested on Windows."]);
    // Reading the same answer again gives the same report.
    expect(kept(run)).toEqual(["limitation: Not tested on Windows."]);
    expect(kept(crypto.randomUUID())).toEqual([]);
  });
});
