import { describe, expect, test } from "bun:test";
import { usageLimitResendPrompt } from "./agent-account-auto-switch.js";
import type { PlanUsageSnapshot } from "./plan-usage.js";
import {
  currentUsageLimitStop,
  newerUsageLimitStop,
  nextUsageLimitStopRevision,
  parseUsageLimitStopView,
  USAGE_LIMIT_RESUME_GRACE_MS,
  USAGE_LIMIT_RESUME_MAX_LATE_MS,
  usageLimitResetIsAhead,
  usageLimitResumeDueAt,
  usageLimitResumeIsLate,
  usageLimitRoomReading,
  withoutPendingResume,
  type UsageLimitStopRecord,
} from "./usage-limit-resume.js";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const HOUR = 60 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

const scheduled: UsageLimitStopRecord = {
  requestId: "request-1",
  providerSessionId: "provider-1",
  state: "scheduled",
  resetsAt: iso(NOW + HOUR),
  stoppedAt: iso(NOW),
  setAt: iso(NOW),
  automatic: true,
  waitingFor: "still-limited",
};

function usage(windows: PlanUsageSnapshot["windows"], extra: Partial<PlanUsageSnapshot> = {}) {
  return {
    platform: "claude",
    status: "ok",
    windows,
    fetchedAt: iso(NOW),
    ...extra,
  } satisfies PlanUsageSnapshot as PlanUsageSnapshot;
}

const weekly = (usedPercent: number, resetsAt?: number) => ({
  window: "seven_day",
  usedPercent,
  ...(resetsAt === undefined ? {} : { resetsAt: iso(resetsAt) }),
});
const fiveHour = (usedPercent: number, resetsAt?: number) => ({
  window: "five_hour",
  usedPercent,
  ...(resetsAt === undefined ? {} : { resetsAt: iso(resetsAt) }),
});

describe("a stored stop", () => {
  test("reads back what was written, without private fields", () => {
    const { providerSessionId: _providerSessionId, ...view } = scheduled;
    expect(parseUsageLimitStopView(scheduled)).toEqual(view);
  });

  test.each([
    ["nothing", undefined],
    ["a list", []],
    ["no turn", { ...scheduled, requestId: " " }],
    ["an unknown state", { ...scheduled, state: "paused" }],
    ["a resume with no time", { ...scheduled, resetsAt: undefined }],
    ["an offer with an unreadable time", { ...scheduled, state: "available", resetsAt: "soon" }],
    ["no stop time", { ...scheduled, stoppedAt: 5 }],
  ])("%s reads as absent", (_name, value) => {
    expect(parseUsageLimitStopView(value)).toBeUndefined();
  });

  test("an unknown reason or wait from a newer backend is dropped, not the stop", () => {
    expect(
      parseUsageLimitStopView({ ...scheduled, reason: "new-reason", waitingFor: "new-wait" }),
    ).toMatchObject({ state: "scheduled" });
  });

  test("keeps its revision, and drops one that is not a count", () => {
    expect(parseUsageLimitStopView({ ...scheduled, revision: 3 })?.revision).toBe(3);
    for (const revision of [0, -1, 1.5, "3", Number.NaN, null]) {
      const view = parseUsageLimitStopView({ ...scheduled, revision });
      expect(view).toMatchObject({ state: "scheduled" });
      expect(view).not.toHaveProperty("revision");
    }
  });

  test("each change gets the next revision, also after a record that had none", () => {
    expect(nextUsageLimitStopRevision(undefined)).toBe(1);
    expect(nextUsageLimitStopRevision(scheduled)).toBe(1);
    expect(nextUsageLimitStopRevision({ ...scheduled, revision: 4 })).toBe(5);
  });

  test("the view stored last is the newer one; the first stands when neither is", () => {
    const older = { ...scheduled, revision: 1 };
    const newer = { ...scheduled, state: "available" as const, revision: 2 };
    expect(newerUsageLimitStop(older, newer)).toBe(newer);
    expect(newerUsageLimitStop(newer, older)).toBe(newer);
    expect(newerUsageLimitStop(older, { ...newer, revision: 1 })).toBe(older);
    expect(newerUsageLimitStop(scheduled, older)).toBe(older);
  });

  test("counts only while its turn is the conversation's last word", () => {
    const session = {
      providerSessionId: "provider-1",
      dispatchedRequestIds: ["request-0", "request-1"],
      usageLimitStop: scheduled,
    };
    expect(currentUsageLimitStop(session)).toEqual(scheduled);
    expect(
      currentUsageLimitStop({ ...session, dispatchedRequestIds: ["request-1", "request-2"] }),
    ).toBeUndefined();
    expect(currentUsageLimitStop({ ...session, providerSessionId: "provider-2" })).toBeUndefined();
    expect(
      currentUsageLimitStop({ ...session, interruptedRequestIds: ["request-1"] }),
    ).toBeUndefined();
  });

  test("cancelling keeps the turn and its reset, and drops the rest", () => {
    expect(withoutPendingResume(scheduled)).toEqual({
      requestId: "request-1",
      providerSessionId: "provider-1",
      state: "available",
      resetsAt: scheduled.resetsAt!,
      stoppedAt: scheduled.stoppedAt,
    });
  });
});

