/**
 * Counts the tests of runners that end each test program with its own totals:
 * `cargo test`, cargo-nextest, Python's unittest and pytest.
 *
 * One command can run many such programs (a Rust crate has one per target and
 * one for its doc tests), and each may name every test, only the failures, or
 * none. The totals a program prints are what it ran, so tests it did not name
 * are added as rows that stand for a number of tests. A total is never worked
 * out from anything else: when a program ends without one, the count is marked
 * as a lower bound.
 *
 * Embedded in the detached collector via toString(), like
 * `validation-test-cases.ts`, so it must stay self-contained.
 */
import type {
  ReviewValidationTestCase,
  ReviewValidationTestStatus,
} from "@orkestrator/protocol/review-workflow";

/** One row, and what keeps equal names of different programs apart. */
export interface ProgramTestCase {
  test: ReviewValidationTestCase;
  scope: string;
}

export interface TestProgramScanner {
  /** Reads one line; true when it belonged to one of these runners. */
  line(stream: number, prefix: string, body: string): boolean;
  finish(): {
    cases: ProgramTestCase[];
    /** A runner said that it ran no test. */
    ranNone: boolean;
    /** A program ended without saying how many tests it ran. */
    lowerBound: boolean;
  };
}

export function createTestProgramScanner(): TestProgramScanner {
  const MAX_CASES = 50_000;
  const MAX_PROGRAMS = 5_000;
  const MAX_MESSAGE_LINES = 40;
  type Status = ReviewValidationTestStatus;
  type Totals = Record<Status, number>;
  interface Program {
    runner: string;
    scope: string;
    file: string | null;
    /** By name path, so a test reported twice by one program is one test. */
    tests: Map<string, ReviewValidationTestCase>;
    totals?: Totals;
    /** It said it was starting, so it owes totals even when it named no test. */
    started?: boolean;
    /** In what `--show-output` prints of the tests that passed. */
    successes?: boolean;
    /** Its totals leave out tests of the same file, which another program runs. */
    unsure?: boolean;
    /** It printed its totals without running every test it had collected. */
    stopped?: boolean;
    /** unittest: its classes in the order they ran, and whether each test named there got a verdict. */
    classes?: Map<string, boolean>;
  }
  interface CargoHeader {
    id: string;
    source: string | null;
    crate: string | null;
  }
  const programs: Program[] = [];
  const states = new Map<string, any>();
  let kept = 0;
  let ranNone = false;
  let lowerBound = false;

  const parts = (text: string, separator: string): string[] =>
    text
      .split(separator)
      .map((part) => part.trim())
      .filter(Boolean);
  const open = (runner: string, file: string | null = null): Program => {
    const program: Program = {
      runner,
      scope: runner + "#" + programs.length,
      file,
      tests: new Map(),
    };
    if (programs.length < MAX_PROGRAMS) programs.push(program);
    else lowerBound = true;
    return program;
  };
  const note = (
    program: Program,
    file: string | null,
    path: string[],
    status: Status,
    extra: { durationMs?: number; message?: string } = {},
  ): ReviewValidationTestCase | undefined => {
    if (path.length === 0) return undefined;
    const key = [file ?? "", ...path].join("\0");
    const prior = program.tests.get(key);
    if (!prior && ++kept > MAX_CASES) {
      // Its program's totals still count it.
      if (!program.totals) lowerBound = true;
      return undefined;
    }
    const test: ReviewValidationTestCase = {
      file,
      groups: path.slice(0, -1),
      name: path[path.length - 1]!,
      status,
      runner: program.runner,
    };
    const durationMs = extra.durationMs ?? prior?.durationMs;
    if (durationMs !== undefined) test.durationMs = durationMs;
    const message = extra.message || (status === "failed" ? prior?.message : undefined);
    if (message) test.message = message.slice(0, 4_000);
    program.tests.set(key, test);
    return test;
  };
  const listed = (program: Program): Totals => {
    const totals: Totals = { passed: 0, failed: 0, skipped: 0 };
    for (const test of program.tests.values()) totals[test.status]++;
    return totals;
  };
  const stateFor = (key: string, create: () => any) => {
    let state = states.get(key);
    if (!state) {
      if (states.size >= 256) {
        lowerBound = true;
        return undefined;
      }
      state = create();
      states.set(key, state);
    }
    return state;
  };

  // ---------------------------------------------------------------- cargo test
  // Cargo prints `Running …` on stderr and the test program prints its tests
  // on stdout, so the two are matched by their order once the output ended.
  const cargoFor = (prefix: string) =>
    stateFor("cargo\0" + prefix, () => ({
      headers: [] as CargoHeader[],
      programs: [] as { program: Program; header?: CargoHeader }[],
      current: [undefined, undefined] as ({ program: Program } | undefined)[],
      lastHeader: [undefined, undefined] as (CargoHeader | undefined)[],
    }));
  const cargoOpen = (cargo: any, stream: number): Program => {
    const entry = { program: open("cargo"), header: cargo.lastHeader[stream] };
    cargo.lastHeader[stream] = undefined;
    cargo.programs.push(entry);
    cargo.current[stream] = entry;
    return entry.program;
  };
  const cargoLine = (stream: number, prefix: string, body: string): boolean => {
    const running = /^\s*Running (?:(?:unittests|benches) )?(\S+\.rs) \((.+)\)$/.exec(body);
    const loose = running ? null : /^\s*Running (?:unittests )?(\S+\.rs)\b/.exec(body);
    const doc = running || loose ? null : /^\s*Doc-tests (\S+)$/.exec(body);
    if (running || loose || doc) {
      const cargo = cargoFor(prefix);
      if (!cargo) return true;
      const binary = running?.[2] ?? "";
      const header: CargoHeader = {
        id: body.trim(),
        source: running?.[1] ?? loose?.[1] ?? null,
        // `target/debug/deps/shelf-1f02959132b88779`, the crate or test target.
        crate: doc?.[1] ?? /([^/\\]+?)-[0-9a-f]{8,}(?:\.exe)?$/.exec(binary)?.[1] ?? null,
      };
      cargo.headers.push(header);
      cargo.lastHeader[stream] = header;
      cargo.current[stream] = undefined;
      return true;
    }
    if (/^running \d+ tests?$/.test(body)) {
      const cargo = cargoFor(prefix);
      if (cargo) cargoOpen(cargo, stream).started = true;
      return true;
    }
    const result =
      /^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; \d+ measured\b/.exec(
        body,
      );
    if (result) {
      const cargo = cargoFor(prefix);
      if (!cargo) return true;
      const program = cargo.current[stream]?.program ?? cargoOpen(cargo, stream);
      program.totals = {
        passed: Number(result[1]),
        failed: Number(result[2]),
        skipped: Number(result[3]),
      };
      cargo.current[stream] = undefined;
      return true;
    }
    const test = /^test (.+?) \.\.\. (ok|FAILED|ignored)\b/.exec(body);
    const section = test ? null : /^(successes|failures):$/.exec(body);
    if (section) {
      const program: Program | undefined = states.get("cargo\0" + prefix)?.current[stream]?.program;
      if (program) program.successes = section[1] === "successes";
      return false;
    }
    // `-q` names a failing test only above its captured output.
    const failure = test ? null : /^---- (.+?) stdout ----$/.exec(body);
    if (test || failure) {
      const cargo = cargoFor(prefix);
      if (!cargo) return true;
      if (failure && !cargo.current[stream]) return false;
      const program = cargo.current[stream]?.program ?? cargoOpen(cargo, stream);
      if (failure && program.successes) return true;
      // The result line also says how the test runs; its output heading does not.
      const name = (test ?? failure)![1]!.replace(/ - (?:should panic|compile fail|compile)$/, "");
      const file = /^(.+?\.rs) - /.exec(name)?.[1] ?? null;
      const path = parts(name.replace(/^.+?\.rs - /, ""), "::");
      // A test that passed prints a heading too, and may itself print `failures:`.
      if (failure && program.tests.get([file ?? "", ...path].join("\0"))?.status === "passed")
        return true;
      note(
        program,
        file,
        path,
        !test || test[2] === "FAILED" ? "failed" : test[2] === "ok" ? "passed" : "skipped",
      );
      return true;
    }
    return false;
  };
  const cargoFinish = (cargo: any) => {
    const entries: { program: Program; header?: CargoHeader }[] = cargo.programs;
    if (entries.every((entry) => !entry.header) && cargo.headers.length === entries.length)
      entries.forEach((entry, index) => (entry.header = cargo.headers[index]));
    // Every crate of a workspace has a `src/lib.rs`.
    const crates = new Map<string, Set<string>>();
    for (const { header } of entries)
      if (header?.source)
        crates.set(
          header.source,
          (crates.get(header.source) ?? new Set<string>()).add(header.crate ?? header.id),
        );
    // The examples in a crate's sources run last, in a program of their own.
    const documented = new Set(
      entries.flatMap(({ program, header }) =>
        program.totals && header?.source === null ? [header.crate] : [],
      ),
    );
    for (const { program, header } of entries) {
      if (!header) continue;
      program.unsure = /\bunittests\b/.test(header.id) && !documented.has(header.crate);
      // The same program run twice by one command holds the same tests.
      program.scope = "cargo:" + header.id;
      program.file = header.source;
      const shared = header.source !== null && crates.get(header.source)!.size > 1;
      for (const test of program.tests.values()) {
        if (test.file === null) test.file = header.source;
        if (shared && header.crate) test.groups = [header.crate, ...test.groups];
      }
    }
  };

  // ------------------------------------------------------------- cargo-nextest
  const nextestLine = (prefix: string, body: string): boolean => {
    if (/^\s*Starting \d+ tests? across \d+ binar/.test(body)) {
      states.delete("nextest\0" + prefix);
      return true;
    }
    const test =
      /^\s*(PASS|FAIL|SKIP|TIMEOUT|SIG[A-Z]+)\s+\[[\s>]*(\d+(?:\.\d+)?)s\]\s+(?:\(\s*\d+\/\d+\)\s+)?(\S+)\s+(\S+)$/.exec(
        body,
      );
    const summary = test
      ? null
      : /^\s*Summary \[\s*[\d.]+s\]\s+(\d+)(?:\/\d+)? tests? run: (.+)$/.exec(body);
    if (!test && !summary) return false;
    const state = stateFor("nextest\0" + prefix, () => ({
      program: undefined as Program | undefined,
    }));
    if (!state) return true;
    if (test) {
      state.program ??= open("cargo");
      note(
        state.program,
        test[3]!,
        parts(test[4]!, "::"),
        test[1] === "PASS" ? "passed" : test[1] === "SKIP" ? "skipped" : "failed",
        { durationMs: Math.round(Number(test[2]) * 1000) },
      );
      return true;
    }
    const program: Program = (state.program ??= open("cargo"));
    const passed = Number(/(\d+) passed/.exec(summary![2]!)?.[1] ?? 0);
    // Its `skipped` also holds tests a filter left out, so it is not a count
    // of skipped tests.
    program.totals = { passed, failed: Math.max(0, Number(summary![1]) - passed), skipped: 0 };
    // It lists failures again below the summary.
    return true;
  };

  // ------------------------------------------------------------------ unittest
  const unittestFor = (stream: number, prefix: string) =>
    stateFor("unittest\0" + stream + "\0" + prefix, () => ({
      program: undefined as Program | undefined,
      named: undefined as { owner: string; name: string; nested?: boolean } | undefined,
      /** The line before this one that says something. */
      last: "",
      dots: undefined as string | undefined,
      failure: undefined as
        { path: string[]; owner: string | null; opened: boolean; lines: string[] } | undefined,
      sawRule: false,
      /** Failures outside a test (`setUpClass`), which `Ran` leaves out. */
      outside: 0,
      /** Classes and modules that skipped themselves, which `Ran` leaves out as well. */
      outsideSkipped: 0,
      failed: new Set<string>(),
      ran: undefined as number | undefined,
    }));
  const unittestId = (name: string, owner: string) => ({
    name,
    // Python 3.11 and later repeat the method after the class.
    owner: owner.endsWith("." + name) ? owner.slice(0, -name.length - 1) : owner,
  });
  /**
   * Ends a test whose own verdict was not read, because it printed something behind
   * its name. The verdict is the last thing printed before the next test's name, and
   * no other one ends with these letters. One that ran tests itself shows theirs there.
   */
  const unittestAnswer = (state: any) => {
    const named = state.named;
    if (!named) return;
    state.named = undefined;
    if (!named.nested && state.last.endsWith("ok"))
      note(state.program, named.owner, [named.name], "passed");
    else state.program.classes.set(named.owner, false);
  };
  const unittestFailure = (state: any) => {
    const failure = state.failure;
    if (!failure) return;
    state.failure = undefined;
    const lines: string[] = failure.lines;
    while (lines.at(-1) === "") lines.pop();
    let last = -1;
    lines.forEach((text, index) => {
      if (/^\s/.test(text) || text === "") last = index;
      else if (text.startsWith("Traceback ")) last = index;
    });
    // The exception, without the source lines the traceback shows.
    const message = (last + 1 < lines.length ? lines.slice(last + 1) : lines.slice(-1))
      .join("\n")
      .trim();
    note((state.program ??= open("unittest")), failure.owner, failure.path, "failed", { message });
  };
  const unittestLine = (stream: number, prefix: string, body: string): boolean => {
    const used = unittestRead(stream, prefix, body);
    const state = states.get("unittest\0" + stream + "\0" + prefix);
    if (state && body !== "" && !/^(?:-{70}|={70})$/.test(body)) state.last = body;
    return used;
  };
  const unittestRead = (stream: number, prefix: string, body: string): boolean => {
    let known = states.get("unittest\0" + stream + "\0" + prefix);
    const verbose =
      /^\s*(.*?) ?\.\.\. (ok|FAIL|ERROR|skipped(?: .*)?|expected failure|unexpected success)$/.exec(
        body,
      );
    const id = /^\s*(\w+) \((\w[\w.<>]*)\)(?: .*)?$/.exec(verbose ? verbose[1]! : body);
    // A module at the top has no dot in its name.
    const skipsModule = id?.[1] === "setUpModule" && verbose?.[2]!.startsWith("skipped") === true;
    if (id && (id[2]!.includes(".") || skipsModule)) {
      const state = unittestFor(stream, prefix);
      if (!state) return false;
      // Its first line may already hold the verdict.
      known = state;
      unittestAnswer(state);
      const named = unittestId(id[1]!, id[2]!);
      const fixture = /^(?:setUp|tearDown)(?:Class|Module)$/.test(named.name);
      state.program ??= open("unittest");
      state.program.classes ??= new Map();
      if (!state.program.classes.has(named.owner)) state.program.classes.set(named.owner, true);
      // Its class or module did not run as it should, whatever its tests say.
      if (fixture && !verbose?.[2]!.startsWith("skipped"))
        state.program.classes.set(named.owner, false);
      // `test_a (m.A) ... test_b (m.B) ... ok`: a test ran tests, and this is theirs.
      // The reason of a skip may read alike: `skipped 'requires numpy (1.20)'`.
      const behind = body.includes(" ... ") ? body.slice(body.indexOf(" ... ") + 5) : "";
      const nested =
        !/^skipped ['"]/.test(behind) &&
        /(?:^|\W)\w+ \([A-Za-z_]\w*(?:\.[\w<>]+)+\)(?: \.\.\.|$)/.test(behind);
      state.named = fixture ? undefined : { ...named, nested };
      if (fixture && verbose) {
        if (!nested && verbose[2]!.startsWith("skipped")) {
          state.outsideSkipped++;
          // None of its tests is named, so this stands for them.
          if (named.name.startsWith("setUp"))
            note(state.program, named.owner, [named.name], "skipped");
        }
        return true;
      }
      if (!verbose || nested) return nested;
    }
    if (verbose && known?.named && !known.named.nested && !known.failure) {
      const { name, owner } = known.named;
      const verdict = verbose[2]!;
      note(
        known.program,
        owner,
        [name],
        verdict === "ok"
          ? "passed"
          : verdict.startsWith("skipped") || verdict === "expected failure"
            ? "skipped"
            : "failed",
      );
      known.named = undefined;
      return true;
    }
    if (/^[.sFExu]+$/.test(body) && !known?.failure && known?.ran === undefined) {
      const state = unittestFor(stream, prefix);
      // A second line of these means something else printed into it.
      if (state) state.dots = state.dots === undefined ? body : "";
      return false;
    }
    if (/^={70}$/.test(body)) {
      const state = unittestFor(stream, prefix);
      if (!state) return false;
      unittestAnswer(state);
      unittestFailure(state);
      state.sawRule = true;
      return false;
    }
    if (!known) {
      if (!/^Ran \d+ tests? in [\d.]+s$/.test(body)) return false;
    } else if (known.sawRule) {
      known.sawRule = false;
      const failure = /^(?:FAIL|ERROR): (\S+)(?: \((\w[\w.<>]*)\))?(?: .*)?$/.exec(body);
      if (failure) {
        const { name, owner } = unittestId(failure[1]!, failure[2] ?? "");
        if (/^(?:setUp|tearDown)(?:Class|Module)$/.test(name)) known.outside++;
        else known.failed.add(owner + "\0" + name);
        known.failure = { path: [name], owner: owner || null, opened: false, lines: [] };
        return true;
      }
    } else if (known.failure) {
      if (/^-{70}$/.test(body)) {
        // One rule follows the heading and its docstring; one closes the last failure.
        if (known.failure.opened) unittestFailure(known);
        else {
          known.failure.opened = true;
          known.failure.lines = [];
        }
        return true;
      }
      if (known.failure.lines.length < MAX_MESSAGE_LINES * 5) known.failure.lines.push(body);
      return true;
    }
    const ran = /^Ran (\d+) tests? in [\d.]+s$/.exec(body);
    if (ran) {
      const state = unittestFor(stream, prefix);
      if (!state) return true;
      unittestAnswer(state);
      unittestFailure(state);
      state.ran = Number(ran[1]);
      return true;
    }
    if (known?.ran === undefined || body === "") return false;
    const verdict = /^(?:OK|FAILED|NO TESTS RAN)(?: \((.+)\))?$/.exec(body);
    const program: Program = known.program ?? open("unittest");
    if (verdict) {
      const count = (name: string) =>
        Number(new RegExp("(?:^|, )" + name + "=(\\d+)").exec(verdict[1] ?? "")?.[1] ?? 0);
      const skipped = count("skipped") + count("expected failures");
      const reported = count("failures") + count("errors");
      // Each failing subtest is a failure of its own there, but one test here.
      const failedTests = known.failed.size + known.outside > 0 ? known.failed.size : reported;
      const failed = failedTests + count("unexpected successes");
      const dots: string | undefined = known.dots;
      const passed =
        dots && dots.length >= known.ran && dots.split(".").length - 1 <= known.ran
          ? dots.split(".").length - 1
          : Math.max(0, known.ran - failed - (skipped - known.outsideSkipped));
      program.totals = { passed, failed: failed + known.outside, skipped };
    }
    states.delete("unittest\0" + stream + "\0" + prefix);
    return Boolean(verdict);
  };

  // -------------------------------------------------------------------- pytest
  const pytestFor = (stream: number, prefix: string) =>
    stateFor("pytest\0" + stream + "\0" + prefix, () => ({
      program: undefined as Program | undefined,
      root: undefined as string | undefined,
      failed: new Set<string>(),
      subFailed: [] as string[],
      errors: new Set<string>(),
      teardown: 0,
      /** What its totals have to add up to, where it said so. */
      collected: undefined as number | undefined,
      stopped: false,
      /** The newest test of each worker of pytest-xdist, or of the one process. */
      newest: new Map<string, ReviewValidationTestCase>(),
    }));
  // pytest gives a test's result before it cleans up after it, and only the next test
  // of the same process shows that this ended.
  const pytestStopped = (state: any) => {
    for (const test of state.newest.values()) test.cleanupOpen = true;
  };
  const pytestLine = (stream: number, prefix: string, body: string): boolean => {
    const key = "pytest\0" + stream + "\0" + prefix;
    if (/^=+ test session starts =+$/.test(body)) {
      const state = pytestFor(stream, prefix);
      if (state?.program) {
        // The run before this one never printed its totals.
        pytestStopped(state);
        states.delete(key);
        pytestFor(stream, prefix);
      }
      return true;
    }
    const rootdir = /^rootdir: (\S.*?)(?:, |$)/.exec(body);
    if (rootdir && states.has(key)) {
      states.get(key).root = rootdir[1];
      return true;
    }
    // `collected 9 items / 1 error / 2 deselected / 7 selected`, or with xdist
    // `4 workers [9 items]`. A module that failed or skipped as a whole is no item.
    const collected =
      /^(?:collecting \.\.\. )?collected (\d+) items?\b(.*)$/.exec(body) ??
      /^\d+ workers? \[(\d+) items?\](.*)$/.exec(body);
    if (collected && states.has(key)) {
      const modules = Array.from(collected[2]!.matchAll(/(\d+) (?:errors?|skipped)\b/g));
      states.get(key).collected = modules.reduce(
        (sum, match) => sum + Number(match[1]),
        Number(collected[1]),
      );
      return true;
    }
    // `!!!! KeyboardInterrupt !!!!`, `!!!! stopping after 1 failures !!!!`
    if (/^!+ .+ !+$/.test(body) && states.has(key)) {
      states.get(key).stopped = true;
      return true;
    }
    if (/^_+ ERROR at teardown of .+ _+$/.test(body)) {
      const state = pytestFor(stream, prefix);
      if (state) state.teardown++;
      return true;
    }
    const test =
      /^(?:\[gw\d+\] \[\s*\d+%\] (PASSED|FAILED|SKIPPED|ERROR|XFAIL|XPASS) (\S+\.py)::(\S.*)|(\S+\.py)::(\S.*?)\s+(PASSED|FAILED|SKIPPED|ERROR|XFAIL|XPASS)(?:\s+\(.*\))?(?:\s+\[\s*\d+%\])?)$/.exec(
        body,
      );
    if (test) {
      const state = pytestFor(stream, prefix);
      if (!state) return true;
      state.program ??= open("pytest");
      const verdict = test[1] ?? test[6]!;
      const noted = note(
        state.program,
        test[2] ?? test[4]!,
        parts((test[3] ?? test[5]!).replace(/\s+\(.*\)$/, ""), "::"),
        verdict === "PASSED" || verdict === "XPASS"
          ? "passed"
          : verdict === "SKIPPED" || verdict === "XFAIL"
            ? "skipped"
            : "failed",
      );
      if (noted) state.newest.set(/^\[(gw\d+)\]/.exec(body)?.[1] ?? "", noted);
      return true;
    }
    const failure =
      /^(FAILED|ERROR|SUBFAILED)(?:\[.*?\])?(?:\(.*?\))? (\S+\.py)::(\S+)(?: - (.*))?$/.exec(body);
    if (failure) {
      const state = pytestFor(stream, prefix);
      if (!state) return true;
      state.program ??= open("pytest");
      const id = failure[2] + "::" + failure[3];
      if (failure[1] === "SUBFAILED") state.subFailed.push(id);
      else (failure[1] === "FAILED" ? state.failed : state.errors).add(id);
      note(state.program, failure[2]!, parts(failure[3]!, "::"), "failed", {
        message: failure[4],
      });
      return true;
    }
    const totals =
      /^(?:=+ )?((?:\d+ [a-z]+(?: [a-z]+)?(?:, )?)+|no tests ran) in [\d.]+s(?: \([\d:, a-z]+\))?(?: =+)?$/.exec(
        body,
      );
    if (!totals) return false;
    const counts: Record<string, number> = {};
    for (const match of totals[1]!.matchAll(/(\d+) ([a-z]+(?: [a-z]+)?)/g))
      counts[match[2]!] = Number(match[1]);
    if (
      totals[1] !== "no tests ran" &&
      !Object.keys(counts).some((name) =>
        /^(?:passed|failed|skipped|deselected|xfailed|xpassed|errors?)$/.test(name),
      )
    )
      return false;
    const state = pytestFor(stream, prefix);
    if (!state) return true;
    const program: Program = state.program ?? open("pytest");
    if (state.root) program.scope = "pytest:" + state.root;
    // A test with failing subtests is counted once per subtest, and once more
    // as passed unless it also failed itself.
    const parents = new Set<string>(state.subFailed);
    const parentsPassed = [...parents].filter((id) => !state.failed.has(id)).length;
    // An error in teardown comes on top of the test's own result.
    const failedToo = [...state.errors].filter((id) => state.failed.has(id as string)).length;
    const errors = (counts.error ?? 0) + (counts.errors ?? 0);
    const passed = (counts.passed ?? 0) + (counts.xpassed ?? 0);
    program.totals = {
      passed: Math.max(0, passed - parentsPassed - Math.max(0, state.teardown - failedToo)),
      failed: Math.max(
        0,
        (counts.failed ?? 0) - state.subFailed.length + parentsPassed + errors - failedToo,
      ),
      skipped: (counts.skipped ?? 0) + (counts.xfailed ?? 0),
    };
    const { passed: ok, failed, skipped } = program.totals;
    program.stopped =
      state.stopped || ok + failed + skipped + (counts.deselected ?? 0) < (state.collected ?? 0);
    if (program.stopped) pytestStopped(state);
    states.delete(key);
    return true;
  };

  return {
    line(stream, prefix, body) {
      return (
        cargoLine(stream, prefix, body) ||
        nextestLine(prefix, body) ||
        pytestLine(stream, prefix, body) ||
        unittestLine(stream, prefix, body)
      );
    },
    finish() {
      for (const [key, state] of states) {
        if (key.startsWith("cargo\0")) cargoFinish(state);
        if (key.startsWith("pytest\0")) pytestStopped(state);
        if (key.startsWith("unittest\0")) {
          // The one that was running when it was stopped.
          if (state.named) state.program.classes.set(state.named.owner, false);
          unittestFailure(state);
        }
      }
      const cases: ProgramTestCase[] = [];
      for (const program of programs) {
        const totals = program.totals;
        // Only its totals say that a program is done, and pytest also prints them when
        // it stops early. The next file starting does not: pytest may run a file's tests
        // in two places (`--ff`, a session's parameters, a project's own order).
        const fileComplete =
          totals && program.unsure ? undefined : totals !== undefined && !program.stopped;
        // unittest runs one class after another, so the next one starting shows the same.
        const nextClass = new Map<string, string>();
        const classes = totals ? [] : Array.from(program.classes ?? []);
        classes.forEach(([name, answered], index) => {
          const next = classes[index + 1];
          if (answered && next) nextClass.set(name, next[0]);
        });
        for (const test of program.tests.values()) {
          if (test.file !== null && fileComplete !== undefined) test.fileComplete = fileComplete;
          const next = nextClass.get(test.file ?? "");
          if (next !== undefined) {
            test.fileComplete = true;
            test.nextFile = next;
          }
          cases.push({ test, scope: program.scope });
        }
        if (!totals) {
          if (program.tests.size > 0 || program.started) lowerBound = true;
          continue;
        }
        if (totals.passed + totals.failed + totals.skipped === 0 && program.tests.size === 0) {
          ranNone = true;
          continue;
        }
        const named = listed(program);
        for (const status of ["passed", "failed", "skipped"] as const) {
          const count = totals[status] - named[status];
          if (count <= 0) continue;
          cases.push({
            scope: program.scope + "#" + cases.length,
            test: {
              file: program.file,
              groups: [],
              name: `${count} ${count === 1 ? "test" : "tests"}`,
              status,
              count,
              runner: program.runner,
              ...(program.file !== null && fileComplete !== undefined ? { fileComplete } : {}),
            },
          });
        }
      }
      return { cases, ranNone, lowerBound };
    },
  };
}
