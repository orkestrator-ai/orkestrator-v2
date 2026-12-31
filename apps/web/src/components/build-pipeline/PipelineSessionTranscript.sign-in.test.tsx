/**
 * A pipeline stage Claude refused for want of a login offers the sign-in
 * where the stage failed, and a sign-in made there retries the stage.
 */
import { afterAll, afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { invoke as nativeInvoke } from "@/lib/native/backend";
import { useEffect } from "react";
import { TerminalProvider, useTerminalContext } from "@/contexts/TerminalContext";
import { configStore } from "@/stores/configStore";
import { appCommandStore } from "@/test/app-command-store";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { onGlobalSettingsRequest } from "@/lib/settings-navigation";
import { portalStore } from "@/lib/portal/portal-store";
import { NATIVE_AGENT_PENDING_SIGN_IN_TTL_MS } from "@orkestrator/protocol/native-agent";
import {
  cleanupNodeScopes,
  FakeNodeClient,
  renderInNodeScope,
  renderInAppCommandScope,
} from "@/test/render-in-node-scope";
import type { PipelineSignInCardProps } from "./PipelineSignInCard";
import type { BuildPipeline, PipelineSession } from "@/stores/buildPipelineStore";
import * as realVirtualizedMessageList from "@/components/chat/VirtualizedMessageList";

const realVirtualizedMessageListSnapshot = { ...realVirtualizedMessageList };

/* react-virtuoso measures a real viewport, so its rows never render under happy-dom. */
mock.module("@/components/chat/VirtualizedMessageList", () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  VirtualizedMessageList: ({ messages, renderMessage, footer }: any) => (
    <div>
      {messages.map((message: unknown, index: number) => (
        <div key={index}>{renderMessage(index, message, null)}</div>
      ))}
      {footer}
    </div>
  ),
}));

const { PipelineSessionTranscript } = await import("./PipelineSessionTranscript");

const nativeInvokeMock = nativeInvoke as ReturnType<typeof mock>;

const REFUSAL =
  "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set `CLAUDE_CODE_OAUTH_TOKEN` for unattended jobs";
const FAILED_AT = "2026-12-06T20:33:00.000Z";

type LoginProgress = Record<string, unknown>;
const PENDING: LoginProgress = {
  state: "pending",
  operationId: "reauth-1",
  accountId: "default",
  platform: "claude",
  mode: "reauthenticate",
  url: "https://claude.example.test/authorize",
  needsCode: true,
};
const SUCCEEDED: LoginProgress = {
  ...PENDING,
  state: "succeeded",
  completedAt: "2026-12-06T20:40:00.000Z",
};

let login: LoginProgress = { state: "idle" };
/** What the step's bridge answers about its login, read by every provider but Claude. */
let authStatus: Record<string, unknown> | null = null;
let loginDetails: { url: string; code?: string };
const createTab = mock(() => true);
const originalPortal = portalStore.getState();

function InstallTerminal() {
  const { setCreateTab } = useTerminalContext();
  useEffect(() => setCreateTab(createTab), [setCreateTab]);
  return null;
}

beforeEach(() => {
  login = { state: "idle" };
  authStatus = null;
  loginDetails = { url: "https://auth.example.test/codex" };
  createTab.mockClear();
  nativeInvokeMock.mockImplementation(async (command: string) => {
    switch (command) {
      case "get_native_agent_auth_status":
        return authStatus;
      case "begin_native_agent_sign_in":
        return loginDetails;
      case "cancel_native_agent_sign_in":
        return { cancelled: true };
      case "list_opencode_provider_auth":
        return { providers: [] };
      case "get_opencode_provider_login":
        return { state: "idle" };
      case "open_in_browser":
        return undefined;
      case "get_agent_account_login":
        return login;
      case "start_agent_account_login":
        login = PENDING;
        return login;
      case "list_agent_accounts":
        return { accounts: [], active: { claude: "default" } };
      default:
        return undefined;
    }
  });
});

afterEach(() => {
  jest.useRealTimers();
  cleanupNodeScopes();
  cleanup();
  portalStore.store.setState(originalPortal, true);
  nativeInvokeMock.mockReset();
  nativeInvokeMock.mockImplementation(() => Promise.resolve());
});

afterAll(() => {
  mock.module("@/components/chat/VirtualizedMessageList", () => realVirtualizedMessageListSnapshot);
});

