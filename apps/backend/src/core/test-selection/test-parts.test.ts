/**
 * A step asks for a part of a test file (`test-parts.ts`), followed run by run against a
 * made-up project. Everything that is not certain ends in a run of the whole file, and
 * the pass of a part is never one of its file.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  changeTestPartText,
  changeTestSizeText,
  countChangeTests,
  handOverTests,
  isChangeTestState,
  isPassedPart,
  openChangeTests,
  suitePassedWhole,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import { isSettledByTestStep } from "@orkestrator/protocol/settled-test-warnings";
import { testResults, testResultsText } from "@orkestrator/protocol/test-results";
import { BIG, names, project, SMALL, TIMED_OUT } from "./bun-project-test-support.js";
import { checkTestList } from "./checker.js";
import { parseChangeTestConfig } from "./config.js";
import { recordTestGaps } from "./gaps.js";
import { partUnits } from "./planner.js";
import { removeCollected } from "./recorded-output-test-support.js";
import { requeueEveryTest } from "./run.js";
import { requeueForRetry, requeueUnfinished } from "./settle.js";
import { summarizeTestResults } from "./summary.js";
import { chooseParts } from "./test-parts.js";
import { A, B, entry, handed, list, scanOf } from "./test-selection-test-support.js";

afterEach(removeCollected);

const PART = { tests: names(12) };
const big = (count = 750) => ({ [BIG]: names(count) });
const item = (one: ReturnType<typeof project>): ChangeTestItem => entry(one.state(), BIG);
const ranTests = (one: ReturnType<typeof project>): number[] =>
  one.host.ran.map(({ tests }) => tests.length);

describe("a part of a large file", () => {
  test("only its tests run, and the result says how many of the file's that was", async () => {
    const one = project(big(), { [BIG]: PART });
    await one.finish();
    expect(one.host.ran.map(({ tests }) => tests)).toEqual([names(12)]);
    expect(item(one)).toMatchObject({
      // No pass of the file, for this version and for one that does not know parts.
      status: "unfinished",
      detail: "Only a part of it ran, and that passed: 12 of 750 tests in big.",
      headRef: A,
    });
    expect(isPassedPart(item(one))).toBe(true);
    expect(openChangeTests(one.state())).toEqual([]);
  });

  test("it is never counted, listed or settled as a pass of the file", async () => {
    const one = project(big(), { [BIG]: PART });
    await one.finish();
    const state = one.state();
    state.status = "finished";
    expect(suitePassedWhole(state, item(one))).toBe(false);
    expect(countChangeTests(state)).toMatchObject({ passed: 0, unsettled: 0, gaps: 0, parts: 1 });
    expect(changeTestSizeText(state)).toBe("1 of 100 test files (1 only in part)");
    const results = testResults(state, one.allRuns());
    expect(testResultsText(results)).toStartWith(
      "12 tests passed, 0 failed, 0 skipped. 1 test file ran only in part, which is no pass of the whole file.",
    );
    const summary = summarizeTestResults(state);
    expect(summary.passed).toEqual([]);
    expect(summary.didNotFinish).toEqual([]);
    expect(summary.passedInPart).toEqual([`${BIG} in 1 s: only 12 of 750 tests in big`]);
    expect(isSettledByTestStep({ text: `${BIG} was not run` }, state)).toBe(false);
    expect(isSettledByTestStep({ text: "Tests were left to the Test step" }, state)).toBe(false);
    // Nor is it a gap, which would say that something has no result.
    recordTestGaps(state, true);
    expect(item(one).gap).toBeUndefined();
  });

  test("a section is every test in it, by its full name", async () => {
    const bills = names(4, "billing > bills");
    const one = project(
      { [BIG]: [...names(3, "shop > orders"), ...bills] },
      { [BIG]: { section: "billing" } },
    );
    await one.finish();
    expect(one.host.ran.map(({ tests }) => tests)).toEqual([bills]);
    const filter = new RegExp([...one.written.values()][0]!);
    expect(filter.test("billing bills 1")).toBe(true);
    expect(filter.test("shop orders 1")).toBe(false);
    expect(item(one).part).toMatchObject({ passed: { passed: 4, skipped: 0 } });
    expect(isPassedPart(item(one))).toBe(true);
    expect(changeTestPartText(item(one))).toBe("4 of 7 tests in big");
  });

  test("the run in progress is not named by the entry, so an older version reruns the file", async () => {
    const one = project(big(), { [BIG]: PART });
    await one.pass();
    expect(item(one)).toMatchObject({ status: "pending", runId: one.subject.run!.id });
    expect(item(one).commandId).toBeUndefined();
    expect(item(one).part!.run).toMatchObject({ commandId: "test-01", asked: names(12) });
    expect(one.state().partial).toBeUndefined();
  });

  test("one that was stopped runs again in part, and a machine problem is one", async () => {
    const one = project(big(), { [BIG]: PART });
    one.host.room = 5;
    await one.step();
    expect(item(one)).toMatchObject({ status: "pending" });
    expect(item(one).rerunReason).toContain("Too long for its time limit");
    one.host.room = Infinity;
    await one.finish();
    expect(one.host.limitation).toBe(TIMED_OUT);
    expect(ranTests(one)).toEqual([12, 12]);
    expect(isPassedPart(item(one))).toBe(true);
  });

  test("a stopped runner that never started it changes nothing of the part", async () => {
    const one = project(big(), { [BIG]: PART });
    await one.pass();
    await one.stop();
    expect(item(one).part).toEqual({
      tests: names(12),
      sections: [],
      size: { tests: 12, total: 750 },
    });
    await one.finish();
    expect(ranTests(one)).toEqual([12]);
  });

  test("a part whose tests all skip themselves tested nothing", async () => {
    const one = project(big(), { [BIG]: { tests: ["keeps 1", "keeps 2"] } });
    one.host.outcome = () => "skip";
    await one.finish();
    expect(item(one)).toMatchObject({
      status: "skipped",
      detail:
        "Only a part of it ran, and every test of that skipped itself: 2 of 750 tests in big.",
    });
    expect(openChangeTests(one.state())).toHaveLength(1);
  });
});

describe("what ends in a run of the whole file", () => {
  const wholeBecause = async (one: ReturnType<typeof project>, why: string): Promise<void> => {
    await one.finish();
    expect(item(one).part!.whole).toContain(why);
    expect(item(one).status).toBe("passed");
    expect(ranTests(one).at(-1)).toBe(one.host.files[BIG]!.length);
  };

  test("a name that is not there, or is there twice in the list", async () => {
    await wholeBecause(
      project(big(20), { [BIG]: { tests: ["keeps 1", "keeps"] } }),
      'It has no test with the full name "keeps".',
    );
    await wholeBecause(
      project(big(20), { [BIG]: { section: "orders" } }),
      'It has no section with the full name "orders".',
    );
    await wholeBecause(
      project({ [BIG]: [...names(3), "keeps 1"] }, { [BIG]: { tests: ["keeps 1"] } }),
      "Its tests could not be listed for certain.",
    );
  });

  test("a section the file has twice, also when their tests have other names", async () => {
    const tests = ["orders > keeps", "bills > pays", "orders > opens", "ends"];
    await wholeBecause(
      project({ [BIG]: tests }, { [BIG]: { section: "orders" } }),
      'More than one of its sections has the name "orders".',
    );
    // Another section and a single test are as clear as before.
    for (const part of [{ section: "bills" }, { tests: ["orders > opens"] }]) {
      const one = project({ [BIG]: tests }, { [BIG]: part });
      await one.finish();
      expect(ranTests(one)).toEqual([1]);
      expect(isPassedPart(item(one))).toBe(true);
    }
  });

  test("a list that cannot be read, and a part that holds every test", async () => {
    const unread = project(big(20), { [BIG]: PART });
    unread.host.listed = () => new Error("no answer");
    await wholeBecause(unread, "Its tests could not be listed for certain.");
    expect(ranTests(unread)).toEqual([20]);
    await wholeBecause(project(big(12), { [BIG]: PART }), "The part holds every test there is.");
  });

  test("a runner without an adapter and without a rule", async () => {
    const one = project(big(20), { [BIG]: PART });
    one.host.rules = JSON.stringify({
      runners: [{ files: ["**/*.test.ts"], command: "scripts/shop-tests {files}" }],
    });
    await one.step();
    expect(item(one).part!.whole).toContain("no rule of the project says how");
    expect(one.host.listings).toEqual([]);
  });

  test("a change to the file itself, or to a helper it uses", async () => {
    const edited = project(big(20), { [BIG]: PART });
    edited.host.scan = { changedFiles: [{ path: BIG, deleted: false }] };
    await wholeBecause(edited, "The change edits this file.");
    const helper = project(big(20), { [BIG]: PART });
    helper.host.shared = { via: "src/test-helper.ts" };
    await wholeBecause(helper, "The change edits src/test-helper.ts, which its tests share.");
    const untraced = project(big(20), { [BIG]: PART });
    untraced.host.shared = { via: "src/mocks.ts", traced: false };
    await wholeBecause(untraced, "nothing shows that its tests do not use it");
    const older = project(big(20), { [BIG]: PART });
    older.host.scan = { parts: undefined };
    await wholeBecause(older, "Nothing says whether the change edits what its tests share.");
  });

  test("a file Orkestrator, a rule or a listed command asks for as well", async () => {
    const found = project(big(20), { [BIG]: PART });
    found.host.scan = { direct: [{ file: BIG, via: "src/app.ts", reason: "imports" }] };
    await wholeBecause(found, "Orkestrator asks for the whole file: Uses src/app.ts directly.");
    const ruled = project(big(20), { [BIG]: PART });
    ruled.host.rules = JSON.stringify({ tests: [{ when: ["src/app.ts"], files: [BIG] }] });
    await wholeBecause(ruled, "A rule of the project asks for the whole file");
    const { state } = checkTestList({
      state: handed(
        list([], {
          tests: [
            { kind: "file", target: BIG, reason: "", ...PART },
            { kind: "command", target: `bun test ./${BIG}`, reason: "" },
          ],
        }),
      ),
      scan: scanOf({ parts: [{ file: BIG, via: null }] }, [BIG]),
    });
    expect(entry(state, BIG).coveredBy).toBeDefined();
    expect(entry(state, BIG).part!.whole).toBe(`\`bun test ./${BIG}\` runs all of it.`);
  });
});

