import { describe, expect, test } from "bun:test";
import {
  activeStandingInstruction,
  parseStandingInstruction,
  standingInstructionEndNotice,
  standingInstructionEndTold,
  standingInstructionEndedAt,
  standingInstructionState,
  type CoordinatorStandingInstruction,
} from "./coordinator-standing-instruction.js";

const SAVED = "2027-01-01T00:10:00.000Z";
const base: CoordinatorStandingInstruction = {
  id: "instruction-1",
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
  test("keeps what is well formed and drops what it does not know", () => {
    expect(parseStandingInstruction({ ...base, extra: "x", changedAt: "later" })).toEqual(base);
    expect(parseStandingInstruction({ ...base, id: "" })).toBeUndefined();
    expect(parseStandingInstruction({ ...base, text: 4 })).toBeUndefined();
    expect(parseStandingInstruction({ ...base, summary: "   " })).toBeUndefined();
    expect(parseStandingInstruction({ ...base, savedAt: "yesterday" })).toBeUndefined();
    expect(parseStandingInstruction(null)).toBeUndefined();
    expect(parseStandingInstruction([base])).toBeUndefined();
  });

  test.each<[string, Record<string, unknown>]>([
    ["an end without who ended it", { endedAt: "2027-01-01T02:00:00.000Z" }],
    ["an unknown ender", { endedAt: "2027-01-01T02:00:00.000Z", endedBy: "timer" }],
    ["an ender without a time", { endedBy: "user" }],
    ["an end at no time", { endedAt: "earlier", endedBy: "user" }],
    ["an end time that is none", { endsAt: "soon" }],
    ["an end condition that is no text", { endsWhen: 7 }],
  ])("%s never leaves an active instruction", (_name, fields) => {
    const record = { ...base, ...fields };
    expect(parseStandingInstruction(record)).toBeUndefined();
    expect(activeStandingInstruction(record, at("2027-01-01T01:00:00Z"))).toBeUndefined();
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
  const now = at("2027-01-01T07:00:00Z");

  test("says the user cleared it until a turn was told", () => {
    const notice = { id: base.id, by: "user" as const, summary: "Build the backlog" };
    expect(standingInstructionEndNotice(cleared, now)).toEqual(notice);
    expect(standingInstructionEndNotice(cleared, now)).toEqual(notice);
    const told = standingInstructionEndTold(cleared, base.id, "2027-01-01T03:00:00.000Z");
    expect(told).toMatchObject({ endedBy: "user", endToldAt: "2027-01-01T03:00:00.000Z" });
    expect(standingInstructionEndNotice(told, now)).toBeUndefined();
  });

  test("says the time passed, also of one the user has dismissed", () => {
    const timed = { ...base, endsAt: "2027-01-01T06:00:00.000Z" };
    const notice = { id: base.id, by: "time" as const, summary: "Build the backlog" };
    expect(standingInstructionEndNotice(timed, now)).toEqual(notice);
    expect(
      standingInstructionEndNotice({ ...timed, dismissedAt: "2027-01-01T06:30:00.000Z" }, now),
    ).toEqual(notice);
  });

  test("says nothing of what the coordinator finished itself, or of one still counting", () => {
    expect(
      standingInstructionEndNotice({ ...cleared, endedBy: "coordinator" }, now),
    ).toBeUndefined();
    expect(standingInstructionEndNotice(base, now)).toBeUndefined();
  });

  test("a turn told of one instruction says nothing about the one that replaced it", () => {
    expect(
      standingInstructionEndTold({ ...cleared, id: "instruction-2" }, base.id, SAVED),
    ).toBeUndefined();
  });
});
