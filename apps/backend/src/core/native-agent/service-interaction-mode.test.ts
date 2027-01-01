/**
 * A prompt environment's interaction mode reaches the agent with its opening
 * prompt, on both the native and the terminal launch paths, and never replaces
 * the user's own text in storage.
 */
import { describe, expect, mock, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  INTERACTIVE_INTERACTION_INSTRUCTION,
  TASK_INTERACTION_INSTRUCTION,
} from "@orkestrator/protocol/environment-interaction";
import {
  providerFailureRetryRequestId,
  PROVIDER_FAILURE_RETRY_PROMPT,
} from "@orkestrator/protocol/provider-failures";
import { stripSystemInstructions } from "@orkestrator/protocol/review-evidence-frames";
import { STARTUP_AGENT_TAB_ID } from "@orkestrator/protocol/tab-initial-prompt";
import { AmbiguousPromptDispatchError, type ProviderStatus } from "../agent-provider-contract.js";
import { signInResendRequestId } from "./sign-in-resend.js";
import type { NativeAgentRuntimeProvider } from "./provider.js";
import { NativeAgentService } from "./service.js";
import { nativeAgentSessionStorageKey } from "./service-shared.js";
import { StorageService } from "../storage/service.js";

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

const refusingInvoke: Invoke = async <T>(command: string): Promise<T> => {
  throw new Error(`Unexpected backend command: ${command}`);
};

function providerStub(overrides: Partial<NativeAgentRuntimeProvider> = {}) {
  const send = mock(async (_sessionId: string, _prompt: string, _options: unknown) => undefined);
  const provider = {
    agent: "codex",
    createSession: mock(async () => "provider-session"),
    registerSession: mock((_sessionId: string) => undefined),
    send,
    status: mock(async () => "idle"),
    messages: async () => [],
    structured: async () => null,
    abort: mock(async () => undefined),
    dispose: mock(async () => undefined),
    ...overrides,
  } as unknown as NativeAgentRuntimeProvider;
  return { provider, send };
}