describe("two requests for one file", () => {
  const check = (...tests: Array<{ tests?: string[]; section?: string }>) =>
    entry(
      checkTestList({
        state: handed(
          list([], {
            tests: tests.map((part) => ({ kind: "file", target: BIG, reason: "", ...part })),
          }),
        ),
        scan: scanOf({ parts: [{ file: BIG, via: null }] }, [BIG]),
      }).state,
      BIG,
    );

  test("two parts are joined, and a whole one wins whatever its place", () => {
    expect(check({ tests: ["a", "b"] }, { tests: ["b", "c"], section: "d" }).part).toEqual({
      tests: ["a", "b", "c"],
      sections: ["d"],
    });
    expect(check({ tests: ["a"] }, {}).part!.whole).toBe("Build asked for the whole file.");
    expect(check({}, { tests: ["a"] }).part).toBeUndefined();
  });

  test("more names than an entry holds are the whole file", () => {
    expect(check({ tests: names(150, "a") }, { tests: names(150, "b") }).part!.whole).toContain(
      "More of its tests",
    );
  });
});

describe("a runner that takes a whole package", () => {
  const OBJECTS = "shelf/src/objects.rs";
  const OTHER = "shelf/tests/open.rs";
  /** The state once its list was checked, and the units of its parts. */
  const units = (files: string[], room = 30) => {
    const scan = scanOf({ parts: [{ file: OBJECTS, via: null }] }, files);
    for (const file of scan.files) {
      file.runner = "cargo";
      const args = file.file === OTHER ? ["--test", "open"] : [];
      file.run = { command: "cargo test -p shelf {files}", cwd: ".", args, byDefault: true };
    }
    const { state } = checkTestList({
      state: handed(
        list([], {
          tests: files.map((target) => ({
            kind: "file",
            target,
            reason: "",
            ...(target === OBJECTS ? { section: "objects::tests::orders" } : {}),
          })),
        }),
      ),
      scan,
    });
    return { state, units: partUnits(state, scan, parseChangeTestConfig(scan.config), room) };
  };
  const listing = (...tests: string[]) => ({
    exitCode: 0,
    stdout: `     Running unittests src/lib.rs (x)\n${tests.map((name) => `${name}: test\n`).join("")}`,
    file: null,
  });

  test("the section is found in the package's list, and its size is the package's", () => {
    const one = units([OBJECTS]);
    expect(one.units).toHaveLength(1);
    const [chosen] = chooseParts(one.units, [
      listing("bills::tests::pays", "objects::tests::bills::pays", "objects::tests::orders::keeps"),
    ]);
    expect(chosen!.tests.map(({ name }) => name)).toEqual(["objects::tests::orders::keeps"]);
    expect(changeTestPartText(entry(one.state, OBJECTS))).toBe("1 of 3 tests in its package");
  });

  test("a section of another file is not taken for one of this file", () => {
    const one = units([OBJECTS]);
    entry(one.state, OBJECTS).part!.sections = ["bills::tests"];
    expect(chooseParts(one.units, [listing("bills::tests::pays", "objects::tests::a")])).toEqual(
      [],
    );
    expect(entry(one.state, OBJECTS).part!.whole).toContain("is a test of this file");
  });

  test("nor is one of a program that has a module of the same name", () => {
    const one = units([OBJECTS]);
    entry(one.state, OBJECTS).part = { tests: ["objects::keeps"], sections: [] };
    const both = {
      ...listing("bills::tests::pays"),
      stdout: `${listing("bills::tests::pays").stdout}     Running tests/api.rs (x)\nobjects::keeps: test\n`,
    };
    expect(chooseParts(one.units, [both])).toEqual([]);
    expect(entry(one.state, OBJECTS).part!.whole).toContain("is a test of this file");
  });

  test("it runs whole when its package runs anyway, or past what one run looks up", () => {
    const beside = units([OBJECTS, OTHER]);
    expect(beside.units).toEqual([]);
    expect(entry(beside.state, OBJECTS).part!.whole).toBe(
      "Its whole package runs for another file on the list.",
    );
    const full = units([OBJECTS], 0);
    expect(entry(full.state, OBJECTS).part!.whole).toContain("parts of more files than one run");
  });
});

