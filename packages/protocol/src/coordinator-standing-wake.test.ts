import { describe, expect, test } from "bun:test";
import {
  isStandingWakeMail,
  parseStandingWake,
  standingWakeMailObsolete,
  standingWakeNotice,
  standingWakeRequestId,
  standingWakeStopText,
  standingWakeTurn,
  type CoordinatorStandingWake,
} from "./coordinator-standing-wake.js";

const at = (minute: number) => new Date(Date.UTC(2027, 0, 1, 0, minute)).toISOString();
const NOW = Date.parse(at(59));
const full: CoordinatorStandingWake = {
  instructionId: "i1",
  attempts: 2,
  idle: { turn: at(1), since: at(2) },
  lastWake: {
    at: at(3),
    turn: at(1),
    requestId: "r1",
    uncounted: true,
    undelivered: true,
    hadRoom: true,
    doubtful: true,
  },
  blocked: 1,
  stopped: { at: at(4), reason: "no-new-work", wakes: 3 },
  needsUser: { turn: at(1), at: at(5), text: "Merge them." },
};

describe("the stored record", () => {
  test("reads back whole, and only for the instruction it is about", () => {
    expect(parseStandingWake(JSON.parse(JSON.stringify(full)), "i1")).toEqual(full);
    expect(parseStandingWake(full, "i2")).toBeUndefined();
  });

  test("a part that cannot be read is dropped alone; without a count there is no record", () => {
    expect(
      parseStandingWake(
        {
          ...full,
          idle: { turn: "x", since: at(2) },
          lastWake: 5,
          blocked: -1,
          stopped: { at: at(4), reason: "newer", wakes: 3 },
          needsUser: { turn: at(1), at: at(5), text: "  " },
        },
        "i1",
      ),
    ).toEqual({ instructionId: "i1", attempts: 2 });
    for (const attempts of [undefined, -1, 1.5, "2", 1e9])
      expect(parseStandingWake({ ...full, attempts }, "i1")).toBeUndefined();
    for (const value of [null, [], "x", undefined])
      expect(parseStandingWake(value, "i1")).toBeUndefined();
  });
});

test("a status question leaves the turn before it the newest", () => {
  expect(standingWakeTurn({ lastTurnStartedAt: at(3) })).toBe(at(3));
  expect(
    standingWakeTurn({
      lastTurnStartedAt: at(3),
      statusTurn: { previousTurnStartedAt: at(1) } as never,
    }),
  ).toBe(at(1));
});

describe("what the user is shown", () => {
  const conversation = (wake: Partial<CoordinatorStandingWake>, fields = {}) => ({
    standingInstruction: {
      id: "i1",
      text: "Build everything.",
      summary: "Everything",
      savedAt: at(0),
      sourceTurnStartedAt: at(0),
    },
    standingWake: { instructionId: "i1", attempts: 3, ...wake },
    lastTurnStartedAt: at(1),
    ...fields,
  });
  const notice = (...args: Parameters<typeof conversation>) =>
    standingWakeNotice(conversation(...args), NOW)?.notice;
  const { stopped, needsUser } = full;

  test("the stop, until the user writes to it", () => {
    expect(notice({ stopped })).toEqual({ kind: "stopped", ...stopped! });
    expect(notice({ stopped }, { lastUserTurnStartedAt: at(2) })).toMatchObject({
      kind: "stopped",
    });
    expect(notice({ stopped }, { lastUserTurnStartedAt: at(6) })).toBeUndefined();
  });

  test("what it asked of the user, while that is its newest turn", () => {
    expect(notice({ needsUser, stopped })).toEqual({
      kind: "needs-user",
      at: at(5),
      text: "Merge them.",
    });
    expect(notice({ needsUser }, { lastTurnStartedAt: at(7) })).toBeUndefined();
  });

  test("nothing while it is only being woken, or once the instruction ended", () => {
    expect(notice({})).toBeUndefined();
    const ended = conversation({ stopped });
    expect(
      standingWakeNotice(
        {
          ...ended,
          standingInstruction: {
            ...ended.standingInstruction,
            endedAt: at(6),
            endedBy: "coordinator",
          },
        },
        NOW,
      ),
    ).toBeUndefined();
  });

  test("its waiting mail counts only for this wake, this instruction and this turn", () => {
    const requestId = standingWakeRequestId("x");
    const from = {
      kind: "system" as const,
      projectId: "p",
      source: "workflow" as const,
      resourceId: "m",
    };
    const mail = { from, requestId };
    expect(isStandingWakeMail(mail)).toBe(true);
    expect(isStandingWakeMail({ ...mail, requestId: "status-x" })).toBe(false);
    expect(isStandingWakeMail({ ...mail, from: { kind: "user" } })).toBe(false);

    const lastWake = { at: at(3), turn: at(1), requestId };
    const obsolete = (
      fields = {},
      changed: Partial<Parameters<typeof standingWakeMailObsolete>[1]> = {},
    ) => standingWakeMailObsolete(conversation({ lastWake }, fields), { ...mail, ...changed }, NOW);
    const { standingInstruction } = conversation({});
    expect(obsolete()).toBe(false);
    expect(obsolete({}, { requestId: standingWakeRequestId("older") })).toBe(true);
    expect(obsolete({ standingInstruction: { ...standingInstruction, id: "i2" } })).toBe(true);
    expect(obsolete({ standingInstruction: { ...standingInstruction, endsAt: at(5) } })).toBe(true);
    expect(obsolete({ lastUserTurnStartedAt: at(4) })).toBe(true);
    expect(obsolete({ lastTurnStartedAt: at(4) })).toBe(true);
    // That turn may be its own refused attempt, or a person asked for it now.
    expect(obsolete({ lastTurnStartedAt: at(4) }, { placementReason: "retrying" })).toBe(false);
    expect(obsolete({ lastTurnStartedAt: at(4) }, { userReleasedAt: at(5) })).toBe(false);
  });

  test("the reason as a sentence", () => {
    expect(standingWakeStopText("no-new-work", 3)).toBe(
      "It was woken 3 times and started no new work.",
    );
    expect(standingWakeStopText("no-new-work", 1)).toContain("1 time and");
    expect(standingWakeStopText("wake-budget", 0)).toContain("limit on automatic wakes");
  });
});
