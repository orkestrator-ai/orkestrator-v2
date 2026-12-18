import { describe, expect, test } from "bun:test";
import { NATIVE_AGENT_READ_OVERLOADED } from "@orkestrator/protocol/native-agent";
import { nativeReadDelay, nativeRecoveringLabel, nativeRetryAction } from "./native-read-delay";

const BUSY = NATIVE_AGENT_READ_OVERLOADED;

describe("nativeReadDelay", () => {
  test("no errors: nothing delayed, nothing failed", () => {
    expect(nativeReadDelay(null, null, null)).toEqual({
      transcriptFailure: null,
      stateFailure: null,
      readDelayed: false,
    });
  });

  test("overload on either or both parts is a delay, never a failure", () => {
    for (const [transcript, state] of [
      [BUSY, null],
      [null, BUSY],
      [BUSY, BUSY],
    ] as const) {
      expect(nativeReadDelay(transcript, state, null)).toEqual({
        transcriptFailure: null,
        stateFailure: null,
        readDelayed: true,
      });
    }
  });

  test("a genuine failure beside an overload still surfaces as the failure", () => {
    expect(nativeReadDelay(BUSY, "Session not found", null)).toEqual({
      transcriptFailure: null,
      stateFailure: "Session not found",
      readDelayed: false,
    });
    expect(nativeReadDelay("Transcript unavailable", BUSY, null)).toEqual({
      transcriptFailure: "Transcript unavailable",
      stateFailure: null,
      readDelayed: false,
    });
  });

  test("a runtime error keeps the error presentation even when reads are only busy", () => {
    expect(nativeReadDelay(BUSY, BUSY, "Bridge exited")).toEqual({
      transcriptFailure: null,
      stateFailure: null,
      readDelayed: false,
    });
  });

  test("genuine failures pass through unchanged", () => {
    expect(nativeReadDelay("a", "b", undefined)).toEqual({
      transcriptFailure: "a",
      stateFailure: "b",
      readDelayed: false,
    });
  });
});

describe("recovering label and retry", () => {
  test("a delayed read says it is checking for updates and retries with a manual read", () => {
    expect(nativeRecoveringLabel("Claude", true)).toBe("Checking for updates…");
    expect(nativeRetryAction(true)).toBe("refresh");
  });

  test("otherwise it reconnects", () => {
    expect(nativeRecoveringLabel("Claude", false)).toBe("Reconnecting to Claude…");
    expect(nativeRetryAction(false)).toBe("connect");
  });
});
