/**
 * The Address Findings turns a Multi Review has left behind.
 *
 * Its `stepRuntimes` holds one turn per step, so each turn replaces the one
 * before. The earlier ones are kept beside the stored snapshot, never in it: a
 * version that does not know a snapshot field refuses the whole review, and
 * one that does not know this field ignores it
 * (docs/architecture/work-history.md, "A Multi Review with a Test step").
 */

/** Earlier turns one review keeps, besides the current one; the oldest go first. */
export const MAX_KEPT_ADDRESS_FINDINGS_TURNS = 20;

/** When a turn ran and in which round, and nothing else about it. */
export interface AddressFindingsTurn {
  startedAt: string;
  /** Absent when nobody recorded its end. */
  completedAt?: string;
  /**
   * Its round, from 1, noted while the test run before it is still in the
   * bounded test history. Absent when no run was: a turn of the first round, or
   * one stored before rounds were noted.
   */
  round?: number;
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

function isRound(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

/**
 * The turns a stored review keeps, in any shape another version may have left.
 * The turn its snapshot still holds is among them only for its round.
 */
export function keptAddressFindingsTurns(record: unknown): AddressFindingsTurn[] {
  const kept = isRecord(record) ? record.addressFindingsTurns : undefined;
  if (!Array.isArray(kept)) return [];
  return kept.flatMap((value: unknown) => {
    const turn = turnOf(value);
    if (!turn) return [];
    const round = isRecord(value) ? value.round : undefined;
    return [isRound(round) ? { ...turn, round } : turn];
  });
}

/**
 * The round a turn opened: the one after the newest test run that started
 * before it. Undefined when the snapshot's test history has no such run. The
 * history drops its oldest runs first, so a run it still has from before the
 * turn is the one the turn followed.
 */
function roundOpenedAt(snapshot: unknown, startedAt: string): number | undefined {
  const testing = isRecord(snapshot) ? snapshot.testing : undefined;
  const history = isRecord(testing) && Array.isArray(testing.history) ? testing.history : [];
  let newest: { at: number; round: number } | undefined;
  for (const run of history as unknown[]) {
    if (!isRecord(run) || typeof run.startedAt !== "string") continue;
    // Runs count their rounds from 0.
    const round = typeof run.iteration === "number" ? run.iteration + 1 : undefined;
    const at = Date.parse(run.startedAt);
    if (!isRound(round) || !(at < Date.parse(startedAt))) continue;
    if (!newest || at >= newest.at) newest = { at, round };
  }
  return newest && newest.round + 1;
}

/**
 * The turns to keep when `next` replaces the stored `previous`: those it had,
 * and its own turn when `next` no longer holds it. The turn `next` holds is
 * kept only for its round, once that is a later one, because tests that repeat
 * can push the run before it out of the history. Undefined when there are none.
 * A restarted preparation starts the review over, and its record too.
 */
export function nextAddressFindingsTurns(
  previous: { snapshot: unknown } | undefined,
  next: unknown,
): AddressFindingsTurn[] | undefined {
  if (!previous) return undefined;
  const prepared = runtimeOf(previous.snapshot, "prepare")?.startedAt;
  if (prepared !== runtimeOf(next, "prepare")?.startedAt) return undefined;
  const replaced = runtimeOf(previous.snapshot, "address-findings");
  const current = runtimeOf(next, "address-findings");
  const turns = new Map<string, AddressFindingsTurn>();
  for (const turn of [...keptAddressFindingsTurns(previous), replaced, current]) {
    if (!turn) continue;
    const { startedAt } = turn;
    const round =
      turns.get(startedAt)?.round ??
      turn.round ??
      // `next` first: only it has a run that was noted in this same save.
      roundOpenedAt(next, startedAt) ??
      roundOpenedAt(previous.snapshot, startedAt);
    turns.set(startedAt, { ...turn, ...(round ? { round } : {}) });
  }
  const currentRound = current && turns.get(current.startedAt)?.round;
  if (current) turns.delete(current.startedAt);
  const kept = Array.from(turns.values()).slice(-MAX_KEPT_ADDRESS_FINDINGS_TURNS);
  // Its times are the snapshot's to tell.
  if (current && currentRound) kept.push({ startedAt: current.startedAt, round: currentRound });
  return kept.length > 0 ? kept : undefined;
}
