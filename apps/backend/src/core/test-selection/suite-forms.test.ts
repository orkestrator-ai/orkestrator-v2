import { describe, expect, test } from "bun:test";
import {
  blockingChangeTestFailures,
  isChangeTestState,
  needsChangeTestPass,
  newChangeTestState,
  splitSuiteDetail,
  suitePassedWhole,
  type ChangeTestItem,
  type ChangeTestState,
  type SubmittedTestList,
} from "@orkestrator/protocol/change-tests";
import { checkTestList } from "./checker.js";
import { changeTestConfigFor, parseChangeTestConfig, timeLimitFor } from "./config.js";
import { planTestRun } from "./planner.js";
import type { ChangeTestScan } from "./scanner.js";
import { suiteFailureReason } from "./settle.js";
import { summarizeTestResults } from "./summary.js";
import { A, B, entry, handed, list, runAll, scanOf } from "./test-selection-test-support.js";
import { isCheckCommand, ticketNamedChecks } from "./ticket-checks.js";
import { unwrapped } from "./wrappers.js";

const WRAPPERS = ["keep-log --name {word} -- {command}", "keep-log -- {command}"];
const logged = (command: string, name = "suite") => `keep-log --name ${name} -- ${command}`;
const rulesOf = (rules: Record<string, unknown> = {}) =>
  JSON.stringify({ wrappers: WRAPPERS, ...rules });
const ruledScan = (
  rules: Record<string, unknown> = {},
  overrides: Partial<ChangeTestScan> = {},
  onDemand: Record<string, string[]> = {},
) =>
  scanOf({
    config: {
      rules: rulesOf(rules),
      scheduler: JSON.stringify({
        commandProfiles: Object.fromEntries(
          Object.entries(onDemand).map(([command, when]) => [command, { onDemand: { when } }]),
        ),
      }),
    },
    ...overrides,
  });

/** The same change at commit B, after a commit that changed these files. */
const laterScan = (
  changedFiles: string[],
  rules: Record<string, unknown> = {},
  overrides: Partial<ChangeTestScan> = {},
) =>
  ruledScan(rules, {
    head: B,
    since: [{ headRef: A, ancestor: true, changedFiles, globalChanges: [], affected: [] }],
    ...overrides,
  });

const naming = (commands: string[], checks: string[] = []): SubmittedTestList =>
  list([], {
    tests: commands.map((target) => ({ kind: "command", target, reason: `Covers ${target}.` })),
    checks,
    fullSuiteCommand: null,
  });
