import { expect, test } from "bun:test";
import {
  WEB_ANNOTATION_COMMANDS,
  WEB_ANNOTATION_CONFLICT,
} from "@orkestrator/protocol/web-annotations";
import { cancelAnnotationRequest } from "./web-annotations-support";

const ids = { environmentId: "env-1", requestId: "request-1" };

/**
 * A backend that revises the request after every read, so each cancel meets
 * `refusals` in turn before one succeeds.
 */
function fakeBackend(refusals: Error[]) {
  let revision = 6;
  const cancels: Array<Record<string, unknown> | undefined> = [];
  const invoke = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command === WEB_ANNOTATION_COMMANDS.requestGet) {
      expect(args).toEqual(ids);
      revision += 1;
      return { request: { revision } } as T;
    }
    expect(command).toBe(WEB_ANNOTATION_COMMANDS.requestCancel);
    cancels.push(args);
    if (cancels.length <= refusals.length) throw refusals[cancels.length - 1];
    return { request: { revision }, outcome: "cancelled" } as T;
  };
  return { invoke, cancels };
}

const conflict = (index: number) =>
  // As the gateway's `invoke` words it, around the backend's own message.
  new Error(`web_annotation_request_cancel: {"error":"${WEB_ANNOTATION_CONFLICT} ${index}"}`);

test("a cancel refused as stale is sent again at the revision read since", async () => {
  const { invoke, cancels } = fakeBackend([conflict(1), conflict(2)]);
  expect((await cancelAnnotationRequest(invoke, ids)).outcome).toBe("cancelled");
  expect(cancels).toEqual([
    { ...ids, expectedRevision: 7 },
    { ...ids, expectedRevision: 8 },
    { ...ids, expectedRevision: 9 },
  ]);
});

test("any other refusal fails at once", async () => {
  const refusal = new Error("Web annotations unavailable: switched off");
  const { invoke, cancels } = fakeBackend([refusal]);
  expect(await cancelAnnotationRequest(invoke, ids).catch((error: unknown) => error)).toBe(refusal);
  expect(cancels).toHaveLength(1);
});

test("the fifth conflict in a row is the caller's", async () => {
  const refusals = [1, 2, 3, 4, 5].map(conflict);
  const { invoke, cancels } = fakeBackend(refusals);
  expect(await cancelAnnotationRequest(invoke, ids).catch((error: unknown) => error)).toBe(
    refusals[4],
  );
  expect(cancels).toHaveLength(5);
});
