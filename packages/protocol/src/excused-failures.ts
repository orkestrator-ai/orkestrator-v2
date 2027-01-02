/**
 * The excuse a failed command of a Fix report may carry (`excusedFailures`).
 *
 * Apart from `fix-report-entries.ts` because the renderer checks stored
 * reviews with it at startup and needs none of the rest there.
 */

/** Why a failed command may be no fault of the change. */
export const EXCUSE_REASONS = ["pre-existing", "flaky", "unrelated", "environmental"] as const;

function text(value: unknown): boolean {
  return typeof value === "string" && value.length <= 16_384 && value.trim().length > 0;
}

/** Whether `excusedFailures` names at least one failure, each with a reason and evidence. */
export function isExcusedValidationFailures(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 128 &&
    value.every(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        !Array.isArray(entry) &&
        Object.keys(entry).length === 3 &&
        text(entry.failure) &&
        EXCUSE_REASONS.some((reason) => reason === entry.reason) &&
        text(entry.evidence),
    )
  );
}
