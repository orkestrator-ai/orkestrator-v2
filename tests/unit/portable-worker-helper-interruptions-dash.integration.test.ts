import { test } from "bun:test";
import { cleanup, limit, missing, dash, workerChecks } from "./portable-worker/checks";

const checkWorker = workerChecks();

// The parts of portable-worker-helper-interruptions.integration.test.ts, under dash.
const parts = [
  "helper-interruptions-before-restart",
  "helper-interruptions-before-host",
  "helper-interruptions-after-restart",
  "helper-interruptions-after-host",
];
test.skipIf(missing(dash)).each(parts)(
  "ork-worker works against a fake engine under dash: %s",
  (part) => checkWorker(part, ...dash),
  limit + cleanup,
);