describe("a part that fails", () => {
  test("the whole file runs once before the failure counts", async () => {
    const one = project(big(20), { [BIG]: PART });
    // It needs what a test outside the part leaves behind.
    one.host.files[BIG] = ["keeps 20", ...names(19)];
    one.host.outcome = (name, before) =>
      name === "keeps 12" && !before.includes("keeps 20") ? "fail" : "pass";
    await one.step();
    expect(item(one)).toMatchObject({ status: "pending" });
    expect(item(one).rerunReason).toContain("Failing: keeps 12.");
    await one.finish();
    expect(ranTests(one)).toEqual([12, 20]);
    expect(item(one)).toMatchObject({ status: "passed", attempts: 2 });
    expect(item(one).part!.whole).toBe("It failed when only a part of it ran.");
  });

  test("one that fails as a whole too is a failure, and stays whole after the repair", async () => {
    const one = project(big(20), { [BIG]: PART });
    one.host.outcome = (name) => (name === "keeps 3" ? "fail" : "pass");
    await one.finish();
    expect(ranTests(one)).toEqual([12, 20]);
    expect(item(one).status).toBe("failed");
    one.host.head = B;
    one.host.outcome = () => "pass";
    one.subject.tests = handOverTests(
      one.state(),
      "fix",
      list([], { checks: [], tests: [{ kind: "file", target: BIG, reason: "", ...PART }] }),
    );
    await one.finish();
    expect(ranTests(one)).toEqual([12, 20, 20]);
    expect(item(one).status).toBe("passed");
  });

  test("a runner that runs other tests than asked is no pass, and the missing ones are named", async () => {
    const one = project(big(20), { [BIG]: { tests: names(3) } });
    one.host.printed = (command) =>
      command.includes("$(cat")
        ? {
            lines: [
              `${BIG}:`,
              "(pass) keeps 1 [1.00ms]",
              "(pass) keeps 9 [1.00ms]",
              "",
              " 2 pass",
              " 0 fail",
              "Ran 2 tests across 1 file. [1.00ms]",
            ],
          }
        : undefined;
    await one.step();
    expect(isPassedPart(item(one))).toBe(false);
    expect(item(one).rerunReason).toContain(
      "2 of the 3 tests asked for by name gave no result: keeps 2, keeps 3.",
    );
    await one.finish();
    expect(item(one)).toMatchObject({ status: "passed" });
    expect(ranTests(one).at(-1)).toBe(20);
  });
});

