/**
 * What the evidence says of a failure's cause, as an entry's record keeps it: the
 * verdict, and where that stays unclear, what was tried to find it
 * (`docs/architecture/test-step.md`, "Why a check failed").
 */
import type { ChangeTestItem } from "@orkestrator/protocol/change-tests";
import type { ReviewValidationTestReport } from "@orkestrator/protocol/review-workflow";
import type {
  ValidationCheckCause,
  ValidationFailureVerdict,
} from "@orkestrator/protocol/validation-failure-triage";

export type TestVerdict = NonNullable<ReviewValidationTestReport["verdicts"]>[number];
export type FailureCause = Pick<ChangeTestItem, "verdict" | "alreadyBroken" | "causeTried">;

const VERDICT_RANK: Record<ValidationFailureVerdict, number> = {
  unrelated: 0,
  undetermined: 1,
  related: 2,
};
const worst = (verdicts: ValidationFailureVerdict[]): ValidationFailureVerdict =>
  verdicts.reduce(
    (current, next) => (VERDICT_RANK[next] > VERDICT_RANK[current] ? next : current),
    "unrelated",
  );
const ON_TARGET = ["failed-on-merge-base", "failed-on-target-ci", "failed-on-same-base"];

const TRACED =
  "The code its failing tests import was compared with the changed files, and known failures of the target branch were looked up.";
/** Why that did not tell, the most telling reason first. */
const UNTOLD: readonly [reason: string, words: string][] = [
  [
    "passed-on-merge-base",
    "A failing test passes on the target branch when its file runs alone, which a failure under load does too.",
  ],
  [
    "reaches-changed-file-indirectly",
    "A failing test reaches a changed file only through many others.",
  ],
  ["global-change", "The change edits settings that every test depends on."],
  [
    "not-import-traceable",
    "They run the whole application, so their imports do not show what they reach.",
  ],
  ["dependency-graph-incomplete", "Not all of those imports could be followed."],
  ["test-file-unknown", "The output does not say which file a failing test is in."],
];
const NO_NAMES =
  "Its output was searched for failing tests to compare with the changed files and the target branch, and none could be matched.";
/** Where the named failures are not the change's, and the command failed for something else too. */
export const MORE_THAN_NAMED =
  "The failing tests it names are not because of this change, but they do not explain the whole failure.";

/** What the triage says about one entry's failures, taken together. */
export function causeOfFailures(verdicts: readonly TestVerdict[]): FailureCause {
  if (verdicts.length === 0) return { verdict: "undetermined", causeTried: NO_NAMES };
  const verdict = worst(verdicts.map((entry) => entry.verdict));
  const alreadyBroken =
    verdict === "unrelated" &&
    verdicts.every((entry) => entry.reasons.some((reason) => ON_TARGET.includes(reason)));
  if (verdict === "undetermined") {
    const open = verdicts.filter((entry) => entry.verdict === "undetermined");
    const why = UNTOLD.find(([reason]) => open.some((entry) => entry.reasons.includes(reason)));
    return { verdict, causeTried: why ? `${TRACED} ${why[1]}` : TRACED };
  }
  return { verdict, ...(alreadyBroken ? { alreadyBroken: true as const } : {}) };
}

/**
 * What a failed format, lint, type or guard check becomes, with its words.
 * `tests` is what the tests it ran say, where it ran any. Undefined where those
 * say enough by themselves.
 */
export function causeOfCheck(
  check: ValidationCheckCause | undefined,
  tests: FailureCause,
  says: string,
): (FailureCause & { detail: string }) | undefined {
  if (!check) return undefined;
  const { cause, tried, error } = check;
  if (cause !== "change" && tests.verdict === "related") return undefined;
  if (cause === "unclear" && tests.verdict === "unrelated") return undefined;
  const code = /[.!?…]$/.test(says) ? says : `${says}.`;
  const detail = [code, cause === "unclear" ? "" : tried, error ? `The error: ${error}` : ""]
    .filter(Boolean)
    .join(" ");
  if (cause === "change") return { verdict: "related", detail };
  if (cause === "target") return { verdict: "unrelated", alreadyBroken: true, detail };
  return { verdict: "undetermined", causeTried: tried, detail };
}
