/**
 * A project's own rule lists and runs the tests of a file, for a runner without an
 * adapter (`ruled-runner.ts`). The runner here is a shell script that is really run.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isPassedPart } from "@orkestrator/protocol/change-tests";
import type { ReviewValidationTestCase } from "@orkestrator/protocol/review-workflow";
import { names, project } from "./bun-project-test-support.js";
import { parseChangeTestConfig } from "./config.js";
import { removeCollected } from "./recorded-output-test-support.js";
import { ruledIdOf, ruledRunner } from "./ruled-runner.js";
import { entry } from "./test-selection-test-support.js";

const roots: string[] = [];
afterEach(() => {
  removeCollected();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const RULE = { command: "./shop-test {files} --only {tests}", list: "./shop-test --list {files}" };
const TARGET = "spec/orders.shop";
const listed = (stdout: string, extra: { exitCode?: number; file?: string } = {}) => ({
  stdout,
  exitCode: 0,
  file: null,
  ...extra,
});
const row = (overrides: Partial<ReviewValidationTestCase>): ReviewValidationTestCase => ({
  file: TARGET,
  groups: [],
  name: "a",
  status: "passed",
  runner: "junit",
  ...overrides,
});

describe("the list of a project's own command", () => {
  const read = (listing: ReturnType<typeof listed>): string[] | undefined =>
    ruledRunner(RULE, TARGET)
      .readListing(listing)
      ?.map(({ name }) => name);

  test("is one full name on each line, printed or written to the file it is given", () => {
    expect(read(listed("orders > keeps\r\n\n  orders > opens  \n"))).toEqual([
      "orders > keeps",
      "orders > opens",
    ]);
    expect(read(listed("Compiling...\n", { file: "orders > keeps\n" }))).toEqual([
      "orders > keeps",
    ]);
  });

  test.each([
    ["it failed", listed("orders > keeps\n", { exitCode: 1 })],
    ["it names none", listed("\n")],
    ["a name is there twice", listed("keeps\nopens\nkeeps\n")],
    ["two names differ only in how groups are joined", listed("orders::keeps\norders keeps\n")],
    ["a name is too long for a result", listed(`${"x".repeat(501)}\n`)],
  ])("is not certain when %s", (_, listing) => {
    expect(read(listing)).toBeUndefined();
  });
});

describe("the command", () => {
  test("gets each name as one argument, and no shell reads what is in it", () => {
    const root = mkdtempSync(path.join(tmpdir(), "orkestrator-ruled-runner-"));
    roots.push(root);
    writeFileSync(path.join(root, "shop-test"), '#!/bin/sh\nfor a in "$@"; do echo "[$a]"; done\n');
    chmodSync(path.join(root, "shop-test"), 0o755);
    const odd = ['it\'s "$HOME" `id`', "a * b; echo $(id)", "back\\slash  two spaces"];
    const { command, contents } = ruledRunner(RULE, TARGET).running(
      RULE.command,
      ["./spec/two words.shop"],
      odd.map((name) => ({ id: name, name })),
      "names.txt",
    );
    writeFileSync(path.join(root, "names.txt"), contents);
    const { stdout, exitCode } = Bun.spawnSync(["bash", "-c", command], { cwd: root });
    expect(exitCode).toBe(0);
    expect(stdout.toString().trimEnd().split("\n")).toEqual([
      "[./spec/two words.shop]",
      "[--only]",
      ...odd.map((name) => `[${name}]`),
    ]);
  });
});

describe("which test a result is for", () => {
  const idOf = (known: string[], overrides: Partial<ReviewValidationTestCase>) =>
    ruledIdOf(TARGET, new Set(known))(row(overrides));

  test("the groups may be joined otherwise, left out, or stand where the file would", () => {
    expect(idOf(["orders keeps"], { groups: ["orders"], name: "keeps" })).toBe("orders keeps");
    expect(idOf(["orders keeps"], { name: "orders::keeps" })).toBe("orders keeps");
    expect(idOf(["keeps"], { groups: ["spec/orders.shop"], name: "keeps" })).toBe("keeps");
    // JUnit's `classname`, where a runner has no field for the file.
    expect(idOf(["shop Orders keeps"], { file: "shop.Orders", name: "keeps" })).toBe(
      "shop Orders keeps",
    );
  });

  test("never one of another file, of a count, or one that could be two", () => {
    expect(idOf(["keeps"], { file: "spec/bills.shop", name: "keeps" })).toBeNull();
    expect(idOf(["keeps"], { name: "keeps", count: 3 })).toBeNull();
    expect(idOf(["orders keeps", "keeps"], { groups: ["orders"], name: "keeps" })).toBeNull();
    // One nobody asked for keeps its own name, so that its failure is still seen.
    expect(idOf(["keeps"], { groups: ["orders"], name: "opens" })).toBe("orders opens");
  });
});

describe("a part of a file whose runner only a rule knows", () => {
  const shop = (asked: string[]) => {
    const one = project({ [TARGET]: names(40) }, { [TARGET]: { tests: asked } });
    one.host.rules = JSON.stringify({
      runners: [
        {
          files: ["spec/**"],
          command: "./shop-test {files}",
          testsCommand: RULE.command,
          listCommand: RULE.list,
        },
      ],
    });
    one.host.listing = () => listed(`${names(40).join("\n")}\n`);
    return one;
  };
  /** What it prints, in the words of a runner the scanner can read. */
  const printed = (ran: string[], failed: string[] = []) => ({
    lines: [
      `${TARGET}:`,
      ...ran.map((name) => `(${failed.includes(name) ? "fail" : "pass"}) ${name} [1.00ms]`),
      "",
      ` ${ran.length - failed.length} pass`,
      ` ${failed.length} fail`,
      `Ran ${ran.length} tests across 1 file. [1.00ms]`,
    ],
  });

  test("runs the named tests, and each of them has to be in the results", async () => {
    const one = shop(names(3));
    one.host.printed = () => printed(names(3));
    await one.finish();
    expect(one.host.listings.flat().map(({ command }) => command)).toEqual([
      `./shop-test --list ${TARGET}`,
    ]);
    expect(one.host.ran).toHaveLength(1);
    expect(one.host.ran[0]!.command).toContain(`./shop-test ${TARGET} --only "\${`);
    expect([...one.written.values()]).toEqual([`${names(3).join("\n")}\n`]);
    const item = entry(one.state(), TARGET);
    expect(isPassedPart(item)).toBe(true);
    expect(item.part).toMatchObject({
      size: { tests: 3, total: 40 },
      passed: { passed: 3, skipped: 0 },
    });
  });

  test("a runner that leaves one out does not pass, and the whole file runs", async () => {
    const one = shop(names(3));
    one.host.printed = (command) =>
      command.includes("--only") ? printed(names(2)) : printed(names(40));
    await one.finish();
    expect(one.host.ran).toHaveLength(2);
    expect(one.host.ran[1]!.command).toBe(`./shop-test ${TARGET}`);
    expect(entry(one.state(), TARGET)).toMatchObject({
      status: "passed",
      part: { whole: "The runner did not run the tests that were asked for by name." },
    });
  });
});

