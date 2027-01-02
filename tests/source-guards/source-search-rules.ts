/**
 * A test that searches this repository's source files imports none of them, so
 * the Test step cannot find it by its imports. It needs a rule under `tests` in
 * `.orkestrator-change-tests.json` that says which files it searches, or the
 * change that breaks it goes through without it.
 *
 * Detection is the Test step's own (`source-search.ts`): a test that lists the
 * files of a folder of the repository, itself or in a test helper it imports. A
 * test it takes for one by mistake goes in {@link NOT_SEARCHING} with the reason.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { createImportTracer } from "../../apps/backend/src/core/import-tracing";
import {
  matchesAny,
  parseChangeTestConfig,
} from "../../apps/backend/src/core/test-selection/config";
import { createSourceSearch } from "../../apps/backend/src/core/test-selection/source-search";
import type { SourceIndex } from "./repository-index";

const RULES_FILE = ".orkestrator-change-tests.json";
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

const FIXTURE_FOLDER = "it lists a temporary folder it made; the path belongs to its fixture";
const TEXT_ONLY = "the path is in a text or command it compares, and it lists nothing there";
const RECORDINGS = "it lists the recordings its own run writes to a temporary folder";
const OWN_TEXT = "it checks code or lists written in the test, and its helper searches for others";
const TEST_RUNNER = "it imports the test runner, which lists packages only to start their suites";
const REGISTER = "the guard stage runs it for every change (`doc-registers`)";

/** Tests that look as if they search source files and do not. */
export const NOT_SEARCHING: Readonly<Record<string, string>> = {
  "apps/backend/src/core/capabilities/scoped-delivery.test.ts": FIXTURE_FOLDER,
  "apps/backend/src/core/environments/agent-skills.test.ts": FIXTURE_FOLDER,
  "apps/backend/src/core/merge-decisions/target-changes.test.ts": FIXTURE_FOLDER,
  "apps/backend/src/core/portable-worker.test.ts": FIXTURE_FOLDER,
  "apps/backend/src/core/self-improvement/diagnostics-ticket.test.ts": TEXT_ONLY,
  "apps/backend/src/core/storage/environment-row-writes.test.ts": FIXTURE_FOLDER,
  "apps/backend/src/core/storage/writer-guards-analysis.test.ts": OWN_TEXT,
  "apps/backend/src/core/validation-merge-base-rerun.test.ts": TEXT_ONLY,
  "apps/backend/tests/claude-cold-dispatch-restart.test.ts": FIXTURE_FOLDER,
  "apps/backend/tests/container-workload.test.ts": FIXTURE_FOLDER,
  "apps/backend/tests/multi-review-claude-bridge-restart.test.ts": FIXTURE_FOLDER,
  "apps/backend/tests/portable-inputs-shared-skills.test.ts": FIXTURE_FOLDER,
  "apps/backend/tests/portable-inputs-stamps.test.ts": FIXTURE_FOLDER,
  "apps/backend/tests/portable-inputs-user-extensions.test.ts": FIXTURE_FOLDER,
  "apps/desktop/tests/source-hint-emitter-vite.integration.test.ts": FIXTURE_FOLDER,
  "apps/web/src/lib/precompress-script.test.ts": FIXTURE_FOLDER,
  "bridges/acp-bridge/src/conformance-provider-replay.test.ts": RECORDINGS,
  "bridges/claude-bridge/src/conformance-provider-replay.test.ts": RECORDINGS,
  "bridges/claude-bridge/src/services/read-only-policy-shell-lists.test.ts": TEXT_ONLY,
  "bridges/codex-bridge/src/app-server/live-coordinator-skills.test.ts": FIXTURE_FOLDER,
  "bridges/cursor-bridge/src/conformance-provider-replay.test.ts": RECORDINGS,
  "bridges/pi-bridge/src/conformance-provider-replay.test.ts": RECORDINGS,
  "packages/cli/tests/launcher-database-faults.test.ts": FIXTURE_FOLDER,
  "packages/cli/tests/launcher-database.test.ts": FIXTURE_FOLDER,
  "packages/cli/tests/launcher-upgrade.test.ts": FIXTURE_FOLDER,
  "packages/cli/tests/scenario-provider-homes.test.ts": FIXTURE_FOLDER,
  "tests/unit/backend-ownership-git.test.ts": FIXTURE_FOLDER,
  "tests/unit/backend-ownership.test.ts": OWN_TEXT,
  "tests/unit/bridge-turbo-cache.integration.test.ts": FIXTURE_FOLDER,
  "tests/unit/flaky-tests-index.test.ts": REGISTER,
  "tests/unit/host-test-scheduler-contention.test.ts": TEST_RUNNER,
  "tests/unit/host-test-scheduler.test.ts": TEST_RUNNER,
  "tests/unit/number-claims.test.ts": REGISTER,
  "tests/unit/playwright-sigterm-webserver.integration.test.ts": TEST_RUNNER,
  "tests/unit/source-search-rules.test.ts": "it holds a fixture test that searches a folder",
  "tests/unit/test-all-root-split.test.ts": TEST_RUNNER,
  "tests/unit/test-prove-verdict.test.ts": TEST_RUNNER,
  "tests/unit/test-prove.test.ts": FIXTURE_FOLDER,
  "tests/unit/test-suite-ownership.test.ts": OWN_TEXT,
  "tests/unit/todo-index.test.ts": REGISTER,
};

const nodeRequire = createRequire(import.meta.url);
/** The scan's own test for a file that only supports tests, on an empty listing. */
const { isHelperFile } = createImportTracer(
  "",
  (name: string) =>
    name === "node:child_process"
      ? { spawnSync: () => ({ status: 0, stdout: "" }) }
      : nodeRequire(name),
  () => false,
);

