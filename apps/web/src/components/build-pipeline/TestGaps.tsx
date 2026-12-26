import type { ChangeTestState } from "@orkestrator/protocol/change-tests";
import { testGapCount, testGapGroups, TESTS_NEED_A_LOOK } from "@orkestrator/protocol/test-gaps";

/** Reasons shown here, and files named under one; the Test step lists every entry. */
const SHOWN_REASONS = 5;
const SHOWN_TARGETS = 3;

/**
 * What of the tests has no pass, with the reason, where there is no list of
 * every entry beside it. Nothing here waits for the reader.
 */
export function TestGaps({ state }: { state: ChangeTestState }) {
  const total = testGapCount(state);
  if (total === 0) return null;
  const groups = testGapGroups(state).slice(0, SHOWN_REASONS);
  const covered = groups.reduce((sum, { targets }) => sum + (targets.length || 1), 0);
  return (
    <section aria-label={TESTS_NEED_A_LOOK} className="mt-2 ml-6 text-xs leading-5">
      <h3 className="font-semibold text-amber-300">{TESTS_NEED_A_LOOK}</h3>
      <ul className="mt-1 space-y-1.5">
        {groups.map(({ reason, targets }) => (
          <li key={reason}>
            {targets.slice(0, SHOWN_TARGETS).map((target) => (
              <code key={target} className="block break-all">
                {target}
              </code>
            ))}
            {targets.length > SHOWN_TARGETS ? (
              <p>and {targets.length - SHOWN_TARGETS} more with the same reason</p>
            ) : null}
            <p className="break-words text-muted-foreground">{reason}</p>
          </li>
        ))}
      </ul>
      {covered < total ? (
        <p className="mt-1.5">and {total - covered} more in the Test step</p>
      ) : null}
    </section>
  );
}