describe("what the list of a rule has beside the tests asked for", () => {
  const shop = (tests: string[], part: { tests?: string[]; section?: string }) => {
    const one = project({ [TARGET]: tests }, { [TARGET]: part });
    one.host.rules = JSON.stringify({
      runners: [
        {
          files: ["spec/**"],
          command: "./shop-test {files}",
          testsCommand: RULE.command,
          listCommand: RULE.list,
        },
      ],
    });
    one.host.listing = () => listed(`${tests.join("\n")}\n`);
    return one;
  };
  const lines = (...passed: string[]) => ({
    lines: [
      `${TARGET}:`,
      ...passed.map((name) => `(pass) ${name} [1.00ms]`),
      "",
      ` ${passed.length} pass`,
      " 0 fail",
      `Ran ${passed.length} tests across 1 file. [1.00ms]`,
    ],
  });

  test("the test of a group is never taken for one of the same name outside it", async () => {
    const all = ["keeps", "orders > keeps", "orders > opens"];
    const one = shop(all, { tests: ["keeps"] });
    // What would pass for `keeps`, were it to run as a part.
    one.host.printed = (command) =>
      command.includes("--only") ? lines("orders > keeps") : lines(...all);
    await one.finish();
    const item = entry(one.state(), TARGET);
    expect(isPassedPart(item)).toBe(false);
    expect(item).toMatchObject({ status: "passed" });
    expect(item.part!.whole).toContain('cannot tell "orders > keeps" from a test');
    expect(one.host.ran.map(({ command }) => command)).toEqual([`./shop-test ${TARGET}`]);
  });

  test("the one in the group can be asked for, and the other is no result for it", async () => {
    const all = ["keeps", "orders > keeps", "orders > opens"];
    const ask = async (passed: string) => {
      const one = shop(all, { tests: ["orders > keeps"] });
      one.host.printed = () => lines(passed);
      await one.step();
      return entry(one.state(), TARGET);
    };
    expect(isPassedPart(await ask("orders > keeps"))).toBe(true);
    const other = await ask("keeps");
    expect(isPassedPart(other)).toBe(false);
    expect(other.rerunReason).toContain("gave no result: orders keeps.");
  });

  test.each([" > ", "::", "#", "/", ":", "."])(
    "a section runs as a part, with `%s` between the names",
    async (between) => {
      const orders = ["keeps", "opens"].map((name) => `orders${between}${name}`);
      const one = shop([...orders, `bills${between}pays`, "ends"], { section: "orders" });
      one.host.printed = () => lines("orders > keeps", "orders > opens");
      await one.finish();
      expect([...one.written.values()]).toEqual([`${orders.join("\n")}\n`]);
      expect(one.host.ran).toHaveLength(1);
      const item = entry(one.state(), TARGET);
      expect(isPassedPart(item)).toBe(true);
      expect(item.part).toMatchObject({
        size: { tests: 2, total: 4 },
        passed: { passed: 2, skipped: 0 },
      });
    },
  );
});

