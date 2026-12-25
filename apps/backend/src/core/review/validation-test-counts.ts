/**
 * A changed-scope validation needs evidence that the requested tests ran.
 * These functions are embedded in the detached worker via toString(), so
 * they must stay self-contained.
 */
export interface ValidationTestCounts {
  testsRun: number | undefined;
  missingFiles: string[];
  sawNoTests: boolean;
  /**
   * Set when that line speaks for the whole command: one test command, or
   * several joined ones that each said it, no task prefix, and no other output
   * that shows a test passed. A run over several packages may have an empty one.
   */
  emptyRun?: true;
  /**
   * Set when a line that says no test ran, whichever runner printed it, may
   * speak for only a part of the command: another part gave no count.
   */
  mayBePartial?: true;
}

export interface ValidationTestCountScanner {
  /** Feeds one chunk of stream `stream` (0 stdout, 1 stderr). */
  push(stream: number, chunk: Uint8Array): void;
  finish(): ValidationTestCounts;
}

export function createValidationTestCountScanner(
  command: string,
  cwd = "/",
): ValidationTestCountScanner {
  const testFile = /(?:[._](?:test|spec))\.[cm]?[jt]sx?$/;
  const normalize = (base: string, file: string) => {
    const parts: string[] = [];
    for (const part of (file.startsWith("/") ? file : base + "/" + file).split("/")) {
      if (part === "..") parts.pop();
      else if (part && part !== ".") parts.push(part);
    }
    return "/" + parts.join("/");
  };
  // Read simple literal commands only. Expansions, pipelines and shell
  // control flow cannot reliably be paired with console output.
  const invocations: {
    cwd: string;
    files: Map<string, string>;
    explicitOnly: boolean;
  }[] = [];
  const literal = /^(?:'[^']*'|"[^"$`\\]*"|[^\s'"$&;|<>()`\\*?[\]])+$/;
  const words = command.match(/(?:'[^']*'|"[^"]*"|[^\s'";&|()<>])+|&&|[;|&()<>]|\n/g) ?? [];
  const args: string[] = [];
  let directory = cwd;
  let trackInvocations = true;
  const valueOptions = new Set([
    "--preload",
    "-r",
    "--config",
    "-c",
    "--cwd",
    "--timeout",
    "--test-name-pattern",
    "--name",
    "-t",
    "--reporter",
    "--reporter-outfile",
    "--coverage-reporter",
    "--coverage-dir",
    "--path-ignore-patterns",
    "--rerun-each",
    "--seed",
    "--max-concurrency",
  ]);
  const record = () => {
    if (args[0] === "cd" && args.length === 2) directory = normalize(directory, args[1]!);
    const bun = args.findIndex((arg) => /(?:^|\/)bun$/.test(arg));
    if (bun < 0 || !args.slice(0, bun).every((arg) => /^\w+=/.test(arg))) return;
    const test = args.indexOf("test", bun + 1);
    if (test < 0) return;
    let runDirectory = directory;
    const targets: string[] = [];
    let explicitOnly = true;
    for (let i = bun + 1; i < args.length; i++) {
      const arg = args[i]!;
      if (i === test) continue;
      if (arg === "--cwd") runDirectory = normalize(directory, args[++i] ?? ".");
      else if (arg.startsWith("--cwd=")) runDirectory = normalize(directory, arg.slice(6));
      else if (valueOptions.has(arg)) i++;
      else if (!arg.startsWith("-") && i > test) {
        if (testFile.test(arg)) targets.push(arg);
        if (!testFile.test(arg) || (!arg.startsWith("/") && !arg.startsWith("./"))) {
          explicitOnly = false;
        }
      }
    }
    invocations.push({
      cwd: runDirectory,
      explicitOnly,
      files: new Map(targets.map((file) => [normalize(runDirectory, file), file])),
    });
  };
  for (const token of words) {
    if (token === "&&" || token === ";" || token === "\n") {
      record();
      args.length = 0;
    } else if (!literal.test(token)) {
      trackInvocations = false;
    } else {
      args.push(token.replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double));
    }
  }
  record();

  const aggregateRunner = /(?:^|\s)(?:test:changed|scripts\/test-all\.ts)(?=\s|$)/.test(command);
  const focusedRunner = /(?:^|\s)(?:test:files|scripts\/test-files\.ts)(?=\s|$)/.test(command);
  const decoders = [new TextDecoder(), new TextDecoder()];
  const partial = ["", ""];
  const summaries = decoders.map(
    () => new Map<string, { skipped: number; headers: Set<string> }>(),
  );
  const missingFiles: string[] = [];
  let completedInvocations = 0;
  let testsRun: number | undefined;
  let canonicalTotal: number | undefined;
  let invalidTotal = false;
  let sawNoTests = false;
  let wholeRunEmpty = false;
  let emptyParts = 0;
  let sawPasses = false;
  // More than one test command, or one that visits several packages, may have
  // an empty part beside parts that ran.
  const testParts = command
    .split(/&&|\|\||[;|\n]/)
    .filter((part) => /test|spec|jest|mocha|check|verify|\bci\b/i.test(part));
  // These end every test program with its totals, so nothing they ran is missed.
  const alwaysCounted =
    /^\s*(?:\w+=\S+\s+)*(?:cargo|pytest|python[\d.]*\s+-m\s+(?:pytest|unittest))\b/;
  const severalPackages =
    /(?:^|\s)(?:-r|-ws|-F|--recursive|--workspaces?|--filter)(?=[\s=]|$)|\b(?:turbo|nx|lerna|foreach)\b/.test(
      command,
    );
  const severalRuns =
    !(testParts.length > 0 && testParts.every((part) => alwaysCounted.test(part))) &&
    (testParts.length > 1 || severalPackages);
  const passes =
    /\b[1-9]\d*\s+(?:tests?\s+|examples?\s+)?pass(?:ed|ing)?\b|^\s*PASS\s|^ok\s+\S+(?!.*\[no tests to run\])|^Ran [1-9]\d* tests? in |\b[1-9]\d* examples?,/i;

  const line = (raw: string, stream: number) => {
    const text = raw.replace(/\u001b\[[0-9;]*m/g, "").trimEnd();
    if (aggregateRunner || focusedRunner) {
      const count = aggregateRunner
        ? /^Orkestrator test:changed executed: (\d+|unavailable)$/.exec(text)
        : /^Focused tests: (\d+) ran across \d+ of \d+ files\b/.exec(text);
      if (count) {
        const next = Number(count[1]);
        canonicalTotal =
          Number.isSafeInteger(next) && Number.isSafeInteger((canonicalTotal ?? 0) + next)
            ? (canonicalTotal ?? 0) + next
            : undefined;
        if (canonicalTotal === undefined) invalidTotal = true;
      }
      if (focusedRunner && /^FAIL: no test file to run, so no tests ran\.$/.test(text)) {
        sawNoTests = true;
        wholeRunEmpty = true;
      }
      return;
    }

    const prefix = /^@?[\w./-]+:[\w:-]+: /.exec(text)?.[0] ?? "";
    const body = text.slice(prefix.length);
    if (passes.test(body)) sawPasses = true;
    const buckets = summaries[stream]!;
    if (!buckets.has(prefix) && buckets.size >= 64) return;
    const state = buckets.get(prefix) ?? { skipped: 0, headers: new Set<string>() };
    const excluded = /^\s*(\d+) (?:skip|todo)$/.exec(body);
    // Under GitHub Actions Bun wraps each file's results in a log group, so
    // its header reads `::group::<file>:`; the file is the same.
    const header = /^(?:::group::)?(\S.*):$/.exec(body)?.[1];
    const ran = /^Ran (\d+) tests? across (\d+) files?\./.exec(body);
    if (excluded) {
      state.skipped += Number(excluded[1]);
    } else if (header && testFile.test(header)) {
      if (state.headers.size < 4096) state.headers.add(header);
    } else if (ran) {
      const discovered = Number(ran[1]);
      const files = Number(ran[2]);
      const executed = discovered - state.skipped;
      if (
        ![discovered, files, executed, (testsRun ?? 0) + executed].every(Number.isSafeInteger) ||
        executed < 0
      ) {
        invalidTotal = true;
      } else {
        testsRun = (testsRun ?? 0) + executed;
        const invocation = prefix ? undefined : invocations[completedInvocations++];
        if (trackInvocations && invocation?.files.size) {
          // A quiet reporter may omit passing file headers. An exact count
          // proves coverage only when the inputs were all explicit file paths.
          const reported = new Set(
            Array.from(state.headers, (file) => normalize(invocation.cwd, file)),
          );
          const unconfirmed = [...invocation.files].filter(([file]) => !reported.has(file));
          if (
            reported.size === files ||
            !invocation.explicitOnly ||
            files !== invocation.files.size
          ) {
            missingFiles.push(...unconfirmed.map(([, file]) => file));
          }
        }
      }
      buckets.delete(prefix);
      return;
    } else if (
      /did not match any test files|^Test filter .* had no matches$|^No tests found(?:!?$|, exiting with code)|^No test files found|collected 0 items/i.test(
        body,
      )
    ) {
      sawNoTests = true;
      if (!prefix) emptyParts += 1;
      if (!prefix && (!severalRuns || (!severalPackages && emptyParts >= testParts.length))) {
        wholeRunEmpty = true;
      }
      if (!prefix && invocations.length > 0) {
        const invocation = invocations[completedInvocations++];
        if (trackInvocations && invocation) missingFiles.push(...invocation.files.values());
      }
      buckets.delete(prefix);
      return;
    } else {
      return;
    }
    buckets.set(prefix, state);
  };

  return {
    push(stream, chunk) {
      const lines = (partial[stream] + decoders[stream]!.decode(chunk, { stream: true })).split(
        "\n",
      );
      partial[stream] = (lines.pop() ?? "").slice(-4096);
      for (const text of lines) line(text, stream);
    },
    finish() {
      partial.forEach((rest, stream) => {
        const text = rest + decoders[stream]!.decode();
        if (text) line(text, stream);
      });
      partial[0] = partial[1] = "";
      return {
        testsRun: invalidTotal
          ? undefined
          : aggregateRunner || focusedRunner
            ? canonicalTotal
            : testsRun,
        missingFiles:
          !invalidTotal && completedInvocations === invocations.length
            ? [...new Set(missingFiles)]
            : [],
        sawNoTests,
        ...(wholeRunEmpty && !sawPasses ? { emptyRun: true as const } : {}),
        ...(testsRun === undefined && ((severalRuns && !wholeRunEmpty) || sawPasses)
          ? { mayBePartial: true as const }
          : {}),
      };
    },
  };
}

export function changedScopeTestCountFailure(
  scope: string | undefined,
  counts: ValidationTestCounts,
): string | null {
  if (scope !== "changed") return null;
  const hint =
    "Name each test file by an explicit path (for Bun, prefixed with ./ and run from the package that owns it, or through the repository's focused test entrypoint)";
  if (counts.testsRun === 0 || (counts.testsRun === undefined && counts.sawNoTests)) {
    return "This command is scoped to the change's own tests but ran no tests. " + hint;
  }
  if (counts.missingFiles.length > 0) {
    return (
      "This command did not report running every named test file. Missing evidence for: " +
      counts.missingFiles.slice(0, 5).join(", ") +
      ". " +
      hint
    );
  }
  return null;
}
