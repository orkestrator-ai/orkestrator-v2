/**
 * Efficiency L-10 (report 2026-12-05): the outbox sweep used to run every 5 s
 * with nothing outstanding. Its timer is now armed only while a receipt is
 * pending or queued, and `stop()` clears it (invariant 15).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { RICH_KIND_FIXTURES } from "@orkestrator/protocol/testing/rich-interaction-fixtures";
import { StorageService } from "../storage/service.js";
import { ProductCommandRegistry } from "./product-commands.js";
import { RichInteractionService, type FollowupDelivery } from "./service.js";

const INTERVAL_MS = 10;
const directories: string[] = [];
const storages: StorageService[] = [];
const services: RichInteractionService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) service.stop();
  for (const storage of storages.splice(0)) storage.close();
  await Promise.all(directories.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function setup() {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-rich-sweep-"));
  directories.push(dataDir);
  const storage = new StorageService(dataDir);
  storages.push(storage);
  await storage.init();
  const dispatched = new Set<string>();
  const delivery: FollowupDelivery = {
    resolveAgent: async () => "claude",
    enqueue: async () => "queued",
    notify: () => undefined,
    dispatched: async (_e, _a, _l, requestId) => dispatched.has(requestId),
  };
  const service = new RichInteractionService({
    store: () => storage.richInteractionStore(),
    delivery,
    commands: new ProductCommandRegistry(),
  });
  services.push(service);
  return { service, dispatched };
}

async function submitForm(service: RichInteractionService) {
  const fixture = RICH_KIND_FIXTURES.form;
  const { request } = await service.present(
    { environmentId: "env-1", tabId: "tab-1" },
    { requestKey: "k1", kind: "form", title: fixture.title, spec: fixture.spec },
    "toolu_1",
  );
  return service.submit("env-1", {
    interactionId: request.interactionId,
    expectedRevision: 1,
    actionId: "submit",
    idempotencyKey: "s1",
    result: fixture.result,
  });
}

async function until(condition: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe("rich interaction outbox sweep timer (efficiency L-10)", () => {
  test("arms no timer when nothing is outstanding", async () => {
    const { service } = await setup();
    service.start(INTERVAL_MS);
    await service.sweep();
    expect(service.sweepArmed).toBe(false);
  });

  test("arms while a receipt is queued, sweeps it, and disarms once it is delivered", async () => {
    const { service, dispatched } = await setup();
    service.start(INTERVAL_MS);
    await service.sweep();
    expect(service.sweepArmed).toBe(false);

    const receipt = await submitForm(service);
    expect(receipt.delivery).toBe("queued");
    expect(service.sweepArmed).toBe(true);

    dispatched.add(receipt.dispatchRequestId!);
    await until(
      () =>
        service.get("env-1", receipt.interactionId).receipts[0]!.delivery === "delivered" &&
        !service.sweepArmed,
      "the armed sweep to deliver the receipt and disarm",
    );
  });

  test("a receipt that outlives the sweep keeps it armed until stop clears it", async () => {
    const { service } = await setup();
    service.start(INTERVAL_MS);
    await submitForm(service);
    expect(service.sweepArmed).toBe(true);
    // Never dispatched: each pass leaves it queued and re-arms.
    await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS * 4));
    expect(service.sweepArmed).toBe(true);
    service.stop();
    expect(service.sweepArmed).toBe(false);
  });

  test("before start, a delivery arms nothing", async () => {
    const { service } = await setup();
    const receipt = await submitForm(service);
    expect(receipt.delivery).toBe("queued");
    expect(service.sweepArmed).toBe(false);
  });
});
