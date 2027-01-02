import { test } from "bun:test";
import { cleanup, limit, workerChecks } from "./portable-worker/checks";

const checkWorker = workerChecks();

// Updates of ork-worker, its rollbacks and its failures, without the update helper.
test.each(["updates", "update-channels", "rollbacks", "failures"])(
  "ork-worker works against a fake engine: %s",
  (part) => checkWorker(part, "sh"),
  limit + cleanup,
);
