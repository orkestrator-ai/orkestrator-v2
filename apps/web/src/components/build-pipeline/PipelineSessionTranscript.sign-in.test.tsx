/**
 * A pipeline stage Claude refused for want of a login offers the sign-in
 * where the stage failed, and a sign-in made there retries the stage.
 */
import { afterAll, afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { invoke as nativeInvoke } from "@/lib/native/backend";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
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

beforeEach(() => {
  login = { state: "idle" };
  authStatus = null;
  nativeInvokeMock.mockImplementation(async (command: string) => {
    switch (command) {
      case "get_native_agent_auth_status":
        return authStatus;
      case "begin_native_agent_sign_in":
        return { url: "https://auth.example.test/codex" };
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
  cleanup();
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
  retryAfterSignIn: { label: string; run: () => void } | undefined,
  options: { agent?: string; status?: PipelineSession["status"]; error?: string } = {},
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
  return renderInAppCommandScope(
    <PipelineSessionTranscript
      pipeline={pipeline}
      session={session}
      visible
      isActive={false}
      ownsGlobalShortcuts={false}
      environmentId="env-1"
      containerId={undefined}
      composer={false}
      retryAfterSignIn={retryAfterSignIn}
    />,
  );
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
    const run = mock(() => undefined);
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
    expect(screen.getByText("Signed in. Retrying the step…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry failed step" }) === null).toBe(true);
  });

  test("a sign-in finished before the card was shown asks before retrying", async () => {
    login = SUCCEEDED;
    const run = mock(() => undefined);
    renderStage(REFUSED_STAGE, { label: "Retry failed step", run });

    const retry = await screen.findByRole("button", { name: "Retry failed step" });
    expect(screen.getByText("Signed in.")).toBeTruthy();
    expect(run).not.toHaveBeenCalled();
    fireEvent.click(retry);
    expect(run).toHaveBeenCalledTimes(1);
  });

  test("no card when the pipeline cannot retry the stage", () => {
    renderStage(REFUSED_STAGE, undefined);
    expect(screen.queryByRole("region", { name: "Sign in to Claude" }) === null).toBe(true);
  });

  test("no card once a later prompt follows the refusal", () => {
    renderStage([...REFUSED_STAGE, row("u2", "user", "Try again")], {
      label: "Retry failed step",
      run: () => undefined,
    });
    expect(screen.queryByRole("region", { name: "Sign in to Claude" }) === null).toBe(true);
  });

  test("no card while the stage is still running", () => {
    renderStage(
      REFUSED_STAGE,
      { label: "Retry failed step", run: () => undefined },
      {
        status: "running",
      },
    );
    expect(screen.queryByRole("region", { name: "Sign in to Claude" }) === null).toBe(true);
  });

  test("an ordinary failure gets no sign-in card", () => {
    renderStage(
      [row("u1", "user", "Build the feature"), row("a1", "assistant", "The tests failed.")],
      { label: "Retry failed step", run: () => undefined },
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
    const run = mock(() => undefined);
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
    expect(screen.getByText("Signed in. Retrying the step…")).toBeTruthy();
  });

  test("a login that never read as signed out leaves the retry to the button", async () => {
    const run = mock(() => undefined);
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
      { label: retryLabel, run: () => undefined },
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
      { label: retryLabel, run: () => undefined },
      { agent: "opencode" },
    );
    expect(screen.getByRole("region", { name: "Sign in to OpenCode" })).toBeTruthy();
    // The row's own action is left to the card, so there is one sign-in.
    expect(screen.getAllByRole("button", { name: "Sign in to anthropic again" })).toHaveLength(1);
  });

  test("a refusal the bridge answered before any turn comes from the pipeline's error", () => {
    renderStage(
      [row("u1", "user", "Build the feature")],
      { label: retryLabel, run: () => undefined },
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
      run: () => undefined,
    });
    await screen.findByRole("button", { name: "Sign in to Claude" });
    expect(screen.getAllByRole("region", { name: "Sign in to Claude" })).toHaveLength(1);
    expect(
      screen.getByText(/Once you sign in here, this step is retried automatically\./),
    ).toBeTruthy();
  });
});
