/**
 * Collects the per-test results of one validation command
 * (`@orkestrator/protocol/review-validation-tests`).
 *
 * Two sources, in order of trust:
 *
 * 1. JUnit XML. Almost every runner can write it (Bun, Vitest, Jest through
 *    jest-junit, Playwright, pytest, Go through gotestsum, cargo-nextest,
 *    Maven and Gradle by default, .NET, PHPUnit). The worker gives each
 *    command its own `ORKESTRATOR_TEST_REPORT_DIR` and also reads the default
 *    report folders of the common runners, keeping only files written after
 *    the command started.
 * 2. The test lines the runner printed, when there is no report: Bun, Vitest,
 *    Jest, Playwright's list reporter and `go test` (plain and `-json`) here;
 *    `cargo test`, cargo-nextest, pytest and unittest in
 *    `validation-test-programs.ts`. Tests a runner counted without naming them
 *    are added as rows that stand for a number of tests.
 *
 * A command may have been stopped or have crashed, so a row also says whether all
 * of its file ran, where the runner shows it (`fileComplete`).
 *
 * These functions are embedded in the detached worker via toString(), like
 * `validation-test-counts.ts`, so each must stay self-contained: no imports,
 * no module-level constants, Node built-ins only through `req`. Collection is
 * evidence only; nothing here may change a command's status.
 */
import type {
  ReviewValidationTestCase,
  ReviewValidationTestFile,
} from "@orkestrator/protocol/review-workflow";

import { readValidationArtifact, withValidationArtifact } from "./validation-artifact-read.js";
import { createTestProgramScanner } from "./validation-test-programs.js";

export interface ValidationTestCaseScanner {
  /** Feeds one chunk of stream `stream` (0 stdout, 1 stderr). */
  push(stream: number, chunk: Uint8Array): void;
  finish(): ReviewValidationTestCase[];
  readonly partial: boolean;
  /** After `finish`: a runner said that it ran no test. */
  readonly ranNone: boolean;
  /** After `finish`: some tests ran that the output neither named nor counted. */
  readonly lowerBound: boolean;
}

