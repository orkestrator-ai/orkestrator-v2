import type { RegistryDependencies } from "../commands/registry-types.js";
import { createPublicActionContext, withPublicAuthority } from "./dispatch.js";
import type { PublicAuthority } from "./operation-ledger.js";
import { PublicOperationReconciler } from "./reconciler.js";
import { expect } from "bun:test";
import {
  PUBLIC_ACTIONS,
  PUBLIC_API_SCHEMA_VERSION,
  type PublicActionName,
  type PublicActionResponse,
  type PublicReceipt,
} from "@orkestrator/protocol/public-api";
import type { PublicApiHarness } from "./test-support.js";

export interface Operator {
  readonly authority: PublicAuthority;
  call: PublicApiHarness["call"];
  callLosingReply(...args: Parameters<PublicApiHarness["call"]>): Promise<never>;
  command(name: string, args: Record<string, unknown>): Promise<unknown>;
  disconnect(): void;
  reload(): void;
  readonly view: unknown;
  render<R>(read: (client: Operator) => Promise<R>): Promise<R>;
  snapshot(operationId: string): Promise<PublicReceipt>;
}

// No shared view model, subscriptions or event history. Each client has only
// the command transport, its own authority and the identifiers a new caller
// could supply. `view` is what this client last rendered, the way a renderer
// store holds a snapshot; `reload()` discards it and reconnects.
//
// `disconnect()` stops this client from issuing requests. The renderer sends
// the backend nothing when a view unmounts or its transport drops (the
// registry has no detach command), so from the backend's side a torn-down
// view is a caller that stops calling: tests prove work continues by driving
// the backend's own background pass (`reconcileOffline`) with no reader.
export function operator(harness: PublicApiHarness, options: { authority?: PublicAuthority } = {}) {
  const authority = options.authority ?? "operator";
  let connected = true;
  let view: unknown;
  const assertConnected = () => {
    if (!connected) throw new Error("Disconnected operator");
  };
  const send = <T>(
    action: PublicActionName,
    input: Record<string, unknown>,
    request?: { requestId: string; namespace?: string },
  ): Promise<PublicActionResponse<T>> => {
    if (authority === "operator") return harness.call<T>(action, input, request);
    const args = {
      schemaVersion: PUBLIC_API_SCHEMA_VERSION,
      action,
      actionVersion: PUBLIC_ACTIONS[action].version,
      input,
      ...(request ? { request } : {}),
    };
    return harness.commands.get("public_action")!(
      withPublicAuthority(args, authority),
      harness.context,
    ) as Promise<PublicActionResponse<T>>;
  };
  const call: PublicApiHarness["call"] = async (...args) => {
    assertConnected();
    return send(...args);
  };
  const client: Operator = {
    authority,
    call,
    /**
     * The request reaches the backend and runs to completion, but the reply
     * is lost in transport: the caller learns nothing, not even an ID.
     */
    async callLosingReply(...args: Parameters<PublicApiHarness["call"]>): Promise<never> {
      assertConnected();
      await send(...args);
      throw new Error("Reply lost in transport");
    },
    async command(name: string, args: Record<string, unknown>) {
      assertConnected();
      return harness.commands.get(name)!(args, harness.context);
    },
    disconnect() {
      connected = false;
    },
    reload() {
      view = undefined;
      connected = true;
    },
    get view() {
      return view;
    },
    async render<R>(read: (client: Operator) => Promise<R>): Promise<R> {
      const next = await read(client);
      view = next;
      return next;
    },
    async snapshot(operationId: string) {
      const response = await call("run.get", { operationId });
      if (!response.receipt) throw new Error("Missing operation receipt");
      expect(response.receipt.operationId).toBe(operationId);
      return response.receipt;
    },
  };
  return client;
}

// Compare a new observer and a reload against independent expectations;
// equality between two stale snapshots would be insufficient. `previous` is
// a client that rendered a view before the change and has since been
// disconnected: the reload phase proves that view is stale, then reloads that
// same client. Without one, only the late observer phase runs.
export async function checkColdReaders<T extends { disconnect(): void }>(
  connect: () => T,
  read: (client: T) => Promise<unknown>,
  expected: Record<string, unknown>,
  previous?: T & { readonly view: unknown; reload(): void },
) {
  const observer = connect();
  try {
    expect(await read(observer), "late observer").toMatchObject(expected);
  } finally {
    observer.disconnect();
  }
  if (!previous) return;
  if (previous.view === undefined || previous.view === null)
    throw new Error("The reloaded client must have rendered a view before the change");
  expect(previous.view as object, "view held before reload").not.toMatchObject(expected);
  previous.reload();
  try {
    expect(await read(previous), "reload").toMatchObject(expected);
  } finally {
    previous.disconnect();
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
  await expect(writer.callLosingReply(action, input, { requestId })).rejects.toThrow(
    "Reply lost in transport",
  );
  writer.disconnect();
  expect(effectCount()).toBe(1);
  // Recovery has only the key and the intent the caller already held.
  const retry = await operator(harness).call(action, input, { requestId });
  expect(retry.receipt?.replayed).toBe(true);
  // The ledger, which the client never saw, holds exactly the replayed operation.
  const { records } = await harness.storage.publicOperations.findPublicOperationsByRequest(
    requestId,
    { authority: "operator", action },
  );
  expect(records.map((record) => record.operationId)).toEqual([retry.receipt!.operationId]);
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
