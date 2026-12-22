import { afterEach, describe, expect, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import {
  adoptChangedModelCatalog,
  MODEL_CATALOG_REFRESHED_EVENT,
  modelCatalogRefreshTargetsScope,
} from "@/lib/model-catalog-refreshed";
import { STORE_RESOURCE_HANDLERS } from "@/lib/store-resource-sync";
import { agentModelCatalogStore } from "@/stores/agentModelCatalogStore";

const events: Event[] = [];
const record = (event: Event) => void events.push(event);

afterEach(() => {
  window.removeEventListener(MODEL_CATALOG_REFRESHED_EVENT, record);
  events.length = 0;
});

describe("a node announces a changed model list", () => {
  test("its scope reads the lists without asking for a check, then its open pickers are told", async () => {
    const windowScope = new WindowScope();
    try {
      const command = windowScope.open({
        role: "command",
        client: new FakeNodeClient({ nodeId: "bk_refresh-a" as BackendId }),
      });
      const client = new FakeNodeClient({
        nodeId: "bk_refresh-b" as BackendId,
        invoke: {
          get_agent_model_catalog_cache: {
            schemaVersion: 1,
            claude: {
              updatedAt: "2026-12-22T00:00:00.000Z",
              models: [{ id: "claude-new", name: "Claude New" }],
            },
          },
        },
      });
      const leaf = windowScope.open({ role: "leaf", client });
      window.addEventListener(MODEL_CATALOG_REFRESHED_EVENT, record);

      await adoptChangedModelCatalog(leaf);

      expect(client.calls("get_agent_model_catalog_cache").map((call) => call.args)).toEqual([
        { seed: false },
      ]);
      expect(leaf.store(agentModelCatalogStore).getState().claudeModels[0]?.id).toBe("claude-new");
      expect(events).toHaveLength(1);
      expect(modelCatalogRefreshTargetsScope(events[0]!, leaf)).toBe(true);
      expect(modelCatalogRefreshTargetsScope(events[0]!, command)).toBe(false);
    } finally {
      windowScope.dispose();
    }
  });

  test("every node's change feed is bound to it", () => {
    expect(STORE_RESOURCE_HANDLERS.find((entry) => entry.name === "model-catalog")?.runsOn).toBe(
      "every-scope",
    );
  });
});
