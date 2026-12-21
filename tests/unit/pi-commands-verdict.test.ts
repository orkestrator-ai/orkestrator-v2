import { describe, expect, test } from "bun:test";
import {
  piCommandQualificationFailures,
  type PiCommandProbeResult,
} from "../../scripts/slash-probes/pi-commands-verdict";

function passing(): PiCommandProbeResult {
  return {
    template: { nonceWithArgumentInReply: true },
    literal: {
      dispatch: [202, 202],
      extensionRan: false,
      templateExpanded: false,
      newAssistantRows: [1, 1],
      typedInterpretedControlExpanded: true,
    },
    refreshMidTurn: { turnCompleted: true, addedListedAfterTurn: true },
    refreshIdle: { removedStillListed: false },
    staleSelection: {
      dispatch: 422,
      kind: "command-unavailable",
      statusAfter: "idle",
      newAssistantRows: 0,
    },
  };
}

describe("Pi command qualification verdict", () => {
  test("a run where every operation happened passes", () => {
    expect(piCommandQualificationFailures(passing())).toEqual([]);
  });

  test("a refused literal prompt is not proof that expansion was suppressed", () => {
    for (const dispatch of [
      [400, 202],
      [202, 422],
    ]) {
      const result = passing();
      result.literal.dispatch = dispatch;
      expect(piCommandQualificationFailures(result)).toContain("literal-prompt-not-accepted");
    }
  });

  test("a literal prompt that produced no reply proves nothing", () => {
    const result = passing();
    result.literal.newAssistantRows = [1, 0];
    expect(piCommandQualificationFailures(result)).toEqual(["literal-prompt-produced-no-reply"]);
  });

  test("a 422 for another reason does not prove a stale selection was refused", () => {
    const result = passing();
    result.staleSelection.kind = "prompt-refused";
    expect(piCommandQualificationFailures(result)).toEqual([
      "stale-selection-not-refused-as-unavailable",
    ]);
  });

  test("a stale selection that started a turn fails", () => {
    const result = passing();
    result.staleSelection.newAssistantRows = 1;
    expect(piCommandQualificationFailures(result)).toEqual(["stale-selection-started-a-turn"]);
  });
});
