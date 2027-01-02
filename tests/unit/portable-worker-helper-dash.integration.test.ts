import { test } from "bun:test";
import { cleanup, limit, missing, dash, workerChecks } from "./portable-worker/checks";

const checkWorker = workerChecks();

// The parts of portable-worker-helper.integration.test.ts, under dash.
const parts = [
  "helper",
  "helper-requests",
  "helper-failures",
  "helper-recovery",
  "helper-releases",
];
test.skipIf(missing(dash)).each(parts)(
  "ork-worker works against a fake engine under dash: %s",
  (part) => checkWorker(part, ...dash),
  limit + cleanup,
);
