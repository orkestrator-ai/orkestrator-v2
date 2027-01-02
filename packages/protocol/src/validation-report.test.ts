import { isReviewPackage } from "./review-workflow.js";
import { describe, expect, test } from "bun:test";
import { isReviewValidationPlan, type ReviewValidationPlan } from "./review-validation.js";
import { REVIEW_VALIDATION_PLAN_SCHEMA } from "./review-validation-plan.js";
import {
  validationFailureKey,
  type TriagedValidationFailure,
  type ValidationFailureReason,
  type ValidationFailureTriage,
} from "./validation-failure-triage.js";
import {
  buildValidationReport,
  CHANGED_TESTS_NOTE_NO_PLAN,
  CHANGED_TESTS_NOTE_NONE_PLANNED,
  CHANGED_TESTS_NOTE_UNMATCHED,
  isValidationReport,
  renderValidationReportMarkdown,
  validationReportFailureLabel,
  validationReportOutcomeText,
} from "./validation-report.js";

const headRef = "b".repeat(40);
const mergeBase = "a".repeat(40);

function planCommand(
  id: string,
  command: string,
  scope?: "changed" | "general",
): ReviewValidationPlan["commands"][number] {
  return {
    id,
    command,
    cwd: ".",
    dependsOn: [],
    resources: [],
    weight: 1,
    timeoutMs: 60_000,
    ...(scope ? { scope } : {}),
  };
}

const plan: ReviewValidationPlan = {
  headRef,
  commands: [
    planCommand("changed", "bun test src/pairing.test.ts", "changed"),
    planCommand("suite", "mise run test", "general"),
    planCommand("types", "mise run typecheck", "general"),
  ],
  limitations: [],
};

const validation = [
  { command: "cd . && bun test src/pairing.test.ts", status: "passed" as const, exitCode: 0 },
  { command: "cd . && mise run test", status: "failed" as const, exitCode: 1 },
  { command: "cd . && mise run typecheck", status: "failed" as const, exitCode: 2 },
];

function failure(
  name: string,
  verdict: TriagedValidationFailure["verdict"],
  reasons: ValidationFailureReason[],
  outcome: TriagedValidationFailure["outcome"] = "failed",
): TriagedValidationFailure {
  return {
    key: validationFailureKey("bun", "src/x.test.ts", name),
    runner: "bun",
    file: "src/x.test.ts",
    name,
    outcome,
    verdict,
    reasons,
  };
}

const triage: ValidationFailureTriage = {
  version: 1,
  mergeBase,
  commands: [
    {
      command: "cd . && mise run test",
      failures: [
        failure("broken on main", "unrelated", ["no-changed-dependency", "failed-on-target-ci"]),
        failure("shared with another pipeline", "unrelated", [
          "reaches-changed-file-indirectly",
          "failed-on-same-base",
        ]),
        failure("mine", "related", ["imports-changed-file"]),
        failure("retried", "unrelated", ["passed-on-retry"], "flaky"),
        failure("e2e", "undetermined", ["not-import-traceable"]),
        failure("elsewhere", "unrelated", ["no-changed-dependency"]),
      ],
      omittedFailures: 3,
      unattributed: false,
    },
    { command: "cd . && mise run typecheck", failures: [], omittedFailures: 0, unattributed: true },
  ],
  limitations: [],
};

