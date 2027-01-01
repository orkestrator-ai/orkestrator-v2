import { describe, expect, test } from "bun:test";
import {
  boundPipelineAddressFindingsResult,
  PIPELINE_ADDRESS_FINDINGS_RESULT_LIMITS,
} from "./build-pipeline-address-findings-report";
import {
  collectRefusedEntries,
  droppedEntries,
  FIX_REPORT_ENTRY_LIMITS,
  FixReportBlockedError,
  isRefusedReportEntries,
  KEPT_ENTRY_NOTE_PREFIX,
  keepDroppedEntries,
  splitKeptEntryNotes,
} from "./fix-report-entries";
import {
  parseAddressFindingsResult,
  parseMultiReviewAddressFindingsResult,
  type ReviewAddressFindingsResult,
} from "./review-results";

function report(overrides: Partial<ReviewAddressFindingsResult> = {}): ReviewAddressFindingsResult {
  return {
    complete: true,
    summary: "Fixed.",
    filesChanged: [],
    commandsRun: [],
    notes: [],
    limitations: [],
    ...overrides,
  };
}

const failed = (command: string, summary = "3 tests failed.") => ({
  command,
  result: "failed" as const,
  summary,
});
const passed = (command: string) => ({ command, result: "passed" as const, summary: "Passed." });

function refusal(value: unknown, parse = parseAddressFindingsResult): FixReportBlockedError {
  try {
    parse(value);
  } catch (error) {
    if (error instanceof FixReportBlockedError) return error;
    throw error;
  }
  throw new Error("The report was accepted");
}

describe("refusing a complete report with blockers", () => {
  test("names the failed command and the honest ways on", () => {
    const error = refusal(
      report({ commandsRun: [passed("bun lint"), failed("bun test src/a.test.ts")] }),
    );
    const command = error.issues.find((issue) => issue.path === "$.commandsRun[1]")!;
    expect(command.message).toContain("`bun test src/a.test.ts`");
    expect(command.message).toContain("Run it again and report the new result");
    expect(command.message).toContain("set `complete` to false");
    expect(error.issues[0]).toMatchObject({ path: "$.complete" });
    expect(error.issues[0]!.message).toContain("Do not remove an entry");
    expect(error.issues[0]!.message).toContain("`notes`");
    // The one-line form, for a turn without a result tool.
    expect(error.message).toContain("`bun test src/a.test.ts`");
    expect(error.message).toContain("Do not remove an entry");
  });

  test("names the limitation, by its place in the submitted list, and says when it is a note", () => {
    const error = refusal(report({ limitations: ["  ", "Not tested on Windows."] }));
    const limitation = error.issues.find((issue) => issue.path === "$.limitations[1]")!;
    expect(limitation.message).toContain("Not tested on Windows.");
    expect(limitation.message).toContain("takes nothing away from the finished work");
    expect(limitation.message).toContain("move it to `notes`");
  });

  test("a check that failed and then passed does not block; one that passed and then failed does", () => {
    const commandsRun = [failed("bun test"), passed(" bun test ")];
    expect(parseAddressFindingsResult(report({ commandsRun })).complete).toBe(true);
    expect(
      refusal(report({ commandsRun: [...commandsRun].reverse() })).issues.map(({ path }) => path),
    ).toEqual(["$.complete", "$.commandsRun[1]"]);
  });

  test("Multi Review is told about excuses, and an excused failure is not named", () => {
    const excused = {
      ...failed("bun test flaky"),
      excusedFailures: [{ failure: "a", reason: "flaky" as const, evidence: "Passes alone." }],
    };
    const error = refusal(
      report({ commandsRun: [excused, failed("bun lint")] }),
      parseMultiReviewAddressFindingsResult,
    );
    expect(error.message).not.toContain("bun test flaky");
    expect(error.issues[1]!.message).toContain("excusedFailures");
    expect(refusal(report({ commandsRun: [failed("bun lint")] })).issues[1]!.message).not.toContain(
      "excusedFailures",
    );
  });

  test("stays bounded, and holds neither secrets nor what a command printed", () => {
    const secret = `ghp_${"a".repeat(36)}`;
    const error = refusal(
      report({
        commandsRun: [
          failed(`API_TOKEN=${secret} bun test ${"x".repeat(50_000)}`, "OUTPUT ".repeat(5_000)),
          ...Array.from({ length: 40 }, (_, index) =>
            failed(`bun test ${index} ${"y".repeat(900)}`),
          ),
        ],
        limitations: ["z".repeat(50_000)],
      }),
    );
    expect(error.message.length).toBeLessThanOrEqual(FIX_REPORT_ENTRY_LIMITS.messageLength);
    // The guidance, the named entries and the count of the rest.
    expect(error.issues).toHaveLength(FIX_REPORT_ENTRY_LIMITS.named + 2);
    for (const { message } of error.issues) {
      expect(message.length).toBeLessThanOrEqual(FIX_REPORT_ENTRY_LIMITS.issueLength);
      // Nothing is cut off the end, where the ways on stand.
      expect(message.endsWith("…")).toBe(false);
    }
    expect(error.issues.at(-1)!.message).toContain("34 more");
    const everything = JSON.stringify([error.message, error.issues]);
    expect(everything).not.toContain(secret);
    expect(everything).not.toContain("OUTPUT");
  });
});