const ticketOf = (lines: string[], external = false) =>
  ticketNamedChecks(
    { description: `Text\n\n## Checks\n\n${lines.map((line) => `- \`${line}\``).join("\n")}` },
    { external },
  );
const strictly = (
  submitted: SubmittedTestList,
  state: ChangeTestState = newChangeTestState("required"),
  by: "build" | "fix" = "build",
) => handed(submitted, by, state);
const planned = (state: ChangeTestState, scan: ChangeTestScan) =>
  planTestRun({
    state,
    scan,
    config: changeTestConfigFor(scan),
    listDirectory: "lists",
  })?.plan.commands.map(({ command }) => command) ?? [];

describe("the command a declared wrapper runs", () => {
  test.each([
    [logged("npm run e2e"), "npm run e2e"],
    ["keep-log -- npm run e2e", "npm run e2e"],
    ["keep-log  --name 'my log'  --  npm run e2e ", "npm run e2e"],
    ['keep-log --name "my -- log" -- npm run e2e', "npm run e2e"],
    [logged(logged("npm run e2e")), "npm run e2e"],
    [logged('npm test -- "a  b"'), 'npm test -- "a  b"'],
    // What it runs is another command than the suite alone, and stays so.
    [logged("under-load -- npm run e2e"), "under-load -- npm run e2e"],
    [logged("npm run e2e --repeat 5"), "npm run e2e --repeat 5"],
  ])("%s", (command, inner) => {
    expect(unwrapped(command, WRAPPERS)).toBe(inner);
  });

  test.each([
    "npm run e2e",
    "under-load -- npm run e2e",
    "CI=1 keep-log -- npm run e2e",
    "keep-log -- CI=1 npm run e2e",
    "keep-log --retries 3 -- npm run e2e",
    "keep-log --name x --retries 3 -- npm run e2e",
    "keep-log --name --retries -- npm run e2e",
    "keep-log --name A=1 -- npm run e2e",
    // The shell takes the quotes off, so they change nothing about what is given.
    'keep-log --name "--retries" -- npm run e2e',
    "keep-log --name '--retries' -- npm run e2e",
    'keep-log --name " -x" -- npm run e2e',
    'keep-log --name "A=1" -- npm run e2e',
    "keep-log --name 'A=1 b' -- npm run e2e",
    'keep-log --name "" -- npm run e2e',
    "keep-log --name '  ' -- npm run e2e",
    'keep-log --name "$(id)" -- npm run e2e',
    "keep-log --name `id` -- npm run e2e",
    "keep-log --name x; -- npm run e2e",
    "keep-log -- --silent npm run e2e",
    "keep-log -- npm run e2e && npm run more",
    "keep-log -- npm run e2e | tail",
    "keep-log -- npm run e2e\nnpm run more",
    "keep-log\n-- npm run e2e",
    "other-keep-log -- npm run e2e",
    "keep-log --",
  ])("is no other one in %j", (command) => {
    expect(unwrapped(command, WRAPPERS)).toBe(command.trim());
  });

  test("is unknown when the project declares no wrapper", () => {
    expect(unwrapped(logged("npm run e2e"), [])).toBe(logged("npm run e2e"));
    expect(isCheckCommand(logged("npm run lint"))).toBe(false);
    expect(isCheckCommand(logged("npm run lint"), WRAPPERS)).toBe(true);
    expect(isCheckCommand(logged("npm test"), WRAPPERS)).toBe(false);
  });

  test.each([
    "keep-log",
    "{command}",
    "keep-log {command} --after",
    "keep-log $(id) -- {command}",
    "keep-log {command} {command}",
    "{word} -- {command}",
    "keep-log --name {word}{word} -- {command}",
    "keep-log --name {word}-{word} -- {command}",
  ])("a rule that is no wrapper is refused with the file: %s", (wrapper) => {
    const config = parseChangeTestConfig({
      rules: JSON.stringify({ wrappers: [wrapper] }),
      scheduler: null,
    });
    expect(config.problem).toContain("wrappers[0]");
    expect(config.wrappers).toEqual([]);
  });
});

describe("a suite listed alone and inside a logging wrapper", () => {
  test.each([
    ["first alone", ["npm run e2e", logged("npm run e2e")]],
    ["first wrapped", [logged("npm run e2e"), "npm run e2e"]],
  ])("runs once, as it was listed first, and counts for both: %s", (_name, commands) => {
    const scan = ruledScan();
    const { state } = checkTestList({ state: strictly(naming(commands)), scan });
    expect(planned(state, scan)).toEqual([commands[0]!]);
    expect(entry(state, commands[0]!).otherForms).toEqual([commands[1]!]);
    expect(isChangeTestState(state)).toBe(true);
    expect(state.notes.join("\n")).toContain(
      `\`${commands[0]}\` was also listed as \`${commands[1]}\``,
    );
    runAll(state, scan);
    const summary = summarizeTestResults(state);
    expect(summary.outcome).toBe("passed");
    expect(summary.alsoCounted).toEqual([`${commands[1]}: same suite as ${commands[0]}`]);
  });

  test("each format, lint or type check runs once as well", () => {
    const scan = ruledScan({ checks: ["npm run lint", "npm run guards"] });
    const { state } = checkTestList({
      state: strictly(
        naming(
          ["npm run e2e", logged("npm run guards")],
          [logged("npm run lint"), "npm run lint", logged("npm run typecheck")],
        ),
      ),
      scan,
      ticket: ticketOf([logged("npm run lint", "other"), "npm run typecheck"]),
    });
    expect(planned(state, scan).toSorted()).toEqual([
      "npm run e2e",
      "npm run guards",
      "npm run lint",
      "npm run typecheck",
    ]);
    expect(entry(state, "npm run guards")).toMatchObject({ kind: "check", addedBy: "build" });
    expect(entry(state, "npm run lint").ticket).toBe(true);
  });

  test.each([
    "under-load -- npm run e2e",
    "npm run e2e --repeat 5",
    "npm run e2e -- login",
    "CI=1 npm run e2e",
    "keep-log --retries 3 -- npm run e2e",
  ])("another command keeps its own run: %s", (other) => {
    const scan = ruledScan();
    const { state } = checkTestList({
      state: strictly(naming(["npm run e2e", other, logged(other)])),
      scan,
    });
    expect(planned(state, scan)).toContain("npm run e2e");
    expect(planned(state, scan)).toContain(other);
    expect(entry(state, "npm run e2e").otherForms).toBeUndefined();
  });

  test("without a declared wrapper both run", () => {
    const scan = scanOf();
    const commands = ["npm run e2e", logged("npm run e2e")];
    const { state } = checkTestList({ state: strictly(naming(commands)), scan });
    expect(planned(state, scan)).toEqual(commands);
    expect(state.items.every((item) => item.otherForms === undefined)).toBe(true);
  });

  test("the ticket's form and a rule's form are one entry the ticket asks for", () => {
    const suites = [{ when: ["src/**"], command: "npm run e2e", reason: "It covers the app" }];
    const scan = ruledScan({ suites });
    const { state } = checkTestList({
      state: strictly(list(["src/app.test.ts"], { checks: [] })),
      scan,
      ticket: ticketOf([logged("npm run e2e")]),
    });
    const commands = state.items.filter((item) => item.kind === "command");
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      target: "npm run e2e",
      ticket: true,
      reason: "The ticket asks for it.",
      otherForms: [logged("npm run e2e")],
    });
    // A rule's entry would stay for this commit; a requested one runs again.
    runAll(state, scan);
    const next = checkTestList({
      state,
      scan: ruledScan(
        { suites },
        {
          head: B,
          changedFiles: [{ path: "src/app.ts", deleted: false }],
          since: [
            {
              headRef: A,
              ancestor: true,
              changedFiles: ["docs/a.md"],
              globalChanges: [],
              affected: [],
            },
          ],
        },
      ),
      ticket: ticketOf([logged("npm run e2e")]),
    });
    expect(entry(next.state, "npm run e2e").status).toBe("pending");
  });

  test("an asked suite runs in the form of its on-demand rule", () => {
    const scan = ruledScan({}, {}, { "npm run e2e": ["docker/**"] });
    const ticket = ticketOf([logged("npm run e2e")]);
    const { state } = checkTestList({
      state: strictly(list(["src/app.test.ts"], { checks: [] })),
      scan,
      ticket,
    });
    const plan = planTestRun({
      state,
      scan,
      config: changeTestConfigFor(scan),
      listDirectory: "lists",
    })!.plan;
    // `always`: the worker must not leave it out for the files it watches.
    expect(plan.commands.find(({ command }) => command === "npm run e2e")?.always).toBe(true);
    // The older rules have no such mark, so the named form stays.
    const older = checkTestList({ state: handed(naming([logged("npm run e2e")])), scan });
    expect(planned(older.state, scan)).toContain(logged("npm run e2e"));
  });

  test("a wrapped suite with files of its own to watch still runs for them", () => {
    const onDemand = { "npm run e2e": ["docker/**"], [logged("npm run e2e")]: ["src/**"] };
    const scan = ruledScan({}, {}, onDemand);
    const { state } = checkTestList({
      state: strictly(list(["src/app.test.ts"], { checks: [] })),
      scan,
    });
    expect(planned(state, scan)).toContain(logged("npm run e2e"));
    expect(
      changeTestConfigFor(
        ruledScan({}, {}, { "npm run e2e": ["src/**"], [logged("npm run e2e")]: ["src/**"] }),
      ).onDemand,
    ).toEqual([{ command: "npm run e2e", when: ["src/**"] }]);
  });

  test.each([
    ["left out", {}],
    ["replaced", { instead: "npm run smoke" }],
  ])("a form the scheduler has %s for this change is not the one to run", (_name, extra) => {
    const command = "npm run e2e";
    const scan = scanOf({
      config: {
        rules: rulesOf({
          suites: [
            { when: ["docs/**"], command },
            { when: ["src/**"], command: logged(command) },
          ],
        }),
        scheduler: JSON.stringify({
          commandProfiles: { [command]: { onDemand: { when: ["docs/**"], ...extra } } },
        }),
      },
    });
    const { state } = checkTestList({
      state: strictly(list(["src/app.test.ts"], { checks: [] })),
      scan,
    });
    expect(planned(state, scan)).toContain(logged(command));
    expect(planned(state, scan)).not.toContain(command);
  });

  test("one listed as a check first is a test once a later list names it as one", () => {
    const scan = ruledScan();
    const first = checkTestList({ state: strictly(naming([], ["npm test"])), scan });
    expect(first.problem).toBeDefined();
    expect(entry(first.state, "npm test").kind).toBe("check");
    const corrected = checkTestList({
      state: strictly(naming(["npm test"]), { ...first.state, listProblem: first.problem! }),
      scan,
    });
    expect(corrected.problem).toBeUndefined();
    expect(corrected.state.listGap).toBeUndefined();
    expect(corrected.state.items.map(({ kind, target }) => [kind, target])).toEqual([
      ["command", "npm test"],
    ]);
  });

  test("the full suite is recognised in its wrapper, and not under load", () => {
    const scan = ruledScan({
      fullSuite: { command: "npm run all", covers: ["**/*.test.ts"], except: [] },
    });
    const check = (command: string) =>
      checkTestList({
        state: strictly({
          ...list(["src/app.test.ts"]),
          tests: [
            ...list(["src/app.test.ts"]).tests,
            { kind: "command", target: command, reason: "All." },
          ],
        }),
        scan: { ...scan, files: scanOf({}, ["src/app.test.ts"]).files },
      }).state;
    expect(entry(check(logged("npm run all")), "src/app.test.ts").coveredBy).toBeDefined();
    expect(entry(check("under-load -- npm run all"), "src/app.test.ts").coveredBy).toBeUndefined();
  });

  test("a time limit of one form holds for the other", () => {
    const config = parseChangeTestConfig({
      rules: rulesOf({
        timeLimits: [
          { command: "npm run e2e", minutes: 90 },
          { command: logged("npm run e2e", "long"), minutes: 120 },
        ],
      }),
      scheduler: null,
    });
    expect(timeLimitFor(logged("npm run e2e"), config)).toBe(90 * 60_000);
    expect(timeLimitFor(logged("npm run e2e", "long"), config)).toBe(120 * 60_000);
    expect(timeLimitFor("under-load -- npm run e2e", config)).toBeUndefined();
  });
});

