/**
 * A test that searches this repository's source files imports none of them, so
 * the Test step cannot find it by its imports. It needs a rule under `tests` in
 * `.orkestrator-change-tests.json` that says which files it searches, or the
 * change that breaks it goes through without it.
 *
 * Detection is the Test step's own (`source-search.ts`): a test that lists the
 * files of a folder of the repository. A test it takes for one by mistake goes
 * in {@link NOT_SEARCHING} with the reason.
 */
import { parseChangeTestConfig } from "../../apps/backend/src/core/test-selection/config";
import { createSourceSearch } from "../../apps/backend/src/core/test-selection/source-search";
import type { SourceIndex } from "./repository-index";

const RULES_FILE = ".orkestrator-change-tests.json";
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

const FIXTURE_FOLDER = "it lists a temporary folder it made; the path belongs to its fixture";
const TEXT_ONLY = "the path is in a text or command it compares, and it lists nothing there";
const RECORDINGS = "it lists the recordings its own run writes to a temporary folder";
const REGISTER = "the guard stage runs it for every change (`doc-registers`)";

/** Tests that look as if they search source files and do not. */
export const NOT_SEARCHING: Readonly<Record<string, string>> = {
  "apps/backend/src/core/capabilities/scoped-delivery.test.ts": FIXTURE_FOLDER,
  "apps/backend/src/core/environments/agent-skills.test.ts": FIXTURE_FOLDER,
  "apps/backend/src/core/portable-worker.test.ts": FIXTURE_FOLDER,
  "apps/backend/src/core/self-improvement/diagnostics-ticket.test.ts": TEXT_ONLY,
  "apps/backend/src/core/storage/environment-row-writes.test.ts": FIXTURE_FOLDER,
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
  "bridges/cursor-bridge/src/conformance-provider-replay.test.ts": RECORDINGS,
  "bridges/pi-bridge/src/conformance-provider-replay.test.ts": RECORDINGS,
  "packages/cli/tests/scenario-provider-homes.test.ts": FIXTURE_FOLDER,
  "tests/unit/bridge-turbo-cache.integration.test.ts": FIXTURE_FOLDER,
  "tests/unit/flaky-tests-index.test.ts": REGISTER,
  "tests/unit/number-claims.test.ts": REGISTER,
  "tests/unit/source-search-rules.test.ts": "it holds a fixture test that searches a folder",
  "tests/unit/todo-index.test.ts": REGISTER,
};

/** Every test that searches source files without a rule, and every rule or exemption out of date. */
export function checkSourceSearchRules(
  index: Pick<SourceIndex, "files" | "read" | "exists">,
  notSearching: Readonly<Record<string, string>> = NOT_SEARCHING,
): string[] {
  const config = parseChangeTestConfig({ rules: index.read(RULES_FILE), scheduler: null });
  if (config.problem) return [config.problem];
  const ruled = new Set(config.tests.flatMap((rule) => rule.files));
  const search = createSourceSearch(index.files);
  const problems: string[] = [];
  const searching = new Set<string>();
  for (const file of index.files) {
    if (!TEST_FILE.test(file)) continue;
    const folders = search(index.read(file) ?? "", file);
    if (folders.length === 0) continue;
    searching.add(file);
    if (ruled.has(file) || notSearching[file] !== undefined) continue;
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
