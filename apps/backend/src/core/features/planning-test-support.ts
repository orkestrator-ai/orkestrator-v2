/**
 * Shared fakes for the feature planning tests (`planning.test.ts`,
 * `planning-checkout.test.ts`): a bridge stand-in, a project Git stand-in
 * and a service harness over a temporary data directory.
 */
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FeaturePlanningRecord } from "@orkestrator/protocol/feature-planning";
import { StorageService } from "../storage/service.js";
import { FeaturePlanningService, type FeaturePlanningGit } from "./planning.js";
import { WorkflowResultService } from "../workflows/result-service.js";
import {
  AmbiguousPromptDispatchError,
  type BuildPipelineProvider,
  type ProviderActivityState,
  type ProviderCreateSessionOptions,
  type ProviderSendOptions,
  type ProviderStatus,
} from "../build-pipeline/provider.js";

export const PLANNER_REPLY = [
  "Here is what I understand so far.",
  "<feature_planner_state>",
  '{"phase":"confirming","title":"Bulk export","summary":"Export every report as CSV"}',
  "</feature_planner_state>",
].join("\n");

export const STORY_REPLY = [
  "Tightened the acceptance criteria.",
  "<story_refinement>",
  '{"storyId":"story-1","title":"Export as CSV","description":"A user exports every report.","acceptanceCriteria":["The file downloads"]}',
  "</story_refinement>",
].join("\n");

interface BridgeMessage {
  id: string;
  role: string;
  content: string;
  createdAt: string;
  modelId?: string;
}

/**
 * Bridge stand-in.
 *
 * Records every dispatch so at-most-once can be asserted directly, and lets a
 * test decide when the turn goes idle and what the transcript then contains.
 */
export class FakeProvider implements BuildPipelineProvider {
  readonly agent = "codex" as const;
  readonly sends: Array<{
    sessionId: string;
    prompt: string;
    requestId: string;
    model?: string;
    effort?: string;
    fastMode?: boolean;
    agentMcp?: ProviderSendOptions["agentMcp"];
  }> = [];
  readonly created: string[] = [];
  readonly createOptions: Array<ProviderCreateSessionOptions | undefined> = [];
  activityState: ProviderActivityState = "working";
  statusState: ProviderStatus = "idle";
  transcript: BridgeMessage[] = [];
  aborted: string[] = [];
  settleCalls: Array<{ sessionId: string; requestId: string }> = [];
  settleResult = true;
  disposeCount = 0;
  sendBehaviour: "ok" | "ambiguous" | "reject" = "ok";
  statusError: Error | null = null;
  activityError: Error | null = null;
  messagesError: Error | null = null;
  createError: Error | null = null;
  sendGate: Promise<void> | null = null;
  onSendStart: (() => void) | null = null;
  onAbort: (() => void) | null = null;
  onStatus: (() => void | Promise<void>) | null = null;

  async createSession(
    _phase: string,
    _label: string,
    options?: ProviderCreateSessionOptions,
  ): Promise<string> {
    if (this.createError) throw this.createError;
    const id = `session-${this.created.length + 1}`;
    this.created.push(options?.clientSessionKey ?? id);
    this.createOptions.push(options);
    return id;
  }

  async send(sessionId: string, prompt: string, options: ProviderSendOptions): Promise<void> {
    this.onSendStart?.();
    if (this.sendGate) await this.sendGate;
    if (this.sendBehaviour === "ambiguous") {
      // Recorded first: an ambiguous dispatch may well have reached the agent.
      this.sends.push({
        sessionId,
        prompt,
        requestId: options.requestId,
        model: options.model,
        effort: options.effort,
        fastMode: options.fastMode,
        agentMcp: options.agentMcp,
      });
      throw new AmbiguousPromptDispatchError("The bridge did not answer");
    }
    if (this.sendBehaviour === "reject") throw new Error("Prompt rejected");
    this.sends.push({
      sessionId,
      prompt,
      requestId: options.requestId,
      model: options.model,
      effort: options.effort,
      fastMode: options.fastMode,
      agentMcp: options.agentMcp,
    });
  }

  async status(): Promise<ProviderStatus> {
    await this.onStatus?.();
    if (this.statusError) throw this.statusError;
    return this.statusState;
  }

  async activity(): Promise<ProviderActivityState> {
    if (this.activityError) throw this.activityError;
    return this.activityState;
  }

  async messages(): Promise<unknown[]> {
    if (this.messagesError) throw this.messagesError;
    return this.transcript;
  }

  async structured<T>(): Promise<null> {
    void 0 as unknown as T;
    return null;
  }

  async settleTurn(sessionId: string, requestId: string): Promise<boolean> {
    this.settleCalls.push({ sessionId, requestId });
    return this.settleResult;
  }

  async abort(sessionId: string): Promise<void> {
    this.aborted.push(sessionId);
    this.onAbort?.();
  }

  async dispose(): Promise<void> {
    this.disposeCount += 1;
  }

