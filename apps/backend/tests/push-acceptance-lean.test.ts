import { describe, expect, test } from "bun:test";
import { runScenario } from "./push-acceptance-fixture.js";

/**
 * Network-bytes 2006: a streaming viewer that asks for lean live-update parts
 * spends at least a third fewer bytes per read than one reading the whole
 * form, on the push acceptance fixture (a revisions bridge, so one read per
 * streamed frame).
 */
describe("lean live-update parts on the push fixture", () => {
  test("a streaming read costs at least a third fewer bytes, and the views converge", async () => {
    const scenario = {
      mode: "after",
      bridge: "revisions",
      viewers: 1,
      quietMinutes: 0,
      streamingSeconds: 10,
      announcedChanges: 2,
      announcedEveryMs: 3_000,
    } as const;
    const whole = await runScenario(scenario);
    const lean = await runScenario({ ...scenario, lean: true });
    const perRead = (result: typeof whole) => {
      const viewer = result.streaming.viewers[0]!;
      return { reads: viewer.reads, bytes: viewer.httpBytes / viewer.reads, viewer };
    };
    const before = perRead(whole);
    const after = perRead(lean);
    if (process.env.ORK_NETWORK_BYTES_FIGURES === "1") {
      process.stderr.write(
        `push fixture streaming: whole ${before.reads} reads, ${Math.round(before.bytes)} B/read; ` +
          `lean ${after.reads} reads, ${Math.round(after.bytes)} B/read\n`,
      );
    }
    expect(after.reads).toBeGreaterThan(20);
    expect(after.bytes).toBeLessThanOrEqual((before.bytes * 2) / 3);
    // Lean reads still see every streamed change, as fast.
    expect(lean.streaming.latency.samples).toBe(whole.streaming.latency.samples);
    expect(after.viewer.transcript.snapshot ?? 0).toBe(before.viewer.transcript.snapshot ?? 0);

    // 2010: an announced state change (one field) is a state delta, not the
    // whole view, and every viewer still sees it.
    const announced = (result: typeof whole) => {
      const viewer = result.announced.viewers[0]!;
      return viewer.httpBytes / viewer.reads;
    };
    if (process.env.ORK_NETWORK_BYTES_FIGURES === "1") {
      process.stderr.write(
        `push fixture announced state change: whole ${Math.round(announced(whole))} B/read; ` +
          `lean ${Math.round(announced(lean))} B/read\n`,
      );
    }
    expect(lean.announced.latency.samples).toBe(scenario.announcedChanges);
    expect(announced(lean)).toBeLessThanOrEqual(announced(whole) / 2);
  }, 120_000);
});
