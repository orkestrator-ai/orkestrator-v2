/**
 * Validators for the progressive view answers' newer optional fields
 * (network-bytes batch "transcript and session reads").
 */
import { describe, expect, test } from "bun:test";
import {
  isNativeAgentSessionStateUpdate,
  isNativeAgentTranscriptUpdate,
  type NativeAgentViewIdentity,
} from "./native-agent.js";

const identity: NativeAgentViewIdentity = {
  backendInstanceId: "backend-1",
  environmentId: "env-1",
  platform: "codex",
  logicalSessionKey: "tab-1",
  providerSessionId: "session-1",
  sourceGeneration: "generation-1",
};

describe("an `unchanged` answer's freshness marker (2004)", () => {
  test("is optional and takes the three transcript freshness values", () => {
    const unchanged = { viewVersion: 1, status: "unchanged", token: "t1", identity };
    expect(isNativeAgentTranscriptUpdate(unchanged)).toBe(true);
    for (const freshness of ["cached", "current", "empty"]) {
      expect(isNativeAgentTranscriptUpdate({ ...unchanged, freshness })).toBe(true);
    }
    expect(isNativeAgentTranscriptUpdate({ ...unchanged, freshness: "fresh" })).toBe(false);
    // State answers share the envelope and never carry it; an absent one is valid.
    expect(isNativeAgentSessionStateUpdate(unchanged)).toBe(true);
  });
});