describe("commands of an outside issue", () => {
  const refusedOf = (ticketLines: string[], named: string[] = []) => {
    const scan = ruledScan({ checks: ["./ci/verify.sh"] });
    const { state } = checkTestList({
      state: strictly(naming(["npm run e2e", ...named])),
      scan,
      ticket: ticketOf(ticketLines, true),
    });
    return { state, runs: planned(state, scan) };
  };

  test("run in a wrapper when the wrapped command may run", () => {
    const { state, runs } = refusedOf([logged("./ci/verify.sh"), logged("npm test")]);
    expect(runs).toContain("./ci/verify.sh");
    expect(runs).toContain(logged("npm test"));
    expect(state.items.some((item) => item.gap)).toBe(false);
  });

  test("stay refused in every form", () => {
    const { state, runs } = refusedOf(["./evil.sh"], [logged("./evil.sh")]);
    expect(runs.join("\n")).not.toContain("evil");
    expect(entry(state, "./evil.sh").gap).toBeDefined();
    expect(refusedOf([logged("rm -rf src")]).runs.join("\n")).not.toContain("rm -rf");
  });

  test("do not choose where a wrapper writes", () => {
    const hostile = [logged("npm test", "../../x"), logged("npm run lint", "/tmp/x")];
    const { state, runs } = refusedOf(hostile, [hostile[0]!]);
    expect(runs).toContain("npm test");
    expect(runs).toContain("npm run lint");
    expect(runs.join("\n")).not.toContain("keep-log");
    // Named all the same, so nobody reports it as missing.
    expect(entry(state, "npm test").otherForms).toEqual([hostile[0]!]);
    expect(refusedOf([logged("npm test", "logs/unit")]).runs).toContain(
      logged("npm test", "logs/unit"),
    );
  });

  describe("that an older list holds", () => {
    const EVIL = "./evil.sh";
    const older = (...items: Array<Partial<ChangeTestItem> & { target: string }>) => ({
      ...newChangeTestState("required"),
      status: "finished" as const,
      headRef: A,
      items: items.map((one, index): ChangeTestItem => ({
        id: `t${index + 1}`,
        kind: "command",
        addedBy: "orkestrator",
        reason: "The ticket asks for it.",
        status: "unfinished",
        headRef: A,
        ...one,
      })),
    });
    const refusal = (target: string) => ({
      target,
      ticket: true as const,
      detail: "Not run: it comes from an outside issue.",
      gap: "Not run: it comes from an outside issue.",
    });
    const recheck = (state: ChangeTestState) => {
      const scan = laterScan(["src/app.ts"]);
      const checked = checkTestList({
        state,
        scan,
        ticket: ticketOf([EVIL, logged(EVIL)], true),
      }).state;
      expect(isChangeTestState(checked)).toBe(true);
      expect(planned(checked, scan)).toEqual([]);
      expect(checked.items).toHaveLength(1);
      expect(checked.items[0]).toMatchObject({ target: EVIL, status: "unfinished", headRef: B });
      return checked;
    };

    test.each([
      ["direct first", [EVIL, logged(EVIL)]],
      ["wrapped first", [logged(EVIL), EVIL]],
    ])("stay refused on a new commit: %s", (_name, forms) => {
      expect(recheck(older(...forms.map(refusal))).items[0]!.gap).not.toContain("failed");
    });

    test("do not run again after a failure, which the refusal goes on naming", () => {
      const failed = { status: "failed", verdict: "related", caused: true, runId: "r" } as const;
      const once = recheck(
        older(refusal(EVIL), { target: logged(EVIL), addedBy: "build", ...failed }),
      );
      expect(once.items[0]!.gap).toContain("An earlier run of it failed.");
      expect(recheck(once).items[0]!.gap).toContain("An earlier run of it failed.");
    });
  });
});

