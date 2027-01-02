import { test } from "bun:test";
import { cleanup, limit, missing, bash, workerChecks } from "./portable-worker/checks";

const checkWorker = workerChecks();

// The update helper killed around every single Docker call of an update. Each
// call is a round that starts over, which makes these the longest parts. The file
// with -dash in its name runs them under dash.
const parts = [
  "helper-interruptions-before-restart",
  "helper-interruptions-before-host",
  "helper-interruptions-after-restart",
  "helper-interruptions-after-host",
];
test.skipIf(missing(bash)).each(parts)(
  "ork-worker works against a fake engine under bash: %s",
  (part) => checkWorker(part, ...bash),
  limit + cleanup,
);
