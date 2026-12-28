import { test } from "bun:test";
import { cleanup, limit, missing, shells, workerChecks } from "./portable-worker/checks";

const checkWorker = workerChecks();

// The update helper: a second ork-worker that really runs beside the checks, and
// is killed, restarted and replaced by them.
const parts = [
  "helper",
  "helper-requests",
  "helper-failures",
  "helper-recovery",
  "helper-releases",
];
for (const shell of shells) {
  test.skipIf(missing(shell)).each(parts)(
    `ork-worker works against a fake engine under ${shell[0]}: %s`,
    (part) => checkWorker(part, ...shell),
    limit + cleanup,
  );
}