describe("validation report", () => {
  test("lists the change's own tests on their own, whatever the other suites did", () => {
    const report = buildValidationReport({
      validation,
      validationPlan: plan,
      failureTriage: triage,
    });
    expect(report.changedTests).toEqual([
      {
        id: "changed",
        command: "cd . && bun test src/pairing.test.ts",
        status: "passed",
        exitCode: 0,
      },
    ]);
    expect(report.changedTestsNote).toBeUndefined();
    expect(isValidationReport(report)).toBe(true);
  });

  test("labels each failure that also fails on the merge base as pre-existing", () => {
    const report = buildValidationReport({
      validation,
      validationPlan: plan,
      failureTriage: triage,
    });
    const labels = Object.fromEntries(report.failures.map((entry) => [entry.name, entry.label]));
    expect(labels).toEqual({
      "broken on main": "pre-existing",
      "shared with another pipeline": "pre-existing",
      mine: "caused-by-change",
      retried: "flaky",
      e2e: "undetermined",
      elsewhere: "unrelated",
    });
    // Most actionable first; equal labels keep the triage's order.
    expect(report.failures.map((entry) => entry.name)).toEqual([
      "mine",
      "broken on main",
      "shared with another pipeline",
      "retried",
      "elsewhere",
      "e2e",
    ]);
    expect(report.counts).toEqual({
      "caused-by-change": 1,
      "pre-existing": 2,
      flaky: 1,
      unrelated: 1,
      undetermined: 1,
    });
    expect(report.mergeBase).toBe(mergeBase);
    expect(report.omittedFailures).toBe(3);
    expect(report.unexplainedCommands).toEqual(["cd . && mise run typecheck"]);
  });

  test("merge-base evidence wins over the import graph", () => {
    expect(
      validationReportFailureLabel({
        verdict: "related",
        reasons: ["imports-changed-file", "failed-on-target-ci"],
        outcome: "failed",
      }),
    ).toBe("pre-existing");
  });

  test("a merge-base rerun labels a failure and says what the base showed", () => {
    const rerun: ValidationFailureTriage = {
      ...triage,
      commands: [
        {
          command: "cd . && mise run test",
          failures: [
            failure("fails on the base too", "unrelated", [
              "imports-changed-file",
              "failed-on-merge-base",
            ]),
            failure("new here", "related", ["imports-changed-file", "passed-on-merge-base"]),
          ],
          omittedFailures: 0,
          unattributed: false,
        },
      ],
    };
    const report = buildValidationReport({
      validation,
      validationPlan: plan,
      failureTriage: rerun,
    });
    expect(
      report.failures.map(({ name, label, onMergeBase }) => [name, label, onMergeBase]),
    ).toEqual([
      ["new here", "caused-by-change", "passed"],
      ["fails on the base too", "pre-existing", "failed"],
    ]);
    expect(isValidationReport(report)).toBe(true);
    const markdown = renderValidationReportMarkdown(report);
    expect(markdown).toContain(
      "- src/x.test.ts: new here — caused by this change; passes when rerun on the merge base",
    );
    expect(markdown).toContain(
      "- src/x.test.ts: fails on the base too — pre-existing (also fails on the merge base)",
    );
    const bad = structuredClone(report);
    (bad.failures[0] as { onMergeBase: string }).onMergeBase = "maybe";
    expect(isValidationReport(bad)).toBe(false);
  });

  test("says why there is no changed-tests result", () => {
    expect(buildValidationReport({ validation }).changedTestsNote).toBe(CHANGED_TESTS_NOTE_NO_PLAN);
    const legacy: ReviewValidationPlan = {
      ...plan,
      commands: plan.commands.map(({ scope: _scope, ...command }) => command),
    };
    expect(buildValidationReport({ validation, validationPlan: legacy }).changedTestsNote).toBe(
      CHANGED_TESTS_NOTE_NONE_PLANNED,
    );
    expect(
      buildValidationReport({ validation: validation.slice(1), validationPlan: plan })
        .changedTestsNote,
    ).toBe(CHANGED_TESTS_NOTE_UNMATCHED);
  });

  test("a failed command the triage never read is unexplained", () => {
    const report = buildValidationReport({ validation, validationPlan: plan });
    expect(report.failures).toEqual([]);
    expect(report.unexplainedCommands).toEqual([
      "cd . && mise run test",
      "cd . && mise run typecheck",
    ]);
  });

  test("the guard rejects an unknown label and a missing count", () => {
    const report = buildValidationReport({
      validation,
      validationPlan: plan,
      failureTriage: triage,
    });
    const badLabel = structuredClone(report);
    (badLabel.failures[0] as { label: string }).label = "maybe";
    expect(isValidationReport(badLabel)).toBe(false);
    const badCounts = structuredClone(report) as unknown as { counts: Record<string, number> };
    delete badCounts.counts["pre-existing"];
    expect(isValidationReport(badCounts)).toBe(false);
  });

  test("renders the outcome, then the changed tests, and names each label", () => {
    const markdown = renderValidationReportMarkdown(
      buildValidationReport({ validation, validationPlan: plan, failureTriage: triage }),
    );
    expect(markdown.indexOf("### Outcome")).toBe(0);
    expect(markdown).toContain(`- ${validationReportOutcomeText("failed")}`);
    expect(markdown.indexOf("### Changed tests")).toBeGreaterThan(0);
    expect(markdown).toContain("- `cd . && bun test src/pairing.test.ts`: passed (exit 0)");
    expect(markdown).toContain(
      "- src/x.test.ts: broken on main — pre-existing (also fails on the merge base)",
    );
    expect(markdown).toContain("- src/x.test.ts: mine — caused by this change");
    expect(markdown).toContain(`Pre-existing failures also failed on merge base \`${mergeBase}\`.`);
  });

  test("carries how many tests each changed command ran, and the guard checks it", () => {
    const counted = validation.map((entry) =>
      entry.command === "cd . && bun test src/pairing.test.ts" ? { ...entry, testsRun: 17 } : entry,
    );
    const report = buildValidationReport({ validation: counted, validationPlan: plan });
    expect(report.changedTests[0]!.testsRun).toBe(17);
    expect(isValidationReport(report)).toBe(true);
    expect(renderValidationReportMarkdown(report)).toContain(
      "- `cd . && bun test src/pairing.test.ts`: passed (exit 0), 17 tests ran",
    );
    const negative = { ...report, changedTests: [{ ...report.changedTests[0]!, testsRun: -1 }] };
    expect(isValidationReport(negative)).toBe(false);
  });
});

