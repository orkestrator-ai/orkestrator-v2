import type { NativeMessage } from "@/lib/chat/native-message-types";
import * as backend from "@/lib/backend";
import { createAgentHandoffsApi } from "@/lib/backend/agent-handoffs";
import { backendApiForScope } from "@/lib/backend/client";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { appCommandScope, defineScopedSlot } from "@/lib/node-scope-slots";
import type { AgentHandoffSnapshot as ProtocolAgentHandoffSnapshot } from "@orkestrator/protocol/agent-handoff";

export type AgentHandoffSnapshot = ProtocolAgentHandoffSnapshot<NativeMessage>;

// The pane layout synchronously evicts unused snapshots without importing
// the transcript parser or rendering helpers during startup.
/**
 * The handoff snapshots this window has read from one node, and the reads in
 * flight. Per node scope (plan item 3009): handoff ids are minted by the
 * node that stores them, and a snapshot read from one node must never be
 * served for another. Every function takes an optional trailing `scope`, the
 * app's command scope when omitted.
 */
interface HandoffCache {
  readonly snapshots: Map<string, AgentHandoffSnapshot | null>;
  readonly loads: Map<string, Promise<AgentHandoffSnapshot | null>>;
  readonly loadEpochs: Map<string, number>;
  generation: number;
  readonly api: Pick<
    ReturnType<typeof createAgentHandoffsApi>,
    "getAgentHandoff" | "createAgentHandoff"
  >;
}

export const handoffCacheOf = defineScopedSlot<HandoffCache>("agent-handoffs", (scope) => ({
  snapshots: new Map(),
  loads: new Map(),
  loadEpochs: new Map(),
  generation: 0,
  api: backendApiForScope(scope, createAgentHandoffsApi, backend),
}));

export function rememberAgentHandoff(
  handoff: AgentHandoffSnapshot,
  scope: NodeScope = appCommandScope(),
): void {
  handoffCacheOf(scope).snapshots.set(handoff.id, handoff);
}

/**
 * Evicts one handoff without allowing an older in-flight read to repopulate it.
 * A later explicit load starts a fresh backend request.
 */
export function forgetAgentHandoff(handoffId: string, scope: NodeScope = appCommandScope()): void {
  const cache = handoffCacheOf(scope);
  cache.snapshots.delete(handoffId);
  cache.loads.delete(handoffId);
  cache.loadEpochs.set(handoffId, (cache.loadEpochs.get(handoffId) ?? 0) + 1);
}

export function resetAgentHandoffCache(scope: NodeScope = appCommandScope()): void {
  const cache = handoffCacheOf(scope);
  cache.generation += 1;
  cache.snapshots.clear();
  cache.loads.clear();
  cache.loadEpochs.clear();
}