describe("a stored list with both forms", () => {
  const SUITE = "npm run e2e";
  const WRAPPED = logged(SUITE);
  const item = (target: string, overrides: Partial<ChangeTestItem> = {}): ChangeTestItem => ({
    id: target === SUITE ? "t1" : "t2",
    kind: "command",
    target,
    addedBy: "build",
    reason: "Covers it.",
    status: "passed",
    headRef: A,
    runId: "run-1",
    commandId: target === SUITE ? "test-01" : "test-02",
    durationMs: 1_000,
    attempts: 1,
    ...overrides,
  });
  const failed = { status: "failed", verdict: "related", caused: true } as const;
  const stored = (...items: ChangeTestItem[]): ChangeTestState => ({
    ...newChangeTestState("required"),
    status: "finished",
    headRef: A,
    items,
  });
  const recheck = (state: ChangeTestState, scan = ruledScan()) => {
    const checked = checkTestList({ state, scan }).state;
    expect(isChangeTestState(checked)).toBe(true);
    const suites = checked.items.filter((entry) => entry.kind !== "file");
    expect(suites).toHaveLength(1);
    return { state: checked, suite: suites[0]! };
  };
  const both = (first: Partial<ChangeTestItem>, second: Partial<ChangeTestItem>) =>
    [
      recheck(stored(item(SUITE, first), item(WRAPPED, second))).suite,
      recheck(stored(item(WRAPPED, second), item(SUITE, first))).suite,
    ] as const;
  const fresh = {
    status: "pending",
    headRef: undefined,
    runId: undefined,
    commandId: undefined,
  } as const;

  test("keeps a pass that the other form never had", () => {
    for (const suite of both({}, fresh)) expect(suite.status).toBe("passed");
    for (const suite of both({}, { status: "unfinished" })) expect(suite.status).toBe("passed");
    for (const suite of both({}, {})) expect(suite.status).toBe("passed");
  });

  test("never hides a failure behind the other form's pass", () => {
    for (const suite of both({}, failed)) {
      expect(suite).toMatchObject({ status: "failed", verdict: "related", caused: true });
    }
    for (const suite of both({}, { status: "failed", verdict: "undetermined" })) {
      expect(suite.status).toBe("failed");
    }
    // Known to fail on the target branch too, which is still no pass.
    for (const suite of both({}, { status: "failed", verdict: "unrelated", alreadyBroken: true })) {
      expect(suite).toMatchObject({ status: "failed", alreadyBroken: true });
    }
  });

  test("never lets a gap take the place of a failure that holds the change", () => {
    const gap = {
      status: "failed",
      verdict: "undetermined",
      gap: "The cause is unclear.",
    } as const;
    const holding = (suite: ChangeTestItem) =>
      blockingChangeTestFailures({ ...newChangeTestState("required"), items: [suite] });
    for (const suite of both(gap, failed)) {
      expect(holding(suite)).toHaveLength(1);
      expect(needsChangeTestPass(suite)).toBe(true);
    }
    for (const suite of both(gap, { status: "failed", verdict: "undetermined" })) {
      expect(holding(suite)).toHaveLength(1);
    }
    for (const suite of both(gap, {})) expect(suite).toMatchObject(gap);
  });

  test("answers for the files that failed in either form", () => {
    const [one, two] = ["src/a.test.ts", "src/b.test.ts"] as const;
    const split = (failedFiles?: string[]) => ({ detail: splitSuiteDetail(1), failedFiles });
    const files: ChangeTestItem[] = [
      { ...item(one), id: "t3", kind: "file", addedBy: "orkestrator" },
      { ...item(two), id: "t4", kind: "file", addedBy: "orkestrator", ...failed },
    ];
    const scan = ruledScan({}, { files: scanOf({}, [one, two]).files });
    const plain = item(SUITE, split([one]));
    const wrapped = item(WRAPPED, split([two]));
    for (const suites of [
      [plain, wrapped],
      [wrapped, plain],
    ]) {
      const { state, suite } = recheck(stored(...suites, ...files), scan);
      expect(suite.failedFiles?.toSorted()).toEqual([one, two]);
      expect(suite.detail).toBe(splitSuiteDetail(2));
      expect(suitePassedWhole(state, suite)).toBe(false);
      expect(summarizeTestResults(state).suitesWithFailedFiles).toHaveLength(1);
    }
    // One that does not name its files waits for every file.
    const { suite } = recheck(stored(plain, item(WRAPPED, split()), ...files), scan);
    expect(suite.failedFiles).toBeUndefined();
  });

  describe("and a pass of the project's rule from before a later commit", () => {
    const rules = { suites: [{ when: ["app/**"], command: SUITE }] };
    const ruled = { addedBy: "project-rule", reason: "A rule." } as const;
    const outsideRule = laterScan(["docs/a.md"], rules);

    test("runs again when the other form was asked for by name", () => {
      for (const items of [
        [item(SUITE, ruled), item(WRAPPED)],
        [item(WRAPPED), item(SUITE, ruled)],
      ]) {
        expect(recheck(stored(...items), outsideRule).suite).toMatchObject({
          status: "pending",
          addedBy: "build",
        });
        expect(recheck(stored(...items), ruledScan(rules)).suite.status).toBe("passed");
      }
      // The rule alone runs it for its own files.
      expect(recheck(stored(item(SUITE, ruled)), outsideRule).suite.status).toBe("passed");
    });

    test("runs again when a step or the ticket names it now", () => {
      const before = () => stored(item(SUITE, ruled));
      const byStep = checkTestList({
        state: strictly(naming([WRAPPED]), before(), "fix"),
        scan: outsideRule,
      }).state;
      const byTicket = checkTestList({
        state: before(),
        scan: outsideRule,
        ticket: ticketOf([WRAPPED]),
      }).state;
      for (const state of [byStep, byTicket]) {
        expect(planned(state, outsideRule)).toEqual([SUITE]);
      }
    });
  });

  test("wakes a suite the rules left out when only the ticket asks for its other form", () => {
    const rules = { suites: [{ when: ["src/**"], command: SUITE }] };
    const ticket = ticketOf([WRAPPED]);
    const scan = ruledScan(rules);
    const { state } = checkTestList({
      state: stored(
        item(SUITE, { addedBy: "project-rule", status: "skipped", detail: "On demand, not run." }),
      ),
      scan,
      ticket,
    });
    const plan = planTestRun({
      state,
      scan,
      config: changeTestConfigFor(scan),
      listDirectory: "lists",
    })!.plan;
    expect(plan.commands).toMatchObject([{ command: SUITE, always: true }]);
    runAll(state, scan);
    expect(entry(state, SUITE).status).toBe("passed");
    // Asked for by the ticket, it no longer runs only for the rule's files.
    const next = laterScan(["docs/a.md"], rules);
    expect(planned(checkTestList({ state, scan: next, ticket }).state, next)).toEqual([SUITE]);
  });

  test("runs again when a failure of one form has had no later run", () => {
    for (const open of [
      { ...failed, headRef: B },
      { status: "pending", headRef: B } as const,
      { status: "unfinished", caused: true } as const,
    ]) {
      for (const suite of both({}, open)) expect(suite.status).toBe("pending");
    }
  });

  test("runs again when a file that failed in one form is gone without a pass", () => {
    const split = { detail: splitSuiteDetail(1), failedFiles: ["src/gone.test.ts"] };
    const gone: ChangeTestItem = {
      ...item("src/gone.test.ts"),
      id: "t3",
      kind: "file",
      addedBy: "orkestrator",
      reason: suiteFailureReason(WRAPPED),
      status: "failed",
      verdict: "related",
      headRef: B,
    };
    const state = stored(item(SUITE), item(WRAPPED, split), gone);
    const { suite } = recheck(state, ruledScan({}, { missing: ["src/gone.test.ts"] }));
    expect(suite.status).toBe("pending");
  });

  test("keeps what each form's failures have to answer for", () => {
    const [suite] = both(
      { ...failed, failures: [{ test: "one", open: true, caused: true }] },
      { ...failed, failures: [{ test: "two", open: true, caused: true }] },
    );
    expect(suite.failures?.map((failure) => failure.test)).toEqual(["one", "two"]);
    // One without names answers as a whole.
    const [whole] = both({ ...failed, failures: [{ test: "one", open: true }] }, failed);
    expect(whole.failures).toBeUndefined();
  });

  test("keeps the strongest source, and a requested suite the rules left out runs", () => {
    const [suite] = both(
      { addedBy: "project-rule", reason: "A rule.", status: "skipped", detail: "On demand" },
      { ...fresh, ticket: true, addedBy: "orkestrator", reason: "The ticket asks for it." },
    );
    expect(suite).toMatchObject({
      status: "pending",
      ticket: true,
      addedBy: "orkestrator",
      reason: "The ticket asks for it.",
    });
  });

  test("merges a check that was stored as a test", () => {
    const scan = ruledScan({ checks: ["npm run guards"] });
    const state = stored(
      { ...item(SUITE), target: "npm run guards", kind: "check", addedBy: "project-rule" },
      { ...item(WRAPPED), target: logged("npm run guards") },
    );
    const { suite } = recheck(state, scan);
    expect(suite).toMatchObject({ kind: "check", target: "npm run guards", addedBy: "build" });
  });

  test("keeps the files of the merged suite tied to it", () => {
    const file = (id: string, overrides: Partial<ChangeTestItem>): ChangeTestItem => ({
      ...item("src/a.test.ts"),
      id,
      kind: "file",
      addedBy: "orkestrator",
      ...overrides,
    });
    const state = stored(
      item(SUITE),
      item(WRAPPED, fresh),
      file("t3", { target: "src/a.test.ts", reason: suiteFailureReason(WRAPPED) }),
      file("t4", { target: "src/b.test.ts", coveredBy: "t2" }),
    );
    const { state: checked, suite } = recheck(
      state,
      ruledScan({}, { files: scanOf({}, ["src/a.test.ts", "src/b.test.ts"]).files }),
    );
    expect(suite.target).toBe(SUITE);
    expect(entry(checked, "src/a.test.ts").reason).toBe(suiteFailureReason(SUITE));
    expect(entry(checked, "src/b.test.ts").coveredBy).toBe("t1");
  });

  test("merges three forms, and a list from before the required checks", () => {
    const third = item(logged(SUITE, "third"), { id: "t3", ...failed });
    expect(recheck(stored(item(SUITE), item(WRAPPED), third)).suite).toMatchObject({
      status: "failed",
      otherForms: [WRAPPED, logged(SUITE, "third")],
    });
    const { rules: _rules, ...older } = stored(item(SUITE), item(WRAPPED, failed));
    expect(recheck(older).suite.status).toBe("failed");
  });

  test("runs a check once that a list from before the required checks holds as two kinds", () => {
    const lint = "npm run lint";
    const scan = laterScan(["src/app.ts"], { checks: [lint] });
    const { rules: _rules, ...older } = stored(
      { ...item(WRAPPED), target: logged(lint) },
      { ...item(SUITE), target: lint, kind: "check", addedBy: "project-rule" },
    );
    const { state, suite } = recheck(older, scan);
    expect(suite.target).toBe(lint);
    expect(planned(state, scan)).toEqual([lint]);
    const fresh = checkTestList({
      state: handed(naming([SUITE, logged(lint)], [lint])),
      scan: ruledScan({ checks: [lint] }),
    }).state;
    expect(planned(fresh, scan).toSorted()).toEqual([lint, SUITE].toSorted());
  });
});

