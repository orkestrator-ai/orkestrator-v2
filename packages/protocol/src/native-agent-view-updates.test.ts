/**
 * Validators for the progressive view answers' newer optional fields
 * (network-bytes batch "transcript and session reads").
 */
import { describe, expect, test } from "bun:test";
import {
  isNativeAgentDiscoverySectionTokens,
  isNativeAgentDiscoveryUpdate,
  isNativeAgentSessionStateUpdate,
  isNativeAgentTranscriptUpdate,
  mergeNativeAgentDiscoveryAnswer,
  type NativeAgentDiscoveryView,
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

describe("discovery answers by section (2011)", () => {
  const view = (runtime: string): NativeAgentDiscoveryView => ({
    identity,
    sections: {
      commands: { availability: "ready", value: [], revision: 1 },
      runtime: {
        availability: "ready",
        value: { summary: { state: runtime } as never, notices: [] },
        revision: 1,
      },
    },
  });
  const requested = ["commands", "runtime"] as const;

  test("a section answer merges onto the held view", () => {
    const held = { view: view("ready"), sectionTokens: { commands: "c1", runtime: "r1" } };
    const merged = mergeNativeAgentDiscoveryAnswer(held, requested, held.sectionTokens, {
      value: { identity, sections: { runtime: view("detached").sections.runtime } },
      sectionTokens: { commands: "c1", runtime: "r2" },
    });
    expect(merged).toEqual({
      view: view("detached"),
      sectionTokens: { commands: "c1", runtime: "r2" },
    });
  });

  test("a left-out section the client does not hold under that token refuses the merge", () => {
    const held = { view: view("ready"), sectionTokens: { commands: "c1", runtime: "r1" } };
    const answer = {
      value: { identity, sections: { runtime: view("detached").sections.runtime } },
      sectionTokens: { commands: "c2", runtime: "r2" },
    };
    expect(mergeNativeAgentDiscoveryAnswer(held, requested, held.sectionTokens, answer)).toBeNull();
    expect(mergeNativeAgentDiscoveryAnswer(null, requested, {}, answer)).toBeNull();
    const moved = { ...answer, sectionTokens: { commands: "c1", runtime: "r2" } };
    const otherIdentity = { ...identity, providerSessionId: "session-2" };
    expect(
      mergeNativeAgentDiscoveryAnswer(held, requested, held.sectionTokens, {
        ...moved,
        value: { ...moved.value, identity: otherIdentity },
      }),
    ).toBeNull();
  });

  test("a whole answer (an older backend) is taken as it is", () => {
    const whole = view("detached");
    expect(mergeNativeAgentDiscoveryAnswer(null, requested, {}, { value: whole })).toEqual({
      view: whole,
      sectionTokens: {},
    });
  });

  test("the validator bounds section tokens", () => {
    const unchanged = { viewVersion: 1, status: "unchanged", token: "d1", identity };
    expect(isNativeAgentDiscoveryUpdate({ ...unchanged, sectionTokens: { runtime: "r1" } })).toBe(
      true,
    );
    expect(isNativeAgentDiscoveryUpdate({ ...unchanged, sectionTokens: { auth: "a1" } })).toBe(
      false,
    );
    expect(
      isNativeAgentDiscoveryUpdate({ ...unchanged, sectionTokens: { runtime: "x".repeat(129) } }),
    ).toBe(false);
    expect(isNativeAgentDiscoverySectionTokens({ models: "", runtime: "r" })).toBe(false);
  });
});