describe("what a runner gives beside or instead of the tests asked for", () => {
  /** A run of this part, in which the runner prints these lines. */
  const ran = async (asked: string[], lines: string[]) => {
    const one = project(big(20), { [BIG]: { tests: asked } });
    one.host.printed = (command) =>
      command.includes("$(cat") ? { lines: [`${BIG}:`, ...lines] } : undefined;
    await one.step();
    return one;
  };

  test("other tests that ran are no part, and are named", async () => {
    const one = await ran(
      ["keeps 1"],
      ["(pass) keeps 1 [1.00ms]", "(pass) keeps 2 [1.00ms]", "(pass) keeps 3 [1.00ms]"],
    );
    expect(isPassedPart(item(one))).toBe(false);
    expect(item(one).rerunReason).toContain(
      "2 tests ran that nobody asked for: keeps 2, keeps 3. All of it runs.",
    );
    await one.finish();
    expect(ranTests(one).at(-1)).toBe(20);
    expect(item(one)).toMatchObject({
      status: "passed",
      part: { whole: "The runner ran other tests than the ones that were asked for by name." },
    });
  });

  test("what it reports as left out is no test that ran", async () => {
    const one = await ran(["keeps 1"], ["(pass) keeps 1 [1.00ms]", "(skip) keeps 2"]);
    expect(isPassedPart(item(one))).toBe(true);
    expect(item(one).part!.passed).toMatchObject({ passed: 1, skipped: 0 });
  });

  test("a failure and a test without a result are told apart", async () => {
    const one = await ran(["keeps 1", "keeps 2"], ["(fail) keeps 1 [1.00ms]"]);
    expect(item(one).rerunReason).toContain(
      "Failing: keeps 1. 1 of the 2 tests asked for by name gave no result: keeps 2.",
    );
  });
});