function row(
  id: string,
  role: "user" | "assistant" | "system",
  content: string,
  extra: Record<string, unknown> = {},
) {
  return { id, role, content, parts: [{ type: "text", content }], createdAt: FAILED_AT, ...extra };
}

function renderStage(
  messages: unknown[],
  retryAfterSignIn: PipelineSignInCardProps["retry"] | undefined,
  options: {
    agent?: string;
    status?: PipelineSession["status"];
    error?: string;
    containerId?: string;
    terminal?: boolean;
    client?: FakeNodeClient;
  } = {},
) {
  const session: PipelineSession = {
    phase: "build",
    iteration: 0,
    sessionKey: "pipeline-1:build:0:key",
    sdkSessionId: "build-session",
    status: options.status ?? "error",
    startedAt: "2026-12-06T20:30:00.000Z",
    label: "Build",
    messages,
    agent: options.agent ?? "claude",
  } as PipelineSession;
  const pipeline = {
    id: "pipeline-1",
    environmentId: "env-1",
    agentType: options.agent ?? "claude",
    phase: "failed",
    ...(options.error ? { error: options.error } : {}),
    sessions: [session],
    currentSessionIndex: 0,
  } as unknown as BuildPipeline;
  const transcript = (
    <PipelineSessionTranscript
      pipeline={pipeline}
      session={session}
      visible
      isActive={false}
      ownsGlobalShortcuts={false}
      environmentId="env-1"
      containerId={options.containerId}
      composer={false}
      retryAfterSignIn={retryAfterSignIn}
    />
  );
  const view = options.terminal ? (
    <TerminalProvider>
      <InstallTerminal />
      {transcript}
    </TerminalProvider>
  ) : (
    transcript
  );
  return options.client
    ? renderInNodeScope(<FederationProvider>{view}</FederationProvider>, {
        client: options.client,
        role: "leaf",
      })
    : renderInAppCommandScope(view);
}

/** Lets the mocked backend's answers, and the renders they cause, land. */
async function settle() {
  await act(async () => {
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  });
}

const REFUSED_STAGE = [row("u1", "user", "Build the feature"), row("a1", "assistant", REFUSAL)];

describe("PipelineSessionTranscript sign-in", () => {
  test("a refused stage offers the sign-in and retries once it completes", async () => {
    const run = mock(async () => null);
    renderStage(REFUSED_STAGE, { label: "Retry failed step", run });

    expect(screen.getByRole("region", { name: "Sign in to Claude" })).toBeTruthy();
    expect(
      screen.getByText(/Once you sign in here, this step is retried automatically\./),
    ).toBeTruthy();

    const signIn = await screen.findByRole("button", { name: "Sign in to Claude" });
    // The card polls the backend's sign-in; fake timers let the test take the
    // next poll at once rather than wait for it.
    jest.useFakeTimers();
    fireEvent.click(signIn);
    await settle();
    expect(
      nativeInvokeMock.mock.calls.find(([c]) => c === "start_agent_account_login")?.[1],
    ).toEqual({ platform: "claude", reauthenticate: true });
    expect(screen.getByRole("textbox", { name: "Sign-in code" })).toBeTruthy();
    expect(run).not.toHaveBeenCalled();

    // The backend finishes the sign-in; the card's next poll sees it.
    login = SUCCEEDED;
    await act(async () => {
      jest.advanceTimersByTime(1_500);
    });
    await settle();
    jest.useRealTimers();

    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(screen.getByText("Signed in.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry failed step" })).toBeTruthy();
  });

  test("a sign-in finished before the card was shown asks before retrying", async () => {
    login = SUCCEEDED;
    const run = mock(async () => null);
    renderStage(REFUSED_STAGE, { label: "Retry failed step", run });

    const retry = await screen.findByRole("button", { name: "Retry failed step" });
    expect(screen.getByText("Signed in.")).toBeTruthy();
    expect(run).not.toHaveBeenCalled();
    fireEvent.click(retry);
    expect(run).toHaveBeenCalledTimes(1);
    await settle();
  });

  test("no card when the pipeline cannot retry the stage", () => {
    renderStage(REFUSED_STAGE, undefined);
    expect(screen.queryByRole("region", { name: "Sign in to Claude" }) === null).toBe(true);
  });

  test("no card once a later prompt follows the refusal", () => {
    renderStage([...REFUSED_STAGE, row("u2", "user", "Try again")], {
      label: "Retry failed step",
      run: async () => null,
    });
    expect(screen.queryByRole("region", { name: "Sign in to Claude" }) === null).toBe(true);
  });

  test("no card while the stage is still running", () => {
    renderStage(
      REFUSED_STAGE,
      { label: "Retry failed step", run: async () => null },
      {
        status: "running",
      },
    );
    expect(screen.queryByRole("region", { name: "Sign in to Claude" }) === null).toBe(true);
  });

  test("an ordinary failure gets no sign-in card", () => {
    renderStage(
      [row("u1", "user", "Build the feature"), row("a1", "assistant", "The tests failed.")],
      { label: "Retry failed step", run: async () => null },
    );
    expect(screen.queryByRole("region", { name: "Sign in to Claude" }) === null).toBe(true);
  });
});

