import { test, expect } from "bun:test";
import { answeredCommand, reportFields, timingCommand, timingId } from "./open-timing.js";
import {
  activeRead,
  recordTiming,
  timingTotals,
  phaseStart,
  phaseEnd,
} from "./node/open-timing.js";
import { captureLogs } from "./testing/log-capture.js";

test("renderer timings are reconstructed from numbers, UUIDs and enumerated labels", () => {
  const openId = crypto.randomUUID();
  const secret = "https://private.example/secret";
  expect(timingId(openId + secret)).toBeUndefined();
  expect(reportFields({ openId: secret })).toBeUndefined();
  const fields = reportFields({
    openId,
    route: secret,
    origin: secret,
    durationMs: 10,
    tabs: Array(80).fill({
      platform: secret,
      held: true,
      rows: 1,
      source: secret,
      status: secret,
      bytes: secret,
      paintedMs: 9,
    }),
  });
  expect(JSON.stringify(fields)).not.toContain(secret);
  expect(Object.keys(fields!)).toHaveLength(32);
  expect(fields).toMatchObject({
    openId,
    pane0: JSON.stringify({ held: true, paintedMs: 9, rows: 1 }),
  });
});
test("per-command folding counts fast and repeated reads and concurrent contexts stay separate", async () => {
  const logs = captureLogs();
  try {
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    await Promise.all(
      ids.map((openId) =>
        activeRead.run({ openId }, async () => {
          const start = phaseStart();
          await Promise.resolve();
          phaseEnd("providerMs", start);
          expect(activeRead.getStore()?.openId).toBe(openId);
          expect(activeRead.getStore()?.providerMs).toBeGreaterThanOrEqual(0);
        }),
      ),
    );
    expect(activeRead.getStore()).toBeUndefined();
    for (const ms of [149, 150, 260])
      recordTiming("read.slow", ms, { openId: ids[0] }, "get_pane_layout");
    expect(logs.records()).toHaveLength(1);
    expect(logs.records()[0]?.fields).toMatchObject({ durationMs: 150, openId: ids[0] });
    expect(timingTotals()).toContainEqual({
      site: "read.slow.get_pane_layout",
      count: 3,
      slow: 2,
      maxMs: 260,
    });
  } finally {
    logs.restore();
  }
});
test("slow counts only samples over the threshold for every event, and bridge opens are never folded", () => {
  const logs = captureLogs();
  try {
    recordTiming("claude.hydrated", 5, { rows: 1, rolloutBytes: 10 });
    recordTiming("claude.hydrated", 200, { rows: 2, rolloutBytes: 20 });
    recordTiming("codex.attached", 7, { rows: 3 });
    recordTiming("codex.attached", 300, { rows: 4 });
    const hydrated = logs.records().filter((r) => r.event === "claude.hydrated");
    // The later slow sample keeps its own line, duration and size.
    expect(hydrated.map((r) => r.fields)).toEqual([
      expect.objectContaining({ durationMs: 5, rolloutBytes: 10, folded: 0 }),
      expect.objectContaining({ durationMs: 200, rolloutBytes: 20, folded: 0 }),
    ]);
    expect(logs.records().filter((r) => r.event === "codex.attached")).toHaveLength(2);
    expect(timingTotals()).toContainEqual({
      site: "claude.hydrated",
      count: 2,
      slow: 1,
      maxMs: 200,
    });
    expect(timingTotals()).toContainEqual({
      site: "codex.attached",
      count: 2,
      slow: 1,
      maxMs: 300,
    });
    // Eviction sweeps stay folded.
    recordTiming("claude.evicted", 1, { scanned: 1, evicted: 1 });
    recordTiming("claude.evicted", 1, { scanned: 1, evicted: 1 });
    expect(logs.records().filter((r) => r.event === "claude.evicted")).toHaveLength(1);
    expect(timingTotals()).toContainEqual({ site: "claude.evicted", count: 2, slow: 0, maxMs: 1 });
  } finally {
    logs.restore();
  }
});
test("answered commands get their own label and bucket, fabricated names never do", () => {
  const logs = captureLogs();
  try {
    expect(answeredCommand("get_pane_layout", false)).toBe("get_pane_layout");
    expect(answeredCommand("list_kanban_boards", false)).toBeUndefined();
    expect(answeredCommand("list_kanban_boards", true)).toBe("list_kanban_boards");
    expect(answeredCommand("https://private.example/x", true)).toBeUndefined();
    expect(timingCommand("list_kanban_boards")).toBeUndefined();
    recordTiming("invoke.slow", 200, {}, answeredCommand("list_kanban_boards", true));
    recordTiming("invoke.slow", 210, {}, answeredCommand("get_git_status", true));
    // Two commands outside the read list no longer suppress each other.
    expect(logs.records().map((r) => r.fields?.command)).toEqual([
      "list_kanban_boards",
      "get_git_status",
    ]);
    // A label that escapes the vocabulary is dropped rather than bucketed.
    recordTiming("invoke.slow", 220, {}, "Private Name");
    expect(timingTotals().some((t) => t.site.includes("Private"))).toBe(false);
  } finally {
    logs.restore();
  }
});
test("bridge routes enter a timing context only for a valid open header", async () => {
  const { bridgeTiming } = await import("./node/open-timing.js");
  const openId = crypto.randomUUID();
  const seen: unknown[] = [];
  const route = async () => void seen.push(activeRead.getStore());
  await bridgeTiming(openId, route);
  await bridgeTiming(null, route);
  await bridgeTiming("not-a-uuid", route);
  expect(seen).toEqual([{ openId }, undefined, undefined]);
});