describe("later checks", () => {
  const since = (affected: boolean) => [
    {
      headRef: A,
      ancestor: true,
      changedFiles: ["src/other.ts"],
      globalChanges: [],
      affected: affected ? [{ file: BIG, via: "src/other.ts", reason: "reaches" }] : [],
    },
  ];
  const repaired = async (affected: boolean) => {
    const one = project(big(20), { [BIG]: PART });
    await one.finish();
    one.host.head = B;
    one.host.scan = { since: since(affected) };
    one.subject.tests = handOverTests(one.state(), "fix", list([], { checks: [] }));
    await one.finish();
    return one;
  };

  test("the result of a part stays while nothing it uses changed, still as one of a part", async () => {
    const one = await repaired(false);
    expect(ranTests(one)).toEqual([12]);
    expect(isPassedPart(item(one))).toBe(true);
    expect(summarizeTestResults(one.state()).passedInPart![0]).toContain(`${BIG} at aaaaaaaaa`);
  });

  test("after a repair that could change it the whole file runs", async () => {
    const one = await repaired(true);
    expect(ranTests(one)).toEqual([12, 20]);
    expect(item(one)).toMatchObject({ status: "passed", headRef: B });
    expect(item(one).part!.whole).toContain("The code changed after the first tests ran");
  });

  test("a later request for the whole file is not met by the part", async () => {
    const one = project(big(20), { [BIG]: PART });
    await one.finish();
    one.subject.tests = handOverTests(one.state(), "fix", list([BIG], { checks: [] }));
    await one.finish();
    expect(ranTests(one)).toEqual([12, 20]);
    expect(item(one).status).toBe("passed");
    expect(item(one).part!.whole).toBe("Fix asked for the whole file.");
  });

  test("a later request for more of its tests runs them all", async () => {
    const one = project(big(20), { [BIG]: { tests: names(2) } });
    await one.finish();
    one.subject.tests = handOverTests(
      one.state(),
      "fix",
      list([], {
        checks: [],
        tests: [{ kind: "file", target: BIG, reason: "", tests: names(4) }],
      }),
    );
    await one.finish();
    expect(ranTests(one)).toEqual([2, 4]);
    expect(isPassedPart(item(one))).toBe(true);
  });

  test("a part that skipped itself is no answer to a request for more or all of its file", async () => {
    const skipped = async () => {
      const one = project(big(20), { [BIG]: { tests: ["keeps 1"] } });
      one.host.outcome = (name) => (name === "keeps 1" ? "skip" : "pass");
      await one.finish();
      expect(item(one).status).toBe("skipped");
      return one;
    };
    const asks = async (one: ReturnType<typeof project>, part: { tests?: string[] }) => {
      one.subject.tests = handOverTests(
        one.state(),
        "fix",
        list([], { checks: [], tests: [{ kind: "file", target: BIG, reason: "", ...part }] }),
      );
      await one.finish();
    };
    const whole = await skipped();
    await asks(whole, {});
    expect(ranTests(whole)).toEqual([1, 20]);
    expect(item(whole)).toMatchObject({ status: "passed" });
    const more = await skipped();
    await asks(more, { tests: names(3) });
    expect(ranTests(more)).toEqual([1, 3]);
    expect(isPassedPart(item(more))).toBe(true);
    // Asked for the same again, it says the same at the same commit.
    const same = await skipped();
    await asks(same, { tests: ["keeps 1"] });
    expect(ranTests(same)).toEqual([1]);
    expect(item(same).status).toBe("skipped");
  });

  test.each([
    ["with", true],
    ["without", false],
  ])(
    "a whole file that skipped itself %s a JUnit report does not run again",
    async (_, reports) => {
      const one = project(big(3), { [BIG]: { tests: ["keeps 1"] } });
      one.host.outcome = () => "skip";
      await one.finish();
      expect(ranTests(one)).toEqual([1]);
      expect(item(one).status).toBe("skipped");
      // The worker fails a command that ran no test. The skips are all there is to it.
      one.host.reports = reports;
      for (let times = 0; times < 2; times += 1) {
        one.subject.tests = handOverTests(one.state(), "fix", list([BIG], { checks: [] }));
        await one.finish();
        expect(ranTests(one)).toEqual([1, 3]);
        expect(item(one).status).toBe("skipped");
      }
    },
  );

  test("neither the end of a run nor a person's retry queues it again, a new start does", async () => {
    const one = project(big(20), { [BIG]: PART });
    await one.finish();
    expect(requeueUnfinished(one.state())).toBe(0);
    expect(requeueForRetry(one.state())).toBe(0);
    requeueEveryTest(one.state());
    expect(item(one)).toMatchObject({ status: "pending" });
    await one.finish();
    expect(ranTests(one)).toEqual([12, 12]);
  });
});

describe("a project that names no part", () => {
  test("its commands, record and words have nothing of this", async () => {
    const one = project({ ...big(20), [SMALL]: names(2, "s") });
    await one.finish();
    expect(one.host.listings).toEqual([]);
    expect(one.host.ran).toHaveLength(1);
    expect(one.host.ran[0]!.command).toBe(`bun test ./${BIG} ./${SMALL}`);
    const state: ChangeTestState = one.state();
    expect(state.items.every((entry) => !("part" in entry))).toBe(true);
    expect(countChangeTests(state)).not.toHaveProperty("parts");
    expect(summarizeTestResults(state)).not.toHaveProperty("passedInPart");
    expect(changeTestSizeText(state)).toBe("2 of 100 test files");
  });

  test("a stored part with a mistake in it is not accepted", async () => {
    const one = project(big(20), { [BIG]: PART });
    await one.finish();
    const stored = structuredClone(one.state()) as unknown as {
      items: Array<{ part: Record<string, unknown> }>;
    };
    expect(isChangeTestState(stored)).toBe(true);
    stored.items[0]!.part.passed = { runId: "r" };
    expect(isChangeTestState(stored)).toBe(false);
  });
});