describe("PipelineSessionTranscript sign-in for other providers", () => {
  const retryLabel = "Retry failed step";
  // The step transcript leaves out Codex's error status line; the pipeline
  // records the provider's words in its error.
  const CODEX_REFUSAL = [
    row("u1", "user", "Build the feature"),
    row("a1", "assistant", "I'll start with the parser."),
  ];
  const CODEX_ERROR =
    "The build session failed: Your access token could not be refreshed. Please log out and sign in again.";

  test("Codex signs in from the card and the step retries once the login changes", async () => {
    const run = mock(async () => null);
    renderStage(CODEX_REFUSAL, { label: retryLabel, run }, { agent: "codex", error: CODEX_ERROR });

    expect(screen.getByRole("region", { name: "Sign in to Codex" })).toBeTruthy();
    const signIn = screen.getByRole("button", { name: "Sign in to Codex" });
    jest.useFakeTimers();
    fireEvent.click(signIn);
    await settle();
    const begin = nativeInvokeMock.mock.calls.find(([c]) => c === "begin_native_agent_sign_in");
    expect(begin?.[1]).toEqual({
      environmentId: "env-1",
      agent: "codex",
      logicalSessionKey: "pipeline-1:build:0:key",
    });
    expect(screen.getByText("Waiting for the sign-in to finish…")).toBeTruthy();

    // The bridge first reports the old login gone, then the new one.
    authStatus = { state: "needs-auth", pendingSignIn: null };
    await act(async () => {
      jest.advanceTimersByTime(3_000);
    });
    await settle();
    expect(run).not.toHaveBeenCalled();
    authStatus = { state: "signed-in", pendingSignIn: null, account: { label: "me" } };
    await act(async () => {
      jest.advanceTimersByTime(3_000);
    });
    await settle();
    jest.useRealTimers();

    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(screen.getByText("Signed in.")).toBeTruthy();
  });

  test("a login that never read as signed out leaves the retry to the button", async () => {
    const run = mock(async () => null);
    authStatus = { state: "signed-in", pendingSignIn: null };
    renderStage(CODEX_REFUSAL, { label: retryLabel, run }, { agent: "codex", error: CODEX_ERROR });
    jest.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Sign in to Codex" }));
    await settle();
    await act(async () => {
      jest.advanceTimersByTime(9_000);
    });
    await settle();
    jest.useRealTimers();
    expect(run).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: retryLabel }));
    expect(run).toHaveBeenCalledTimes(1);
    await settle();
  });

  test("Grok names its terminal login when no terminal can be opened here", () => {
    const failure = row(
      "native-terminal:error:1",
      "system",
      "Grok Build request failed: unauthorized",
      {
        failure: { reason: "authentication" },
      },
    );
    renderStage(
      [row("u1", "user", "Build the feature"), failure],
      { label: retryLabel, run: async () => null },
      { agent: "grok" },
    );
    expect(screen.getByRole("region", { name: "Sign in to Grok Build" })).toBeTruthy();
    expect(screen.getByText("grok login")).toBeTruthy();
    expect(screen.getByRole("button", { name: retryLabel })).toBeTruthy();
  });

  test("OpenCode offers the refused model provider's own sign-in, once", () => {
    const failure = row(
      "error-1",
      "assistant",
      "Model request failed (HTTP 401): invalid x-api-key",
      { modelId: "anthropic/claude-sonnet" },
    );
    renderStage(
      [row("u1", "user", "Build the feature"), failure],
      { label: retryLabel, run: async () => null },
      { agent: "opencode" },
    );
    expect(screen.getByRole("region", { name: "Sign in to OpenCode" })).toBeTruthy();
    // The row's own action is left to the card, so there is one sign-in.
    expect(screen.getAllByRole("button", { name: "Sign in to anthropic again" })).toHaveLength(1);
  });

  test("a refusal the bridge answered before any turn comes from the pipeline's error", () => {
    renderStage(
      [row("u1", "user", "Build the feature")],
      { label: retryLabel, run: async () => null },
      {
        agent: "codex",
        error: "Codex's ChatGPT login was refused. Sign in to Codex again to keep working.",
      },
    );
    expect(screen.getByRole("region", { name: "Sign in to Codex" })).toBeTruthy();
  });

  test("Claude's terminal error row shows one card, the one that retries", async () => {
    const failure = row(
      "native-terminal:error:1",
      "system",
      "Failed to authenticate. API Error: 401",
    );
    renderStage([row("u1", "user", "Build the feature"), failure], {
      label: retryLabel,
      run: async () => null,
    });
    await screen.findByRole("button", { name: "Sign in to Claude" });
    expect(screen.getAllByRole("region", { name: "Sign in to Claude" })).toHaveLength(1);
    expect(
      screen.getByText(/Once you sign in here, this step is retried automatically\./),
    ).toBeTruthy();
  });
});

