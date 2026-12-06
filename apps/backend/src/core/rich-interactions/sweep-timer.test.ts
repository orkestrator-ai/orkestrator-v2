import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { RICH_KIND_FIXTURES } from "@orkestrator/protocol/testing/rich-interaction-fixtures";
import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout.js";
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
  return { service, dispatched, delivery, storage, dataDir };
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
  test("schedules no delivery retry when nothing is outstanding", async () => {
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

  test("a firing during a slow sweep preserves the retry requested by an earlier delivery", async () => {
    const { service, storage, delivery } = await setup();
    const receipt = await submitForm(service);
    const store = storage.richInteractionStore();
    const stored = store.read((tx) => tx.getReceipt(receipt.receiptId))!;
    store.atomic((tx) => {
      tx.putReceipt({ ...stored, receiptId: "a-first", dispatchRequestId: "first" });
      tx.putReceipt({ ...stored, receiptId: "z-last", dispatchRequestId: "last" });
      tx.putReceipt({ ...stored, delivery: "delivered" });
    });
    const entered = Promise.withResolvers<void>();
    const last = Promise.withResolvers<boolean>();
    let firstAttempts = 0;
    delivery.dispatched = async (_e, _a, _l, requestId) => {
      if (requestId === "first") return ++firstAttempts > 1;
      entered.resolve();
      return last.promise;
    };
    const timer = installControlledTimeout(INTERVAL_MS);
    try {
      service.start(INTERVAL_MS);
      await entered.promise;
      expect(timer.advance()).toBe(1);
      last.resolve(true);
      await service.sweep();

      expect(service.sweepArmed).toBe(true);
      expect(timer.advance()).toBe(1);
      await service.sweep();
      expect(store.read((tx) => tx.getReceipt("a-first")?.delivery)).toBe("delivered");
    } finally {
      last.resolve(true);
      service.stop();
      await service.sweep();
      timer.restore();
    }
  });

  test("wraps to receipts left behind the cursor when the last page settles", async () => {
    const { service, storage, dispatched } = await setup();
    const receipt = await submitForm(service);
    const store = storage.richInteractionStore();
    const stored = store.read((tx) => tx.getReceipt(receipt.receiptId))!;
    store.atomic((tx) => {
      tx.putReceipt({ ...stored, delivery: "delivered" });
      for (let i = 0; i <= 200; i++) {
        const id = `page-${String(i).padStart(3, "0")}`;
        tx.putReceipt({ ...stored, receiptId: id, dispatchRequestId: id });
        if (i > 0) dispatched.add(id);
      }
    });
    const timer = installControlledTimeout(INTERVAL_MS);
    try {
      service.start(INTERVAL_MS);
      await service.sweep();
      expect(timer.advance()).toBe(1);
      await service.sweep();
      expect(store.read((tx) => tx.getReceipt("page-200")?.delivery)).toBe("delivered");

      dispatched.add("page-000");
      expect(service.sweepArmed).toBe(true);
      expect(timer.advance()).toBe(1);
      await service.sweep();
      expect(store.read((tx) => tx.getReceipt("page-000")?.delivery)).toBe("delivered");
    } finally {
      service.stop();
      timer.restore();
    }
  });

  test("an idle service recovers a peer's receipt committed before dispatch", async () => {
    const { service, storage, dataDir, dispatched } = await setup();
    const receipt = await submitForm(service);
    const store = storage.richInteractionStore();
    const stored = store.read((tx) => tx.getReceipt(receipt.receiptId))!;
    store.atomic((tx) => tx.putReceipt({ ...stored, delivery: "delivered" }));
    const timer = installControlledTimeout(INTERVAL_MS);
    const peer = new StorageService(dataDir);
    storages.push(peer);
    try {
      await peer.init();
      service.start(INTERVAL_MS);
      await service.sweep();
      expect(service.sweepArmed).toBe(false);

      const sweep = spyOn(service, "sweep");
      expect(timer.advance()).toBe(1);
      expect(sweep).not.toHaveBeenCalled();
      peer.richInteractionStore().atomic((tx) => tx.putReceipt({ ...stored, delivery: "pending" }));
      peer.close();
      storages.splice(storages.indexOf(peer), 1);

      expect(timer.advance()).toBe(1);
      expect(sweep).toHaveBeenCalledTimes(1);
      await service.sweep();
      expect(store.read((tx) => tx.getReceipt(receipt.receiptId)?.delivery)).toBe("queued");
      dispatched.add(stored.dispatchRequestId!);
      expect(timer.advance()).toBe(1);
      await service.sweep();
      expect(store.read((tx) => tx.getReceipt(receipt.receiptId)?.delivery)).toBe("delivered");
    } finally {
      service.stop();
      timer.restore();
    }
  });

  test("before start, a delivery arms nothing", async () => {
    const { service } = await setup();
    const receipt = await submitForm(service);
    expect(receipt.delivery).toBe("queued");
    expect(service.sweepArmed).toBe(false);
  });
});
