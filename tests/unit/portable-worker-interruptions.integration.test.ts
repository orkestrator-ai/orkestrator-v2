import { test } from "bun:test";
import { cleanup, limit, missing, bash, workerChecks } from "./portable-worker/checks";

const checkWorker = workerChecks();

// ork-worker killed around every single Docker call. Each call is a round that
// starts over, which makes these the longest parts. The file with -dash in its name
// runs them under dash: one file for both took too long to run again alone.
const parts = [
  "interruptions-before-updates",
  "interruptions-before-rest",
  "interruptions-after-updates",
  "interruptions-after-rest",
];
test.skipIf(missing(bash)).each(parts)(
  "ork-worker works against a fake engine under bash: %s",
  (part) => checkWorker(part, ...bash),
  limit + cleanup,
);