const RETRY = "Retry failed step";
const CODEX_REFUSAL = "Codex's ChatGPT login was refused. Sign in to Codex again.";
const OPEN_CODE_FAILURE = row(
  "error-1",
  "assistant",
  "Model request failed (HTTP 401): invalid x-api-key",
  {
    modelId: "anthropic/claude-sonnet",
  },
);
const CLAUDE_FAILURE = row(
  "native-terminal:error:claude",
  "system",
  "Failed to authenticate. API Error: 401",
);

async function advancePoll(ms = 3_000) {
  await act(async () => jest.advanceTimersByTime(ms));
  await settle();
}

test("raw metadata reaches the card even when the displayed row has neutral text", () => {
  const failure = row("native-terminal:error:unauthenticated", "system", "The turn ended.", {
    failure: { reason: "authentication" },
  });
  renderStage([failure], { label: RETRY, run: async () => null }, { agent: "codex" });
  expect(screen.getByRole("region", { name: "Sign in to Codex" })).toBeTruthy();
});

test("a newer structured non-auth status takes precedence over a recorded login refusal", () => {
  const failure = row("assistant-1", "assistant", "Finished waiting.", {
    parts: [
      {
        type: "status",
        severity: "error",
        content: "Unauthorized",
        failure: { reason: "rate-limit" },
      },
    ],
  });
  renderStage(
    [failure],
    { label: RETRY, run: async () => null },
    { agent: "codex", error: CODEX_REFUSAL },
  );
  expect(screen.queryByRole("region", { name: "Sign in to Codex" })).toBeFalsy();
});

test.each([
  ["claude", CLAUDE_FAILURE, "Sign in to Claude"],
  ["opencode", OPEN_CODE_FAILURE, "Sign in to anthropic again"],
] as const)("%s keeps its row sign-in without a replacement", async (agent, failure, label) => {
  renderStage([failure], undefined, { agent });
  expect(await screen.findByRole("button", { name: label })).toBeTruthy();
  expect(screen.queryByRole("button", { name: RETRY })).toBeFalsy();
});

test("a running step retains its row recovery", async () => {
  renderStage([CLAUDE_FAILURE], { label: RETRY, run: async () => null }, { status: "running" });
  expect(await screen.findByRole("button", { name: "Sign in to Claude" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: RETRY })).toBeFalsy();
});

test.each([
  [
    "grok",
    "Grok Build",
    "grok login",
    "Grok Build isn't signed in. Run grok login in a terminal to keep working.",
  ],
  [
    "pi",
    "Pi",
    "pi",
    "Pi has no signed-in model provider. Sign in with /login in a Pi terminal tab.",
  ],
  [
    "antigravity",
    "Antigravity",
    "agy acp --login",
    "Antigravity isn't signed in on this machine. Sign in with agy acp --login in a terminal, then try again.",
  ],
])("%s opens its terminal and retries only on request", async (agent, name, command, error) => {
  const run = mock(async () => null);
  renderStage([], { label: RETRY, run }, { agent, error, terminal: true });
  jest.useFakeTimers();
  authStatus = { state: "needs-auth" };
  fireEvent.click(screen.getByRole("button", { name: "Sign in from a terminal" }));
  expect(createTab).toHaveBeenCalledWith("plain", {
    displayTitle: `${name} sign-in`,
    initialCommands: [command],
  });
  if (agent === "pi") expect(screen.getByText(/run \/login in Pi/)).toBeTruthy();
  await advancePoll();
  authStatus = { state: "signed-in" };
  await advancePoll();
  expect(
    nativeInvokeMock.mock.calls.some(([command]) => command === "get_native_agent_auth_status"),
  ).toBe(false);
  expect(run).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: RETRY }));
  await settle();
  expect(run).toHaveBeenCalledTimes(1);
});