describe("entries dropped after a refusal", () => {
  const refused = report({
    commandsRun: [failed("bun test src/a.test.ts")],
    limitations: ["Not tested on Windows."],
  });
  const remembered = collectRefusedEntries([], refused);

  test("are kept as notes ahead of the report's own, with what failed", () => {
    const kept = keepDroppedEntries(report({ notes: ["Renamed a helper."] }), remembered);
    expect(splitKeptEntryNotes(kept.notes)).toEqual({
      kept: [
        "failed check `bun test src/a.test.ts` (3 tests failed.)",
        "limitation: Not tested on Windows.",
      ],
      own: ["Renamed a helper."],
    });
    // Still an acceptable, complete report.
    expect(parseAddressFindingsResult(kept)).toEqual(kept);
  });

  test.each([
    [
      "listed again in an incomplete report",
      report({ ...refused, complete: false, limitations: ["not tested on  windows"] }),
    ],
    [
      "run again and moved to the notes",
      report({
        commandsRun: [passed("bun test  src/a.test.ts")],
        notes: ["Not tested on Windows, which this change does not touch."],
      }),
    ],
    [
      "explained in the notes",
      report({
        notes: [
          "`bun test src/a.test.ts` was replaced by the package's own test task.",
          'Resolved "Not tested on Windows": a Windows run passed.',
        ],
      }),
    ],
  ])("are not kept when %s", (_name, accepted) => {
    expect(droppedEntries(accepted, remembered)).toEqual([]);
    expect(keepDroppedEntries(accepted, remembered)).toBe(accepted);
  });

  test("a claim in the summary, or a longer command, explains nothing", () => {
    const accepted = report({
      summary: "`bun test src/a.test.ts` passes. Not tested on Windows.",
      commandsRun: [passed("bun test src/a.test.ts src/b.test.ts")],
    });
    expect(droppedEntries(accepted, remembered)).toHaveLength(2);
  });

  test("quoting the shortened text a refusal showed is an explanation", () => {
    const command = `bun test ${"src/long/path.test.ts ".repeat(40)}`;
    const long = report({ commandsRun: [failed(command)] });
    const shown = /`(bun test [^`]*)`/.exec(refusal(long).issues[1]!.message)![1]!;
    expect(shown.length).toBe(FIX_REPORT_ENTRY_LIMITS.previewLength);
    expect(
      droppedEntries(
        report({ notes: [`\`${shown}\` became one task.`] }),
        collectRefusedEntries([], long),
      ),
    ).toEqual([]);
  });

  test("a later refused report settles a command it ran again, and forgets nothing else", () => {
    const next = collectRefusedEntries(
      remembered,
      report({ commandsRun: [passed("bun test src/a.test.ts")], limitations: ["No SDK."] }),
    );
    expect(next.map(({ text }) => text)).toEqual(["Not tested on Windows.", "No SDK."]);
  });

  test("a malformed refused report is read as far as it goes", () => {
    for (const value of [
      null,
      "text",
      [],
      { commandsRun: [null, { command: 1 }], limitations: [2] },
    ])
      expect(collectRefusedEntries([], value)).toEqual([]);
  });

  test("many long entries survive the pipeline's bounded copy, each at least in part", () => {
    const many = collectRefusedEntries(
      [],
      report({
        commandsRun: Array.from({ length: 40 }, (_, index) =>
          failed(`check-${index} ${"x".repeat(5_000)}`, "y".repeat(5_000)),
        ),
      }),
    );
    expect(isRefusedReportEntries(many)).toBe(true);
    expect(many).toHaveLength(FIX_REPORT_ENTRY_LIMITS.remembered);
    const kept = keepDroppedEntries(report({ notes: ["a", "b", "c", "d", "e"] }), many);
    const bounded = boundPipelineAddressFindingsResult(kept);
    const notes = bounded.notes.filter((note) => note.startsWith(KEPT_ENTRY_NOTE_PREFIX));
    expect(notes).toEqual(kept.notes.slice(0, FIX_REPORT_ENTRY_LIMITS.keptNotes));
    for (const note of notes)
      expect(note.length).toBeLessThanOrEqual(PIPELINE_ADDRESS_FINDINGS_RESULT_LIMITS.entryLength);
    for (let index = 0; index < many.length; index += 1)
      expect(notes.join("\n")).toContain(`check-${index} `);
  });

  test("a kept entry carries no secret", () => {
    const secret = `ghp_${"b".repeat(36)}`;
    const entries = collectRefusedEntries(
      [],
      report({ commandsRun: [failed(`TOKEN=${secret} make`, `Bearer ${secret}`)] }),
    );
    expect(JSON.stringify(keepDroppedEntries(report(), entries))).not.toContain(secret);
  });
});
