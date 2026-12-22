/**
 * The first-prompt composer's model list while catalogue reads overlap: a
 * refresh event during the first read, and answers that arrive out of order.
 */
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import type { AgentModel } from "@orkestrator/protocol/native-agent";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import * as realBackend from "@/lib/backend";
import { MODEL_CATALOG_REFRESHED_EVENT } from "@/lib/model-catalog-refreshed";
import { createSessionKey } from "@/lib/utils";
import { agentModelCatalogStore } from "@/stores/agentModelCatalogStore";
import { configStore } from "@/stores/configStore";
import { environmentStore } from "@/stores/environmentStore";
import { nativeComposeStore } from "@/stores/nativeComposeStore";
import { appCommandStore } from "@/test/app-command-store";

const realBackendSnapshot = { ...realBackend };
type Read = ReturnType<typeof Promise.withResolvers<AgentModel[]>> & { ensureAgent: unknown };
let reads: Read[] = [];
mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getComposeDraft: async () => null,
  saveComposeDraft: async (
    draftKey: string,
    ownerType: string,
    ownerId: string,
    value: unknown,
  ) => ({ draftKey, ownerType, ownerId, value, updatedAt: "", revision: 1 }),
  deleteComposeDraft: async () => {},
  getNativeAgentModelCatalog: (_environmentId: string, ensureAgent?: string) => {
    const read = { ...Promise.withResolvers<AgentModel[]>(), ensureAgent };
    reads.push(read);
    return read.promise;
  },
  getAgentModelCatalogCache: async () => ({ schemaVersion: 1 }),
  getFileTree: async () => [],
  getLocalFileTree: async () => [],
}));

afterAll(() => {
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

const { UnassignedNativeAgentComposer } = await import("./AgentNativeTab.helpers");

const environmentId = "env-catalogue";
const tabId = "tab-catalogue";
const grok = (label: string): AgentModel => ({ platform: "grok", id: "grok-5", label });

beforeEach(() => {
  reads = [];
  appCommandStore(configStore)
    .getState()
    .updateGlobalConfig({
      enabledAgentPlatforms: ["grok"],
      agentSettings: { defaultAgent: "grok" },
    } as never);
  appCommandStore(environmentStore)
    .getState()
    .setEnvironments([
      {
        id: environmentId,
        projectId: "project-1",
        name: "Catalogue",
        environmentType: "local",
        worktreePath: "/work",
        status: "running",
      } as never,
    ]);
  appCommandStore(nativeComposeStore)
    .getState()
    .updateDraft(createSessionKey(environmentId, tabId), { platform: "grok" });
});

afterEach(() => {
  cleanup();
  appCommandStore(nativeComposeStore).setState({ drafts: new Map() });
  appCommandStore(environmentStore).getState().setEnvironments([]);
});

async function renderPicker() {
  renderInAppCommandScope(
    <UnassignedNativeAgentComposer
      tabId={tabId}
      environmentId={environmentId}
      disabled={false}
      onSend={() => undefined}
      workspacePath="/work"
    />,
  );
  await waitFor(() => expect(reads).toHaveLength(1));
  expect(reads[0]!.ensureAgent).toBe("grok");
}

const shown = () => screen.getByTitle(/Choose model/).textContent;
const refreshed = () => act(() => window.dispatchEvent(new Event(MODEL_CATALOG_REFRESHED_EVENT)));
const answer = (index: number, models: AgentModel[]) =>
  act(async () => reads[index]!.resolve(models));

test("two refreshes answered in reverse order keep the newest list", async () => {
  await renderPicker();
  await answer(0, [grok("First list")]);
  await waitFor(() => expect(shown()).toContain("First list"));

  refreshed();
  refreshed();
  expect(reads).toHaveLength(3);
  await answer(2, [grok("Newest list")]);
  await waitFor(() => expect(shown()).toContain("Newest list"));
  await answer(1, [grok("Older list")]);
  expect(shown()).toContain("Newest list");
});

test("a refresh during the first read is read once that settles", async () => {
  await renderPicker();
  refreshed();
  refreshed();
  // The first-use request is neither repeated nor abandoned.
  expect(reads).toHaveLength(1);

  await answer(0, [grok("Old list")]);
  await waitFor(() => expect(reads).toHaveLength(2));
  // The refresh already put newer lists in the store the launchers share.
  const stored = appCommandStore(agentModelCatalogStore).getState();
  expect(JSON.stringify(stored)).not.toContain("Old list");
  // Naming no platform, the follow-up starts no bridge.
  expect(reads[1]!.ensureAgent).toBeUndefined();
  await answer(1, [grok("New list")]);
  await waitFor(() => expect(shown()).toContain("New list"));
  expect(reads).toHaveLength(2);
});

test("a refresh during a first read that finds nothing still fills the picker", async () => {
  await renderPicker();
  refreshed();
  await answer(0, []);
  await waitFor(() => expect(reads).toHaveLength(2));
  await answer(1, [grok("Downloaded list")]);
  await waitFor(() => expect(shown()).toContain("Downloaded list"));
});

test("a refresh during a first read that keeps failing earns another attempt", async () => {
  await renderPicker();
  // The one automatic retry.
  await act(async () => reads[0]!.reject(new Error("bridge unavailable")));
  await waitFor(() => expect(reads).toHaveLength(2));
  refreshed();
  await act(async () => reads[1]!.reject(new Error("bridge unavailable")));
  await waitFor(() => expect(reads).toHaveLength(3));
  await act(async () => reads[2]!.reject(new Error("bridge unavailable")));
  expect(reads).toHaveLength(3);
});
