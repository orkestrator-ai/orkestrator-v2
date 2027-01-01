import { describe, expect, test } from "bun:test";
import {
  activeStandingInstruction,
  parseStandingInstruction,
  standingInstructionEndNotice,
  standingInstructionEndedAt,
  standingInstructionState,
  type CoordinatorStandingInstruction,
} from "./coordinator-standing-instruction.js";

const SAVED = "2027-01-01T00:10:00.000Z";
const base: CoordinatorStandingInstruction = {
  text: "Build all the tickets.",
  summary: "Build the backlog",
  savedAt: SAVED,
  sourceTurnStartedAt: SAVED,
};
const at = (iso: string) => Date.parse(iso);

describe("standingInstructionState", () => {
  test("is active until it ends", () => {
    expect(standingInstructionState(base, at("2027-06-01T00:00:00Z"))).toBe("active");
  });

  test("an end time that has passed ends it, and says when", () => {
    const timed = { ...base, endsAt: "2027-01-01T06:00:00.000Z" };
    expect(standingInstructionState(timed, at("2027-01-01T05:59:59Z"))).toBe("active");
    expect(standingInstructionState(timed, at("2027-01-01T06:00:00Z"))).toBe("expired");
    expect(standingInstructionEndedAt(timed, at("2027-01-01T07:00:00Z"))).toBe(timed.endsAt);
    expect(standingInstructionEndedAt(timed, at("2027-01-01T01:00:00Z"))).toBeUndefined();
  });

  test("the user's clear and the coordinator's finish are told apart", () => {
    const endedAt = "2027-01-01T02:00:00.000Z";
    expect(standingInstructionState({ ...base, endedAt, endedBy: "user" }, 0)).toBe("cleared");
    expect(standingInstructionState({ ...base, endedAt, endedBy: "coordinator" }, 0)).toBe(
      "finished",
    );
  });
});

describe("parseStandingInstruction", () => {
  test("keeps what is well formed and drops what is not", () => {
    expect(parseStandingInstruction({ ...base, extra: "x", endsAt: "soon" })).toEqual(base);
    expect(parseStandingInstruction({ ...base, text: 4 })).toBeUndefined();
    expect(parseStandingInstruction({ ...base, summary: "   " })).toBeUndefined();
    expect(parseStandingInstruction({ ...base, savedAt: "yesterday" })).toBeUndefined();
    expect(parseStandingInstruction(null)).toBeUndefined();
    expect(parseStandingInstruction([base])).toBeUndefined();
  });

  test("an end without who ended it is not an end", () => {
    expect(parseStandingInstruction({ ...base, endedAt: "2027-01-01T02:00:00.000Z" })).toEqual(
      base,
    );
  });

  test("bounds the words", () => {
    const parsed = parseStandingInstruction({ ...base, text: "x".repeat(5000) });
    expect(parsed?.text.length).toBe(2000);
  });
});

describe("activeStandingInstruction", () => {
  test("is the instruction only while it counts", () => {
    expect(activeStandingInstruction(base, at("2027-01-02T00:00:00Z"))).toEqual(base);
    expect(
      activeStandingInstruction(
        { ...base, endsAt: "2027-01-01T06:00:00.000Z" },
        at("2027-01-02T00:00:00Z"),
      ),
    ).toBeUndefined();
    expect(
      activeStandingInstruction(
        { ...base, endedAt: SAVED, endedBy: "user" },
        at("2027-01-02T00:00:00Z"),
      ),
    ).toBeUndefined();
    expect(activeStandingInstruction({ nonsense: true }, 0)).toBeUndefined();
  });
});

describe("standingInstructionEndNotice", () => {
  const cleared = { ...base, endedAt: "2027-01-01T02:00:00.000Z", endedBy: "user" };

  test("tells the turn after the clear, once", () => {
    const now = at("2027-01-01T03:00:00Z");
    expect(standingInstructionEndNotice(cleared, now, "2027-01-01T01:00:00.000Z")).toEqual({
      by: "user",
      summary: "Build the backlog",
    });
    expect(standingInstructionEndNotice(cleared, now, "2027-01-01T02:30:00.000Z")).toBeUndefined();
  });

  test("tells that the time passed", () => {
    const timed = { ...base, endsAt: "2027-01-01T06:00:00.000Z" };
    expect(
      standingInstructionEndNotice(timed, at("2027-01-01T07:00:00Z"), "2027-01-01T05:00:00.000Z"),
    ).toEqual({ by: "time", summary: "Build the backlog" });
  });

  test("says nothing of what the coordinator finished itself, or of one still counting", () => {
    expect(
      standingInstructionEndNotice(
        { ...base, endedAt: "2027-01-01T02:00:00.000Z", endedBy: "coordinator" },
        at("2027-01-01T03:00:00Z"),
        "2027-01-01T01:00:00.000Z",
      ),
    ).toBeUndefined();
    expect(standingInstructionEndNotice(base, at("2027-01-01T03:00:00Z"), SAVED)).toBeUndefined();
    expect(
      standingInstructionEndNotice(cleared, at("2027-01-01T03:00:00Z"), undefined),
    ).toBeUndefined();
  });
});