const IMPORTED =
  /\b(?:import|export)\b(?!\s+type\b)[^;"'`]*?\bfrom\s*["']([^"']+)["']|\bimport\s*\(?\s*["']([^"']+)["']|\brequire\(\s*["']([^"']+)["']/g;

/** The files of the repository a file's imports name, read from the index alone. */
function importResolver(index: Pick<SourceIndex, "files" | "read">) {
  const files = new Set(index.files);
  const packages = new Map<string, { directory: string; exports: Record<string, unknown> }>();
  for (const file of index.files) {
    if (!/^(?:apps|bridges|packages)\/[^/]+\/package\.json$/.test(file)) continue;
    const manifest = JSON.parse(index.read(file) ?? "{}") as { name?: string; exports?: unknown };
    if (!manifest.name || typeof manifest.exports !== "object" || !manifest.exports) continue;
    packages.set(manifest.name, {
      directory: path.posix.dirname(file),
      exports: manifest.exports as Record<string, unknown>,
    });
  }
  const targetOf = (value: unknown): string | undefined =>
    typeof value === "string"
      ? value
      : typeof value === "object" && value !== null
        ? Object.values(value)
            .map(targetOf)
            .find((target) => target !== undefined)
        : undefined;
  function locate(specifier: string, from: string): string | undefined {
    if (specifier.startsWith(".")) return path.posix.join(path.posix.dirname(from), specifier);
    const name = /^(?:@[^/]+\/)?[^/]+/.exec(specifier)?.[0] ?? "";
    const found = packages.get(name);
    if (!found) return undefined;
    const entry = `.${specifier.slice(name.length)}`;
    for (const [key, value] of Object.entries(found.exports)) {
      const [before, after] = key.split("*") as [string, string | undefined];
      const matches =
        after === undefined ? key === entry : entry.startsWith(before) && entry.endsWith(after);
      if (!matches) continue;
      const rest = entry.slice(before.length, entry.length - (after?.length ?? 0));
      const target = targetOf(value)?.replaceAll("*", rest);
      if (target) return path.posix.join(found.directory, target);
    }
    return undefined;
  }
  return (file: string): string[] =>
    [...(index.read(file) ?? "").matchAll(IMPORTED)].flatMap((match) => {
      const base = locate((match[1] ?? match[2] ?? match[3])!, file);
      if (!base) return [];
      const stem = base.replace(/\.[cm]?jsx?$/, "");
      const found = [
        base,
        ...[base, stem].flatMap((entry) => [`${entry}.ts`, `${entry}.tsx`, `${entry}.mts`]),
        `${base}/index.ts`,
      ].find((candidate) => files.has(candidate));
      return found ? [found] : [];
    });
}

/** Every test that searches source files without a rule, and every rule or exemption out of date. */
export function checkSourceSearchRules(
  index: Pick<SourceIndex, "files" | "read" | "exists">,
  notSearching: Readonly<Record<string, string>> = NOT_SEARCHING,
): string[] {
  const config = parseChangeTestConfig({ rules: index.read(RULES_FILE), scheduler: null });
  if (config.problem) return [config.problem];
  const ruled = new Set(config.tests.flatMap((rule) => rule.files));
  const search = createSourceSearch(index.files);
  const importsOf = importResolver(index);
  const cached = <T>(read: (file: string) => T): ((file: string) => T) => {
    const known = new Map<string, T>();
    return (file) => {
      if (!known.has(file)) known.set(file, read(file));
      return known.get(file)!;
    };
  };
  const searchedBy = cached((file) => search(index.read(file) ?? "", file));
  const helpersOf = cached((file) => importsOf(file).filter(isHelperFile));
  /** The folders a test searches, itself or through the helpers it reaches. */
  const foldersOf = (test: string): string[] => {
    // A set grows while it is walked, so this follows helpers of helpers.
    const own = new Set([test]);
    for (const file of own) for (const helper of helpersOf(file)) own.add(helper);
    return [...new Set([...own].flatMap(searchedBy))].sort();
  };
  const problems: string[] = [];
  const searching = new Set<string>();
  for (const file of index.files) {
    if (!TEST_FILE.test(file)) continue;
    const folders = foldersOf(file);
    if (folders.length === 0) continue;
    searching.add(file);
    if (ruled.has(file)) {
      const when = config.tests.flatMap((rule) => (rule.files.includes(file) ? rule.when : []));
      const watched = index.files.some(
        (entry) =>
          folders.some((folder) => entry.startsWith(`${folder}/`)) && matchesAny(entry, when),
      );
      if (!watched) {
        problems.push(
          `${file} searches ${folders.join(", ")}, and its rule in ${RULES_FILE} watches no file there`,
        );
      }
      continue;
    }
    if (notSearching[file] !== undefined) continue;
    problems.push(
      `${file} searches ${folders.join(", ")}, and no rule in ${RULES_FILE} runs it when a file there changes`,
    );
  }
  for (const file of ruled) {
    if (!index.exists(file)) problems.push(`${RULES_FILE} names ${file}, which does not exist`);
    else if (!TEST_FILE.test(file)) problems.push(`${RULES_FILE} names ${file}, which is no test`);
  }
  for (const [file, reason] of Object.entries(notSearching)) {
    if (!searching.has(file)) {
      problems.push(`NOT_SEARCHING names ${file}, which no longer looks like it searches files`);
    } else if (ruled.has(file)) {
      problems.push(`${file} has a rule and is in NOT_SEARCHING; keep one`);
    }
    if (reason.length <= 10) problems.push(`NOT_SEARCHING gives ${file} no reason`);
  }
  return problems;
}