test("leaf sign-in names the machine and requests a device code from its bridge", async () => {
  const client = new FakeNodeClient({
    invoke: {
      begin_native_agent_sign_in: { url: "https://auth.example.test/device", code: "FAKE-CODE" },
    },
  });
  portalStore.store.setState({
    nodes: [{ nodeId: client.nodeId, view: { displayName: "QA leaf" } } as never],
  });
  renderStage(
    [],
    { label: RETRY, run: async () => null },
    { agent: "codex", error: CODEX_REFUSAL, client },
  );
  expect(screen.getByRole("region", { name: "Sign in to Codex on QA leaf" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Sign in to Codex" }));
  await settle();
  expect(client.calls("begin_native_agent_sign_in")[0]?.args).toEqual({
    environmentId: "env-1",
    agent: "codex",
    logicalSessionKey: "pipeline-1:build:0:key",
    deviceCode: true,
  });
  expect(screen.getByText("FAKE-CODE")).toBeTruthy();
  expect(
    nativeInvokeMock.mock.calls.some(([command]) => command === "begin_native_agent_sign_in"),
  ).toBe(false);
});

test("Grok on another machine signs in from the card, not from a terminal over there", async () => {
  const client = new FakeNodeClient({
    invoke: {
      get_agent_sign_in_status: {
        state: "signed-out",
        signIn: { kind: "device-code" },
        hostSignIn: { available: true },
      },
    },
  });
  // The command node routes the login to the machine it is for; anything it is
  // asked to do itself for this card is a sign-in on the wrong machine.
  const routed: Array<{ nodeId: string; command: string; args: Record<string, unknown> }> = [];
  let slot: Record<string, unknown> = { state: "idle" };
  nativeInvokeMock.mockImplementation(async (command: string, args: unknown) => {
    if (command !== "invoke_on_node") return undefined;
    const call = args as (typeof routed)[number];
    routed.push({ nodeId: call.nodeId, command: call.command, args: call.args });
    if (call.command === "start_host_provider_login")
      slot = {
        state: "pending",
        operationId: "leaf-login",
        action: "oauth",
        url: "https://auth.x.ai/device",
        userCode: "LEAF-CODE",
      };
    if (call.command === "cancel_host_provider_login") slot = { state: "idle" };
    return { outcome: "ok", result: slot };
  });
  portalStore.store.setState({
    nodes: [{ nodeId: client.nodeId, view: { displayName: "QA leaf" } } as never],
  });
  const failure = row(
    "native-terminal:error:1",
    "system",
    "Grok Build request failed: unauthorized",
    { failure: { reason: "authentication" } },
  );
  renderStage(
    [row("u1", "user", "Build the feature"), failure],
    { label: RETRY, run: async () => null },
    { agent: "grok", client },
  );
  await settle();
  expect(screen.getByRole("region", { name: "Sign in to Grok Build on QA leaf" })).toBeTruthy();
  expect(client.calls("get_agent_sign_in_status").map(({ args }) => args)).toEqual([
    { platform: "grok" },
  ]);
  expect(screen.queryByText("grok login")).toBeFalsy();
  expect(screen.getByRole("button", { name: RETRY })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Sign in to Grok Build" }));
  expect(await screen.findByText("LEAF-CODE")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /Cancel/ }));
  expect(await screen.findByRole("button", { name: "Sign in to Grok Build" })).toBeTruthy();
  const sent = (command: string) => routed.filter((call) => call.command === command);
  expect(sent("start_host_provider_login")).toMatchObject([
    { nodeId: client.nodeId, args: { platform: "grok", action: "oauth" } },
  ]);
  expect(sent("cancel_host_provider_login")).toMatchObject([
    { nodeId: client.nodeId, args: { platform: "grok", operationId: "leaf-login" } },
  ]);
  expect(sent("get_host_provider_login").length).toBeGreaterThan(0);
  expect(new Set(routed.map(({ nodeId }) => nodeId))).toEqual(new Set([client.nodeId]));
  expect(
    nativeInvokeMock.mock.calls.filter(([command]) =>
      String(command).endsWith("_host_provider_login"),
    ),
  ).toEqual([]);
});

test("a sign-in its machine could not cancel is not reported as cancelled", async () => {
  const client = new FakeNodeClient({
    invoke: {
      begin_native_agent_sign_in: { url: "https://auth.example.test/device", code: "FAKE-CODE" },
      cancel_native_agent_sign_in: { cancelled: false },
    },
  });
  renderStage(
    [],
    { label: RETRY, run: async () => null },
    { agent: "codex", error: CODEX_REFUSAL, client },
  );
  fireEvent.click(screen.getByRole("button", { name: "Sign in to Codex" }));
  fireEvent.click(await screen.findByRole("button", { name: "Cancel sign-in" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Nothing was cancelled");
});

test.each(["signed-in", "unknown"])(
  "a cleared device grant after %s cannot confirm login",
  async (state) => {
    const run = mock(async () => null);
    loginDetails.code = "FAKE-CODE";
    renderStage([], { label: RETRY, run }, { agent: "codex", error: CODEX_REFUSAL });
    jest.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Sign in to Codex" }));
    await settle();
    authStatus = { state, pendingSignIn: { ...loginDetails, expiresAt: Date.now() + 12_000 } };
    await advancePoll();
    authStatus = { state: "signed-in", pendingSignIn: null };
    await advancePoll();
    expect(run).not.toHaveBeenCalled();
    await advancePoll(12_000);
    expect(screen.queryByText("FAKE-CODE")).toBeFalsy();
    expect(screen.queryByRole("button", { name: "Open sign-in page" })).toBeFalsy();
    expect(screen.getByRole("alert").textContent).toContain("Sign-in expired");
    fireEvent.click(screen.getByRole("button", { name: "Sign in to Codex" }));
    await settle();
    expect(screen.getByText("FAKE-CODE")).toBeTruthy();
  },
);

test("the waiting card expires even with a stalled status request", async () => {
  const run = mock(async () => null);
  const response = Promise.withResolvers<{ state: string }>();
  const client = new FakeNodeClient({
    invoke: {
      begin_native_agent_sign_in: { url: "https://auth.example.test/device", code: "FAKE-CODE" },
      get_native_agent_auth_status: () => response.promise,
    },
  });
  renderStage([], { label: RETRY, run }, { agent: "codex", error: CODEX_REFUSAL, client });
  jest.useFakeTimers();
  fireEvent.click(screen.getByRole("button", { name: "Sign in to Codex" }));
  await settle();
  await advancePoll(NATIVE_AGENT_PENDING_SIGN_IN_TTL_MS);
  expect(screen.getByRole("alert").textContent).toContain("Sign-in expired");
  expect(screen.queryByText("FAKE-CODE")).toBeFalsy();
  response.resolve({ state: "signed-in" });
  await settle();
  expect(run).not.toHaveBeenCalled();
});

test("cancelling a native sign-in discards a late signed-in response", async () => {
  const run = mock(async () => null);
  const response = Promise.withResolvers<{ state: string }>();
  const client = new FakeNodeClient({
    invoke: {
      begin_native_agent_sign_in: { url: "https://auth.example.test/device", code: "FAKE-CODE" },
      get_native_agent_auth_status: () => authStatus ?? response.promise,
      cancel_native_agent_sign_in: { cancelled: true },
    },
  });
  renderStage([], { label: RETRY, run }, { agent: "codex", error: CODEX_REFUSAL, client });
  jest.useFakeTimers();
  fireEvent.click(screen.getByRole("button", { name: "Sign in to Codex" }));
  await settle();
  authStatus = { state: "signed-out" };
  await advancePoll();
  authStatus = null;
  await advancePoll();
  fireEvent.click(screen.getByRole("button", { name: "Cancel sign-in" }));
  response.resolve({ state: "signed-in" });
  await settle();
  expect(client.calls("cancel_native_agent_sign_in")).toHaveLength(1);
  expect(screen.queryByText("FAKE-CODE")).toBeFalsy();
  expect(run).not.toHaveBeenCalled();
});

test("Cursor reports a failed automatic retry and accepts later manual retries", async () => {
  const run = mock(async () => "The step failed again");
  renderStage(
    [],
    { label: RETRY, run },
    {
      agent: "cursor",
      error: "Cursor's login was refused. Sign in to Cursor again.",
    },
  );
  jest.useFakeTimers();
  fireEvent.click(screen.getByRole("button", { name: "Sign in to Cursor Agent" }));
  await settle();
  authStatus = { state: "expired" };
  await advancePoll();
  authStatus = { state: "signed-in" };
  await advancePoll();
  expect(run).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("alert").textContent).toContain("The step failed again");
  for (let retry = 0; retry < 2; retry += 1) {
    fireEvent.click(screen.getByRole("button", { name: RETRY }));
    await settle();
  }
  expect(run).toHaveBeenCalledTimes(3);
});

test.each([undefined, "isolated"])(
  "Claude offers a manual retry on the terminal route (%s)",
  async (containerId) => {
    const store = appCommandStore(configStore);
    const original = store.getState().config;
    const run = mock(async () => null);
    if (containerId) {
      store.setState({
        config: { ...original, global: { ...original.global, useHostClaudeCredentials: false } },
      });
    }
    try {
      renderStage(REFUSED_STAGE, { label: RETRY, run }, { containerId, terminal: true });
      fireEvent.click(
        screen.getByRole("button", {
          name: containerId ? "Sign in to Claude" : "Use a terminal instead",
        }),
      );
      await settle();
      expect(createTab).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/After signing in, retry this step/)).toBeTruthy();
      expect(run).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: RETRY }));
      await settle();
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      store.setState({ config: original });
    }
  },
);

