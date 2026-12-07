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
 *    Jest, Playwright's list reporter, pytest, `go test` (plain and `-json`),
 *    `cargo test` and cargo-nextest. A runner that prints only failures gives
 *    a list of failures.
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

export interface ValidationTestCaseScanner {
  /** Feeds one chunk of stream `stream` (0 stdout, 1 stderr). */
  push(stream: number, chunk: Uint8Array): void;
  finish(): ReviewValidationTestCase[];
}

export function createValidationTestCaseScanner(): ValidationTestCaseScanner {
  const MAX_CASES = 50_000;
  const MAX_LINE = 8_192;
  const MAX_LOG_LINES = 40;
  const TEST_FILE = /(?:[._](?:test|spec))\.[cm]?[jt]sx?$/;
  const DURATION = String.raw`(\d+(?:\.\d+)?)\s*(ms|s|m)`;
  const decoders = [new TextDecoder(), new TextDecoder()];
  const partial = ["", ""];
  type Case = ReviewValidationTestCase & { full?: string };
  const cases = new Map<string, Case>();
  const states = new Map<string, any>();
  const goPending: Case[] = [];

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
    const prior = cases.get(key);
    if (!prior && cases.size >= MAX_CASES) return;
    const next: Case = { file, groups, name, status, runner };
    if (extra.durationMs !== undefined) next.durationMs = extra.durationMs;
    if (extra.count !== undefined) next.count = extra.count;
    if (extra.full !== undefined) next.full = extra.full;
    const message = extra.message || (status === "failed" ? prior?.message : undefined);
    if (status === "failed" && message) next.message = message;
    // Map.set keeps an existing key's position: a retried test stays where it
    // first appeared and ends with its last result.
    cases.set(key, next);
  };
  const stateFor = (key: string) => {
    let state = states.get(key);
    if (!state) {
      if (states.size >= 64) return undefined;
      state = {
        bunFile: null,
        bunLog: [] as string[],
        vitestFile: null,
        jestFile: null,
        jestStack: [] as string[],
        jestDetails: false,
        cargoGroup: null,
        lastFailed: null as Case | null,
      };
      states.set(key, state);
    }
    return state;
  };

  const line = (raw: string, stream: number) => {
    let text = raw.length > MAX_LINE ? raw.slice(0, MAX_LINE) : raw;
    text = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
    if (text.includes("\r")) text = text.slice(text.lastIndexOf("\r") + 1);
    // Turbo and similar wrappers prefix each line with `package:task: `.
    const prefix = /^@?[\w./-]+:[\w:-]+: /.exec(text)?.[0] ?? "";
    const body = text.slice(prefix.length).trimEnd();
    const state = stateFor(stream + "\0" + prefix);
    if (!state) return;
    if (body.length === 0) {
      // A blank line inside a failing Bun test's error is part of the message.
      if (state.bunFile && state.bunLog.length > 0 && state.bunLog.length < MAX_LOG_LINES)
        state.bunLog.push("");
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
      state.bunFile = header;
      state.bunLog = [];
      state.vitestFile = state.jestFile = null;
      return;
    }
    const bun = new RegExp(
      String.raw`^\((pass|fail|skip|todo)\) (.+?)(?: \[` + DURATION + String.raw`\])?$`,
    ).exec(body);
    if (bun) {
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
      String.raw`^\s*(✓|✘|×|-|°|±)\s+\d+\s+(?:\[([^\]]+)\]\s+›\s+)?(\S+?):\d+:\d+\s+›\s+(.+?)(?:\s+\(` +
        DURATION +
        String.raw`\))?$`,
    ).exec(body);
    if (playwright) {
      const symbol = playwright[1]!;
      const title = playwright[4]!.replace(/\s+\(retry #\d+\)$/, "");
      add(
        "playwright",
        playwright[3]!,
        [...(playwright[2] ? [playwright[2]] : []), ...parts(title, / › /)],
        symbol === "✓" || symbol === "±"
          ? "passed"
          : symbol === "-" || symbol === "°"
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
      const file = vitestFile[2]!;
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
      String.raw`^\s*(?:(✓|√|×|✗|↓)|FAIL)\s+(?:\|[^|]+\|\s+)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\s+>\s+(.+?)(?:\s+` +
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
      add("vitest", vitestTest[2]!, parts(vitestTest[3]!, / > /), status, {
        durationMs: ms(vitestTest[4], vitestTest[5]),
      });
      return;
    }
    if (state.vitestFile) {
      const nested = new RegExp(
        String.raw`^\s{2,}(✓|√|×|✗|↓)\s+(.+?)(?:\s+` + DURATION + ")?$",
      ).exec(body);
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

    // cargo-nextest
    const nextest =
      /^\s*(PASS|FAIL|SKIP|TIMEOUT|SIGSEGV|SIGABRT)\s+\[\s*(\d+(?:\.\d+)?)s\]\s+(\S+)\s+(\S+)$/.exec(
        body,
      );
    if (nextest) {
      add(
        "cargo",
        nextest[3]!,
        parts(nextest[4]!, /::/),
        nextest[1] === "PASS" ? "passed" : nextest[1] === "SKIP" ? "skipped" : "failed",
        { durationMs: ms(nextest[2], "s") },
      );
      return;
    }

    // Jest: `PASS file` / `FAIL file`, then verbose lines nested by indent,
    // then `● describe › test` failure details.
    const jestFile = /^(PASS|FAIL)\s+(?:.*\s)?(\S+\.[cm]?[jt]sx?)(?:\s+\([\d.]+\s*m?s\))?$/.exec(
      body,
    );
    if (jestFile) {
      state.jestFile = jestFile[2]!;
      state.jestStack = [];
      state.jestDetails = false;
      state.bunFile = state.vitestFile = null;
      return;
    }
    if (state.jestFile) {
      const detail = /^\s*● (.+)$/.exec(body);
      if (detail) {
        state.jestDetails = true;
        if (!/^(?:Console|Test suite failed to run)\b/.test(detail[1]!))
          add("jest", state.jestFile, parts(detail[1]!, / › /), "failed");
        return;
      }
      if (!state.jestDetails) {
        const test = new RegExp(
          String.raw`^(\s+)(✓|√|✕|×|○|✎)\s+(.+?)(?:\s+\(` + DURATION + String.raw`\))?$`,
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

    // pytest -v, its xdist form, and the short summary.
    const pytest =
      /^(?:\[gw\d+\] \[\s*\d+%\] (PASSED|FAILED|SKIPPED|ERROR|XFAIL|XPASS) (\S+\.py)::(\S.*)|(\S+\.py)::(\S.*?)\s+(PASSED|FAILED|SKIPPED|ERROR|XFAIL|XPASS)(?:\s+\[\s*\d+%\])?)$/.exec(
        body,
      );
    if (pytest) {
      const verdict = pytest[1] ?? pytest[6]!;
      add(
        "pytest",
        pytest[2] ?? pytest[4]!,
        parts(pytest[3] ?? pytest[5]!, /::/),
        verdict === "PASSED" || verdict === "XPASS"
          ? "passed"
          : verdict === "SKIPPED" || verdict === "XFAIL"
            ? "skipped"
            : "failed",
      );
      return;
    }
    const pytestSummary = /^(FAILED|ERROR) (\S+\.py)::(\S+)(?: - (.*))?$/.exec(body);
    if (pytestSummary) {
      add("pytest", pytestSummary[2]!, parts(pytestSummary[3]!, /::/), "failed", {
        message: pytestSummary[4],
      });
      return;
    }

    // go test: `--- PASS: TestX/sub (0.01s)`; the package follows in `ok pkg`.
    const goTest = /^\s*--- (PASS|FAIL|SKIP): (\S+) \((\d+(?:\.\d+)?)s\)$/.exec(body);
    if (goTest) {
      if (goPending.length < MAX_CASES)
        goPending.push({
          file: null,
          groups: [],
          name: goTest[2]!,
          status: goTest[1] === "PASS" ? "passed" : goTest[1] === "FAIL" ? "failed" : "skipped",
          durationMs: ms(goTest[3], "s"),
          runner: "go",
        });
      return;
    }
    const goPackage = /^(?:ok|FAIL)\s+(\S+)\s+(?:[\d.]+s|\(cached\)|\[)/.exec(body);
    if (goPackage && goPending.length > 0) {
      for (const pending of goPending.splice(0))
        add("go", goPackage[1]!, parts(pending.name, /\//), pending.status, {
          durationMs: pending.durationMs,
          full: pending.name,
        });
      return;
    }

    // cargo test
    const cargoRunning = /^\s*Running (?:unittests )?(\S+\.rs)\b/.exec(body);
    if (cargoRunning) {
      state.cargoGroup = cargoRunning[1]!;
      return;
    }
    const cargo = /^test (\S+) \.\.\. (ok|FAILED|ignored)\b/.exec(body);
    if (cargo) {
      add(
        "cargo",
        state.cargoGroup,
        parts(cargo[1]!, /::/),
        cargo[2] === "ok" ? "passed" : cargo[2] === "ignored" ? "skipped" : "failed",
      );
      return;
    }

    // Bun's TTY form, and what a failing Bun test printed before its line.
    if (state.bunFile) {
      const tty = new RegExp(
        String.raw`^(✓|✗|»|✎) (.+?)(?: \[` + DURATION + String.raw`\])?$`,
      ).exec(body);
      if (tty) {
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
      for (const pending of goPending.splice(0))
        add("go", null, parts(pending.name, /\//), pending.status, {
          durationMs: pending.durationMs,
          full: pending.name,
        });
      const all = Array.from(cases.values());
      // A Go test that has subtests reports its own line too; it is a group.
      const goParents = new Set<string>();
      for (const c of all) {
        if (c.runner !== "go" || !c.full) continue;
        const segments = c.full.split("/");
        for (let i = 1; i < segments.length; i++)
          goParents.add(`${c.file ?? ""}\0${segments.slice(0, i).join("/")}`);
      }
      const isGoParent = (c: Case) =>
        c.runner === "go" && c.full !== undefined && goParents.has(`${c.file ?? ""}\0${c.full}`);
      // A file total stands only for the tests of that status not listed
      // one by one.
      const listed = new Map<string, number>();
      for (const c of all)
        if (c.count === undefined) {
          const key = `${c.runner}\0${c.file ?? ""}\0${c.status}`;
          listed.set(key, (listed.get(key) ?? 0) + 1);
        }
      const result: ReviewValidationTestCase[] = [];
      for (const c of all) {
        if (isGoParent(c)) continue;
        if (c.count !== undefined) {
          const remaining =
            c.count - (listed.get(`${c.runner}\0${c.file ?? ""}\0${c.status}`) ?? 0);
          if (remaining <= 0) continue;
          c.count = remaining;
          c.name = `${remaining} ${remaining === 1 ? "test" : "tests"}`;
        }
        delete c.full;
        result.push(c);
      }
      return result;
    },
  };
}

/** Reads the `<testcase>` elements of one JUnit XML document. */
export function parseJUnitXml(xml: string, maxCases = 50_000): ReviewValidationTestCase[] {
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
  let current: { attrs: Record<string, string>; status: string; message?: string } | null = null;
  let capture: { start: number; attrs: Record<string, string> } | null = null;
  const tag = /<(\/?)([A-Za-z_][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/y;
  let index = 0;
  const finish = (attrs: Record<string, string>, status: string, message?: string) => {
    if (cases.length >= maxCases) return;
    const outer = suites[0];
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
    cases.push(testCase);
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
    if (name === "testsuite") {
      if (closing) suites.pop();
      else if (!selfClosing) suites.push(attributes(source!));
    } else if (name === "testcase") {
      if (closing) {
        if (current) finish(current.attrs, current.status, current.message);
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
    }
  }
  return cases;
}

export interface CollectValidationTestsOptions {
  /** The command's own `ORKESTRATOR_TEST_REPORT_DIR`. */
  reportDir: string;
  /** The command's working directory, where default report folders are read. */
  cwd: string;
  /** The workspace root; no report outside it is read. */
  root: string;
  /** Reports older than this (epoch ms) belong to an earlier run. */
  startedAtMs: number;
  consoleCases: ReviewValidationTestCase[];
  parseJUnit: (xml: string, maxCases?: number) => ReviewValidationTestCase[];
}

/**
 * Picks the source, bounds the list and counts it. Returns null when the
 * command named no tests.
 */
export function collectValidationTests(
  options: CollectValidationTestsOptions,
  req: (id: string) => any,
): ReviewValidationTestFile | null {
  const fs = req("node:fs");
  const path = req("node:path");
  const MAX_TESTS = 20_000;
  const MAX_MESSAGES = 1_000;
  const MAX_FILES = 200;
  const MAX_FILE_BYTES = 32 * 1024 * 1024;
  const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
  const root = fs.realpathSync(options.root);
  const reports: string[] = [];
  const seen = new Set<string>();
  const consider = (file: string, recentOnly: boolean) => {
    if (reports.length >= MAX_FILES) return;
    try {
      const info = fs.lstatSync(file);
      if (!info.isFile() || info.size > MAX_FILE_BYTES) return;
      if (recentOnly && info.mtimeMs < options.startedAtMs - 2_000) return;
      const real = fs.realpathSync(file);
      if (real !== root && !real.startsWith(root + path.sep)) return;
      if (seen.has(real)) return;
      seen.add(real);
      reports.push(real);
    } catch {}
  };
  const walk = (directory: string, depth: number, recentOnly: boolean) => {
    let entries: any[];
    try {
      const info = fs.lstatSync(directory);
      if (!info.isDirectory()) return;
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (reports.length >= MAX_FILES) return;
      const full = path.join(directory, entry.name);
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".xml")) consider(full, recentOnly);
      else if (
        entry.isDirectory() &&
        depth > 0 &&
        entry.name !== "node_modules" &&
        entry.name !== ".git"
      )
        walk(full, depth - 1, recentOnly);
    }
  };
  walk(options.reportDir, 4, false);
  for (const [folder, depth] of [
    ["target/surefire-reports", 1],
    ["target/failsafe-reports", 1],
    ["build/test-results", 3],
    ["test-results", 1],
    ["reports", 1],
  ] as const)
    walk(path.join(options.cwd, folder), depth, true);
  try {
    for (const name of fs.readdirSync(options.cwd).sort())
      if (/^(?:TEST-.+|.*junit.*|test-results?|report)\.xml$/i.test(name))
        consider(path.join(options.cwd, name), true);
  } catch {}

  let junit: ReviewValidationTestCase[] = [];
  let totalBytes = 0;
  for (const file of reports) {
    try {
      const size = fs.statSync(file).size;
      if (totalBytes + size > MAX_TOTAL_BYTES) break;
      totalBytes += size;
      const xml = fs.readFileSync(file, "utf8");
      if (!/<testcase\b/.test(xml)) continue;
      junit = junit.concat(options.parseJUnit(xml, 50_000 - junit.length));
      if (junit.length >= 50_000) break;
    } catch {}
  }
  const source = junit.length > 0 ? "junit" : "output";
  const all = junit.length > 0 ? junit : options.consoleCases;
  if (all.length === 0) return null;

  const clip = (value: string, max: number) => {
    const clean = value.replace(/\0/g, "");
    return clean.length <= max ? clean : clean.slice(0, max - 1) + "…";
  };
  const summary: ReviewValidationTestFile["summary"] = { passed: 0, failed: 0, skipped: 0, source };
  for (const test of all) summary[test.status] += test.count ?? 1;
  let kept = all;
  let omitted = 0;
  if (all.length > MAX_TESTS) {
    // Failures first, then everything else in order, until the bound.
    const keep = new Set<ReviewValidationTestCase>();
    for (const test of all) if (test.status === "failed" && keep.size < MAX_TESTS) keep.add(test);
    for (const test of all) if (keep.size < MAX_TESTS) keep.add(test);
    kept = all.filter((test) => keep.has(test));
    for (const test of all) if (!keep.has(test)) omitted += test.count ?? 1;
  }
  let messages = 0;
  const tests = kept.map((test) => {
    const groups = test.groups.map((group) => clip(group, 500)).filter(Boolean);
    const bounded: ReviewValidationTestCase = {
      file: test.file === null ? null : clip(test.file, 1_024) || null,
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
    if (test.count !== undefined && Number.isSafeInteger(test.count) && test.count >= 1)
      bounded.count = test.count;
    if (test.status === "failed" && test.message && messages < MAX_MESSAGES) {
      messages += 1;
      bounded.message = clip(test.message, 4_000);
    }
    return bounded;
  });
  return { version: 1, summary, tests, omitted } as ReviewValidationTestFile;
}