/** `createPrograms` is passed by the detached collector, where imports do not exist. */
export function createValidationTestCaseScanner(
  createPrograms: typeof createTestProgramScanner = createTestProgramScanner,
): ValidationTestCaseScanner {
  const MAX_CASES = 50_000;
  const MAX_LINE = 8_192;
  const MAX_LOG_LINES = 40;
  const TEST_FILE = /(?:[._](?:test|spec))\.[cm]?[jt]sx?$/;
  // The detached collector evaluates this function from its source. Bun 1.5
  // can lower tagged templates to module helpers that do not travel with it.
  const DURATION = "(\\d+(?:\\.\\d+)?)\\s*(ms|s|m)";
  const decoders = [new TextDecoder(), new TextDecoder()];
  const partial = ["", ""];
  type Case = ReviewValidationTestCase & { full?: string };
  const cases = new Map<string, Case>();
  const states = new Map<string, any>();
  let incomplete = false;
  let lateFailures = 0;
  const programs = createPrograms();
  let ranNone = false;
  let lowerBound = false;
  /** Whether Go was asked to name every test, and whether a package named none. */
  let goVerbose = false;
  let goSilent = false;
  /** The state of the line being read. */
  let current: any;
  /** Tests a runner's own totals hold that it did not name. */
  const unlisted: Case[] = [];
  /**
   * Files a runner is done with, as `runner\0file`: true when that is sure,
   * undefined when its totals may be those of another run.
   */
  const complete = new Map<string, true | undefined>();
  /** The file Bun went on to, by the file whose end only that shows. */
  const followedBy = new Map<string, string>();
  /** By prefix: how often Bun started there, and whether it runs files at the same time. */
  const bunRuns = new Map<string, { count: number; parallel: boolean }>();

  const ms = (value: string | undefined, unit: string | undefined): number | undefined => {
    if (value === undefined) return undefined;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return undefined;
    return Math.round(unit === "s" ? n * 1000 : unit === "m" ? n * 60_000 : n);
  };
  const parts = (text: string, separator: RegExp): string[] =>
    text
      .split(separator)
      .map((part) => part.trim())
      .filter(Boolean);
  const add = (
    runner: string,
    file: string | null,
    path: string[],
    status: "passed" | "failed" | "skipped",
    extra: { durationMs?: number; message?: string; count?: number; full?: string } = {},
  ) => {
    if (path.length === 0) return;
    const name = path[path.length - 1]!;
    const groups = path.slice(0, -1);
    const key = [runner, file ?? "", ...groups, name, extra.count ? "#" + status : ""].join("\0");
    current?.listed.add(key);
    const prior = cases.get(key);
    if (!prior && cases.size >= MAX_CASES) {
      incomplete = true;
      // Preserve some late failures even after exhausting the retry/deduplication map.
      if (status !== "failed" || lateFailures >= 20_000) return;
      lateFailures++;
    }
    const next: Case = { file, groups, name, status, runner };
    const durationMs = extra.durationMs ?? prior?.durationMs;
    if (durationMs !== undefined) next.durationMs = durationMs;
    if (extra.count !== undefined) next.count = extra.count;
    if (extra.full !== undefined) next.full = extra.full;
    const message = extra.message || (status === "failed" ? prior?.message : undefined);
    if (status === "failed" && message) next.message = message.slice(0, 4_000);
    cases.set(key, next);
    return next;
  };
  // What an earlier run of the same file showed says nothing about this one.
  const touch = (runner: string, file: string) => {
    const key = runner + "\0" + file;
    if (current.files.has(key)) return;
    current.files.add(key);
    complete.delete(key);
  };
  const filesOf = (runner: string): string[] =>
    Array.from(current.files as Set<string>).filter((key) => key.startsWith(runner + "\0"));
  // The runner printed its totals, so it is done with every file it named.
  const end = (runner: string) => {
    for (const key of filesOf(runner)) {
      complete.set(key, true);
      current.files.delete(key);
    }
  };
  // Bun prints its first line on the other stream, so what its files and totals
  // show is only noted here, and judged once all output is read (`judgeBun`).
  const bunHeader = (file: string, afterBlank: boolean) => {
    const { bun } = current;
    bun.ended = [];
    // A test may print such a line too, but hardly as Bun does, after a blank one.
    if (afterBlank) for (const open of bun.open.values()) open.next ??= file;
    // Named again, it runs again: what came after it before says nothing now.
    bun.open.delete(file);
    bun.done.delete(file);
    bun.open.set(file, { real: afterBlank, testsBefore: bun.tests, next: undefined });
  };
  const bunTest = () => {
    const { bun } = current;
    bun.tests++;
    if (current.bunFile || bun.ended.length === 0) return;
    // Its file goes on after these totals, so they were those of a run it started.
    bun.nested = true;
    for (const [file, open] of bun.ended) {
      bun.done.delete(file);
      bun.open.set(file, open);
    }
    bun.ended = [];
  };
  /** Closes the files these totals cover. Answers the file that goes on, if one does. */
  const bunEnd = (tests: number, fileCount: number): string | null => {
    const { bun } = current;
    const open: [string, any][] = [...bun.open];
    const real = open.filter(([, entry]) => entry.real);
    if (real.length <= fileCount) {
      bun.ended = open;
      bun.open.clear();
      for (const [file] of open) bun.done.set(file, open.length <= fileCount);
      return null;
    }
    // More files than it ran: a test started this run, and its own file goes on.
    // They are the last ones named, if they hold as many tests as the totals say.
    bun.nested = true;
    bun.ended = [];
    const inner = fileCount > 0 ? real.slice(-fileCount) : [];
    const before = inner[0]?.[1].testsBefore;
    if (before === undefined || bun.tests - before !== tests) return null;
    bun.tests = before;
    const names = new Set(inner.map(([file]) => file));
    for (const file of names) {
      bun.open.delete(file);
      bun.done.set(file, false);
    }
    for (const entry of bun.open.values()) if (names.has(entry.next)) entry.next = undefined;
    return real[real.length - inner.length - 1]![0];
  };
  const judgeBun = (prefix: string) => {
    const { bun } = current;
    const run = bunRuns.get(prefix);
    const single = run?.count === 1 && !bun.nested;
    const serial = single && run?.parallel === false;
    for (const [file, sure] of bun.done)
      complete.set("bun\0" + file, (single && sure) || undefined);
    for (const [file, { next }] of bun.open) {
      const key = "bun\0" + file;
      complete.delete(key);
      // One file after another: the next one starts when this one is done.
      if (!serial || next === undefined) continue;
      complete.set(key, true);
      followedBy.set(key, next);
    }
  };
  const stateFor = (key: string) => {
    let state = states.get(key);
    if (!state) {
      if (states.size >= 64) {
        incomplete = true;
        return undefined;
      }
      state = {
        bunFile: null,
        bunLog: [] as string[],
        vitestFile: null,
        jestFile: null,
        jestStack: [] as string[],
        jestDetails: false,
        goPending: [] as Case[],
        /** Cases named since this runner last printed totals. */
        listed: new Set<string>(),
        /** Files named since this runner last printed totals, in their order. */
        files: new Set<string>(),
        afterBlank: false,
        bunTotals: null as Record<string, number> | null,
        bun: {
          /** Files without totals, in the order Bun last named them. */
          open: new Map<string, { real: boolean; testsBefore: number; next?: string }>(),
          /** Files with totals: whether those count no fewer files than were named. */
          done: new Map<string, boolean>(),
          /** What the last totals closed, until Bun names another file. */
          ended: [] as [string, any][],
          tests: 0,
          /** A test in one of its files ran Bun itself. */
          nested: false,
        },
        playwrightTotals: null as Record<string, number> | null,
        playwrightTests: 0,
        diagnostic: null as { test: Case; lines: string[] } | null,
      };
      states.set(key, state);
    }
    return state;
  };

  // A file total stands only for the tests of that status not listed one by one.
  const withoutListed = (all: Case[]): Case[] => {
    const named = new Map<string, number>();
    const keyOf = (c: Case) => `${c.runner}\0${c.file ?? ""}\0${c.status}`;
    for (const c of all)
      if (c.count === undefined) named.set(keyOf(c), (named.get(keyOf(c)) ?? 0) + 1);
    return all.flatMap((c) => {
      if (c.count === undefined) return [c];
      const count = c.count - (named.get(keyOf(c)) ?? 0);
      return count > 0 ? [{ ...c, count, name: `${count} ${count === 1 ? "test" : "tests"}` }] : [];
    });
  };
  // The totals a runner ends with are what it ran, whatever it named before.
  const settle = (runner: string, totals: Record<"passed" | "failed" | "skipped", number>) => {
    const named = { passed: 0, failed: 0, skipped: 0 };
    const all = Array.from(current.listed as Set<string>, (key) => cases.get(key)).filter(
      (c): c is Case => c?.runner === runner,
    );
    for (const c of withoutListed(all)) named[c.status] += c.count ?? 1;
    current.listed.clear();
    if (totals.passed + totals.failed + totals.skipped === 0) ranNone = true;
    for (const status of ["passed", "failed", "skipped"] as const) {
      const count = totals[status] - named[status];
      if (count > 0 && unlisted.length < 10_000)
        unlisted.push({
          file: null,
          groups: [],
          name: `${count} ${count === 1 ? "test" : "tests"}`,
          status,
          count,
          runner,
        });
    }
  };
  const settlePlaywright = () => {
    const totals = current.playwrightTotals;
    current.playwrightTotals = null;
    if (!totals || Object.keys(totals).length === 0) return;
    const named = Array.from(current.listed as Set<string>, (key) => cases.get(key)).filter(
      (c): c is Case => c?.runner === "playwright" && c.file !== null,
    );
    settle("playwright", {
      passed: (totals.passed ?? 0) + (totals.flaky ?? 0),
      failed: (totals.failed ?? 0) + (totals.interrupted ?? 0),
      skipped: (totals.skipped ?? 0) + (totals["did not run"] ?? 0),
    });
    // It also prints totals when it was stopped, with the tests it never ran.
    const ran = ["passed", "failed", "flaky", "skipped"].reduce(
      (sum, name) => sum + (totals[name] ?? 0),
      0,
    );
    if (ran === current.playwrightTests) {
      end("playwright");
      return;
    }
    // After a failure in a serial group, the tests it skipped are listed too. One
    // that a limit kept from starting is not, and its file could be any of these.
    if (named.length !== current.playwrightTests) return;
    const failing = new Set(named.flatMap((c) => (c.status === "failed" ? [c.file] : [])));
    const skipping = named.filter((c) => c.status === "skipped");
    const skippedFiles = new Set(skipping.map((c) => c.file));
    // As many as were skipped on purpose, so none of those never ran.
    const declared = skipping.filter((c) => !failing.has(c.file)).length <= (totals.skipped ?? 0);
    for (const file of new Set(named.map((c) => c.file))) {
      const key = "playwright\0" + file;
      if (skippedFiles.has(file) && (failing.has(file) || !declared)) continue;
      complete.set(key, skippedFiles.has(file) ? undefined : true);
      current.files.delete(key);
    }
  };

  const line = (raw: string, stream: number) => {
    let text = raw.length > MAX_LINE ? raw.slice(0, MAX_LINE) : raw;
    text = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
    text = text.replace(/\r$/, "");
    if (text.includes("\r")) text = text.slice(text.lastIndexOf("\r") + 1);
    // Turbo and similar wrappers prefix each line with `package:task: `.
    const prefix = /^@?[\w./-]+:[\w:-]+: /.exec(text)?.[0] ?? "";
    const body = text.slice(prefix.length).trimEnd();
    const task = prefix.split(":")[0] ?? "";
    const identifyFile = (file: string) =>
      task && !/^([/\\]|[A-Za-z]:)/.test(file) ? task + "/" + file : file;
    const state = stateFor(stream + "\0" + prefix);
    if (!state) return;
    current = state;
    const afterBlank = state.afterBlank;
    state.afterBlank = body.length === 0;
    if (programs.line(stream, prefix, body)) return;
    const playwrightDetail =
      /^\s*\d+\)\s+(?:\[([^\]]+)\]\s+›\s+)?(\S+?):\d+:\d+\s+›\s+(.+?)(?:\s+─+)?$/.exec(body);
    const jestDetail = state.jestFile ? /^\s*● (.+)$/.exec(body) : null;
    const isJestBoundary =
      /^(?:PASS |FAIL |Test Suites:|Tests:|Snapshots:|Time:|Ran all test suites)/.test(body);
    const diagnostic = state.diagnostic;
    if (diagnostic) {
      if (
        playwrightDetail ||
        jestDetail ||
        isJestBoundary ||
        /^\s*(?:Retry #|\d+ (?:failed|passed|flaky|skipped)\b|attachment #)/.test(body)
      ) {
        state.diagnostic = null;
      } else if (body === "" || /^\s/.test(body)) {
        if (diagnostic.lines.length < MAX_LOG_LINES) {
          diagnostic.lines.push(body.trimEnd());
          const message = diagnostic.lines.join("\n").trim();
          if (message) diagnostic.test.message = message.slice(0, 4_000);
        }
        return;
      } else {
        state.diagnostic = null;
      }
    }
    if (playwrightDetail) {
      const title = [
        ...(playwrightDetail[1] ? [playwrightDetail[1]] : []),
        ...parts(playwrightDetail[3]!, / › /),
      ];
      const key = ["playwright", playwrightDetail[2]!, ...title, ""].join("\0");
      // Listing results may already have recorded a successful retry.
      const existing = cases.get(key);
      const test = existing ?? add("playwright", playwrightDetail[2]!, title, "failed");
      if (test?.status === "failed") state.diagnostic = { test, lines: [] };
      return;
    }
    if (body.length === 0) {
      // A blank line inside a failing Bun test's error is part of the message.
      if (state.bunFile && state.bunLog.length > 0 && state.bunLog.length < MAX_LOG_LINES)
        state.bunLog.push("");
      return;
    }

    // The totals a runner ends with.
    const bunTotal = /^\s*(\d+) (pass|fail|skip|todo)$/.exec(body);
    if (bunTotal) {
      state.bunTotals = { ...state.bunTotals, [bunTotal[2]!]: Number(bunTotal[1]) };
      return;
    }
    if (/^bun test v\d\S* \(/.test(body))
      bunRuns.set(prefix, {
        count: (bunRuns.get(prefix)?.count ?? 0) + 1,
        parallel: body.endsWith(" PARALLEL"),
      });
    const bunRan = /^Ran (\d+) tests? across (\d+) files?\./.exec(body);
    if (bunRan) {
      // A test may run Bun itself, and the file it is in goes on after these totals.
      state.bunFile = bunEnd(Number(bunRan[1]), Number(bunRan[2]));
      const totals = state.bunTotals ?? {};
      state.bunTotals = null;
      state.bunLog = [];
      const skipped = (totals.skip ?? 0) + (totals.todo ?? 0);
      const failed = totals.fail ?? 0;
      const passed = totals.pass ?? 0;
      // Without its count lines there is nothing to divide the total by.
      if (passed + failed + skipped === 0 && Number(bunRan[1]) > 0) lowerBound = true;
      else settle("bun", { passed, failed, skipped });
      return;
    }
    const totalsLine =
      /^Tests:\s+(\d.*), \d+ total$/.exec(body) ?? /^\s*Tests\s{2}(\d.*) \(\d+\)$/.exec(body);
    if (totalsLine) {
      const totals: Record<string, number> = {};
      for (const match of totalsLine[1]!.matchAll(/(\d+) (\w+)/g))
        totals[match[2]!] = Number(match[1]);
      const runner = body.startsWith("Tests:") ? "jest" : "vitest";
      end(runner);
      settle(runner, {
        passed: totals.passed ?? 0,
        failed: totals.failed ?? 0,
        skipped: (totals.skipped ?? 0) + (totals.todo ?? 0) + (totals.pending ?? 0),
      });
      return;
    }
    const playwrightRun = /^Running (\d+) tests? using \d+ workers?\b/.exec(body);
    if (playwrightRun) {
      settlePlaywright();
      state.playwrightTotals = {};
      state.playwrightTests = Number(playwrightRun[1]);
      return;
    }
    if (state.playwrightTotals) {
      const total =
        /^\s{2}(\d+) (failed|interrupted|flaky|skipped|did not run|passed)(?: \([\d.]+\w+\))?$/.exec(
          body,
        );
      if (total) {
        state.playwrightTotals[total[2]!] = Number(total[1]);
        return;
      }
    }
    if (
      /^(?:error: )?(?:No tests found\b|No test files found\b|The following filters did not match any test files|Test filter .* had no matches$)|^Error: No tests found\b|^\?\s+\S+\s+\[no test files\]$/.test(
        body,
      )
    ) {
      ranNone = true;
      return;
    }

    // go test -json
    if (body.startsWith("{") && body.includes('"Action"')) {
      try {
        const event = JSON.parse(body);
        if (
          event &&
          typeof event.Test === "string" &&
          ["pass", "fail", "skip"].includes(event.Action)
        ) {
          goVerbose = true;
          add(
            "go",
            typeof event.Package === "string" ? event.Package : null,
            parts(event.Test, /\//),
            event.Action === "pass" ? "passed" : event.Action === "fail" ? "failed" : "skipped",
            {
              durationMs: ms(String(event.Elapsed ?? ""), "s"),
              full: event.Test,
            },
          );
        }
      } catch {}
      return;
    }

    // Bun: a `file.test.ts:` header, then `(pass) a > b [1.2ms]` lines.
    const header = /^(?:::group::)?(\S.*):$/.exec(body)?.[1];
    if (header && TEST_FILE.test(header)) {
      state.bunFile = identifyFile(header);
      bunHeader(state.bunFile, afterBlank && !/\s/.test(header));
      state.bunLog = [];
      state.vitestFile = state.jestFile = null;
      return;
    }
    const bun = new RegExp("^\\((pass|fail|skip|todo)\\) (.+?)(?: \\[" + DURATION + "\\])?$").exec(
      body,
    );
    if (bun) {
      bunTest();
      const status = bun[1] === "pass" ? "passed" : bun[1] === "fail" ? "failed" : "skipped";
      add("bun", state.bunFile, parts(bun[2]!, / > /), status, {
        durationMs: ms(bun[3], bun[4]),
        message: status === "failed" ? state.bunLog.join("\n").trim() : undefined,
      });
      state.bunLog = [];
      return;
    }

    // Playwright's list reporter.
    const playwright = new RegExp(
      "^\\s*(✓|✘|×|-|°|±)\\s+\\d+\\s+(?:\\[([^\\]]+)\\]\\s+›\\s+)?(\\S+?):\\d+:\\d+\\s+›\\s+(.+?)(?:\\s+\\(" +
        DURATION +
        "\\))?$",
    ).exec(body);
    if (playwright) {
      const symbol = playwright[1]!;
      const title = playwright[4]!.replace(/\s+\(retry #\d+\)$/, "");
      // Even one worker may return to a file it left, so only the totals count.
      touch("playwright", playwright[3]!);
      // One it cut off at its own time limit is listed below the totals, which
      // count it among those that did not run.
      const totals: Record<string, number> = state.playwrightTotals ?? {};
      const cutOff =
        /[✘×]/.test(symbol) &&
        Object.keys(totals).length > 0 &&
        Array.from(state.listed as Set<string>).filter((key) => {
          const known = cases.get(key);
          return known?.runner === "playwright" && known.status === "failed";
        }).length >=
          (totals.failed ?? 0) + (totals.interrupted ?? 0);
      add(
        "playwright",
        playwright[3]!,
        [...(playwright[2] ? [playwright[2]] : []), ...parts(title, / › /)],
        symbol === "✓" || symbol === "±"
          ? "passed"
          : symbol === "-" || symbol === "°" || cutOff
            ? "skipped"
            : "failed",
        { durationMs: ms(playwright[5], playwright[6]) },
      );
      return;
    }

    // Vitest: file lines with totals, `file > describe > test` lines, and
    // indented test lines under the last file.
    const vitestFile =
      /^\s*(✓|√|❯|×|✗|↓)\s+(?:\|[^|]+\|\s+)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\s+\((\d+) tests?((?:\s*\|\s*\d+ \w+)*)\)/.exec(
        body,
      );
    if (vitestFile) {
      const file = identifyFile(vitestFile[2]!);
      touch("vitest", file);
      // Printed when the file is done. One with a project's name may still have
      // to run in another project.
      if (!/^\s*\S+\s+\|/.test(body)) complete.set("vitest\0" + file, true);
      state.vitestFile = file;
      state.bunFile = state.jestFile = null;
      const counts: Record<string, number> = {};
      for (const match of (vitestFile[4] ?? "").matchAll(/(\d+) (\w+)/g))
        counts[match[2]!] = (counts[match[2]!] ?? 0) + Number(match[1]);
      const total = Number(vitestFile[3]);
      const failed = counts.failed ?? 0;
      const skipped = (counts.skipped ?? 0) + (counts.todo ?? 0);
      const passed = Math.max(0, total - failed - skipped);
      for (const [status, count] of [
        ["passed", passed],
        ["failed", failed],
        ["skipped", skipped],
      ] as const) {
        if (count > 0)
          add("vitest", file, [`${count} ${count === 1 ? "test" : "tests"}`], status, { count });
      }
      return;
    }
    const vitestTest = new RegExp(
      "^\\s*(?:(✓|√|×|✗|↓)|FAIL)\\s+(?:\\|[^|]+\\|\\s+)?(\\S+\\.(?:test|spec)\\.[cm]?[jt]sx?)\\s+>\\s+(.+?)(?:\\s+" +
        DURATION +
        ")?$",
    ).exec(body);
    if (vitestTest) {
      const symbol = vitestTest[1];
      const status =
        !symbol || symbol === "×" || symbol === "✗"
          ? "failed"
          : symbol === "↓"
            ? "skipped"
            : "passed";
      const file = identifyFile(vitestTest[2]!);
      touch("vitest", file);
      add("vitest", file, parts(vitestTest[3]!, / > /), status, {
        durationMs: ms(vitestTest[4], vitestTest[5]),
      });
      return;
    }
    if (state.vitestFile) {
      const nested = new RegExp("^\\s{2,}(✓|√|×|✗|↓)\\s+(.+?)(?:\\s+" + DURATION + ")?$").exec(
        body,
      );
      if (nested) {
        const symbol = nested[1]!;
        const status =
          symbol === "×" || symbol === "✗" ? "failed" : symbol === "↓" ? "skipped" : "passed";
        add("vitest", state.vitestFile, parts(nested[2]!, / > /), status, {
          durationMs: ms(nested[3], nested[4]),
        });
        return;
      }
    }

    // Jest: `PASS file` / `FAIL file`, then verbose lines nested by indent,
    // then `● describe › test` failure details.
    const jestFile = /^(PASS|FAIL)\s+(.*\s)?(\S+\.[cm]?[jt]sx?)(?:\s+\([\d.]+\s*m?s\))?$/.exec(
      body,
    );
    if (jestFile) {
      const file = identifyFile(jestFile[3]!);
      state.jestFile = file;
      touch("jest", file);
      // As for Vitest, unless a project's name stands before the file.
      if (!jestFile[2]?.trim()) complete.set("jest\0" + file, true);
      state.jestStack = [];
      state.jestDetails = false;
      state.bunFile = state.vitestFile = null;
      return;
    }
    if (state.jestFile) {
      if (jestDetail) {
        state.jestDetails = true;
        if (!/^(?:Console|Test suite failed to run)\b/.test(jestDetail[1]!)) {
          const test = add("jest", state.jestFile, parts(jestDetail[1]!, / › /), "failed");
          if (test) state.diagnostic = { test, lines: [] };
        }
        return;
      }
      if (!state.jestDetails) {
        const test = new RegExp(
          "^(\\s+)(✓|√|✕|×|○|✎)\\s+(.+?)(?:\\s+\\(" + DURATION + "\\))?$",
        ).exec(body);
        if (test) {
          const level = Math.max(0, Math.floor((test[1]!.length - 2) / 2));
          const symbol = test[2]!;
          const status =
            symbol === "✕" || symbol === "×"
              ? "failed"
              : symbol === "○" || symbol === "✎"
                ? "skipped"
                : "passed";
          add(
            "jest",
            state.jestFile,
            [...state.jestStack.slice(0, level), test[3]!.replace(/^(?:skipped|todo) /, "")],
            status,
            { durationMs: ms(test[4], test[5]) },
          );
          return;
        }
        const describe = /^(\s{2,})(\S.*)$/.exec(body);
        if (describe) {
          const level = Math.floor((describe[1]!.length - 2) / 2);
          if (level < 8) {
            state.jestStack = state.jestStack.slice(0, level);
            state.jestStack[level] = describe[2]!;
          }
          return;
        }
      }
    }

    // go test: `--- PASS: TestX/sub (0.01s)`; the package follows in `ok pkg`.
    const goTest = /^\s*--- (PASS|FAIL|SKIP): (\S+) \((\d+(?:\.\d+)?)s\)$/.exec(body);
    const goPending: Case[] = state.goPending;
    if (/^=== RUN\s/.test(body)) {
      goVerbose = true;
      return;
    }
    if (goTest) {
      if (goTest[1] === "PASS") goVerbose = true;
      if (goPending.length < MAX_CASES)
        goPending.push({
          file: null,
          groups: [],
          name: goTest[2]!,
          status: goTest[1] === "PASS" ? "passed" : goTest[1] === "FAIL" ? "failed" : "skipped",
          durationMs: ms(goTest[3], "s"),
          runner: "go",
        });
      else {
        incomplete = true;
        if (goTest[1] === "FAIL")
          add("go", task || null, parts(goTest[2]!, /\//), "failed", { full: goTest[2] });
      }
      return;
    }
    const goPackage = /^(?:ok|FAIL)\s+(\S+)\s+(?:[\d.]+s|\(cached\)|\[)/.exec(body);
    if (goPackage) {
      if (/\[no tests to run\]/.test(body)) ranNone = true;
      else goSilent = true;
    }
    if (goPackage && goPending.length > 0) {
      for (const pending of goPending.splice(0))
        add("go", goPackage[1]!, parts(pending.name, /\//), pending.status, {
          durationMs: pending.durationMs,
          full: pending.name,
        });
      return;
    }

    // Bun's TTY form, and what a failing Bun test printed before its line.
    if (state.bunFile) {
      const tty = new RegExp("^(✓|✗|»|✎) (.+?)(?: \\[" + DURATION + "\\])?$").exec(body);
      if (tty) {
        bunTest();
        const status = tty[1] === "✓" ? "passed" : tty[1] === "✗" ? "failed" : "skipped";
        add("bun", state.bunFile, parts(tty[2]!, / > /), status, {
          durationMs: ms(tty[3], tty[4]),
          message: status === "failed" ? state.bunLog.join("\n").trim() : undefined,
        });
        state.bunLog = [];
        return;
      }
      state.bunLog.push(body);
      if (state.bunLog.length > MAX_LOG_LINES) state.bunLog.shift();
    }
  };

  return {
    get partial() {
      return incomplete;
    },
    get ranNone() {
      return ranNone;
    },
    get lowerBound() {
      return lowerBound;
    },
    push(stream, chunk) {
      const lines = (partial[stream] + decoders[stream]!.decode(chunk, { stream: true })).split(
        "\n",
      );
      partial[stream] = (lines.pop() ?? "").slice(-MAX_LINE);
      for (const text of lines) line(text, stream);
    },
    finish() {
      partial.forEach((rest, stream) => {
        const text = rest + decoders[stream]!.decode();
        if (text) line(text, stream);
      });
      partial[0] = partial[1] = "";
      for (const [key, state] of states) {
        current = state;
        settlePlaywright();
        const prefix = key.split("\0")[1] ?? "";
        judgeBun(prefix);
        const task = prefix.split(":")[0] || null;
        for (const pending of state.goPending.splice(0))
          add("go", task, parts(pending.name, /\//), pending.status, {
            durationMs: pending.durationMs,
            full: pending.name,
          });
      }
      const all = Array.from(cases.values());
      // A Go test that has subtests reports its own line too; it is a group.
      const goParents = new Set<string>();
      const goParentsWithFailures = new Set<string>();
      for (const c of all) {
        if (c.runner !== "go" || !c.full) continue;
        const segments = c.full.split("/");
        for (let i = 1; i < segments.length; i++) {
          const key = `${c.file ?? ""}\0${segments.slice(0, i).join("/")}`;
          goParents.add(key);
          if (c.status === "failed") goParentsWithFailures.add(key);
        }
      }
      const isGoParent = (c: Case) =>
        c.runner === "go" && c.full !== undefined && goParents.has(`${c.file ?? ""}\0${c.full}`);
      const named = all.filter(
        (c) =>
          !(
            isGoParent(c) &&
            (c.status !== "failed" || goParentsWithFailures.has(`${c.file ?? ""}\0${c.full}`))
          ),
      );
      // Without `-v`, Go prints only the packages and the tests that failed. A
      // package without tests beside one that passed is therefore no zero.
      if (goSilent && !goVerbose) lowerBound = true;
      const ended = programs.finish();
      ranNone ||= ended.ranNone;
      lowerBound ||= ended.lowerBound;
      const byProgram = new Map<string, ReviewValidationTestCase>();
      for (const { scope, test } of ended.cases)
        byProgram.set([scope, test.file ?? "", ...test.groups, test.name].join("\0"), test);
      return [
        // Go names packages, never files.
        ...withoutListed(named).map(({ full: _full, ...test }) => {
          if (test.file === null || test.runner === "go") return test;
          const key = test.runner + "\0" + test.file;
          const fileComplete = complete.has(key) ? complete.get(key) : false;
          if (fileComplete === undefined) return test;
          const nextFile = followedBy.get(key);
          return { ...test, fileComplete, ...(nextFile === undefined ? {} : { nextFile }) };
        }),
        ...unlisted,
        ...byProgram.values(),
      ];
    },
  };
}

/**
 * Reads the `<testcase>` elements of one JUnit XML document. `onEnd` says whether
 * the document was written to its end: its root and everything in it are closed.
 */
export function parseJUnitXml(
  xml: string,
  maxCases = 50_000,
  onCase?: (test: ReviewValidationTestCase) => void,
  onEnd?: (whole: boolean) => void,
): ReviewValidationTestCase[] {
  const cases: ReviewValidationTestCase[] = [];
  const decode = (text: string) =>
    text.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|(lt|gt|amp|quot|apos));/g, (_, dec, hex, named) => {
      if (named)
        return ({ lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" } as Record<string, string>)[
          named
        ]!;
      const code = dec ? Number(dec) : parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    });
  const attributes = (source: string) => {
    const result: Record<string, string> = {};
    for (const match of source.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g))
      result[match[1]!] = decode(match[2] ?? match[3] ?? "");
    return result;
  };
  // Element text: entities decoded outside CDATA sections, kept as written inside.
  const text = (source: string) => {
    let result = "";
    let last = 0;
    for (const match of source.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)) {
      result += decode(source.slice(last, match.index).replace(/<[^>]*>/g, "")) + match[1];
      last = match.index! + match[0].length;
    }
    return result + decode(source.slice(last).replace(/<[^>]*>/g, ""));
  };
  const pathLike = (value: string) =>
    /[/\\]/.test(value) ||
    /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|cs|php|swift|exs?|feature)$/i.test(value);
  const suites: Array<Record<string, string>> = [];
  /** The attributes of `<testsuites>`, and how many of those are still open. */
  let root: Record<string, string> | undefined;
  let openRoots = 0;
  let sawRoot = false;
  let current: {
    attrs: Record<string, string>;
    status: string;
    message?: string;
    /** It says itself why it was skipped. */
    declared?: boolean;
  } | null = null;
  let capture: { start: number; attrs: Record<string, string> } | null = null;
  const tag = /<(\/?)([A-Za-z_][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/y;
  let index = 0;
  const finish = (
    attrs: Record<string, string>,
    status: string,
    message?: string,
    declared = false,
  ) => {
    if (cases.length >= maxCases) return;
    const outer = suites[0];
    // Two ways to report a file that was left partway. Bun adds a failure of this
    // name, which no test had. Playwright lists what it never ran as skipped,
    // without a time and without the note a skip in the code gets. Other runners
    // may leave the time out of any skip, so its report has to look like its own.
    const interrupted =
      attrs.name === "(interrupted)" && message === "interrupted while still running";
    if (interrupted) status = "skipped";
    const byPlaywright =
      root?.id !== undefined &&
      outer?.hostname !== undefined &&
      outer.timestamp !== undefined &&
      attrs.classname === outer.name;
    const partway =
      interrupted ||
      (byPlaywright && status === "skipped" && attrs.time === undefined && !declared);
    const suiteFile = [...suites].reverse().find((suite) => suite.file)?.file;
    let file: string | null = attrs.file || suiteFile || null;
    let fromSuiteName = false;
    if (!file && outer?.name && pathLike(outer.name)) {
      file = outer.name;
      fromSuiteName = true;
    }
    if (!file) file = attrs.classname || outer?.name || null;
    const groups = suites
      .slice(1)
      .map((suite) => suite.name ?? "")
      .filter((name) => name && name !== file);
    if (fromSuiteName && suites.length === 1 && attrs.classname && attrs.classname !== file)
      groups.unshift(attrs.classname);
    const titles = (attrs.name ?? "")
      .split(/ › /)
      .map((part) => part.trim())
      .filter(Boolean);
    if (titles.length === 0) titles.push("(unnamed)");
    const seconds = Number(attrs.time);
    const testCase: ReviewValidationTestCase = {
      file,
      groups: [...groups, ...titles.slice(0, -1)],
      name: titles[titles.length - 1]!,
      status: status as ReviewValidationTestCase["status"],
      runner: "junit",
    };
    if (attrs.time !== undefined && Number.isFinite(seconds) && seconds >= 0)
      testCase.durationMs = Math.round(seconds * 1000);
    if (status === "failed" && message) testCase.message = message.trim();
    if (partway) testCase.fileComplete = false;
    if (onCase) onCase(testCase);
    else cases.push(testCase);
  };
  while (index < xml.length) {
    const open = xml.indexOf("<", index);
    if (open < 0) break;
    const skip = (start: string, end: string) => {
      if (!xml.startsWith(start, open)) return false;
      const close = xml.indexOf(end, open + start.length);
      index = close < 0 ? xml.length : close + end.length;
      return true;
    };
    if (skip("<![CDATA[", "]]>") || skip("<!--", "-->") || skip("<?", "?>") || skip("<!", ">"))
      continue;
    tag.lastIndex = open;
    const match = tag.exec(xml);
    if (!match) {
      index = open + 1;
      continue;
    }
    index = tag.lastIndex;
    const [, closing, name, source, selfClosing] = match;
    if (name === "testsuites") {
      sawRoot = true;
      if (closing) openRoots--;
      else {
        root = attributes(source!);
        if (!selfClosing) openRoots++;
      }
    } else if (name === "testsuite") {
      sawRoot = true;
      if (closing) suites.pop();
      else if (!selfClosing) suites.push(attributes(source!));
    } else if (name === "testcase") {
      if (closing) {
        if (current) finish(current.attrs, current.status, current.message, current.declared);
        current = null;
      } else if (selfClosing) finish(attributes(source!), "passed");
      else current = { attrs: attributes(source!), status: "passed" };
    } else if (current && (name === "failure" || name === "error")) {
      current.status = "failed";
      if (closing) {
        if (capture) {
          const body = text(xml.slice(capture.start, open)).trim();
          const heading = (capture.attrs.message ?? "").trim();
          current.message =
            !heading || body.includes(heading) ? body || heading : `${heading}\n${body}`;
          capture = null;
        }
      } else {
        const attrs = attributes(source!);
        if (selfClosing) current.message = attrs.message ?? current.message;
        else capture = { start: index, attrs };
      }
    } else if (current && name === "skipped" && !closing) {
      if (current.status !== "failed") current.status = "skipped";
      if (attributes(source!).message) current.declared = true;
    } else if (current && name === "property" && !closing) {
      if (/^(?:skip|fixme)$/.test(attributes(source!).name ?? "")) current.declared = true;
    }
  }
  onEnd?.(sawRoot && openRoots === 0 && suites.length === 0 && current === null);
  return cases;
}

/**
 * Bounded report discovery, shared by the before-command snapshot and the
 * post-exit collector. A missing default directory is normal.
 */
export function scanValidationReportFiles(
  root: string,
  cwd: string,
  reportDir: string | null,
  req: (id: string) => any,
): { files: string[]; partial: boolean } {
  const fs = req("node:fs");
  const path = req("node:path");
  const files = new Set<string>();
  const seenDirectories = new Set<string>();
  let partial = false;
  let inspected = 0;
  const walk = (directory: string, depth: number, pattern: RegExp) => {
    if (seenDirectories.has(directory)) return;
    if (inspected >= 10_000) {
      partial = true;
      return;
    }
    let handle;
    try {
      if (directory !== root && !directory.startsWith(root + path.sep)) return;
      if (fs.realpathSync(directory) !== directory) return;
      handle = fs.opendirSync(directory);
      seenDirectories.add(directory);
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (++inspected > 10_000 || files.size >= 200) {
          partial = true;
          break;
        }
        const full = path.join(directory, entry.name);
        if (entry.isFile() && pattern.test(entry.name)) files.add(full);
        else if (entry.isDirectory() && depth > 0 && !["node_modules", ".git"].includes(entry.name))
          walk(full, depth - 1, pattern);
      }
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""))
        partial = true;
    } finally {
      try {
        handle?.closeSync();
      } catch {}
    }
  };
  if (reportDir) walk(reportDir, 4, /\.xml$/i);
  else {
    for (const [folder, depth] of [
      ["target/surefire-reports", 1],
      ["target/failsafe-reports", 1],
      ["build/test-results", 3],
      ["test-results", 1],
      ["reports", 1],
    ] as const)
      walk(path.join(cwd, folder), depth, /\.xml$/i);
    walk(cwd, 0, /^(?:TEST-.+|.*junit.*|test-results?|report)\.xml$/i);
  }
  return { files: Array.from(files).sort(), partial };
}

/** Identifies unchanged default reports without relying on wall clock precision. */
export function validationReportStamp(
  file: string,
  info: { dev: number; ino: number; size: number; ctimeMs: number; mtimeMs: number },
  req: (id: string) => any,
): string {
  return req("node:crypto")
    .createHash("sha256")
    .update(JSON.stringify([file, info.dev, info.ino, info.size, info.ctimeMs, info.mtimeMs]))
    .digest("base64url");
}

export interface CollectValidationTestsOptions {
  reportDir: string;
  cwd: string;
  root: string;
  defaultReportSnapshot?: string[] | null;
  finishedAtMs?: number;
  /** What `validation-test-counts.ts` knows of the whole command. */
  emptyRun?: boolean;
  mayBePartial?: boolean;
  consoleCases:
    | ReviewValidationTestCase[]
    | (() => {
        tests: ReviewValidationTestCase[];
        partial: boolean;
        ranNone?: boolean;
        lowerBound?: boolean;
      });
  parseJUnit: typeof parseJUnitXml;
  maxArtifactBytes?: number;
  withArtifact?: typeof withValidationArtifact;
  readArtifact?: typeof readValidationArtifact;
  scanReports?: typeof scanValidationReportFiles;
  reportStamp?: typeof validationReportStamp;
}

/** Count every readable case and retain a bounded, failure-first list. */
export function collectValidationTests(
  options: CollectValidationTestsOptions,
  req: (id: string) => any,
): ReviewValidationTestFile | null {
  const withArtifact = options.withArtifact ?? withValidationArtifact;
  const readArtifact = options.readArtifact ?? readValidationArtifact;
  const fs = req("node:fs");
  const path = req("node:path");
  const MAX_TESTS = 20_000;
  const MAX_MESSAGES = 1_000;
  // REVIEW_VALIDATION_TEST_SUMMARY_FILES_MAX and its size; the record keeps these.
  const MAX_FILES = 200;
  const MAX_FILES_BYTES = 8 * 1024;
  const MAX_FILE_BYTES = 32 * 1024 * 1024;
  const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
  // Reserve space for the summary, omitted count and enclosing JSON.
  const maxTestsBytes = (options.maxArtifactBytes ?? 16 * 1024 * 1024) - 1024 - MAX_FILES_BYTES;
  const root = fs.realpathSync(options.root);
  const cwd = path.resolve(root, path.relative(options.root, options.cwd));
  const reportDir = path.resolve(root, path.relative(options.root, options.reportDir));
  const inside = (file: string) => file === root || file.startsWith(root + path.sep);
  const clip = (value: string, max: number) => {
    const clean = value.replace(/\0/g, "");
    return clean.length <= max ? clean : clean.slice(0, max - 1) + "…";
  };
  const summary: ReviewValidationTestFile["summary"] = {
    passed: 0,
    failed: 0,
    skipped: 0,
    source: "junit",
  };
  type Kept = { test: ReviewValidationTestCase; bytes: number; order: number };
  const failed: Kept[] = [];
  const other: Kept[] = [];
  let failedBytes = 0;
  let otherBytes = 0;
  let messages = 0;
  let order = 0;
  const FILE = /^(?!.*\.rs$)(?:.*\/.*\.\w+|\S+\.(?:py|rb|php|exs|[cm]?[jt]sx?)|\S+_test\.go)$/;
  const files = new Map<string, { passed: number; failed: number; skipped: number }>();
  let filesOmitted = false;
  const nameOf = (file: string | null) => (file === null ? null : clip(file, 1_024) || null);
  /**
   * Files with a row that says they were left partway. Such a row may be left out
   * below, so in the end every row of the file says so.
   */
  const partway = new Set<string>();
  const record = (test: ReviewValidationTestCase) => {
    const name = nameOf(test.file);
    if (name !== null && test.fileComplete === false) partway.add(name);
    const count = Number.isSafeInteger(test.count) && test.count! > 0 ? test.count! : 1;
    summary[test.status] = Math.min(Number.MAX_SAFE_INTEGER, summary[test.status] + count);
    // Rust names sources by crate, and a class is not a file: neither says
    // which file of the repository ran.
    const source = test.file?.replace(/\\/g, "/");
    if (source && source.length <= 1_024 && FILE.test(source)) {
      const counts = files.get(source) ?? { passed: 0, failed: 0, skipped: 0 };
      counts[test.status] += count;
      files.set(source, counts);
    } else {
      filesOmitted = true;
    }
    order++;
    const isFailure = test.status === "failed";
    const target = isFailure ? failed : other;
    if (target.length >= MAX_TESTS) return;
    const groups = test.groups.map((group) => clip(group, 500)).filter(Boolean);
    const bounded: ReviewValidationTestCase = {
      file: name,
      groups:
        groups.length > 8
          ? [...groups.slice(0, 7), clip(groups.slice(7).join(" > "), 500)]
          : groups,
      name: clip(test.name, 500) || "(unnamed)",
      status: test.status,
      runner: clip(test.runner, 32),
    };
    if (Number.isSafeInteger(test.durationMs) && test.durationMs! >= 0)
      bounded.durationMs = test.durationMs;
    if (test.count !== undefined) bounded.count = count;
    if (test.fileComplete !== undefined) bounded.fileComplete = test.fileComplete;
    if (test.nextFile !== undefined) bounded.nextFile = clip(test.nextFile, 1_024);
    if (test.cleanupOpen) bounded.cleanupOpen = true;
    if (isFailure && test.message && messages < MAX_MESSAGES)
      bounded.message = clip(test.message, 4_000);
    // Any row may still be marked as partway.
    const sizeOf = () => Buffer.byteLength(JSON.stringify({ ...bounded, fileComplete: false })) + 1;
    let bytes = sizeOf();
    const usedBytes = isFailure ? failedBytes : otherBytes;
    if (usedBytes + bytes > maxTestsBytes && bounded.message) {
      delete bounded.message;
      bytes = sizeOf();
    }
    if (usedBytes + bytes > maxTestsBytes) return;
    if (bounded.message) messages++;
    if (isFailure) failedBytes += bytes;
    else otherBytes += bytes;
    target.push({ test: bounded, bytes, order });
  };
  const scanReports = options.scanReports ?? scanValidationReportFiles;
  const reportStamp = options.reportStamp ?? validationReportStamp;
  let reports = scanReports(root, cwd, reportDir, req);
  let defaultSnapshot: Set<string> | undefined;
  let partial = reports.partial;
  // Explicit per-command reports take precedence over shared runner defaults.
  if (reports.files.length === 0 && !partial) {
    if (options.defaultReportSnapshot) {
      defaultSnapshot = new Set(options.defaultReportSnapshot);
      reports = scanReports(root, cwd, null, req);
      partial = reports.partial;
    } else if (options.defaultReportSnapshot === null) {
      partial = true;
    }
  }
  let totalBytes = 0;
  for (const file of reports.files) {
    const xml = withArtifact(
      file,
      Math.min(MAX_FILE_BYTES, MAX_TOTAL_BYTES - totalBytes),
      req,
      (fd, info) => {
        if (
          defaultSnapshot &&
          (defaultSnapshot.has(reportStamp(file, info, req)) ||
            (options.finishedAtMs !== undefined &&
              Math.max(info.mtimeMs, info.ctimeMs) > options.finishedAtMs + 1))
        )
          return "";
        totalBytes += info.size;
        return readArtifact(fs, fd, info.size)?.toString("utf8") ?? null;
      },
    );
    if (xml === null) {
      partial = true;
      continue;
    }
    if (!/<testcase\b/.test(xml)) continue;
    const reporterCwd = withArtifact(file + ".cwd", 4096, req, (fd, info) =>
      readArtifact(fs, fd, info.size)?.toString("utf8"),
    );
    // A suite a test started in a folder of its own, often to see it fail. Its
    // tests are not this project's.
    if (typeof reporterCwd === "string" && path.isAbsolute(reporterCwd) && !inside(reporterCwd)) {
      continue;
    }
    const base =
      typeof reporterCwd === "string" && path.isAbsolute(reporterCwd) && inside(reporterCwd)
        ? reporterCwd
        : cwd;
    const reported = new Set<string>();
    const onCase = (test: ReviewValidationTestCase) => {
      if (test.file && (path.isAbsolute(test.file) || /[/\\]|\.[a-z]{1,6}$/i.test(test.file))) {
        const native = test.file.replace(/\\/g, path.sep);
        const resolved = path.resolve(base, native);
        if (inside(resolved)) test.file = path.relative(root, resolved).split(path.sep).join("/");
      }
      record(test);
      const name = nameOf(test.file);
      if (name !== null) reported.add(name);
    };
    options.parseJUnit(xml, Infinity, onCase, (whole) => {
      // Its runner was stopped while it wrote this.
      if (!whole) for (const name of reported) partway.add(name);
    });
  }
  let ranNone = false;
  if (order === 0) {
    summary.source = "output";
    const output: ReturnType<
      Exclude<CollectValidationTestsOptions["consoleCases"], ReviewValidationTestCase[]>
    > =
      typeof options.consoleCases === "function"
        ? options.consoleCases()
        : { tests: options.consoleCases, partial: false };
    partial ||= output.partial;
    for (const test of output.tests) record(test);
    // No count and "no tests" are different answers: only a runner that said
    // it ran none leaves a summary of zeros.
    if (output.lowerBound && order > 0) summary.lowerBound = true;
    // The worker also knows the whole command (`validation-test-counts.ts`): an
    // empty part beside one without a count is no zero.
    ranNone =
      !output.lowerBound &&
      (options.emptyRun === true || (output.ranNone === true && options.mayBePartial !== true));
  }
  if (partial) summary.partial = true;
  if (order === 0 && !partial && !ranNone) return null;

  if (files.size > 0) {
    let bytes = 0;
    summary.files = [];
    const ordered = Array.from(files).sort(
      (a, b) => Number(b[1].failed > 0) - Number(a[1].failed > 0),
    );
    for (const [file, counts] of ordered) {
      const row: NonNullable<typeof summary.files>[number] = [
        file,
        counts.passed,
        counts.failed,
        counts.skipped,
      ];
      const size = Buffer.byteLength(JSON.stringify(row)) + 1;
      if (summary.files.length >= MAX_FILES || bytes + size > MAX_FILES_BYTES) {
        filesOmitted = true;
        break;
      }
      bytes += size;
      summary.files.push(row);
    }
    if (filesOmitted) summary.filesOmitted = true;
  }

  const kept = failed;
  let used = failedBytes;
  for (const candidate of other) {
    if (kept.length >= MAX_TESTS) break;
    if (used + candidate.bytes > maxTestsBytes) continue;
    kept.push(candidate);
    used += candidate.bytes;
  }
  const tests = kept.sort((a, b) => a.order - b.order).map(({ test }) => test);
  for (const test of tests)
    if (test.file !== null && partway.has(test.file)) test.fileComplete = false;
  const counted = summary.passed + summary.failed + summary.skipped;
  const listed = tests.reduce((sum, test) => sum + (test.count ?? 1), 0);
  const omitted = Math.min(Number.MAX_SAFE_INTEGER, counted - listed);
  return { version: 1, summary, tests, omitted };
}