test.each([undefined, "container"])(
  "OpenCode completion only auto-retries a local step (%s)",
  async (containerId) => {
    const run = mock(async () => null);
    renderStage([OPEN_CODE_FAILURE], { label: RETRY, run }, { agent: "opencode", containerId });
    if (containerId) {
      expect(screen.getByText(/Retry when this container picks it up/)).toBeTruthy();
      expect(screen.queryByText(/retried automatically/)).toBeFalsy();
    }
    fireEvent.click(screen.getByRole("button", { name: "Sign in to anthropic again" }));
    await settle();
    fireEvent.change(screen.getByLabelText("anthropic API key"), {
      target: { value: "fixture-key" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    await settle();
    expect(run).toHaveBeenCalledTimes(containerId ? 0 : 1);
    expect(screen.getByRole("status").textContent).toContain(
      containerId ? "Retry once the container receives the login" : "Signed in.",
    );
    expect(screen.getByRole("button", { name: RETRY })).toBeTruthy();
  },
);

test("the OpenCode settings route selects the leaf and waits for manual retry", async () => {
  const client = new FakeNodeClient();
  const settings = mock(() => undefined);
  const stop = onGlobalSettingsRequest(settings);
  const run = mock(async () => null);
  try {
    renderStage(
      [],
      { label: RETRY, run },
      {
        agent: "opencode",
        error: "OpenCode authentication required",
        client,
      },
    );
    jest.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Open OpenCode settings" }));
    expect(settings).toHaveBeenCalledWith("opencode", client.nodeId);
    await advancePoll();
    expect(client.calls("get_native_agent_auth_status")).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: RETRY }));
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    stop();
  }
});

test("a later prompt removes the step card while keeping the earlier row action", async () => {
  renderStage(
    [CLAUDE_FAILURE, row("user-2", "user", "Try another approach.")],
    { label: RETRY, run: async () => null },
    { error: REFUSAL },
  );
  expect(await screen.findByRole("button", { name: "Sign in to Claude" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: RETRY })).toBeFalsy();
});

test("the replacement leaves an earlier OpenCode provider's row action alone", () => {
  const earlier = { ...OPEN_CODE_FAILURE, id: "error-earlier", modelId: "openai/gpt" };
  renderStage(
    [earlier, OPEN_CODE_FAILURE],
    { label: RETRY, run: async () => null },
    { agent: "opencode" },
  );
  expect(screen.getByRole("button", { name: "Sign in to openai again" })).toBeTruthy();
  expect(screen.getAllByRole("button", { name: "Sign in to anthropic again" })).toHaveLength(1);
});