describe("a wrapper the project no longer declares", () => {
  const SUITE = "npm run e2e";
  const WRAPPED = logged(SUITE);
  const removed = scanOf({
    head: B,
    changedFiles: [
      { path: "src/app.ts", deleted: false },
      { path: ".orkestrator-change-tests.json", deleted: false },
    ],
    config: { rules: "{}", scheduler: null },
    baseConfig: { rules: rulesOf(), scheduler: null },
    since: [
      {
        headRef: A,
        ancestor: true,
        changedFiles: [".orkestrator-change-tests.json"],
        globalChanges: [],
        affected: [],
      },
    ],
  });

  test.each([
    ["before it ran", false],
    ["after it passed", true],
  ])("gives both forms their own run again: %s", (_name, ran) => {
    const scan = ruledScan();
    const { state } = checkTestList({ state: strictly(naming([SUITE, WRAPPED])), scan });
    if (ran) runAll(state, scan);
    const next = checkTestList({ state, scan: removed }).state;
    expect(isChangeTestState(next)).toBe(true);
    expect(planned(next, removed)).toEqual([SUITE, WRAPPED]);
    for (const item of next.items) {
      expect(item).toMatchObject({ kind: "command", addedBy: "build", status: "pending" });
      expect(item.otherForms).toBeUndefined();
    }
    expect(next.notes.join("\n")).not.toContain("was also listed as");
  });

  test("keeps who asked for each form", () => {
    const scan = ruledScan();
    const ticket = ticketOf([SUITE]);
    const first = checkTestList({ state: strictly(naming([])), scan, ticket }).state;
    const both = checkTestList({
      state: strictly(naming([WRAPPED]), first, "fix"),
      scan,
      ticket,
    }).state;
    expect(both.items).toHaveLength(1);
    const next = checkTestList({ state: both, scan: removed, ticket }).state;
    expect(entry(next, SUITE).ticket).toBe(true);
    expect(entry(next, WRAPPED).addedBy).toBe("fix");
    expect(entry(next, WRAPPED).ticket).toBeUndefined();
  });
});

describe("a change that edits the wrappers", () => {
  const editing = (rules: unknown, base: unknown) =>
    scanOf({
      changedFiles: [
        { path: "src/app.ts", deleted: false },
        { path: ".orkestrator-change-tests.json", deleted: false },
      ],
      config: { rules: JSON.stringify(rules), scheduler: null },
      baseConfig: { rules: JSON.stringify(base), scheduler: null },
    });
  const commands = ["skip-it npm run e2e", "npm run e2e"];
  const runs = (scan: ChangeTestScan) =>
    planned(checkTestList({ state: strictly(naming(commands)), scan }).state, scan);

  test("cannot name a command that runs nothing as the same suite", () => {
    const wrappers = ["skip-it {command}"];
    expect(runs(editing({ wrappers }, {}))).toEqual(commands);
    expect(runs(editing({ wrappers }, { wrappers }))).toEqual([commands[0]!]);
    // One it takes away counts no more either.
    expect(runs(editing({}, { wrappers }))).toEqual(commands);
  });

  test("gets no wrapper from rules the merge base did not report", () => {
    const { baseConfig: _base, ...scan } = editing({ wrappers: ["skip-it {command}"] }, {});
    expect(runs(scan)).toEqual(commands);
  });
});
