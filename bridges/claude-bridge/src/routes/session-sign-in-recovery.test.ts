import { expect, mock, spyOn, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Hono } from "hono";
import {
  createSession,
  deleteSession,
  mockSdkGetSessionInfo,
  mockSdkGetSessionMessages,
  nextQueryCall,
  pendingCalls,
  sdkSessionInfo,
  track,
  transcriptWithToolResult,
  waitFor,
  type QueryCall,
} from "../services/session-manager-test-harness.js";
import { sdkSessionIdFromBridgeId } from "../services/session-manager.js";
import {
  agentAccountLoginProgress,
  cancelAgentAccountLogin,
  startAgentAccountLogin,
} from "../../../../apps/backend/src/core/agent-accounts/accounts.js";
import type { SpawnLike } from "../../../../apps/backend/src/core/agent-accounts/login.js";
import { BackendRuntime } from "../../../../apps/backend/src/core/backend-runtime.js";
import type { CommandContext } from "../../../../apps/backend/src/core/commands/context.js";
import { HttpBridgeProvider } from "../../../../apps/backend/src/core/http-bridge/provider.js";
import { nativeAgentSessionStorageKey } from "../../../../apps/backend/src/core/native-agent/service-shared.js";
import {
  NativeAgentSignInResends,
  SIGN_IN_CONTINUE_PROMPT,
  signInResendRequestId,
} from "../../../../apps/backend/src/core/native-agent/sign-in-resend.js";
import { StorageService } from "../../../../apps/backend/src/core/storage/service.js";

const { default: routes } = await import("./session.js");
const app = new Hono().route("/session", routes);
const ACCOUNT_ID = "2462a078-9ec5-466d-bab0-fa90e128bd83";

/** Hold the fake CLI open until the test finishes the active account's renewal. */
function claudeLoginFixture() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null,
    kill: () => {
      child.emit("exit", null, "SIGTERM");
      return true;
    },
  });
  let loginHome: string;
  const spawn: SpawnLike = (_command, _args, options) => {
    loginHome = options.env.CLAUDE_CONFIG_DIR!;
    queueMicrotask(() =>
      child.stdout.write("visit: https://claude.com/cai/oauth/authorize?state=test\n"),
    );
    return child as unknown as ChildProcess;
  };
  return {
    spawn,
    async finish() {
      await writeFile(
        join(loginHome, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { refreshToken: "fixture" } }),
      );
      await writeFile(
        join(loginHome, ".claude.json"),
        JSON.stringify({
          oauthAccount: { accountUuid: ACCOUNT_ID, emailAddress: "claude@example.com" },
        }),
      );
      child.exitCode = 0;
      child.emit("exit", 0, null);
    },
  };
}

