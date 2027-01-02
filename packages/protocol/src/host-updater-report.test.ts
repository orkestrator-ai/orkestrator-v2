import { describe, expect, test } from "bun:test";
import { parseHostUpdaterReport } from "./host-updater-report.js";

describe("parseHostUpdaterReport", () => {
  test("accepts each report the executor sends", () => {
    expect(parseHostUpdaterReport({ type: "ready" })).toEqual({ type: "ready" });
    expect(
      parseHostUpdaterReport({
        type: "check",
        latestVersion: "2.22.0",
        updateAvailable: true,
        checkedAt: "2026-10-16T12:00:00.000Z",
        error: null,
        checkRequestId: "hostupd-1",
      }),
    ).toMatchObject({ type: "check", latestVersion: "2.22.0", checkRequestId: "hostupd-1" });
    expect(
      parseHostUpdaterReport({
        type: "job",
        jobId: "hostupd-2",
        state: "downloading",
        progressPercent: 140.4,
      }),
    ).toEqual({ type: "job", jobId: "hostupd-2", state: "downloading", progressPercent: 100 });
  });

  test("refuses states only the backend may set and malformed fields", () => {
    expect(parseHostUpdaterReport({ type: "job", jobId: "j", state: "succeeded" })).toBeNull();
    expect(parseHostUpdaterReport({ type: "job", jobId: "j", state: "requested" })).toBeNull();
    expect(parseHostUpdaterReport({ type: "job", jobId: "bad id!", state: "failed" })).toBeNull();
    expect(
      parseHostUpdaterReport({ type: "job", jobId: "j", state: "failed", targetVersion: "latest" }),
    ).toBeNull();
    expect(
      parseHostUpdaterReport({
        type: "check",
        latestVersion: null,
        updateAvailable: null,
        checkedAt: "yesterday",
        error: null,
      }),
    ).toBeNull();
    expect(parseHostUpdaterReport({ type: "install" })).toBeNull();
    expect(parseHostUpdaterReport(null)).toBeNull();
  });

  test("bounds error text", () => {
    const report = parseHostUpdaterReport({
      type: "job",
      jobId: "j",
      state: "failed",
      error: "x".repeat(2_000),
    });
    expect(report?.type === "job" && report.error?.length).toBe(500);
  });
});

test("check reports preserve a valid channel and reject an unknown one", () => {
  const report = {
    type: "check",
    latestVersion: "2.23.0",
    updateAvailable: true,
    checkedAt: "2026-10-16T12:00:00.000Z",
    error: null,
    channel: "beta",
  } as const;
  expect(parseHostUpdaterReport(report)).toEqual(report);
  expect(parseHostUpdaterReport({ ...report, channel: "canary" })).toBeNull();
});

test("restart reports keep only the states an executor may report", () => {
  const report = { type: "restart", jobId: "restart-1", state: "restarting" } as const;
  expect(parseHostUpdaterReport({ ...report, extra: 1 })).toEqual(report);
  expect(parseHostUpdaterReport({ ...report, state: "succeeded" })).toBeNull();
  expect(parseHostUpdaterReport({ ...report, jobId: "no spaces" })).toBeNull();
  const failed = parseHostUpdaterReport({ ...report, state: "failed", error: "x".repeat(2_000) });
  expect(failed?.type === "restart" && failed.error?.length).toBe(500);
});
