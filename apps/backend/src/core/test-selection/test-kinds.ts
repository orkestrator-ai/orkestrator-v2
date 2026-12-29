/**
 * Tells what a file someone calls a test is to the project's own test runners.
 *
 * A name alone does not say it. Playwright and Cypress run files under any name
 * their configuration gives, and a data file can be called `orders.spec.ts`. A
 * runner that is given a file it takes no test from fails the whole command, and
 * with it the results of the real tests in it.
 *
 * Part of the scan (`scanner.ts`), which ships it into the environment, so it is
 * self-contained: it uses only its arguments and the `Bun` global.
 */
import type path from "node:path";
import type { ImportTracer } from "../import-tracing.js";

/**
 * - `test`: a runner of the project takes tests from it, as far as its text shows;
 * - `none`: certainly none of them does;
 * - `unsure`: its text shows no test, or the project's settings leave it out.
 */
export type TestKind = "test" | "none" | "unsure";

export interface TestKinds {
  /** Whether a browser runner (Playwright, Cypress) runs the file. */
  drivesBrowser(file: string): boolean;
  kindOf(file: string): TestKind;
}

export function createTestKinds(input: {
  tracer: Pick<ImportTracer, "repositoryFiles" | "dependenciesOf">;
  posix: typeof path.posix;
  textOf(file: string): string;
  /** The test file and the helpers it reaches through other helpers. */
  ownFilesOf(file: string): string[];
  isPython(file: string): boolean;
  /** Whether the file has a name the scan takes for a test, in any language it follows. */
  isTestFile(file: string): boolean;
}): TestKinds {
  const { tracer, posix, textOf, ownFilesOf, isPython, isTestFile } = input;
  type Pattern = string | RegExp;
  const SCRIPT = /\.[cm]?[jt]sx?$/;

  /** The strings and regular expressions a settings file gives for a key. */
  function valuesOf(text: string, key: string): Pattern[] {
    const found: Pattern[] = [];
    const keys = new RegExp(`(?:^|[^\\w$])["']?${key}["']?\\s*[:=]`, "g");
    while (keys.exec(text)) {
      const token =
        /(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|#[^\n]*\n)*(?:(["'`])((?:\\.|(?!\1)[^\\])*)\1|\/((?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[\n])+)\/([a-z]*)|(\[)|,|\.\.\.[\w$.]+)/y;
      token.lastIndex = keys.lastIndex;
      let list = false;
      for (let match = token.exec(text); match; match = token.exec(text)) {
        if (match[5]) {
          list = true;
          continue;
        }
        if (match[2] !== undefined) found.push(match[2].replace(/\\(.)/g, "$1"));
        else if (match[3] !== undefined) {
          try {
            found.push(new RegExp(match[3], match[4]!.replace(/[gy]/g, "")));
          } catch {
            // Not a regular expression after all.
          }
        }
        if (!list) break;
      }
    }
    return found;
  }
  /** Whether a pattern of a settings file in `folder` is for this file. */
  function matches(file: string, folder: string, patterns: Pattern[]): boolean {
    const relative = posix.relative(folder, file);
    return patterns.some((pattern) => {
      if (typeof pattern !== "string") return pattern.test(`/${file}`);
      const glob = pattern.replace(/^(?:\.?\/)+/, "");
      return [glob, `**/${glob}`].some((one) => {
        const matcher = new (globalThis as any).Bun.Glob(one);
        return matcher.match(relative) || matcher.match(file);
      });
    });
  }
  const isUnder = (file: string, folder: string): boolean =>
    folder === "." || file.startsWith(`${folder}/`);
  const isText = (value: Pattern): value is string => typeof value === "string";

  /** Where a browser runner looks for tests, and under which names. */
  const browserSettings = tracer.repositoryFiles
    .filter((file) => /(?:^|\/)(?:playwright|cypress)[^/]*\.config\.[cm]?[jt]s$/.test(file))
    .map((file) => {
      const text = textOf(file);
      const folder = posix.dirname(file);
      const folders = valuesOf(text, "testDir")
        .filter(isText)
        .map((entry) => posix.join(folder, entry).replace(/\/$/, ""));
      return {
        folder,
        folders: folders.length > 0 ? folders : [folder],
        takes: [...valuesOf(text, "testMatch"), ...valuesOf(text, "specPattern")],
        leaves: [...valuesOf(text, "testIgnore"), ...valuesOf(text, "excludeSpecPattern")],
      };
    });
  /** Whether a browser runner's settings name the file as a test. */
  const isConfiguredBrowserTest = (file: string): boolean =>
    SCRIPT.test(file) &&
    browserSettings.some(
      ({ folder, folders, takes, leaves }) =>
        folders.some((entry) => isUnder(file, entry)) &&
        matches(file, folder, takes) &&
        !matches(file, folder, leaves),
    );

  const packages = new Set(
    tracer.repositoryFiles
      .filter((file) => /(?:^|\/)package\.json$/.test(file))
      .map((file) => posix.dirname(file)),
  );
  /** Files the settings of a package tell its test runner to leave out. */
  const leftOut = new Map<string, Array<{ folder: string; patterns: Pattern[] }>>();
  for (const file of tracer.repositoryFiles) {
    const name = posix.basename(file);
    let patterns: Pattern[] = [];
    if (name === "bunfig.toml") patterns = valuesOf(textOf(file), "pathIgnorePatterns");
    else if (/^jest\.config\.|^package\.json$/.test(name)) {
      // Jest reads these as regular expressions.
      patterns = valuesOf(textOf(file), "testPathIgnorePatterns").flatMap((pattern) => {
        try {
          const source = isText(pattern) ? pattern.replace(/<rootDir>/g, "") : pattern;
          return [new RegExp(source)];
        } catch {
          return [];
        }
      });
    } else if (/^vite(?:st)?\.config\./.test(name)) {
      // What coverage leaves out still runs, and so does what a build leaves out.
      const text = textOf(file).replace(/\bcoverage\s*:\s*\{[^}]*\}/g, "");
      const start = text.search(/\btest\s*:\s*\{/);
      if (start >= 0) patterns = valuesOf(text.slice(start), "exclude");
    }
    if (patterns.length === 0) continue;
    const folder = posix.dirname(file);
    leftOut.set(folder, [...(leftOut.get(folder) ?? []), { folder, patterns }]);
  }
  /** Whether the settings of the file's own package, where its tests run, leave it out. */
  function isLeftOut(file: string): boolean {
    let folder = posix.dirname(file);
    while (folder !== "." && !packages.has(folder)) folder = posix.dirname(folder);
    return (
      (leftOut.get(folder) ?? []).some((rule) => matches(file, rule.folder, rule.patterns)) ||
      browserSettings.some(
        (rule) =>
          rule.folders.some((entry) => isUnder(file, entry)) &&
          matches(file, rule.folder, rule.leaves),
      )
    );
  }

  const BROWSER_DRIVER = /["'](?:@playwright\/test|playwright|playwright\/test|cypress)["']/;
  const NAMES_A_RUNNER =
    /["'](?:node:test|vitest|@jest\/globals|mocha|ava|tape|tap|uvu|jasmine|@playwright\/test|playwright\/test|cypress)["']/;
  const registersTests = (text: string): boolean =>
    /(?:^|[^\w.$])(?:test|it|describe|suite|specify|context|scenario|fixture)(?:\.\w+)*\s*[(`]/m.test(
      text,
    );
  /** The same, but also where a wrapper such as `describeIf` may do it. */
  const mayRegisterTests = (text: string): boolean =>
    /(?:^|[^\w$])(?:(?:test|it|describe|suite|specify|context|scenario|fixture|bench)(?:[A-Z_]\w*)?|\w*(?:Test|Describe|Suite))(?:\.\w+)*\s*(?:<[^\n;]*>)?\s*[(`]/m.test(
      text,
    );

  /** Whether the file's imports lead to a browser driver within a few steps. */
  function reachesBrowserDriver(file: string): boolean {
    const seen = new Set([file]);
    let layer = [file];
    for (let depth = 0; depth < 3 && layer.length > 0 && seen.size < 100; depth += 1) {
      layer = [...new Set(layer.flatMap((one) => tracer.dependenciesOf(one).deps))].filter(
        (one) => !seen.has(one) && SCRIPT.test(one),
      );
      for (const one of layer) seen.add(one);
      if (layer.some((one) => BROWSER_DRIVER.test(textOf(one)))) return true;
    }
    return false;
  }

  function drivesBrowser(file: string): boolean {
    if (!SCRIPT.test(file)) return false;
    const text = textOf(file);
    if (isTestFile(file)) {
      // A spec may take its test function from a shared fixture, so its own
      // helpers count; any other test file has to name the browser driver itself.
      return (
        BROWSER_DRIVER.test(text) ||
        isConfiguredBrowserTest(file) ||
        (/\.spec\.[cm]?[jt]sx?$/.test(file) &&
          ownFilesOf(file).some((own) => BROWSER_DRIVER.test(textOf(own))))
      );
    }
    if (isConfiguredBrowserTest(file)) return true;
    if (/["']bun:test["']/.test(text) || !registersTests(text)) return false;
    return (
      BROWSER_DRIVER.test(text) || /\.cy\.[cm]?[jt]sx?$/.test(file) || reachesBrowserDriver(file)
    );
  }

  let onlyBun: boolean | undefined;
  /** Whether nothing but `bun test` runs the project's tests, which goes by the name alone. */
  const runsOnlyBunTests = (): boolean =>
    (onlyBun ??=
      tracer.repositoryFiles.some((file) => /(?:^|\/)(?:bun\.lockb?|bunfig\.toml)$/.test(file)) &&
      !tracer.repositoryFiles.some(
        (file) =>
          /(?:^|\/)package\.json$/.test(file) &&
          /"(?:vitest|jest|mocha|ava|tape|tap|uvu|jasmine)"\s*:/.test(textOf(file)),
      ));

  const SAMPLES = /(?:^|\/)(?:__fixtures__|fixtures?|__mocks__|mocks?|testdata|samples?)\//;
  /** Whether a file only gives other files something to use. */
  const onlyExports = (file: string, text: string): boolean => {
    if (mayRegisterTests(text)) return false;
    if (!/^\s*export\s|\bmodule\.exports\b|\bexports\.\w+\s*=/m.test(text)) return false;
    if (SAMPLES.test(file) || isLeftOut(file)) return true;
    // One that loads nothing cannot let a helper register its tests either.
    const { deps, packages: loaded, incomplete } = tracer.dependenciesOf(file);
    return deps.length + loaded.length === 0 && !incomplete;
  };

  function pythonKind(file: string): TestKind {
    const text = textOf(file);
    // pytest runs a file it is given by name as well, as long as that holds a test.
    if (/^\s*(?:async\s+)?def test|^\s*class \w*(?:Test\w*\b|\w*\(.*Test(?:Case)?\b)/m.test(text)) {
      return "test";
    }
    if (!isTestFile(file)) return "none";
    // Settings may give tests other names, and `import *` brings them along.
    if (/^\s*(?:async\s+)?def |^\s*class |^\s*from\s+\S+\s+import\s+\(?\s*\*/m.test(text)) {
      return "unsure";
    }
    return SAMPLES.test(file) || !/^\s*(?:from|import)\s/m.test(text) ? "none" : "unsure";
  }

  function kindOf(file: string): TestKind {
    if (isPython(file)) return pythonKind(file);
    const script = SCRIPT.test(file);
    if (isTestFile(file) || /[._](?:test|spec)\.[cm]?[jt]sx?$/.test(file)) {
      if (!script) return "test";
      const text = textOf(file);
      if (onlyExports(file, text)) return "none";
      return mayRegisterTests(text) && !isLeftOut(file) ? "test" : "unsure";
    }
    // Data, prose and styles, which no test runner takes.
    if (/\.(?:json|jsonc|md|mdx|txt|snap|css|scss|lock|png|jpe?g|gif|svg|webp)$/.test(file)) {
      return "none";
    }
    if (!script) return "test";
    const text = textOf(file);
    if (/["']bun:test["']/.test(text)) return "none";
    if (drivesBrowser(file)) {
      if (registersTests(text)) return isLeftOut(file) ? "unsure" : "test";
      return onlyExports(file, text) ? "none" : "unsure";
    }
    if (NAMES_A_RUNNER.test(text)) return registersTests(text) ? "test" : "none";
    if (runsOnlyBunTests()) return "none";
    if (registersTests(text)) return "test";
    // Some suites register their tests through a helper, so the usual places count.
    const usual =
      /(?:^|\/)(?:__tests__|tests?|specs?|cypress)\/|(?:^|\/)(?:test|spec)[-_.][^/]*$|[-_.](?:test|spec|cy)\.[^/]+$/;
    const aside =
      /(?:^|\/)(?:__fixtures__|fixtures?|__mocks__|mocks?|helpers?|support|utils?|testdata)\//;
    return !usual.test(file) || aside.test(file) ? "none" : "unsure";
  }

  return { drivesBrowser, kindOf };
}
