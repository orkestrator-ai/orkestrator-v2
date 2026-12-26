/**
 * The Address Findings turns a Multi Review has left behind.
 *
 * Its `stepRuntimes` holds one turn per step, so each turn replaces the one
 * before. The earlier ones are kept beside the stored snapshot, never in it: a
 * version that does not know a snapshot field refuses the whole review, and
 * one that does not know this field ignores it
 * (docs/architecture/work-history.md, "A Multi Review with a Test step").
 */

/** Earlier turns one review keeps; the oldest go first. As many as its test runs. */
export const MAX_KEPT_ADDRESS_FINDINGS_TURNS = 20;

/** When a turn ran, and nothing else about it. */
export interface AddressFindingsTurn {
  startedAt: string;
  /** Absent when nobody recorded its end. */
  completedAt?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function turnOf(value: unknown): AddressFindingsTurn | undefined {
  if (!isRecord(value) || typeof value.startedAt !== "string") return undefined;
  const { startedAt, completedAt } = value;
  if (!Number.isFinite(Date.parse(startedAt))) return undefined;
  return typeof completedAt === "string" && Number.isFinite(Date.parse(completedAt))
    ? { startedAt, completedAt }
    : { startedAt };
}

function runtimeOf(snapshot: unknown, step: "prepare" | "address-findings") {
  const runtimes = isRecord(snapshot) ? snapshot.stepRuntimes : undefined;
  return turnOf(isRecord(runtimes) ? runtimes[step] : undefined);
}

/** The turns a stored review keeps, in any shape another version may have left. */
export function keptAddressFindingsTurns(record: unknown): AddressFindingsTurn[] {
  const kept = isRecord(record) ? record.addressFindingsTurns : undefined;
  return Array.isArray(kept) ? kept.flatMap((turn) => turnOf(turn) ?? []) : [];
}

/**
 * The turns to keep when `next` replaces the stored `previous`: those it had,
 * and its own turn when `next` no longer holds it. Undefined when there are
 * none. A restarted preparation starts the review over, and its record too.
 */
export function nextAddressFindingsTurns(
  previous: { snapshot: unknown } | undefined,
  next: unknown,
): AddressFindingsTurn[] | undefined {
  if (!previous) return undefined;
  const prepared = runtimeOf(previous.snapshot, "prepare")?.startedAt;
  if (prepared !== runtimeOf(next, "prepare")?.startedAt) return undefined;
  const replaced = runtimeOf(previous.snapshot, "address-findings");
  const current = runtimeOf(next, "address-findings")?.startedAt;
  const turns = new Map(
    [...keptAddressFindingsTurns(previous), ...(replaced ? [replaced] : [])].map((turn) => [
      turn.startedAt,
      turn,
    ]),
  );
  if (current) turns.delete(current);
  return turns.size > 0
    ? Array.from(turns.values()).slice(-MAX_KEPT_ADDRESS_FINDINGS_TURNS)
    : undefined;
}