test("renewing the active Claude login continues a reloaded 401 turn exactly once", async () => {
  const root = await mkdtemp(join(tmpdir(), "ork-claude-sign-in-recovery-"));
  const storage = new StorageService(root);
  const runtime = new BackendRuntime({ emit: () => undefined });
  // Account login seeds the model catalogue separately. Keep this fixture offline.
  const seed = spyOn(runtime.localServers.catalogSeeds, "seed").mockResolvedValue(false);
  const context = {
    storage,
    runtime,
    runtimeFlavor: "agent-test",
    credentialSources: new Set(),
    emit: () => undefined,
  } as unknown as CommandContext;
  const identity = {
    environmentId: "env-sign-in",
    agent: "claude",
    logicalSessionKey: "tab-sign-in",
  } as const;
  const key = nativeAgentSessionStorageKey(
    identity.environmentId,
    identity.agent,
    identity.logicalSessionKey,
  );
  const bridgeSession = createSession("Interrupted turn");
  const sessionId = track(bridgeSession.id);
  const sdkSessionId = sdkSessionIdFromBridgeId(sessionId)!;
  const fetchBridge = mock(async (url: string, init?: RequestInit) => app.request(url, init));
  const provider = new HttpBridgeProvider(
    { agent: "claude", baseUrl: "http://claude.test", authToken: "fixture" },
    fetchBridge as unknown as typeof fetch,
  );
  const requestId = "refused-request";
  const prompt = "first prompt";
  const tracked: Promise<void>[] = [];
  const resends = new NativeAgentSignInResends({
    storage,
    now: Date.now,
    observeProvider: async () => provider,
    provider: async () => provider,
    dispatch: (input) =>
      storage.dispatchNativeAgentPromptOnce(key, input.requestId, () =>
        provider.send(input.requireProviderSessionId!, input.prompt, input),
      ),
    trackScan: (task) => tracked.push(task),
  });
  context.nativeAgents = { signInResends: resends } as CommandContext["nativeAgents"];

  let interrupted: QueryCall | undefined;
  let continued: QueryCall | undefined;
  try {
    await storage.init();
    await storage.addEnvironment({
      id: identity.environmentId,
      projectId: "project-sign-in",
      name: "Sign-in fixture",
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
    });
    await storage.agentAccounts.mutateAgentAccounts((store) => ({
      store: {
        ...store,
        active: { claude: ACCOUNT_ID },
        accounts: [
          {
            id: ACCOUNT_ID,
            platform: "claude",
            label: "Fixture account",
            createdAt: new Date(0).toISOString(),
          },
        ],
      },
      result: undefined,
    }));
    await mkdir(join(storage.agentAccounts.agentAccountsDirectory(), "claude", ACCOUNT_ID), {
      recursive: true,
    });
    await storage.getOrCreateNativeAgentSession(
      { ...identity, key, origin: "interactive-native" },
      async () => sessionId,
    );
    await storage.dispatchNativeAgentPromptOnce(key, requestId, () =>
      provider.send(sessionId, prompt, { requestId }),
    );
    const accepted = (await storage.getNativeAgentSession(key))!;
    resends.remember(accepted, { ...identity, requestId, prompt }, prompt, { literalPrompt: true });

    const [user, tool, result, refusal] = transcriptWithToolResult(sdkSessionId);
    const errorText = "Failed to authenticate. API Error: 401 Invalid authentication";
    const toolFrame = { ...tool!, message: { ...(tool!.message as object), id: "msg-tool" } };
    const refusalFrame = {
      ...refusal!,
      error: "authentication_failed",
      message: { id: "msg-401", role: "assistant", content: [{ type: "text", text: errorText }] },
    };
    interrupted = await nextQueryCall();
    interrupted.push(toolFrame);
    interrupted.push(result);
    interrupted.push(refusalFrame);
    interrupted.push({
      type: "result",
      subtype: "success",
      is_error: true,
      api_error_status: 401,
      result: errorText,
    });
    interrupted.finish();
    await waitFor(
      () => bridgeSession.status === "error" && bridgeSession.claudeRuntime === undefined,
    );
    expect(await provider.messages(sessionId)).toContainEqual(
      expect.objectContaining({
        role: "assistant",
        parts: expect.arrayContaining([
          expect.objectContaining({ toolUseId: "toolu_1", toolState: "success" }),
        ]),
      }),
    );

    resends.noteTurnEnded(accepted);
    await Promise.all(tracked);
    expect((await storage.getNativeAgentSession(key))?.signInResend?.requestId).toBe(requestId);

    // Drop the resident bridge session, keeping the SDK rollout available.
    expect(deleteSession(sessionId)).toBe(true);
    mockSdkGetSessionInfo.mockResolvedValue(sdkSessionInfo({ sessionId: sdkSessionId }));
    mockSdkGetSessionMessages.mockResolvedValue([user!, toolFrame, result!, refusalFrame]);

    const login = claudeLoginFixture();
    await startAgentAccountLogin(context, "claude", {
      reauthenticate: true,
      executable: "claude",
      spawnImpl: login.spawn,
    });
    await login.finish();
    await waitFor(() => agentAccountLoginProgress(context).state !== "pending", 5_000);
    expect(agentAccountLoginProgress(context)).toMatchObject({
      state: "succeeded",
      accountId: ACCOUNT_ID,
    });
    await Promise.all(tracked);
    expect(mockSdkGetSessionMessages).toHaveBeenCalled();
    expect((await storage.getNativeAgentSession(key))?.dispatchedRequestIds?.at(-1)).toBe(
      signInResendRequestId(requestId),
    );

    // The bridge can also issue a control-only probe. Inspect the SDK query
    // that resumes the original conversation.
    const resumed = pendingCalls.filter((call) => call.options.resume === sdkSessionId);
    expect(resumed).toHaveLength(1);
    continued = resumed[0];
    const messages = (continued!.prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
    expect((await messages.next()).value).toMatchObject({
      message: { content: [{ type: "text", text: SIGN_IN_CONTINUE_PROMPT }] },
    });
    await expect(resends.resendHeldPrompts()).resolves.toBe(0);
    expect(fetchBridge.mock.calls.filter(([url]) => url.endsWith("/prompt"))).toHaveLength(2);
    expect((await storage.getNativeAgentSession(key))?.signInResend).toBeUndefined();
  } finally {
    interrupted?.finish();
    continued?.finish();
    deleteSession(sessionId);
    cancelAgentAccountLogin(context);
    await Promise.all(tracked);
    runtime.shutdown();
    seed.mockRestore();
    storage.close();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
