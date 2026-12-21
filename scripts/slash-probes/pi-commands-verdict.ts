/**
 * The pass rule of `pi-commands-probe.mjs`, apart from the live run so its
 * negative checks can be tested: a check that something did not happen counts
 * only when the operation that could have made it happen demonstrably ran.
 */

export interface PiCommandProbeResult {
  template: { nonceWithArgumentInReply: boolean };
  literal: {
    /** HTTP status of each literal prompt. */
    dispatch: number[];
    extensionRan: boolean;
    templateExpanded: boolean;
    /** Assistant replies each literal prompt added. */
    newAssistantRows: number[];
    typedInterpretedControlExpanded: boolean;
  };
  refreshMidTurn: { turnCompleted: boolean; addedListedAfterTurn: boolean };
  refreshIdle: { removedStillListed: boolean };
  staleSelection: {
    dispatch: number;
    kind?: unknown;
    statusAfter?: unknown;
    newAssistantRows: number;
  };
}

export const accepted = (status: number): boolean => status >= 200 && status < 300;

/** The failed checks, by name; empty when the qualification passed. */
export function piCommandQualificationFailures(result: PiCommandProbeResult): string[] {
  const failures: string[] = [];
  const fail = (condition: boolean, name: string) => {
    if (condition) failures.push(name);
  };
  fail(!result.template.nonceWithArgumentInReply, "template-argument");
  const { literal, staleSelection } = result;
  fail(
    literal.dispatch.length !== 2 || !literal.dispatch.every(accepted),
    "literal-prompt-not-accepted",
  );
  fail(
    literal.newAssistantRows.length !== 2 || literal.newAssistantRows.some((count) => count < 1),
    "literal-prompt-produced-no-reply",
  );
  fail(literal.extensionRan, "literal-extension-ran");
  fail(literal.templateExpanded, "literal-template-expanded");
  fail(!literal.typedInterpretedControlExpanded, "interpreted-control-did-not-expand");
  fail(!result.refreshMidTurn.turnCompleted, "mid-turn-refresh-lost-turn");
  fail(!result.refreshMidTurn.addedListedAfterTurn, "added-command-not-listed");
  fail(result.refreshIdle.removedStillListed, "removed-command-still-listed");
  fail(
    staleSelection.dispatch !== 422 || staleSelection.kind !== "command-unavailable",
    "stale-selection-not-refused-as-unavailable",
  );
  fail(
    staleSelection.statusAfter === "running" || staleSelection.newAssistantRows !== 0,
    "stale-selection-started-a-turn",
  );
  return failures;
}
