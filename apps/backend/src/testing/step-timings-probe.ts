/**
 * Run by `diff-base-override.integration.test.ts` in a child `bun test`. Keep
 * its imports to the step timings: a child that loads the backend takes seconds
 * to start on a busy host.
 */
import { onTestFinished, test } from "bun:test";
import { createStepTimings } from "./step-timings.js";

const stalls = process.env.ORKESTRATOR_STEP_TIMINGS_PROBE === "deadline";

test(
  "step timings lifecycle probe",
  async () => {
    const timings = createStepTimings();
    onTestFinished(() => timings.report());
    await timings.step("probe completed", async () => undefined);
    if (stalls) await timings.step("probe stalled", () => new Promise<void>(() => undefined));
    timings.passed();
  },
  // Only the stalled run is there to miss its deadline.
  stalls ? 100 : 60_000,
);
