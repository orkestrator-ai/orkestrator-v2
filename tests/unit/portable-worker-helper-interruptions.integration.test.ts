import { test } from "bun:test";
import { checkWorker, cleanup, limit, missing, shells } from "./portable-worker/checks";

// The update helper killed around every single Docker call of an update. Each
// call is a round that starts over, which makes these the longest parts.
const parts = [
  "helper-interruptions-before-restart",
  "helper-interruptions-before-host",
  "helper-interruptions-after-restart",
  "helper-interruptions-after-host",
];
for (const shell of shells) {
  test.skipIf(missing(shell)).each(parts)(
    `ork-worker works against a fake engine under ${shell[0]}: %s`,
    (part) => checkWorker(part, ...shell),
    limit + cleanup,
  );
}
