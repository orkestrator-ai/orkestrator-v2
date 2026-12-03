import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { configureLogger } from "@orkestrator/protocol/logger";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import type {
  ArtifactHostBlockReason,
  ArtifactHostRejectReason,
} from "../electron/artifact-host-session.js";
import { EventEmitter } from "node:events";
import { readMacOsSleepOffsetMs } from "../electron/macos-sleep-clock.js";
import {
  artifactHostDiagnosticFields,
  followAnnouncedSleeps,
  reportArtifactHostDiagnostics,
  reportMainThreadStall,
  reportMainThreadSuspension,
} from "../electron/diagnostic-logging.js";

let capture: LogCapture;
beforeEach(() => {
  capture = captureLogs();
});
afterEach(() => capture.restore());

describe("desktop diagnostic logging", () => {
  test("a stall the monitor marks as always written reaches the log at any level", () => {
    configureLogger({ level: "error" });
    reportMainThreadStall(
      { lagMs: 10_000, endedAt: "t", intervalMs: 500, folded: "", level: "error" },
      () => "",
    );
    expect(capture.records()).toEqual([
      expect.objectContaining({ level: "error", event: "main-thread.stalled" }),
    ]);
  });

  test("maps a main-thread stall and removes diagnostic suffix prefixes", () => {
    const describeStall = mock(() => "; dialog=confirm openMs=1200");
    reportMainThreadStall(
      {
        lagMs: 1200,
        endedAt: "2026-11-01T12:00:00.000Z",
        intervalMs: 500,
        folded: "; 2 shorter stall(s) since the last report, longest 1100 ms",
        level: "warn",
        cpuMs: 1150,
      },
      describeStall,
    );
    expect(describeStall).toHaveBeenCalledWith(1200);
    expect(capture.records()).toEqual([
      expect.objectContaining({
        level: "warn",
        area: "desktop",
        event: "main-thread.stalled",
        fields: {
          lagMs: 1200,
          endedAt: "2026-11-01T12:00:00.000Z",
          intervalMs: 500,
          cpuMs: 1150,
          openDialog: "dialog=confirm openMs=1200",
          folded: "2 shorter stall(s) since the last report, longest 1100 ms",
        },
      }),
    ]);
  });

  test("omits empty dialog and folded-stall fields", () => {
    reportMainThreadStall(
      { lagMs: 1000, endedAt: "t", intervalMs: 500, folded: "", level: "warn" },
      () => "",
    );
    expect(capture.records()[0]?.fields).toEqual({ lagMs: 1000, endedAt: "t", intervalMs: 500 });
  });

  test("a stall with host sleep taken out says how much", () => {
    reportMainThreadStall(
      {
        lagMs: 12_000,
        endedAt: "t",
        intervalMs: 500,
        folded: "",
        level: "error",
        hostSuspendedMs: 90_000,
      },
      () => "",
    );
    expect(capture.records()[0]?.fields).toEqual({
      lagMs: 12_000,
      endedAt: "t",
      intervalMs: 500,
      hostSuspendedMs: 90_000,
    });
  });

  test("a host suspension is an info line, not a stall", () => {
    reportMainThreadSuspension({
      suspendedMs: 127_900,
      lagMs: 128_123,
      endedAt: "2026-11-16T01:50:28.526Z",
      intervalMs: 500,
      suppressed: 0,
    });
    reportMainThreadSuspension({
      suspendedMs: 40_000,
      lagMs: 40_100,
      endedAt: "t",
      intervalMs: 500,
      suppressed: 3,
    });
    expect(
      capture.records().map(({ level, area, event, fields }) => ({ level, area, event, fields })),
    ).toEqual([
      {
        level: "info",
        area: "desktop",
        event: "main-thread.host-suspended",
        fields: {
          suspendedMs: 127_900,
          lagMs: 128_123,
          endedAt: "2026-11-16T01:50:28.526Z",
          intervalMs: 500,
        },
      },
      {
        level: "info",
        area: "desktop",
        event: "main-thread.host-suspended",
        fields: {
          suspendedMs: 40_000,
          lagMs: 40_100,
          endedAt: "t",
          intervalMs: 500,
          suppressed: 3,
        },
      },
    ]);
  });

  test("a suspension the OS announced says how much of it was announced", () => {
    reportMainThreadSuspension({
      suspendedMs: 1_071_051,
      lagMs: 1_071_051,
      endedAt: "t",
      intervalMs: 500,
      suppressed: 0,
      announcedMs: 1_071_051,
    });
    expect(capture.records()[0]?.fields).toEqual({
      suspendedMs: 1_071_051,
      lagMs: 1_071_051,
      endedAt: "t",
      intervalMs: 500,
      announcedMs: 1_071_051,
    });
  });

  test.skipIf(process.platform !== "darwin")("reads the native macOS sleep offset", () => {
    const before = readMacOsSleepOffsetMs(process.execPath);
    const after = readMacOsSleepOffsetMs(process.execPath);
    expect(typeof before).toBe("number");
    expect(typeof after).toBe("number");
    expect(Math.abs(after! - before!)).toBeLessThan(1);
  });

  test("feeds powerMonitor suspend and resume to the tracker until removed", () => {
    const power = new EventEmitter();
    const calls: string[] = [];
    const remove = followAnnouncedSleeps(power, {
      suspended: () => calls.push("suspended"),
      resumed: () => calls.push("resumed"),
    });
    power.emit("suspend");
    power.emit("resume");
    remove();
    power.emit("suspend");
    power.emit("resume");
    expect(calls).toEqual(["suspended", "resumed"]);
    expect(power.listenerCount("suspend")).toBe(0);
    expect(power.listenerCount("resume")).toBe(0);
  });

  test("keeps every artifact reason as an accepted scalar field", () => {
    // Exhaustive records make a new reason require checking its field name
    // and the logger's field budget here.
    const blocked: Record<ArtifactHostBlockReason, number> = {
      "shell-reload": 1,
      "shell-wrong-request": 2,
      "content-reload": 3,
      "content-wrong-request": 4,
      websocket: 5,
      navigation: 6,
      subresource: 7,
      "foreign-request": 8,
      "invalid-url": 9,
      redirect: 10,
      "main-frame-navigation": 11,
      "frame-navigation": 12,
      "nested-frame-navigation": 13,
      "content-unavailable": 14,
      "load-failed": 15,
      "shell-load-failed": 16,
      "shell-unreachable": 17,
      "client-certificate": 18,
      "network-policy-failed": 19,
    };
    const rejected: Record<ArtifactHostRejectReason, number> = {
      "not-object": 20,
      "wrong-channel": 21,
      "wrong-version": 22,
      "unknown-type": 23,
      "bad-shape": 24,
      "identity-mismatch": 25,
      "too-large": 26,
      "rate-limited": 27,
      "nonce-mismatch": 28,
      "duplicate-ready": 29,
      "bad-batch": 30,
      "shell-dropped": 31,
      "theme-identity-mismatch": 32,
    };
    const diagnostics = { blocked, rejected };
    const expected = Object.fromEntries([
      ...Object.entries(blocked).map(([reason, count]) => [`blocked.${reason}`, count]),
      ...Object.entries(rejected).map(([reason, count]) => [`rejected.${reason}`, count]),
    ]);
    expect(artifactHostDiagnosticFields(diagnostics)).toEqual(expected);
    reportArtifactHostDiagnostics(diagnostics);
    const [record] = capture.records();
    // Comparing the actual sanitized output proves every name satisfies the
    // logger's grammar and count bound, without duplicating that grammar.
    expect(record).toMatchObject({
      level: "info",
      area: "artifact-host",
      event: "host.ended",
      fields: expected,
    });
    expect(record?.fields).toEqual(expected);
    expect(Object.keys(record!.fields!)).toHaveLength(32);
  });

  test("an empty artifact diagnostic has no fields", () => {
    reportArtifactHostDiagnostics({ blocked: {}, rejected: {} });
    expect(capture.records()[0]?.fields).toBeUndefined();
  });
});
