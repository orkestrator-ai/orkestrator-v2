import { test, expect } from "bun:test";
import { reportFields, timingId } from "./open-timing.js";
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
