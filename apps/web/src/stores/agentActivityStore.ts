import { defineScopedStore } from "@/lib/node-scope/scoped-store";
import { scopedStoreHook } from "@/lib/node-scope/scoped-store";
import type { AgentActivityState, Environment } from "@/types";

export type { AgentActivityState } from "@/types";
export { parseUsableAgentActivityTime } from "@orkestrator/protocol/agent-activity";

type ActivityEnvironment = Pick<
  Environment,
  "id" | "agentActivityState" | "agentActivityUpdatedAt"
>;

export interface AgentActivityStoreState {
  /** Ephemeral per-tab presentation state projected from backend events. */
  tabStates: Record<string, AgentActivityState>;
  /** Projection of backend environment snapshots, keyed only by environment id. */
  containerStates: Record<string, AgentActivityState>;
  containerStateUpdatedAt: Record<string, string>;
  setTabState: (tabId: string, state: AgentActivityState) => void;
  removeTabState: (tabId: string) => void;
  getTabState: (tabId: string) => AgentActivityState;
  replaceActivitySnapshot: (environments: readonly ActivityEnvironment[]) => void;
  removeContainerState: (environmentId: string) => void;
  getContainerState: (environmentId: string) => AgentActivityState;
}

function shallowEqualRecord(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean {
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || left[key] !== right[key]) return false;
  }
  return true;
}

/** Per node: tab and environment ids belong to one node (plan item 3003). */
export const agentActivityStore = defineScopedStore<AgentActivityStoreState>(
  "agent-activity",
  () => (set, get) => ({
    tabStates: {},
    containerStates: {},
    containerStateUpdatedAt: {},

    setTabState: (tabId, state) =>
      set((current) => ({ tabStates: { ...current.tabStates, [tabId]: state } })),

    removeTabState: (tabId) =>
      set((current) => {
        const { [tabId]: _removed, ...tabStates } = current.tabStates;
        return { tabStates };
      }),

    getTabState: (tabId) => get().tabStates[tabId] ?? "idle",

    replaceActivitySnapshot: (environments) => {
      const containerStates: Record<string, AgentActivityState> = {};
      const containerStateUpdatedAt: Record<string, string> = {};
      for (const environment of environments) {
        if (!environment.agentActivityState || !environment.agentActivityUpdatedAt) continue;
        containerStates[environment.id] = environment.agentActivityState;
        containerStateUpdatedAt[environment.id] = environment.agentActivityUpdatedAt;
      }
      // Environment records change for many reasons besides activity; an
      // equal snapshot keeps the store state so the sidebar does not render
      // and re-sort a second time per environment change (finding R-2).
      const current = get();
      if (
        shallowEqualRecord(current.containerStates, containerStates) &&
        shallowEqualRecord(current.containerStateUpdatedAt, containerStateUpdatedAt)
      ) {
        return;
      }
      set({ containerStates, containerStateUpdatedAt });
    },

    removeContainerState: (environmentId) =>
      set((current) => {
        const { [environmentId]: _state, ...containerStates } = current.containerStates;
        const { [environmentId]: _time, ...containerStateUpdatedAt } =
          current.containerStateUpdatedAt;
        return { containerStates, containerStateUpdatedAt };
      }),

    getContainerState: (environmentId) => get().containerStates[environmentId] ?? "idle",
  }),
);

/** Reads the nearest node scope's activity; other code uses `scope.store(agentActivityStore)`. */
export const useAgentActivityStore = scopedStoreHook(agentActivityStore);
