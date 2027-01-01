/** A project coordinator on a stubbed provider, for the suites that read what its turns are sent. */
import { mock } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  COORDINATOR_EXECUTION_POLICY,
  COORDINATOR_WORKSPACE_VERSION,
  coordinatorRuntimeId,
  type CoordinatorConversation,
} from "@orkestrator/protocol/coordinator";
import type { NativeAgentRuntimeProvider, ProviderSendOptions } from "./provider.js";
import { NativeAgentService, type NativeAgentServiceOptions } from "./service.js";
import { StorageService, createProject } from "../storage/service.js";

const refusingInvoke = async <T>(command: string): Promise<T> => {
  throw new Error(`Unexpected backend command: ${command}`);
};

/**
 * A provider whose system channel holds whatever it was last sent, or none,
 * for as long as the session's context generation has not moved.
 */
export function providerStub(options: { channel: boolean }) {
  let sessionCount = 0;
  let generation = 0;
  const held = new Map<string, { instructions: string; generation: number }>();
  const sent: Array<{ sessionId: string; prompt: string; options: ProviderSendOptions }> = [];
  const provider = {
    agent: "claude",
    createSession: mock(async () => `provider-session-${++sessionCount}`),
    registerSession: mock(() => undefined),
    send: mock(async (sessionId: string, prompt: string, sendOptions: ProviderSendOptions) => {
      sent.push({ sessionId, prompt, options: sendOptions });
      if (sendOptions.coordinatorInstructions) {
        held.set(sessionId, { instructions: sendOptions.coordinatorInstructions, generation });
      }
    }),
    status: mock(async () => "idle" as const),
    messages: async () => [],
    structured: async () => null,
    abort: mock(async () => undefined),
    dispose: mock(async () => undefined),
    ...(options.channel
      ? {
          holdsCoordinatorInstructions: async (sessionId: string, instructions: string) =>
            held.get(sessionId)?.instructions === instructions &&
            held.get(sessionId)?.generation === generation,
        }
      : {}),
  } as unknown as NativeAgentRuntimeProvider;
  // A restarted bridge or backend: a new provider that holds nothing yet.
  const forget = () => held.clear();
  // The bridge saw the context compacted, rewound or reset.
  const compact = () => {
    generation += 1;
  };
  return { provider, sent, forget, compact };
}

/**
 * One project with one main coordinator conversation on a stubbed provider.
 * `restart` closes the store and the service and opens both again over the same
 * data directory, as a backend restart does.
 */
export async function coordinatorFixture(
  channel: boolean,
  options: Partial<NativeAgentServiceOptions> = {},
) {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-coordinator-rules-"));
  let storage = new StorageService(dataDir);
  await storage.init();
  const checkout = path.join(dataDir, "checkout");
  await fs.mkdir(checkout);
  const project = await storage.addProject(createProject("remote", checkout));
  const now = new Date(0).toISOString();
  await storage.coordinators.mutateCoordinatorWorkspace(project.id, () => ({
    version: COORDINATOR_WORKSPACE_VERSION,
    id: "coordinator-1",
    projectId: project.id,
    executionPolicy: COORDINATOR_EXECUTION_POLICY,
    lifecycleState: "ready",
    conversations: [
      {
        id: "conversation-1",
        tabId: "coordinator-tab",
        logicalSessionKey: "coordinator-coordinator-1:conversation-1",
        agent: "claude",
        title: "Coordinator",
        createdAt: now,
        mailboxIncarnationId: "incarnation-1",
      },
    ],
    selectedConversationId: "conversation-1",
    repositoryContextRevision: 3,
    createdAt: now,
    updatedAt: now,
    repositoryStatus: {
      projectId: project.id,
      repositoryRoot: checkout,
      revision: 1,
      branch: "main",
      detached: false,
      unborn: false,
      headCommit: "a".repeat(40),
      upstream: null,
      remote: null,
      ahead: null,
      behind: null,
      remoteState: "unknown",
      fetchedAt: null,
      trackedChanges: 0,
      untrackedChanges: 0,
      conflicts: 0,
      mergeInProgress: false,
      rebaseInProgress: false,
      sequencerInProgress: false,
      operationState: "idle",
      repositoryOperationBlockedReason: null,
      branches: [],
      lastError: null,
    },
  }));
  const stub = providerStub({ channel });
  const startService = () =>
    new NativeAgentService(storage, refusingInvoke, {
      provider: async () => stub.provider,
      beginCoordinatorTurn: () => () => undefined,
      coordinatorDelegationAvailable: async () => true,
      ...options,
    });
  let service = startService();
  const runtimeId = coordinatorRuntimeId("coordinator-1", "conversation-1");
  let turn = 0;
  const prompt = (text: string, extra: Record<string, unknown> = {}) =>
    service.dispatchPrompt({
      environmentId: runtimeId,
      agent: "claude",
      logicalSessionKey: "coordinator-coordinator-1:conversation-1",
      requestId: `request-${++turn}`,
      prompt: text,
      ...extra,
    });
  const stop = async () => {
    await service.shutdown?.();
    storage.close();
  };
  const restart = async () => {
    await stop();
    stub.forget();
    storage = new StorageService(dataDir);
    await storage.init();
    service = startService();
  };
  /** The conversation as the store holds it. */
  const conversation = async () =>
    (await storage.coordinators.getCoordinatorWorkspace(project.id))!.conversations[0]!;
  const changeConversation = (fields: Partial<CoordinatorConversation>) =>
    storage.coordinators.mutateCoordinatorWorkspace(project.id, (workspace) => ({
      ...workspace!,
      conversations: workspace!.conversations.map((item) => ({ ...item, ...fields })),
    }));
  const cleanup = async () => {
    await stop();
    await fs.rm(dataDir, { recursive: true, force: true });
  };
  return {
    stub,
    prompt,
    cleanup,
    restart,
    conversation,
    changeConversation,
    storage,
    service,
    runtimeId,
    projectId: project.id,
  };
}