describe("when a resume is due", () => {
  test("a little after the reset", () => {
    expect(usageLimitResumeDueAt(scheduled)).toBe(NOW + HOUR + USAGE_LIMIT_RESUME_GRACE_MS);
    expect(usageLimitResetIsAhead(scheduled, NOW)).toBe(true);
    expect(usageLimitResetIsAhead(scheduled, NOW + HOUR)).toBe(false);
    expect(usageLimitResetIsAhead({}, NOW)).toBe(false);
  });

  test("exactly a day late is still sent, any later is asked about", () => {
    const limit = NOW + HOUR + USAGE_LIMIT_RESUME_MAX_LATE_MS;
    expect(usageLimitResumeIsLate(scheduled, limit)).toBe(false);
    expect(usageLimitResumeIsLate(scheduled, limit + 1)).toBe(true);
  });

  test("a resume the user set after the reset is as old as their choice", () => {
    const chosen = NOW + 50 * HOUR;
    const record = { resetsAt: iso(NOW), setAt: iso(chosen) };
    expect(usageLimitResumeIsLate(record, chosen + HOUR)).toBe(false);
  });
});

describe("what a reading says about room", () => {
  const read = (snapshot: PlanUsageSnapshot | undefined) =>
    usageLimitRoomReading("claude", snapshot, NOW);

  test("a used-up limit names its reset", () => {
    expect(read(usage([weekly(100, NOW + 40 * HOUR), fiveHour(20, NOW + HOUR)]))).toEqual({
      status: "limited",
      resetsAt: NOW + 40 * HOUR,
    });
    expect(read(usage([weekly(30, NOW + 40 * HOUR), fiveHour(100, NOW + HOUR)]))).toEqual({
      status: "limited",
      resetsAt: NOW + HOUR,
    });
  });

  test("with both used up the later reset counts", () => {
    expect(read(usage([weekly(100, NOW + 40 * HOUR), fiveHour(100, NOW + HOUR)]))).toEqual({
      status: "limited",
      resetsAt: NOW + 40 * HOUR,
    });
  });

  test("a reset the provider does not name is never estimated", () => {
    expect(read(usage([weekly(100)]))).toEqual({ status: "limited" });
    expect(read(usage([weekly(100), fiveHour(100, NOW + HOUR)]))).toEqual({ status: "limited" });
  });

  test("room needs fresh numbers", () => {
    const windows = [weekly(30, NOW + 40 * HOUR), fiveHour(10, NOW + HOUR)];
    expect(read(usage(windows))).toEqual({ status: "room" });
    expect(read(usage(windows, { stale: true }))).toEqual({ status: "unreadable" });
    expect(read(usage(windows, { status: "unavailable" }))).toEqual({ status: "unreadable" });
    expect(read(usage([]))).toEqual({ status: "unreadable" });
    expect(read(undefined)).toEqual({ status: "unreadable" });
  });
});

test("the continuing prompt says why, and is not the user speaking", () => {
  const reset = usageLimitResendPrompt("reset");
  expect(reset).toContain("usage available again");
  expect(reset).toContain("not by the user");
  expect(reset).toContain("Do not repeat work");
  expect(reset).not.toBe(usageLimitResendPrompt());
});