test("a command that names the files twice gets them in both places", () => {
  const rule = { command: "./a {files} --in {files} {tests}", list: "./b {files} --in {files}" };
  const runner = ruledRunner(rule, TARGET);
  expect(runner.listing("", [TARGET])).toBe(`./b ${TARGET} --in ${TARGET}`);
  const { command } = runner.running("", [TARGET], [{ id: "a", name: "a" }], "names.txt");
  expect(command).toContain(`./a ${TARGET} --in ${TARGET} "$`);
  expect(command).not.toContain("{files}");
});

describe("the two commands in a runner rule", () => {
  const rules = (extra: object, command: string | null = "./shop-test {files}") =>
    parseChangeTestConfig({
      rules: JSON.stringify({ runners: [{ files: ["spec/**"], command, ...extra }] }),
      scheduler: null,
    });
  const both = { testsCommand: RULE.command, listCommand: RULE.list };

  test("are read together, and a rule without them is as before", () => {
    expect(rules(both).runners[0]).toEqual({
      files: ["spec/**"],
      command: "./shop-test {files}",
      tests: RULE,
    });
    expect(rules({}).runners[0]).not.toHaveProperty("tests");
  });

  test.each<[string, object, string]>([
    ["without a list", { testsCommand: RULE.command }, "listCommand must contain {files}"],
    ["without a command", { listCommand: RULE.list }, "testsCommand must contain {files}"],
    ["names in quotes", { ...both, testsCommand: "a {files} '{tests}'" }, "{tests} once"],
    [
      "names joined to an option",
      { ...both, testsCommand: "a {files} -t={tests}" },
      "{tests} once",
    ],
    ["names twice", { ...both, testsCommand: "a {files} {tests} {tests}" }, "{tests} once"],
  ])("%s are refused", (_, extra, why) => {
    expect(JSON.stringify(rules(extra))).toContain(why);
  });
});