describe("validation report outcome", () => {
  const suiteOnly = [
    validation[0]!,
    validation[1]!,
    { command: "cd . && mise run typecheck", status: "passed" as const, exitCode: 0 },
  ];
  function suiteTriage(failures: TriagedValidationFailure[]): ValidationFailureTriage {
    return {
      ...triage,
      commands: [
        { command: "cd . && mise run test", failures, omittedFailures: 0, unattributed: false },
      ],
    };
  }
  const onBase = failure("broken on main", "unrelated", ["failed-on-merge-base"]);

  test("every check passing is passed", () => {
    const passing = suiteOnly.map((entry) => ({ ...entry, status: "passed" as const }));
    expect(buildValidationReport({ validation: passing, validationPlan: plan }).outcome).toBe(
      "passed",
    );
  });

  test("failures the merge base already has do not fail the change", () => {
    const report = buildValidationReport({
      validation: suiteOnly,
      validationPlan: plan,
      failureTriage: suiteTriage([
        onBase,
        failure("on CI", "unrelated", ["failed-on-target-ci"]),
        failure("retried", "unrelated", ["passed-on-retry"], "flaky"),
      ]),
    });
    expect(report.outcome).toBe("passed-except-pre-existing");
    expect(isValidationReport(report)).toBe(true);
    expect(renderValidationReportMarkdown(report)).toContain(
      validationReportOutcomeText("passed-except-pre-existing"),
    );
  });

  test("a prerequisite skip leaves changed-scope validation unverified", () => {
    const report = buildValidationReport({
      validation: [
        {
          ...suiteOnly[0]!,
          status: "skipped",
          exitCode: null,
          limitation: "A prerequisite did not pass",
        },
        ...suiteOnly.slice(1),
      ],
      validationPlan: plan,
      failureTriage: suiteTriage([onBase]),
    });
    expect(report.outcome).toBe("failed");
    expect(report.failures[0]?.label).toBe("pre-existing");
    expect(renderValidationReportMarkdown(report)).toContain(
      "a changed-scope check lacks passing evidence",
    );
  });

  test("only a passing changed-scope result can cover a skipped changed check", () => {
    const entries = [
      ...suiteOnly,
      {
        ...suiteOnly[0]!,
        status: "skipped" as const,
        exitCode: null,
        limitation: "Covered by changed (identical command)",
      },
    ];
    const commands = [
      ...plan.commands,
      planCommand("repeat", plan.commands[0]!.command, "changed"),
    ];
    const report = (validationPlan: ReviewValidationPlan, validation: Entries) =>
      buildValidationReport({ validationPlan, validation, failureTriage: suiteTriage([onBase]) });
    expect(report({ ...plan, commands }, entries).outcome).toBe("passed-except-pre-existing");
    const general = [{ ...commands[0]!, scope: "general" as const }, ...commands.slice(1)];
    expect(report({ ...plan, commands: general }, entries).outcome).toBe("failed");
    expect(
      report({ ...plan, commands }, [
        { ...entries[0]!, status: "skipped", exitCode: null },
        ...entries.slice(1),
      ]).outcome,
    ).toBe("failed");
  });

  test("repeated command text cannot reuse attribution from a different execution", () => {
    const attributed = suiteTriage([onBase]).commands[0]!;
    const entries = [...suiteOnly, suiteOnly[1]!];
    const validationPlan = {
      ...plan,
      commands: [
        ...plan.commands,
        { ...plan.commands[1]!, id: "suite-again", dependsOn: ["types"] },
      ],
    };
    for (const commands of [
      [{ ...attributed, unattributed: true, failures: [] }, attributed],
      [attributed],
    ]) {
      const report = buildValidationReport({
        validation: entries,
        validationPlan,
        failureTriage: { ...triage, commands },
      });
      expect(report.unexplainedCommands).toEqual([attributed.command]);
      expect(report.outcome).toBe("failed");
    }
  });

  test("rounds with no executed checks have no outcome", () => {
    const empty = buildValidationReport({
      validation: [],
      validationPlan: { ...plan, commands: [], limitations: ["No runnable checks found"] },
    });
    const skipped = buildValidationReport({
      validation: [
        { ...suiteOnly[0]!, status: "skipped", exitCode: null, limitation: "On demand" },
      ],
      validationPlan: { ...plan, commands: [plan.commands[0]!] },
    });
    for (const report of [empty, skipped]) {
      expect(report.outcome).toBeUndefined();
      expect(isValidationReport(report)).toBe(true);
      expect(renderValidationReportMarkdown(report)).not.toContain("### Outcome");
    }
  });

  test("a confirmed base failure in the changed suite still leaves the change unverified", () => {
    const changedFailure = { ...suiteOnly[0]!, status: "failed" as const, exitCode: 1 };
    const failureTriage = suiteTriage([onBase]);
    const report = buildValidationReport({
      validation: [changedFailure],
      validationPlan: { ...plan, commands: [plan.commands[0]!] },
      failureTriage: {
        ...failureTriage,
        commands: [{ ...failureTriage.commands[0]!, command: changedFailure.command }],
      },
    });
    expect(report.unexplainedCommands).toEqual([]);
    expect(report.outcome).toBe("failed");
    expect(report.failures[0]?.label).toBe("pre-existing");
    expect(renderValidationReportMarkdown(report)).toContain(
      "a changed-scope check lacks passing evidence",
    );
  });

  type Entries = Parameters<typeof buildValidationReport>[0]["validation"];
  const notPassed: Array<[string, ValidationFailureTriage, Entries]> = [
    [
      "a failure that is not pre-existing",
      suiteTriage([onBase, failure("elsewhere", "unrelated", ["no-changed-dependency"])]),
      suiteOnly,
    ],
    [
      "a failure the change caused",
      suiteTriage([onBase, failure("mine", "related", ["imports-changed-file"])]),
      suiteOnly,
    ],
    [
      "only a flaky failure",
      suiteTriage([failure("r", "unrelated", ["passed-on-retry"], "flaky")]),
      suiteOnly,
    ],
    ["a failed check no test explains", suiteTriage([onBase]), validation],
    [
      "the change's own tests failing",
      suiteTriage([onBase]),
      [{ ...validation[0]!, status: "failed" as const, exitCode: 1 }, ...suiteOnly.slice(1)],
    ],
    [
      "omitted failures",
      {
        ...suiteTriage([onBase]),
        commands: [{ ...suiteTriage([onBase]).commands[0]!, omittedFailures: 1 }],
      },
      suiteOnly,
    ],
  ];
  test.each(notPassed)("%s is failed", (_name, failureTriage, entries) => {
    expect(
      buildValidationReport({ validation: entries, validationPlan: plan, failureTriage }).outcome,
    ).toBe("failed");
  });

  test("a failed check without triage is failed, and the guard rejects an unknown outcome", () => {
    const report = buildValidationReport({ validation: suiteOnly, validationPlan: plan });
    expect(report.outcome).toBe("failed");
    expect(isValidationReport({ ...report, outcome: "maybe" })).toBe(false);
    // A report sealed before the outcome existed still reads.
    const { outcome: _outcome, ...older } = report;
    expect(isValidationReport(older)).toBe(true);
  });
});

