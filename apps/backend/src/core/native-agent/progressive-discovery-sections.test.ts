/**
 * Discovery answers by section (network-bytes 2011): a request that sends a
 * token per section is answered with every section's token and only the
 * sections whose token moved, so a runtime change does not resend the command
 * catalogue. A request without them still gets the whole view.
 */
import { describe, expect, mock, test } from "bun:test";
import {
  mergeNativeAgentDiscoveryAnswer,
  NATIVE_AGENT_DISCOVERY_SECTIONS,
  type NativeAgentDiscoverySectionTokens,
  type NativeAgentDiscoveryUpdate,
  type NativeAgentDiscoveryView,
} from "@orkestrator/protocol/native-agent";
import { createProviderStub, withService } from "./service-projection-test-support.js";
import type { NativeAgentService } from "./service.js";

const IDENTITY = {
  environmentId: "env-1",
  agent: "claude" as const,
  logicalSessionKey: "env-env-1:discovery-sections",
};
const SECTIONS = [...NATIVE_AGENT_DISCOVERY_SECTIONS];

function claude() {
  const state = {
    commands: Array.from({ length: 120 }, (_, index) => ({
      name: `command-${index}`,
      description: `A command the composer lists, number ${index}, with a longer description`,
      source: "builtin" as const,
    })),
    runtime: "ready",
    runtimeFails: false,
  };
  const stub = createProviderStub("claude", {
    sessionStateSnapshot: async () => ({ status: "running" as const }),
    slashCommands: async () => state.commands,
  });
  const runtimeHealth = mock(async () => {
    if (state.runtimeFails) throw new Error("Runtime discovery failed");
    return { summary: { state: state.runtime }, notices: [], authoritative: true };
  });
  const mcpServers = mock(async () => [
    {
      id: "orkestrator",
      name: "orkestrator",
      status: "connected" as const,
      toolCount: 1,
      tools: ["alpha"],
      actions: ["reconnect" as const],
    },
  ]);
  Object.assign(stub.provider, { runtimeHealth, mcpServers });
  return { state, provider: stub.provider };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

async function withDiscovery(
  run: (context: {
    service: NativeAgentService;
    state: ReturnType<typeof claude>["state"];
    advance: (ms: number) => void;
  }) => Promise<void>,
) {
  let now = 1_000;
  const { state, provider } = claude();
  const invoke = async <T>(command: string): Promise<T> => {
    if (command !== "get_native_agent_model_catalog") {
      throw new Error(`Unexpected backend command: ${command}`);
    }
    return [{ platform: "claude", id: "claude-haiku-5-5", label: "Haiku 5.5" }] as T;
  };
  await withService(
    {
      prefix: "orkestrator-discovery-sections-",
      provider: async () => provider,
      invoke,
      now: () => now,
    },
    async ({ service }) => {
      await service.ensureSession(IDENTITY);
      await run({ service, state, advance: (ms) => (now += ms) });
    },
  );
}

/** Read until every section has settled (no `loading`), as a mounted view would. */
async function settledView(
  service: NativeAgentService,
  sectionTokens?: NativeAgentDiscoverySectionTokens,
): Promise<Extract<NativeAgentDiscoveryUpdate, { status: "snapshot" }>> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const update = await service.getDiscoveryUpdate({
      ...IDENTITY,
      viewVersion: 1,
      sections: SECTIONS,
      forceSnapshot: true,
      ...(sectionTokens ? { sectionTokens } : {}),
    });
    if (update.status !== "snapshot") throw new Error(`expected a snapshot: ${update.status}`);
    const loading = Object.values(update.value.sections).some(
      (section) => section.availability === "loading",
    );
    if (!loading) return update;
    await settle();
  }
  throw new Error("discovery never settled");
}

describe("discovery answers by section (2011)", () => {
  test("a runtime-only change returns the runtime section only", async () => {
    await withDiscovery(async ({ service, state, advance }) => {
      const first = await settledView(service, {});
      expect(first.sectionTokens && Object.keys(first.sectionTokens).sort()).toEqual(
        [...SECTIONS].sort(),
      );
      const held = { view: first.value, sectionTokens: first.sectionTokens! };

      state.runtime = "detached";
      // Expire every section so the next reads renew them.
      advance(60_000);
      let update: NativeAgentDiscoveryUpdate | undefined;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        update = await service.getDiscoveryUpdate({
          ...IDENTITY,
          viewVersion: 1,
          sections: SECTIONS,
          knownToken: first.token,
          sectionTokens: held.sectionTokens,
        });
        if (update.status === "snapshot") break;
        await settle();
      }
      if (update?.status !== "snapshot") throw new Error("the runtime change never arrived");
      expect(Object.keys(update.value.sections)).toEqual(["runtime"]);
      expect(update.value.sections.runtime?.value?.summary.state).toBe("detached");

      const merged = mergeNativeAgentDiscoveryAnswer(held, SECTIONS, held.sectionTokens, update);
      expect(merged).not.toBeNull();
      const whole = await service.getDiscoveryUpdate({
        ...IDENTITY,
        viewVersion: 1,
        sections: SECTIONS,
        forceSnapshot: true,
      });
      if (whole.status !== "snapshot") throw new Error("expected a whole view");
      expect(merged!.view).toEqual(whole.value as NativeAgentDiscoveryView);
      // The catalogue stayed home: the change costs a fraction of the view.
      expect(bytes(update)).toBeLessThan(bytes(whole) / 5);
    });
  });

  test("a failed section is sent as stale, never an empty ready list", async () => {
    await withDiscovery(async ({ service, state, advance }) => {
      const first = await settledView(service, {});
      state.runtimeFails = true;
      advance(60_000);
      let update: NativeAgentDiscoveryUpdate | undefined;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        update = await service.getDiscoveryUpdate({
          ...IDENTITY,
          viewVersion: 1,
          sections: SECTIONS,
          knownToken: first.token,
          sectionTokens: first.sectionTokens,
        });
        if (update.status === "snapshot") break;
        await settle();
      }
      if (update?.status !== "snapshot") throw new Error("the failure never arrived");
      expect(update.value.sections.runtime?.availability).toBe("stale");
      expect(update.value.sections.commands).toBeUndefined();
      for (const section of Object.values(update.value.sections)) {
        if (section.availability === "ready") {
          expect(section.value).toBeDefined();
        }
      }
    });
  });

  test("an older client that sends one token still gets a whole view", async () => {
    await withDiscovery(async ({ service, state, advance }) => {
      const first = await settledView(service);
      expect(first.sectionTokens).toBeUndefined();
      state.runtime = "detached";
      advance(60_000);
      let update: NativeAgentDiscoveryUpdate | undefined;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        update = await service.getDiscoveryUpdate({
          ...IDENTITY,
          viewVersion: 1,
          sections: SECTIONS,
          knownToken: first.token,
        });
        if (update.status === "snapshot") break;
        await settle();
      }
      if (update?.status !== "snapshot") throw new Error("the runtime change never arrived");
      expect(update.sectionTokens).toBeUndefined();
      expect(Object.keys(update.value.sections).sort()).toEqual([...SECTIONS].sort());
    });
  });

  test("an unchanged answer carries the section tokens a client asked for", async () => {
    await withDiscovery(async ({ service }) => {
      const first = await settledView(service, {});
      const update = await service.getDiscoveryUpdate({
        ...IDENTITY,
        viewVersion: 1,
        sections: SECTIONS,
        knownToken: first.token,
        sectionTokens: {},
      });
      expect(update.status).toBe("unchanged");
      expect(update.sectionTokens).toEqual(first.sectionTokens);
    });
  });
});
