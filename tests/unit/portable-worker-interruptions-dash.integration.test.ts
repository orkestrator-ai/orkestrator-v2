import { test } from "bun:test";
import { cleanup, limit, missing, dash, workerChecks } from "./portable-worker/checks";

const checkWorker = workerChecks();

// The parts of portable-worker-interruptions.integration.test.ts, under dash.
const parts = [
  "interruptions-before-updates",
  "interruptions-before-rest",
  "interruptions-after-updates",
  "interruptions-after-rest",
];
test.skipIf(missing(dash)).each(parts)(
  "ork-worker works against a fake engine under dash: %s",
  (part) => checkWorker(part, ...dash),
  limit + cleanup,
);
