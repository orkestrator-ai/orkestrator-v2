/**
 * How many tests a review validation command reported running.
 *
 * A command the plan scopes to the change's own tests (`scope: "changed"`)
 * exists to say whether those tests passed. Bun can answer that question
 * wrongly without failing: a path it cannot find becomes a name filter that
 * matches nothing, `--pass-with-no-tests` turns "found nothing" into success,
 * and when one named file matches and another does not it runs the one and
 * exits 0. So the validation worker reads the counts the runner printed,
 * records them on the result (`testsRun`), and fails a changed-scope command
 * whose output shows it ran no tests, or fewer files than it named.
 *
 * Both functions are self-contained: the worker embeds their source with
 * `toString()`, and the same source runs inside Docker. Do not reference
 * imports or module-level values from inside them.
 */

export interface ValidationTestCounts {
  /** Tests the output's summaries reported, summed; undefined when it printed none. */
  testsRun: number | undefined;
  /** Files those summaries reported, summed; undefined when it printed none. */
  filesRun: number | undefined;
  /** Distinct test-file paths named on the command line. */
  namedFiles: number;
  /** The runner said it found no tests at all. */
  sawNoTests: boolean;
}

export interface ValidationTestCountScanner {
  /** Feeds one chunk of stream `stream` (0 stdout, 1 stderr). */
  push(stream: number, chunk: Uint8Array): void;
  finish(): ValidationTestCounts;
}

export function createValidationTestCountScanner(command: string): ValidationTestCountScanner {
  // Bun's closing line: `Ran 17 tests across 1 file. [1.13s]`, possibly
  // behind a Turbo task prefix.
  const ranLine = /Ran (\d+) tests? across (\d+) files?/;
  // Runners' "found nothing" messages: Bun (a filter that matched no file),
  // Jest, Vitest, Playwright and pytest.
  const noTestsLine =
    /did not match any test files|No tests found|No test files found|no tests ran|collected 0 items/i;
  const testFileToken = /(?:\.test|_test_)[^/\s]*\.[cm]?[jt]sx?$/;
  const named = new Set<string>();
  for (const raw of command.split(/\s+/)) {
    // Quotes and the shell punctuation a path can sit against (`a.test.ts;`).
    const token = raw.replace(/^['"(]+|['";&|)]+$/g, "");
    if (testFileToken.test(token)) named.add(token.replace(/^(\.\/)+/, ""));
  }
  const decoders = [new TextDecoder(), new TextDecoder()];
  const partial = ["", ""];
  let testsRun: number | undefined;
  let filesRun: number | undefined;
  let sawNoTests = false;
  const line = (raw: string) => {
    const text = raw.replace(/\u001b\[[0-9;]*m/g, "");
    const ran = ranLine.exec(text);
    if (ran) {
      testsRun = (testsRun ?? 0) + Number(ran[1]);
      filesRun = (filesRun ?? 0) + Number(ran[2]);
    } else if (noTestsLine.test(text)) {
      sawNoTests = true;
    }
  };
  return {
    push(stream, chunk) {
      const lines = (partial[stream] + decoders[stream]!.decode(chunk, { stream: true })).split(
        "\n",
      );
      // A line longer than this is not a runner's summary.
      partial[stream] = (lines.pop() ?? "").slice(-4096);
      for (const text of lines) line(text);
    },
    finish() {
      partial.forEach((rest, stream) => {
        const text = rest + decoders[stream]!.decode();
        if (text) line(text);
      });
      partial[0] = partial[1] = "";
      return { testsRun, filesRun, namedFiles: named.size, sawNoTests };
    },
  };
}

/**
 * Why a changed-scope command must fail for having run no tests (or fewer
 * files than it named), or null when its counts are acceptable or it is not
 * changed-scope. A command whose output carries no recognizable count is not
 * judged: other runners print other summaries.
 */
export function changedScopeTestCountFailure(
  scope: string | undefined,
  counts: ValidationTestCounts,
): string | null {
  if (scope !== "changed") return null;
  const hint =
    "Name each test file by an explicit path (for Bun, prefixed with ./ and run from the package that owns it, or through the repository's focused test entrypoint)";
  if (counts.testsRun === 0 || (counts.testsRun === undefined && counts.sawNoTests))
    return (
      "This command is scoped to the change's own tests but ran no tests, so it proves nothing about them. " +
      hint
    );
  if (counts.namedFiles > 0 && counts.filesRun !== undefined && counts.filesRun < counts.namedFiles)
    return (
      "This command names " +
      counts.namedFiles +
      " test files but its output reports tests from only " +
      counts.filesRun +
      "; the others ran nothing (Bun treats a path it cannot find as a name filter). " +
      hint
    );
  return null;
}