describe("validation plan scope", () => {
  test("the provider schema requires a scope from the fixed set", () => {
    const items = (
      REVIEW_VALIDATION_PLAN_SCHEMA.properties as {
        commands: { items: { required: string[]; properties: { scope: { enum: string[] } } } };
      }
    ).commands.items;
    expect(items.required).toContain("scope");
    expect(items.properties.scope.enum).toEqual(["changed", "general"]);
  });

  test("a command may say that it ends for its own failure, and nothing else there", () => {
    const withFlag = (endsForFailure: unknown) => ({
      ...plan,
      commands: [{ ...planCommand("suite", "mise run test"), endsForFailure }],
    });
    expect(isReviewValidationPlan(withFlag(true))).toBe(true);
    expect(isReviewValidationPlan(withFlag(false))).toBe(false);
  });

  test("plans without a scope still parse; an unknown scope does not", () => {
    expect(isReviewValidationPlan(plan)).toBe(true);
    expect(
      isReviewValidationPlan({ ...plan, commands: [planCommand("suite", "mise run test")] }),
    ).toBe(true);
    expect(
      isReviewValidationPlan({
        ...plan,
        commands: [{ ...planCommand("suite", "mise run test"), scope: "focused" }],
      }),
    ).toBe(false);
  });
});

test("long formatted commands remain valid in reports and packages", () => {
  const validation = [
    {
      command: "x".repeat(8300),
      durationMs: 1,
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutPath: "out",
      stderrPath: "err",
      status: "failed" as const,
      exitCode: 1,
    },
  ];
  const validationPlan = { ...plan, commands: [planCommand("changed", "x", "changed")] };
  const report = buildValidationReport({ validation, validationPlan });
  expect(report.changedTests[0]!.command.length).toBe(8300);
  expect(report.unexplainedCommands).toEqual([validation[0]!.command]);
  expect(isValidationReport(report)).toBe(true);
  expect(
    isReviewPackage({
      id: "pkg",
      format: 2,
      diffCommand: "git diff",
      round: 1,
      preparedAt: "2026-11-17T00:00:00.000Z",
      targetBranch: "main",
      baseRef: mergeBase,
      headRef,
      commit: null,
      completeDiff: "",
      changedFiles: [],
      validation,
      skippedFiles: [],
      uncommittedFiles: [],
      limitations: [],
      validationReport: report,
    }),
  ).toBe(true);
});
