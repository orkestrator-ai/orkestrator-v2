/**
 * 2034: Cursor, Pi, Grok and Antigravity groups back off when idle while their
 * bridge's observe stream (`/event/subscribe?observe=1`) is live, exactly as
 * Claude and Codex do. Each bridge's own state-revision suite holds its
 * activity answer to that stream: every change of it moves the session's state
 * revision and is announced.
 */
import { describe, expect, test } from "bun:test";
import type { BuildPipelineAgent } from "@orkestrator/protocol/build-pipeline";
import type { ProviderActivityState } from "./provider.js";
import { STABLE_IDLE_BACKOFF_MS, STABLE_IDLE_READS_BEFORE_BACKOFF } from "./observation.js";
import { nativeAgentSessionStorageKey } from "./service.js";
import { createProviderStub, withService } from "./service-projection-test-support.js";
import type { StorageService } from "../storage/service.js";

async function adopt(storage: StorageService, agent: BuildPipelineAgent): Promise<void> {
  await storage.adoptNativeAgentSession({
    key: nativeAgentSessionStorageKey("env-1", agent, "tab-1"),
    environmentId: "env-1",
    agent,
    logicalSessionKey: "tab-1",
    providerSessionId: "provider-1",
  });
}

const SWEEPS = 10;
const SAFETY_READ_MS = STABLE_IDLE_BACKOFF_MS[0]!;

for (const agent of ["cursor", "pi", "grok", "antigravity"] as const) {
  describe(`${agent} idle backoff while its observe stream is live (2034)`, () => {
    function setup() {
      let clock = 1_000_000;
      const state = { streamLive: true, activity: "idle" as ProviderActivityState };
      const stub = createProviderStub(agent, {
        activity: async () => state.activity,
        observationStreamLive: () => state.streamLive,
      });
      return {
        state,
        stub,
        now: () => clock,
        advance: (ms: number) => {
          clock += ms;
        },
      };
    }

    test("an idle session is polled at the backed-off rate", async () => {
      const { stub, now, advance } = setup();
      await withService(
        { prefix: `orkestrator-backoff-${agent}-`, provider: async () => stub.provider, now },
        async ({ storage, service }) => {
          await adopt(storage, agent);
          // A 2 s sweep for 20 s: the settled reads, then one safety read per
          // backoff interval instead of a read on every sweep.
          for (let sweep = 0; sweep < SWEEPS; sweep += 1) {
            await service.reconcileAgentActivity();
            advance(2_000);
          }
          // Reads at 0, 2 and 4 s settle the group; then one every 4 s
          // (8, 12, 16 s): six reads where every sweep read ten times before.
          expect(SAFETY_READ_MS).toBe(4_000);
          expect(stub.activity).toHaveBeenCalledTimes(6);
        },
      );
    });

    test("a dropped stream restores the fast rate at once", async () => {
      const { state, stub, now } = setup();
      await withService(
        { prefix: `orkestrator-backoff-drop-${agent}-`, provider: async () => stub.provider, now },
        async ({ storage, service }) => {
          await adopt(storage, agent);
          for (let sweep = 0; sweep < 6; sweep += 1) await service.reconcileAgentActivity();
          expect(stub.activity).toHaveBeenCalledTimes(STABLE_IDLE_READS_BEFORE_BACKOFF);

          // Losing a live stream hints every session (`HttpBridgeObservationStream.lost`),
          // and an unqualified group is due on every sweep after that.
          state.streamLive = false;
          service.wakeObservation("env-1", "provider-event", agent);
          for (let sweep = 0; sweep < 4; sweep += 1) await service.reconcileAgentActivity();
          expect(stub.activity).toHaveBeenCalledTimes(STABLE_IDLE_READS_BEFORE_BACKOFF + 4);
        },
      );
    });

    test("a change with no wakeup is still found within the slow interval", async () => {
      const { state, stub, now, advance } = setup();
      const transitions: string[] = [];
      await withService(
        {
          prefix: `orkestrator-backoff-missed-${agent}-`,
          provider: async () => stub.provider,
          now,
          onActivityTransition: (event) => transitions.push(event.state),
        },
        async ({ storage, service }) => {
          await adopt(storage, agent);
          for (let sweep = 0; sweep < 6; sweep += 1) await service.reconcileAgentActivity();
          const settled = stub.activity!.mock.calls.length;

          // Work started with its frame lost: nothing wakes the group.
          state.activity = "working";
          await service.reconcileAgentActivity();
          expect(stub.activity).toHaveBeenCalledTimes(settled);
          advance(SAFETY_READ_MS);
          await service.reconcileAgentActivity();
          expect(stub.activity).toHaveBeenCalledTimes(settled + 1);
          expect(transitions.at(-1)).toBe("working");
        },
      );
    });
  });
}
