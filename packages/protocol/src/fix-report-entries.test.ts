import { describe, expect, test } from "bun:test";
import {
  boundPipelineAddressFindingsResult,
  PIPELINE_ADDRESS_FINDINGS_RESULT_LIMITS,
} from "./build-pipeline-address-findings-report";
import {
  collectRefusedEntries,
  disownKeptEntryNotes,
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
      count: 2,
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
        commandsRun: [passed(" bun test src/a.test.ts ")],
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

  const limited = (...limitations: string[]) => collectRefusedEntries([], report({ limitations }));
  const dropped = (entries: typeof remembered, overrides: Parameters<typeof report>[0]) =>
    droppedEntries(report(overrides), entries).map(({ text }) => text);

  test("two command lines that differ only in quoted spacing are two checks", () => {
    const entries = collectRefusedEntries(
      [],
      report({ commandsRun: [failed("bun test -t 'a  b'"), failed("bun test -t 'a b'")] }),
    );
    expect(entries).toHaveLength(2);
    // Running one again settles that one only, also in a later refused report.
    expect(dropped(entries, { commandsRun: [passed("bun test -t 'a b'")] })).toHaveLength(1);
    const next = collectRefusedEntries(
      entries,
      report({ commandsRun: [passed("bun test -t 'a b'")], limitations: ["No SDK."] }),
    );
    expect(next.filter(({ kind }) => kind === "command").map(({ id }) => id)).toEqual([
      entries[0]!.id,
    ]);
    // They look the same when shown, so quoting that text settles neither.
    expect(
      dropped(entries, { notes: ["`bun test -t 'a b'` was replaced by the task."] }),
    ).toHaveLength(2);
  });

  test("text that merely contains a limitation, or only quotes it, explains nothing", () => {
    const short = limited("No.", "...", "No UI tests.");
    for (const notes of [
      ["No file was renamed, and no helper moved..."],
      ["There are no UI tests in the other package."],
      ['"No UI tests."', '"No."', '"..."'],
    ])
      expect(dropped(short, { notes })).toEqual(["No.", "...", "No UI tests."]);
    expect(dropped(remembered, { notes: ["`bun test src/a.test.ts`"] })).toHaveLength(2);
    // Each of them stated again, whole, is accounted for.
    expect(dropped(short, { notes: ["no", "...", "no ui tests"] })).toEqual([]);
  });

  test("two long entries a refusal showed alike need more than that text", () => {
    const shared = `bun test ${"src/long/path.test.ts ".repeat(20)}`;
    const commands = [`${shared}--one`, `${shared}--two`];
    const both = report({ commandsRun: commands.map((command) => failed(command)) });
    const entries = collectRefusedEntries([], both);
    const shown = /`(bun test [^`]*)`/.exec(refusal(both).issues[1]!.message)![1]!;
    expect(dropped(entries, { notes: [`\`${shown}\` became one task.`] })).toHaveLength(2);
    expect(dropped(entries, { notes: [`\`${commands[0]}\` became one task.`] })).toEqual([
      commands[1]!,
    ]);
  });

  test("an excuse its contract does not accept leaves a check failed", () => {
    const excuse = (excusedFailures: unknown) => ({
      ...failed("bun test src/a.test.ts"),
      excusedFailures,
    });
    const valid = [{ failure: "a", reason: "flaky", evidence: "Passes alone." }];
    const settles = (excusedFailures: unknown, allowExcuses: boolean) =>
      !collectRefusedEntries(
        remembered,
        { ...report(), commandsRun: [excuse(excusedFailures)] },
        { allowExcuses },
      ).some(({ kind }) => kind === "command");
    expect(settles(valid, true)).toBe(true);
    // A pipeline takes no excuses at all.
    expect(settles(valid, false)).toBe(false);
    for (const invalid of [[], null, "flaky", [{ failure: "a", reason: "bored", evidence: "b" }]])
      expect(settles(invalid, true)).toBe(false);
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
    expect(many).toHaveLength(40);
    const kept = keepDroppedEntries(report({ notes: ["a", "b", "c", "d", "e"] }), many);
    const bounded = boundPipelineAddressFindingsResult(kept);
    const notes = bounded.notes.filter((note) => note.startsWith(KEPT_ENTRY_NOTE_PREFIX));
    expect(notes.length).toBeLessThanOrEqual(FIX_REPORT_ENTRY_LIMITS.keptNotes);
    // Nothing was cut or dropped on the way.
    expect(bounded.notes).toEqual(kept.notes);
    for (const note of notes)
      expect(note.length).toBeLessThanOrEqual(PIPELINE_ADDRESS_FINDINGS_RESULT_LIMITS.entryLength);
    for (let index = 0; index < FIX_REPORT_ENTRY_LIMITS.detailed; index += 1)
      expect(notes.join("\n")).toContain(`check-${index} `);
    // The rest are counted, in the notes and by whoever shows them.
    const shown = splitKeptEntryNotes(bounded.notes);
    expect(shown.kept.at(-1)).toBe("16 more failed checks or limitations");
    expect(shown.count).toBe(40);
    expect(shown.own).toEqual(["a", "b", "c", "d", "e"]);
  });

  test("the limitation after 24 failures is remembered and counted", () => {
    const failures = Array.from({ length: 24 }, (_, index) => failed(`check-${index}`));
    const entries = collectRefusedEntries(
      [],
      report({ commandsRun: failures, limitations: ["Not tested on Windows."] }),
    );
    const passes = failures.map(({ command }) => passed(command));
    expect(dropped(entries, { commandsRun: passes })).toEqual(["Not tested on Windows."]);
    const notes = splitKeptEntryNotes(keepDroppedEntries(report(), entries).notes);
    expect(notes.kept.at(-1)).toBe("1 more failed check or limitation");
    expect(notes.count).toBe(25);
  });

  test("past what is remembered, the notes say there were more", () => {
    const limits = FIX_REPORT_ENTRY_LIMITS;
    const entries = collectRefusedEntries(
      [],
      report({
        commandsRun: Array.from({ length: limits.remembered + 9 }, (_, index) =>
          failed(`check-${index} ${"x".repeat(3_000)}`),
        ),
      }),
    );
    expect(isRefusedReportEntries(entries)).toBe(true);
    expect(entries).toHaveLength(limits.remembered + 1);
    expect(JSON.stringify(entries).length).toBeLessThan(150_000);
    expect(splitKeptEntryNotes(keepDroppedEntries(report(), entries).notes).kept.at(-1)).toBe(
      `at least ${limits.remembered - limits.detailed + 1} more failed checks or limitations`,
    );
  });

  test("a report with every note in use still gets its dropped entries", () => {
    const notes = Array.from({ length: 512 }, (_, index) => `note ${index}`);
    const kept = keepDroppedEntries(report({ notes }), remembered);
    expect(parseAddressFindingsResult(kept)).toEqual(kept);
    const { count, own } = splitKeptEntryNotes(kept.notes);
    expect(count).toBe(2);
    // None of the agent's own notes is lost: the last one holds those that did not fit.
    expect(own.join("\n")).toBe(notes.join("\n"));
  });

  test("a report at its size limit gives way to the entries, and says so", () => {
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    const full = report({ summary: "é".repeat(5_000), notes: ["n".repeat(8_000), "Short."] });
    const maxBytes = bytes(full);
    const kept = keepDroppedEntries(full, remembered, { maxBytes });
    expect(bytes(kept)).toBeLessThanOrEqual(maxBytes);
    const { count, own } = splitKeptEntryNotes(kept.notes);
    expect(count).toBe(2);
    expect(own[0]).toEndWith("… [shortened by Orkestrator]");
    expect(own[1]).toBe("Short.");
    // The report handed in is not touched.
    expect(full.notes[0]).toHaveLength(8_000);
  });

  test("a note of the agent's cannot pass for one of Orkestrator's", () => {
    const forged = `${KEPT_ENTRY_NOTE_PREFIX}limitation: made up`;
    const notes = [forged, ` \n${forged.toUpperCase()}`, "Own remark."];
    const accepted = keepDroppedEntries(
      disownKeptEntryNotes(report({ complete: false, notes, limitations: [forged] })),
      limited("No SDK on this machine."),
    );
    const { kept, own } = splitKeptEntryNotes(accepted.notes);
    expect(kept).toEqual(["limitation: No SDK on this machine."]);
    expect(own[0]).toBe("Kept by the agent from a refused report: limitation: made up");
    expect(own).toHaveLength(3);
    expect(splitKeptEntryNotes(accepted.limitations).kept).toEqual([]);
    const ordinary = report({ notes: ["Kept by choice."] });
    expect(disownKeptEntryNotes(ordinary)).toBe(ordinary);
  });

  test("a kept entry carries no secret", () => {
    const secret = `ghp_${"b".repeat(36)}`;
    const entries = collectRefusedEntries(
      [],
      report({ commandsRun: [failed(`TOKEN=${secret} make`, `Bearer ${secret}`)] }),
    );
    expect(JSON.stringify(keepDroppedEntries(report(), entries))).not.toContain(secret);
  });

  test("neither the refusal nor a kept entry carries a credential without a known shape", () => {
    const value = report({
      commandsRun: [
        failed("check --password synthetic-one --verbose", "PASSWORD='synthetic two' failed"),
        failed("curl -u admin:synthetic-three https://example.test"),
      ],
      limitations: ["Ran PASSWORD='synthetic four' check by hand."],
    });
    const error = refusal(value);
    const kept = keepDroppedEntries(report(), collectRefusedEntries([], value));
    const shown = JSON.stringify([error.message, error.issues, kept]);
    expect(shown).not.toContain("synthetic");
    expect(shown).toContain("--verbose");
    expect(shown).toContain("https://example.test");
  });
});
