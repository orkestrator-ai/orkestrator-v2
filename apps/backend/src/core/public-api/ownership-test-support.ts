import type { RegistryDependencies } from "../commands/registry-types.js";
import { createPublicActionContext } from "./dispatch.js";
import { PublicOperationReconciler } from "./reconciler.js";
import { expect } from "bun:test";
import type { PublicActionName, PublicReceipt } from "@orkestrator/protocol/public-api";
import type { PublicApiHarness } from "./test-support.js";

// No shared view model, subscriptions or event history. Each client has only
// the command transport and the identifiers a new caller could supply.
export function operator(harness: PublicApiHarness) {
  let connected = true;
  const call: PublicApiHarness["call"] = (...args) => {
    if (!connected) throw new Error("Disconnected operator");
    return harness.call(...args);
  };
  return {
    call,
    async command(name: string, args: Record<string, unknown>) {
      if (!connected) throw new Error("Disconnected operator");
      return harness.commands.get(name)!(args, harness.context);
    },
    disconnect() {
      connected = false;
    },
    async snapshot(operationId: string) {
      const response = await call("run.get", { operationId });
      if (!response.receipt) throw new Error("Missing operation receipt");
      expect(response.receipt.operationId).toBe(operationId);
      return response.receipt;
    },
  };
}

// Compare a new observer and a reload against independent expectations;
// equality between two stale snapshots would be insufficient.
export async function checkColdReaders<T extends { disconnect(): void }>(
  connect: () => T,
  read: (client: T) => Promise<unknown>,
  expected: Record<string, unknown>,
) {
  for (const phase of ["late observer", "reload"]) {
    const reader = connect();
    try {
      expect(await read(reader), phase).toMatchObject(expected);
    } finally {
      reader.disconnect();
    }
  }
}

export async function checkLostAcknowledgement(
  harness: PublicApiHarness,
  action: PublicActionName,
  input: Record<string, unknown>,
  requestId: string,
  effectCount: () => number,
): Promise<PublicReceipt> {
  const writer = operator(harness);
  const lost = writer.call(action, input, { requestId });
  writer.disconnect();
  // Test instrumentation sees the original identity; recovery gets no response data.
  const original = await lost;
  expect(original.receipt?.replayed).not.toBe(true);
  expect(effectCount()).toBe(1);
  const retry = await operator(harness).call(action, input, { requestId });
  expect(retry.receipt).toMatchObject({
    operationId: original.receipt!.operationId,
    replayed: true,
  });
  expect(effectCount()).toBe(1);
  return retry.receipt!;
}

// Drive one production background pass deterministically. Reading run.get
// first could reconcile on demand and mask a dependency on a connected client.
export async function reconcileOffline(harness: PublicApiHarness, operationId: string) {
  const ledger = harness.storage.publicOperations;
  const identity = await harness.storage.previewServices.getPreviewBackendIdentity();
  const context = createPublicActionContext(
    harness.context,
    { commands: harness.commands } as unknown as RegistryDependencies,
    { installationId: identity.instanceId, generation: harness.storage.getResourceGeneration() },
  );
  await new PublicOperationReconciler(context).pass();
  const after = await ledger.getPublicOperation(operationId);
  if (after.status !== "found") throw new Error("Missing result");
  return after.record;
}
