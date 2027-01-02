import { test } from "bun:test";
import { cleanup, limit, missing, bash, workerChecks } from "./portable-worker/checks";

const checkWorker = workerChecks();

// The update helper: a second ork-worker that really runs beside the checks, and
// is killed, restarted and replaced by them. The file with -dash in its name runs
// these parts under dash.
const parts = [
  "helper",
  "helper-requests",
  "helper-failures",
  "helper-recovery",
  "helper-releases",
];
test.skipIf(missing(bash)).each(parts)(
  "ork-worker works against a fake engine under bash: %s",
  (part) => checkWorker(part, ...bash),
  limit + cleanup,
);
