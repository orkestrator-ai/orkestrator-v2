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
  nativeAgentCapabilities,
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

describe("a state snapshot's suborks", () => {
  const snapshot = (extra: Record<string, unknown>) => ({
    viewVersion: 1,
    status: "snapshot",
    token: "s1",
    value: {
      identity,
      connection: "connected",
      turn: { phase: "idle" },
      interactions: [],
      composerControls: [],
      capabilities: nativeAgentCapabilities("codex"),
      notices: [],
      ...extra,
    },
  });
  const subork = { id: "a", name: "Astra opinion", status: "running" };
  const batch = {
    id: "batch-1",
    createdAt: "2026-12-22T16:18:00.000Z",
    status: "running",
    delivery: "waiting",
    suborks: [subork],
  };

  test("may be omitted, empty or populated", () => {
    expect(isNativeAgentSessionStateUpdate(snapshot({}))).toBe(true);
    for (const suborks of [
      [],
      [batch],
      [{ ...batch, suborks: [] }],
      [
        {
          ...batch,
          settledAt: "2026-12-22T16:20:00.000Z",
          deliveryDetail: "muted",
          suborks: [
            {
              ...subork,
              agent: "codex",
              model: "gpt",
              modelLabel: "GPT",
              line: "Reading",
              startedAt: "2026-12-22T16:18:00.000Z",
              endedAt: "2026-12-22T16:19:00.000Z",
              tokens: 900,
              readOnly: "advisory",
              guarded: true,
              transcriptRevision: 2,
            },
          ],
        },
      ],
      // A newer backend's agent or status does not cost the reader the session.
      [{ ...batch, status: "paused", suborks: [{ ...subork, agent: "new", status: "paused" }] }],
    ]) {
      expect(isNativeAgentSessionStateUpdate(snapshot({ suborks }))).toBe(true);
    }
  });

  test("are refused when a row could not be drawn from them", () => {
    const { suborks: _children, ...childless } = batch;
    for (const suborks of [
      {},
      null,
      "batch-1",
      [null],
      [[]],
      [childless],
      [{ ...batch, id: "" }],
      [{ ...batch, createdAt: 1 }],
      [{ ...batch, suborks: {} }],
      [{ ...batch, suborks: [null] }],
      [{ ...batch, suborks: [{ ...subork, name: undefined }] }],
      [{ ...batch, suborks: [{ ...subork, line: { text: "Reading" } }] }],
      [{ ...batch, suborks: [{ ...subork, tokens: null }] }],
      Array.from({ length: 513 }, () => batch),
      [{ ...batch, suborks: Array.from({ length: 513 }, () => subork) }],
    ]) {
      expect(isNativeAgentSessionStateUpdate(snapshot({ suborks }))).toBe(false);
    }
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
