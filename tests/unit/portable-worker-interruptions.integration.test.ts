import { test } from "bun:test";
import { cleanup, limit, missing, shells, workerChecks } from "./portable-worker/checks";

const checkWorker = workerChecks();

// ork-worker killed around every single Docker call. Each call is a round that
// starts over, which makes these the longest parts.
const parts = [
  "interruptions-before-updates",
  "interruptions-before-rest",
  "interruptions-after-updates",
  "interruptions-after-rest",
];
for (const shell of shells) {
  test.skipIf(missing(shell)).each(parts)(
    `ork-worker works against a fake engine under ${shell[0]}: %s`,
    (part) => checkWorker(part, ...shell),
    limit + cleanup,
  );
}
