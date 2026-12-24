import { describe, expect, test } from "bun:test";
import { DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS } from "../http-bridge/transport.js";
import type {
  PersistedNativeAgentPendingDispatch,
  PersistedNativeAgentPendingSteer,
} from "../models.js";
import { recoverableDispatchOf } from "./recoverable-dispatch.js";

const now = Date.parse("2026-09-11T10:00:00.000Z");
const ago = (ms: number) => new Date(now - ms).toISOString();

function promptStatus(createdAt: string) {
  const pendingDispatch = {
    requestId: "prompt-1",
    createdAt,
  } as PersistedNativeAgentPendingDispatch;
  return recoverableDispatchOf({ pendingDispatch }, now, [])?.status;
}

function steerStatus(
  steer: Partial<PersistedNativeAgentPendingSteer>,
  sendingSteerIds: readonly string[] = [],
) {
  const pendingSteer: PersistedNativeAgentPendingSteer = {
    requestId: "steer-1",
    text: "Keep it small",
    inputDigest: "0".repeat(64),
    expectedRunId: "run-1",
    state: "prepared",
    createdAt: ago(0),
    ...steer,
  };
  return recoverableDispatchOf({ pendingSteer }, now, sendingSteerIds)?.status;
}

describe("recoverableDispatchOf", () => {
  test("reports nothing for a session with no parked record", () => {
    expect(recoverableDispatchOf({}, now, [])).toBeUndefined();
  });

  test("gives a prompt a grace window before it needs the user", () => {
    expect(promptStatus(ago(14_999))).toBe("reconciling");
    expect(promptStatus(ago(15_000))).toBe("action-required");
  });

  test("a steer that is still being sent never needs the user, however long it takes", () => {
    const old = { createdAt: ago(10 * DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS) };
    expect(steerStatus(old, ["steer-1"])).toBe("reconciling");
    // Another steer's send says nothing about this one.
    expect(steerStatus(old, ["steer-2"])).toBe("action-required");
    // Once its send has ended unanswered, the grace window decides.
    expect(steerStatus({ ...old, state: "unknown" }, ["steer-1"])).toBe("action-required");
  });

  test("an abandoned send outlasts one bridge request before it is offered", () => {
    expect(steerStatus({ createdAt: ago(0) })).toBe("reconciling");
    expect(steerStatus({ createdAt: ago(DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS) })).toBe("reconciling");
  });

  test("a send the backend never finished is offered for recovery", () => {
    expect(steerStatus({ createdAt: ago(DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS + 5_000) })).toBe(
      "action-required",
    );
  });

  test("an unanswered steer gets the grace window from when its send ended", () => {
    const steer = { state: "unknown" as const, createdAt: ago(40_000) };
    expect(steerStatus({ ...steer, unconfirmedAt: ago(14_999) })).toBe("reconciling");
    expect(steerStatus({ ...steer, unconfirmedAt: ago(15_000) })).toBe("action-required");
    // A record from before the field counts from its creation.
    expect(steerStatus(steer)).toBe("action-required");
    expect(steerStatus({ ...steer, createdAt: ago(1_000) })).toBe("reconciling");
  });

  test("a corrupt or future timestamp needs the user instead of reconciling forever", () => {
    for (const createdAt of ["not-a-date", ago(-60_000)]) {
      expect(promptStatus(createdAt)).toBe("action-required");
      expect(steerStatus({ createdAt })).toBe("action-required");
    }
  });
});