  /** The turn finishes with `content` as the newest assistant message. */
  reply(content: string, modelId = "gpt-5-codex"): void {
    this.transcript = [
      ...this.transcript,
      {
        id: `assistant-${this.transcript.length + 1}`,
        role: "assistant",
        content,
        createdAt: new Date().toISOString(),
        modelId,
      },
    ];
    this.activityState = "idle";
  }
}

export const HEAD = "a".repeat(40);

/**
 * `ProjectGitService` stand-in: a current checkout on `origin/main` whose
 * reservation is counted, so a test can see when planning holds it.
 */
export function fakeGit(overrides: Partial<FeaturePlanningGit> = {}): FeaturePlanningGit & {
  reserved: () => number;
  calls: string[];
} {
  const calls: string[] = [];
  let reserved = 0;
  const status = {
    branch: "main",
    headCommit: HEAD,
    upstream: "origin/main",
    behind: 0,
    remoteState: "fresh",
  } as never;
  return {
    calls,
    reserved: () => reserved,
    isMutationActive: () => false,
    isCheckoutBusy: async () => false,
    fetch: async () => {
      calls.push("fetch");
      return status;
    },
    sync: async () => {
      throw new Error("unexpected sync");
    },
    status: async () => status,
    beginTurnAfterMergeSync: async () => {
      calls.push("reserve");
      reserved += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        reserved -= 1;
        calls.push("release");
      };
    },
    ...overrides,
  };
}

export async function addProject(storage: StorageService, localPath: string) {
  await storage.addProject({
    id: "project-1",
    name: "acme",
    gitUrl: "https://example.invalid/acme.git",
    localPath,
    addedAt: new Date().toISOString(),
    order: 0,
  });
}

export interface Harness {
  service: FeaturePlanningService;
  storage: StorageService;
  dataDir: string;
  provider: FakeProvider;
  providers: FakeProvider[];
  featureId: string;
  workflowResults?: WorkflowResultService;
  /**
   * Start an exchange and let the supervisor run its first pass.
   *
   * `start` deliberately returns before the turn is dispatched — the caller is
   * a command handler that must not block on a bridge. Production drives the
   * rest from the tick loop; these tests drive it explicitly.
   */
  start(input: { kind: "feature" | "story"; storyId?: string; userMessage: string }): Promise<void>;
  record(): Promise<FeaturePlanningRecord | undefined>;
  dispose(): Promise<void>;
}

type TestInvoker = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export async function harness(
  options: {
    withStory?: boolean;
    providers?: FakeProvider[];
    serviceOptions?: ConstructorParameters<typeof FeaturePlanningService>[2];
    invoke?: (storage: StorageService) => TestInvoker;
    toolMode?: boolean;
    /** Go through real bridge admission (`createProvider`) instead of a fixed provider. */
    admitBridges?: boolean;
  } = {},
): Promise<Harness> {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "ork-feature-planning-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  await storage.addEnvironment({
    id: "env-1",
    projectId: "project-1",
    name: "planning",
    branch: "main",
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "full",
    order: 0,
    environmentType: "local",
    worktreePath: "/tmp/planning",
    setupScriptsComplete: true,
  });
  const plan = await storage.kanban.createFeaturePlan("project-1");
  await storage.kanban.updateFeaturePlan(plan.id, {
    codexEnvironmentId: "env-1",
    codexSessionId: "session-existing",
    ...(options.withStory
      ? {
          stories: [
            {
              id: "story-1",
              title: "Export",
              description: "A user exports.",
              acceptanceCriteria: ["It downloads"],
              messages: [],
              createdAt: new Date(0).toISOString(),
              updatedAt: new Date(0).toISOString(),
            },
          ],
        }
      : {}),
  });
  const providers = options.providers ?? [new FakeProvider()];
  const provider = providers[0]!;
  let providerIndex = 0;
  const workflowResults = options.toolMode ? new WorkflowResultService(dataDir) : undefined;
  const service = new FeaturePlanningService(
    storage,
    options.invoke?.(storage) ?? (async <T>() => undefined as T),
    {
      ...options.serviceOptions,
      autoAdvance: false,
      ...(options.admitBridges
        ? {}
        : {
            provider: async () => providers[Math.min(providerIndex++, providers.length - 1)]!,
          }),
      ...(workflowResults
        ? {
            workflowResults,
            resolveAgentToolConnection: () => ({
              url: "http://127.0.0.1:1234/mcp",
              token: "test-token",
            }),
          }
        : {}),
    },
  );
  return {
    service,
    storage,
    dataDir,
    provider,
    providers,
    featureId: plan.id,
    workflowResults,
    start: async (input) => {
      await service.start({ featureId: plan.id, ...input });
      await service.advanceNow(plan.id);
    },
    record: async () => (await storage.kanban.getFeaturePlan(plan.id))?.planning,
    dispose: async () => {
      await service.shutdown();
      workflowResults?.closeStorage();
      await fs.rm(dataDir, { recursive: true, force: true });
    },
  };
}