async function withService(
  environment: Record<string, unknown>,
  options: { provider?: NativeAgentRuntimeProvider; invoke?: Invoke },
  run: (context: { storage: StorageService; service: NativeAgentService }) => Promise<void>,
): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-interaction-mode-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  await storage.addEnvironment({
    id: "env-1",
    projectId: "project-1",
    name: "Environment",
    branch: "main",
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    worktreePath: "/tmp/env-1",
    setupScriptsComplete: true,
    ...environment,
  });
  if (environment.claudeNativeBackend === "tmux") {
    const config = await storage.loadConfig();
    await storage.updateGlobalConfig({ ...config.global, experimentalTmux: true });
  }
  const provider = options.provider;
  const service = new NativeAgentService(
    storage,
    options.invoke ?? refusingInvoke,
    provider ? { provider: async () => provider } : {},
  );
  try {
    await run({ storage, service });
  } finally {
    await service.shutdown();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

describe("startup launch interaction mode", () => {
  for (const [mode, instruction] of [
    ["task", TASK_INTERACTION_INSTRUCTION],
    ["interactive", INTERACTIVE_INTERACTION_INSTRUCTION],
  ] as const) {
    test(`a native ${mode} launch tells the agent its mode`, async () => {
      const { provider, send } = providerStub();
      await withService(
        {
          pendingAgentLaunch: true,
          defaultAgent: "codex",
          codexMode: "native",
          initialPrompt: "Fix the login bug",
          interactionMode: mode,
        },
        { provider },
        async ({ storage, service }) => {
          await service.reconcileInitialLaunch("env-1");

          expect(send).toHaveBeenCalledTimes(1);
          const sent = send.mock.calls[0]![1];
          expect(sent).toContain(instruction);
          expect(stripSystemInstructions(sent)).toBe("Fix the login bug");
          const stored = await storage.getEnvironment("env-1");
          expect(stored).toMatchObject({ pendingAgentLaunch: false, interactionMode: mode });
          expect(stored?.initialPrompt).toBe("Fix the login bug");
        },
      );
    });
  }

  test.each(["task", "interactive"] as const)(
    "sends the %s frame for an image-only launch",
    async (mode) => {
      const { provider, send } = providerStub();
      await withService(
        {
          pendingAgentLaunch: true,
          defaultAgent: "codex",
          codexMode: "native",
          interactionMode: mode,
          initialPromptAttachments: [
            { id: "image-1", name: "diagram.png", mimeType: "image/png", base64Data: "YQ==" },
          ],
        },
        { provider },
        async ({ storage, service }) => {
          await service.reconcileInitialLaunch("env-1");
          expect(send).toHaveBeenCalledTimes(1);
          const [, prompt, options] = send.mock.calls[0]!;
          expect(prompt).toContain(
            mode === "task" ? TASK_INTERACTION_INSTRUCTION : INTERACTIVE_INTERACTION_INSTRUCTION,
          );
          expect(stripSystemInstructions(prompt)).toBe("");
          expect(options).toMatchObject({ images: [{ filename: "diagram.png", data: "YQ==" }] });
          expect((await storage.getEnvironment("env-1"))?.initialPrompt).toBeUndefined();
        },
      );
    },
  );

  test("stages a file-only launch and frames the prepared prompt once", async () => {
    const { provider, send } = providerStub();
    const invoke: Invoke = async <T>(command: string) => {
      expect(command).toBe("write_initial_prompt_attachments");
      return [{ id: "file-1", name: "notes.txt", path: "/tmp/env-1/notes.txt" }] as T;
    };
    await withService(
      {
        pendingAgentLaunch: true,
        defaultAgent: "codex",
        codexMode: "native",
        interactionMode: "task",
        initialPromptAttachments: [
          {
            id: "file-1",
            name: "notes.txt",
            type: "file",
            mimeType: "text/plain",
            base64Data: "YQ==",
          },
        ],
      },
      { provider, invoke },
      async ({ service }) => {
        await service.reconcileInitialLaunch("env-1");
        expect(send).toHaveBeenCalledTimes(1);
        const sent = send.mock.calls[0]![1];
        expect(stripSystemInstructions(sent)).toContain("notes.txt");
        expect(sent.split(TASK_INTERACTION_INSTRUCTION)).toHaveLength(2);
      },
    );
  });

  test.each([false, true])(
    "frames a manual first turn after a prompt-less create (auto-launch=%s)",
    async (pendingAgentLaunch) => {
      const { provider, send } = providerStub();
      await withService(
        {
          pendingAgentLaunch,
          defaultAgent: "codex",
          codexMode: "native",
          interactionMode: "task",
        },
        { provider },
        async ({ service }) => {
          await service.reconcileInitialLaunch("env-1");
          expect(send).not.toHaveBeenCalled();
          const input = {
            environmentId: "env-1",
            agent: "codex" as const,
            logicalSessionKey: `env-env-1:${pendingAgentLaunch ? STARTUP_AGENT_TAB_ID : "manual"}`,
          };
          await service.dispatchPrompt({
            ...input,
            prompt: "First manual request",
            requestId: "first",
          });
          await service.dispatchPrompt({ ...input, prompt: "Follow-up", requestId: "second" });
          expect(send.mock.calls[0]?.[1]).toContain(TASK_INTERACTION_INSTRUCTION);
          expect(send.mock.calls[1]?.[1]).toBe("Follow-up");
        },
      );
    },
  );

  test.each([false, true])(
    "reports incompatible Grok Terminal startup (attachment-only=%s)",
    async (attachmentOnly) => {
      const { provider, send } = providerStub({ agent: "grok" });
      await withService(
        {
          pendingAgentLaunch: true,
          defaultAgent: "grok",
          grokMode: "terminal",
          ...(attachmentOnly
            ? {
                initialPromptAttachments: [
                  { id: "image-1", name: "diagram.png", mimeType: "image/png", base64Data: "YQ==" },
                ],
              }
            : { initialPrompt: "Fix the login bug" }),
          interactionMode: "task",
        },
        { provider },
        async ({ storage, service }) => {
          await service.reconcileInitialLaunch("env-1");
          expect(send).not.toHaveBeenCalled();
          expect(await storage.getEnvironment("env-1")).toMatchObject({
            pendingAgentLaunch: false,
            startupAgentSession: {
              style: "terminal",
              status: "error",
              error: expect.stringContaining("Open a Native tab"),
            },
          });
        },
      );
    },
  );

  test("runs bare Codex /compact and frames the first subsequent model prompt", async () => {
    const performSessionAction = mock(async () => ({ outcome: "applied" as const }));
    const { provider, send } = providerStub({ performSessionAction });
    await withService(
      {
        pendingAgentLaunch: true,
        defaultAgent: "codex",
        codexMode: "native",
        initialPrompt: "/compact",
        interactionMode: "task",
      },
      { provider },
      async ({ service }) => {
        await service.reconcileInitialLaunch("env-1");
        expect(performSessionAction).toHaveBeenCalledWith("provider-session", { kind: "compact" });
        expect(send).not.toHaveBeenCalled();
        await service.dispatchPrompt({
          environmentId: "env-1",
          agent: "codex",
          logicalSessionKey: `env-env-1:${STARTUP_AGENT_TAB_ID}`,
          requestId: "after-compact",
          prompt: "Fix the login bug",
        });
        expect(send.mock.calls[0]?.[1]).toContain(TASK_INTERACTION_INSTRUCTION);
      },
    );
  });

  test.each(["task", "interactive"] as const)(
    "asks for a regular opening %s prompt before running a provider command",
    async (interactionMode) => {
      const { provider, send } = providerStub({
        agent: "claude",
        commandCatalogue: async () => ({
          status: "ready",
          enhanced: true,
          commands: [
            {
              name: "/review",
              source: "project",
              id: "claude:/review",
              executionKind: "provider-prompt",
            },
          ],
        }),
      });
      await withService(
        {
          pendingAgentLaunch: true,
          defaultAgent: "claude",
          claudeMode: "native",
          initialPrompt: "/review src/auth",
          interactionMode,
        },
        { provider },
        async ({ service, storage }) => {
          await expect(service.reconcileInitialLaunch("env-1")).rejects.toThrow(
            "Start with a regular prompt",
          );
          expect(send).not.toHaveBeenCalled();
          expect(await storage.getEnvironment("env-1")).toMatchObject({
            pendingAgentLaunch: false,
            startupAgentSession: { error: expect.stringContaining("Start with a regular prompt") },
          });
          const identity = {
            environmentId: "env-1",
            agent: "claude" as const,
            logicalSessionKey: `env-env-1:${STARTUP_AGENT_TAB_ID}`,
          };
          await service.dispatchPrompt({
            ...identity,
            requestId: "opening",
            prompt: "Review the build",
          });
          expect(send.mock.calls[0]?.[1]).toContain(
            interactionMode === "task"
              ? TASK_INTERACTION_INSTRUCTION
              : INTERACTIVE_INTERACTION_INSTRUCTION,
          );
          await service.dispatchPrompt({
            ...identity,
            requestId: "command",
            prompt: "/review src/auth.ts",
          });
          expect(send.mock.calls[1]?.[1]).toBe("/review src/auth.ts");
        },
      );
    },
  );

  test("who sent a turn and the environment's kind decide whether the agent may plan", async () => {
    for (const [interactionMode, sender, guarded] of [
      ["task", "person", true],
      ["task", "automation", true],
      ["interactive", "person", undefined],
      ["interactive", "automation", undefined],
      [undefined, "person", undefined],
      [undefined, "automation", true],
    ] as const) {
      const byPerson = sender === "person";
      const { provider, send } = providerStub({ agent: "claude" });
      await withService({ interactionMode }, { provider }, async ({ service, storage }) => {
        const identity = {
          environmentId: "env-1",
          agent: "claude" as const,
          logicalSessionKey: "env-env-1:manual",
        };
        const mark = byPerson ? { userInteraction: true } : {};
        await service.dispatchPrompt({ ...identity, ...mark, requestId: "first", prompt: "Start" });
        await service.dispatchPrompt({
          ...identity,
          ...mark,
          requestId: "follow-up",
          prompt: "Carry on",
        });
        // Queued work, such as a scheduled job's prompt, takes the same path.
        await storage.savePromptQueue(`claude\0${identity.logicalSessionKey}`, "env-1", [
          {
            id: "queued",
            text: "Later",
            preserveSessionMode: true,
            ...(byPerson ? { fromPerson: true } : {}),
          },
        ]);
        await service.drainPromptQueueForSession(identity);
        expect(send).toHaveBeenCalledTimes(3);
        for (const call of send.mock.calls)
          expect((call[2] as { preventPlanMode?: boolean }).preventPlanMode).toBe(guarded);
        // The record a resend or restart continues from says the same.
        const session = await storage.getNativeAgentSession(
          nativeAgentSessionStorageKey("env-1", "claude", identity.logicalSessionKey),
        );
        expect(session?.lastDispatchedTurn?.preventPlanMode).toBe(guarded);
      });
    }
  });

  test("automated work asked to plan by name is not guarded", async () => {
    const { provider, send } = providerStub({ agent: "claude" });
    await withService({}, { provider }, async ({ service }) => {
      const identity = {
        environmentId: "env-1",
        agent: "claude" as const,
        logicalSessionKey: "env-env-1:manual",
      };
      const sent = async (input: Record<string, unknown>) => {
        await service.dispatchPrompt({
          ...identity,
          prompt: "Work",
          requestId: crypto.randomUUID(),
          ...input,
        });
        return (send.mock.calls.at(-1)![2] as { preventPlanMode?: boolean }).preventPlanMode;
      };
      expect(await sent({ mode: "plan" })).toBeUndefined();
      expect(await sent({ mode: "build" })).toBe(true);
    });
  });

  test("mail nobody typed builds in a tab a person set to Plan, and their choice stays", async () => {
    for (const [mark, expected] of [
      [{}, { mode: "build", preventPlanMode: true }],
      // Mail the user wrote is their own turn, so it follows their choice.
      [{ queuedByPerson: true }, { mode: "plan", preventPlanMode: undefined }],
    ] as const) {
      const { provider, send } = providerStub({ agent: "claude" });
      await withService({}, { provider }, async ({ service, storage }) => {
        const identity = {
          environmentId: "env-1",
          agent: "claude" as const,
          logicalSessionKey: "env-env-1:manual",
        };
        const session = await service.ensureSession(identity);
        await storage.updateNativeAgentSessionControls(session.key, session.providerSessionId, {
          mode: "plan",
        });
        const options = () => {
          const sent = send.mock.calls.at(-1)![2] as { mode?: string; preventPlanMode?: boolean };
          return { mode: sent.mode, preventPlanMode: sent.preventPlanMode };
        };

        expect(
          await service.dispatchMailInject({
            ...identity,
            ...mark,
            prompt: "New mail",
            requestId: "mail",
          }),
        ).toMatchObject({ outcome: "accepted" });
        expect(options()).toEqual(expected);
        const saved = await storage.getNativeAgentSession(session.key);
        expect(saved?.controls?.mode).toBe("plan");
        expect(saved?.lastDispatchedTurn?.mode).toBe(expected.mode);

        await service.dispatchPrompt({
          ...identity,
          userInteraction: true,
          requestId: "typed",
          prompt: "Plan the next step",
        });
        expect(options()).toEqual({ mode: "plan", preventPlanMode: undefined });
      });
    }
  });

  test("Retry in a tab set to Plan repeats a coordinator's failed Build as a guarded Build", async () => {
    let failed = false;
    const { provider, send } = providerStub({
      agent: "claude",
      sessionStateSnapshot: async () =>
        failed
          ? {
              status: "error",
              phase: "error",
              error: "It failed.",
              failedTurn: { id: "failure-1", occurredAt: "2026-11-19T10:00:00.000Z" },
            }
          : { status: "idle", phase: "idle" },
      transcriptSnapshot: async () => ({
        messages: [
          {
            id: "user-1",
            role: "user",
            content: "Fix it",
            parts: [{ type: "text", content: "Fix it" }],
            createdAt: "2026-11-19T09:00:00.000Z",
          },
        ],
        freshness: "current",
      }),
    } as unknown as Partial<NativeAgentRuntimeProvider>);
    await withService({}, { provider }, async ({ service, storage }) => {
      const identity = {
        environmentId: "env-1",
        agent: "claude" as const,
        logicalSessionKey: "env-env-1:manual",
      };
      const session = await service.ensureSession(identity);
      await storage.updateNativeAgentSessionControls(session.key, session.providerSessionId, {
        mode: "plan",
      });
      await service.dispatchPrompt({
        ...identity,
        requestId: "coordinator",
        prompt: "Fix it",
        mode: "build",
      });
      failed = true;
      const state = await service.getSessionStateUpdate({ ...identity, viewVersion: 1 });
      if (state.status !== "snapshot") throw new Error("expected a snapshot");
      const row = state.value.terminalMessages?.[0] as { id: string; createdAt: string };
      // Retry sends the mode the composer shows: the person's Plan.
      expect(
        await service.dispatchIntent({
          ...identity,
          requestId: providerFailureRetryRequestId(row.id, row.createdAt),
          failureSessionId: session.providerSessionId,
          prompt: PROVIDER_FAILURE_RETRY_PROMPT,
          userInteraction: true,
          mode: "plan",
        }),
      ).toMatchObject({ outcome: "accepted" });
      expect(send.mock.calls.at(-1)![2]).toMatchObject({ mode: "build", preventPlanMode: true });

      failed = false;
      await service.dispatchPrompt({
        ...identity,
        userInteraction: true,
        requestId: "typed",
        prompt: "Plan the next step",
      });
      const typed = send.mock.calls.at(-1)![2] as { mode?: string; preventPlanMode?: boolean };
      expect(typed.mode).toBe("plan");
      expect(typed.preventPlanMode).toBeUndefined();
    });
  });

  test("a queued request a person made through a card or a page note is theirs; any other is not", async () => {
    for (const [origin, guarded] of [
      [{ kind: "web-annotation", requestId: "queued", bodyHash: "hash" }, undefined],
      [{ kind: "rich-interaction", interactionId: "card", receiptId: "receipt" }, undefined],
      [undefined, true],
    ] as const) {
      const { provider, send } = providerStub({ agent: "claude" });
      await withService({}, { provider }, async ({ service, storage }) => {
        const identity = {
          environmentId: "env-1",
          agent: "claude" as const,
          logicalSessionKey: "env-env-1:manual",
        };
        await service.dispatchPrompt({ ...identity, requestId: "first", prompt: "Start" });
        await storage.savePromptQueue(`claude\0${identity.logicalSessionKey}`, "env-1", [
          { id: "queued", requestId: "queued", text: "Later", ...(origin ? { origin } : {}) },
        ]);
        await service.drainPromptQueueForSession(identity);
        expect(send).toHaveBeenCalledTimes(2);
        expect((send.mock.calls[1]![2] as { preventPlanMode?: boolean }).preventPlanMode).toBe(
          guarded,
        );
      });
    }
  });

  test.each(["retired", "discarded", "refused"] as const)(
    "gives a fresh prompt the opening mode after a %s dispatch",
    async (settlement) => {
      let journal: "unknown" | "lost" = "unknown";
      const { provider, send } = providerStub({ dispatchStatus: async () => journal });
      send.mockRejectedValueOnce(
        settlement === "refused"
          ? new Error("Provider refused")
          : new AmbiguousPromptDispatchError("Acknowledgement was lost"),
      );
      await withService({ interactionMode: "task" }, { provider }, async ({ service, storage }) => {
        const identity = {
          environmentId: "env-1",
          agent: "codex" as const,
          logicalSessionKey: "env-env-1:manual",
        };
        const first = await service.dispatchIntent({
          ...identity,
          requestId: "first",
          prompt: "Start work",
        });
        if (settlement === "refused") {
          expect(first.outcome).toBe("rejected");
          expect((await storage.getEnvironment("env-1"))?.openingInteraction).toBeUndefined();
        } else {
          expect(first.outcome).toBe("unknown");
          expect((await storage.getEnvironment("env-1"))?.openingInteraction?.requestId).toBe(
            "first",
          );
          if (settlement === "retired") journal = "lost";
          else
            expect(
              await service.discardRecoverableDispatch({ ...identity, requestId: "first" }),
            ).toEqual({ discarded: true });
        }
        const fresh = await service.dispatchIntent({
          ...identity,
          requestId: "fresh",
          prompt: "Start fresh",
        });
        expect(fresh.outcome).toBe("accepted");
        expect(send.mock.calls[1]?.[1]).toContain(TASK_INTERACTION_INSTRUCTION);
        expect((await storage.getEnvironment("env-1"))?.openingInteraction?.requestId).toBe(
          "fresh",
        );
      });
    },
  );

  test.each(["task", "steered", "signed-in", "interactive", "follow-up during read"] as const)(
    "applies question handling only to the opening Task turn (%s)",
    async (scenario) => {
      const agent: "claude" | "codex" = scenario === "signed-in" ? "claude" : "codex";
      const identity = { environmentId: "env-1", agent, logicalSessionKey: "env-env-1:manual" };
      let beforeList = async () => {};
      let status: ProviderStatus = "idle";
      // Stamped by a bridge whose clock runs ahead: an answer dated earlier is refused.
      const createdAt = Date.now() + 60_000;
      let requests = [
        { id: "opening-question", kind: "question", createdAt },
        { id: "opening-approval", kind: "command-approval", createdAt },
      ];
      const resolveInteraction = mock(async (_sessionId, interactionId, _resolution) => {
        requests = requests.filter((request) => request.id !== interactionId);
        return { result: "applied" as const };
      }) as unknown as NonNullable<
        NativeAgentRuntimeProvider["interactions"]
      >["resolveInteraction"];
      const { provider } = providerStub({
        agent,
        status: async () => status,
        messages: async () =>
          scenario === "signed-in"
            ? [
                { id: "user", role: "user", content: "Fix the login bug" },
                { id: "refusal", role: "assistant", content: "Not logged in · Please run /login" },
              ]
            : [],
        interactions: {
          listPendingInteractions: async () => {
            await beforeList();
            return { requests } as Awaited<
              ReturnType<
                NonNullable<NativeAgentRuntimeProvider["interactions"]>["listPendingInteractions"]
              >
            >;
          },
          resolveInteraction,
        },
      });
      await withService(
        { interactionMode: scenario === "interactive" ? "interactive" : "task" },
        { provider },
        async ({ service, storage }) => {
          const opening = await service.dispatchPrompt({
            ...identity,
            requestId: "opening",
            prompt: "Fix the login bug",
          });
          if (scenario === "steered") {
            await storage.dispatchNativeAgentSteerOnce(
              opening.key,
              {
                requestId: "steer",
                text: "Keep going",
                inputDigest: "a".repeat(64),
                expectedRunId: "provider-turn",
                state: "prepared",
                createdAt: new Date().toISOString(),
              },
              async () => ({ outcome: "applied" }),
            );
          }
          if (scenario === "signed-in") {
            expect(await service.signInResends.status(identity)).toEqual({ pending: true });
            expect(await service.signInResends.resendHeldPrompts()).toBe(1);
            expect((await storage.getEnvironment("env-1"))?.openingInteraction?.requestId).toBe(
              signInResendRequestId("opening"),
            );
          }
          if (scenario === "follow-up during read") {
            beforeList = async () => {
              beforeList = async () => {};
              status = "idle";
              await service.dispatchPrompt({ ...identity, requestId: "raced", prompt: "New turn" });
              status = "blocked";
            };
          }
          status = "blocked";
          await service.reconcileAgentActivity();
          const expectedDeclines =
            scenario === "interactive" || scenario === "follow-up during read" ? 0 : 1;
          expect(resolveInteraction).toHaveBeenCalledTimes(expectedDeclines);
          if (expectedDeclines) {
            expect(resolveInteraction).toHaveBeenCalledWith(
              "provider-session",
              "opening-question",
              expect.objectContaining({ action: "decline", resolvedAt: createdAt }),
            );
          }
          status = "idle";
          await service.reconcileAgentActivity();

          await service.dispatchPrompt({
            ...identity,
            requestId: "follow-up",
            prompt: "Follow up",
          });
          requests = [{ id: "follow-up-question", kind: "question", createdAt }];
          status = "blocked";
          await service.reconcileAgentActivity();
          expect(resolveInteraction).toHaveBeenCalledTimes(expectedDeclines);
        },
      );
    },
  );

  test("an environment without a mode sends the prompt unchanged", async () => {
    const { provider, send } = providerStub();
    await withService(
      {
        pendingAgentLaunch: true,
        defaultAgent: "codex",
        codexMode: "native",
        initialPrompt: "Fix the login bug",
      },
      { provider },
      async ({ service }) => {
        await service.reconcileInitialLaunch("env-1");
        expect(send.mock.calls[0]![1]).toBe("Fix the login bug");
      },
    );
  });

  test.each([
    ["task", { defaultAgent: "codex", codexMode: "terminal" }, "codex"],
    ["interactive", { defaultAgent: "codex", codexMode: "terminal" }, "codex"],
    [
      "interactive",
      { defaultAgent: "claude", claudeMode: "native", claudeNativeBackend: "tmux" },
      "claude-tmux",
    ],
  ] as const)(
    "a %s terminal launch applies guidance through %s (%s)",
    async (mode, agentSettings, tabType) => {
      const launches: Array<Record<string, unknown> | undefined> = [];
      const invoke: Invoke = async <T>(command: string, args?: Record<string, unknown>) => {
        expect(command).toBe("launch_terminal_job");
        launches.push(args);
        return { status: "started" } as T;
      };
      const { provider } = providerStub();
      await withService(
        {
          pendingAgentLaunch: true,
          ...agentSettings,
          initialPrompt: "Fix the login bug",
          interactionMode: mode,
        },
        { provider, invoke },
        async ({ storage, service }) => {
          await service.reconcileInitialLaunch("env-1");

          expect(launches).toHaveLength(1);
          // The shell quoting mangles punctuation, so look for a quote-free phrase.
          expect(launches[0]?.tabType).toBe(tabType);
          expect(String(launches[0]?.initialPrompt ?? launches[0]?.data)).toContain(
            mode === "task"
              ? "This environment was opened as a task"
              : "This environment was opened for interactive work",
          );
          expect((await storage.getEnvironment("env-1"))?.initialPrompt).toBe("Fix the login bug");
        },
      );
    },
  );

  test.each([
    ["terminal", "with work to do", "Fix the login bug", true],
    ["terminal", "waiting for a person", undefined, false],
    ["tmux", "with work to do", "Fix the login bug", true],
    ["tmux", "waiting for a person", undefined, false],
  ] as const)(
    "a %s launch without a kind, %s, decides plan mode by who it works for",
    async (surface, _name, initialPrompt, guarded) => {
      const launches: Array<Record<string, unknown> | undefined> = [];
      const invoke: Invoke = async <T>(command: string, args?: Record<string, unknown>) => {
        expect(command).toBe("launch_terminal_job");
        launches.push(args);
        return { status: "started" } as T;
      };
      const { provider } = providerStub();
      await withService(
        {
          pendingAgentLaunch: true,
          defaultAgent: "claude",
          ...(surface === "tmux"
            ? { claudeMode: "native", claudeNativeBackend: "tmux" }
            : { claudeMode: "terminal" }),
          ...(initialPrompt ? { initialPrompt } : {}),
        },
        { provider, invoke },
        async ({ service }) => {
          await service.reconcileInitialLaunch("env-1");
          expect(launches).toHaveLength(1);
          expect(
            surface === "tmux"
              ? launches[0]?.preventPlanMode === true
              : String(launches[0]?.data).includes("--disallowedTools=EnterPlanMode"),
          ).toBe(guarded);
        },
      );
    },
  );
});
