/**
 * A pipeline step refused by a shared container's Codex: signing the machine
 * in from the card retries the step once the container confirms the login,
 * at most once per sign-in.
 */
import { afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { useEffect, type ReactNode } from "react";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { TerminalProvider, useTerminalContext } from "@/contexts";
import { invoke as nativeInvoke } from "@/lib/native/backend";
import { cleanupNodeScopes, renderInAppCommandScope } from "@/test/render-in-node-scope";
import {
  ClaudeAuthRecoveryCard,
  FOLLOW_UP_VERIFY_POLL_MS,
  FOLLOW_UP_VERIFY_TIMEOUT_MS,
} from "./ClaudeAuthRecoveryCard";

/** Registers a terminal opener, as the environment's pane does. */
function TerminalTabHarness({ children }: { children: ReactNode }) {
  const { setCreateTab } = useTerminalContext();
  useEffect(() => {
    setCreateTab(() => true);
    return () => setCreateTab(null);
  }, [setCreateTab]);
  return children;
}

const nativeInvokeMock = nativeInvoke as ReturnType<typeof mock>;

type LoginProgress = Record<string, unknown>;
let login: LoginProgress = { state: "idle" };
let operations = 0;

function pending(operationId: string): LoginProgress {
  return {
    state: "pending",
    operationId,
    accountId: "default",
    platform: "codex",
    mode: "reauthenticate",
    url: "https://auth.example.test/codex",
  };
}

function succeeded(): LoginProgress {
  return { ...login, state: "succeeded", completedAt: new Date().toISOString() };
}

beforeEach(() => {
  login = { state: "idle" };
  operations = 0;
  nativeInvokeMock.mockImplementation(async (command: string) => {
    switch (command) {
      case "get_agent_account_login":
        return login;
      case "start_agent_account_login":
        operations += 1;
        login = pending(`reauth-${operations}`);
        return login;
      case "list_agent_accounts":
        return { accounts: [], active: { codex: "default" } };
      default:
        return undefined;
    }
  });
});

afterEach(() => {
  jest.useRealTimers();
  cleanupNodeScopes();
  cleanup();
  nativeInvokeMock.mockReset();
  nativeInvokeMock.mockImplementation(() => Promise.resolve());
});

async function settle() {
  await act(async () => {
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  });
}

async function advance(ms: number) {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
  await settle();
}

function card(retry: { run: () => void; verify: () => Promise<boolean>; failureAt?: string }) {
  return (
    <ClaudeAuthRecoveryCard
      platform="codex"
      placement="pinned"
      error="Codex needs you to sign in again."
      failureAt={retry.failureAt ?? "2026-12-06T20:33:00.000Z"}
      afterSignIn={{ label: "Retry failed step", run: retry.run, verify: retry.verify }}
    />
  );
}

/** Starts a sign-in from the card and lets the backend finish it. */
async function signIn() {
  fireEvent.click(await screen.findByRole("button", { name: "Sign in to Codex" }));
  await settle();
  login = succeeded();
  await advance(1_500);
}

test("a terminal sign-in is offered only where its page opens for the user", async () => {
  const previous = window.orkestratorGateway;
  const terminal = { name: "Use a terminal instead" };
  const show = () =>
    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalTabHarness>
          <ClaudeAuthRecoveryCard error="Not logged in" />
        </TerminalTabHarness>
      </TerminalProvider>,
    );
  try {
    window.orkestratorGateway = undefined;
    const local = show();
    expect(await screen.findByRole("button", terminal)).toBeTruthy();
    local.unmount();
    window.orkestratorGateway = { enabled: true, desktop: true };
    show();
    expect(await screen.findByRole("button", { name: "Sign in to Claude" })).toBeTruthy();
    expect(screen.queryByRole("button", terminal) === null).toBe(true);
  } finally {
    window.orkestratorGateway = previous;
  }
});

describe("a verified follow-up after a machine sign-in", () => {
  test("keeps asking until the container confirms, then retries once", async () => {
    const answers = [false, false, true];
    const verify = mock(async () => answers.shift() ?? true);
    const run = mock(() => undefined);
    renderInAppCommandScope(card({ run, verify }));
    await screen.findByRole("button", { name: "Sign in to Codex" });
    jest.useFakeTimers();
    await signIn();

    expect(verify).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    await advance(FOLLOW_UP_VERIFY_POLL_MS);
    expect(verify).toHaveBeenCalledTimes(2);
    expect(run).not.toHaveBeenCalled();
    await advance(FOLLOW_UP_VERIFY_POLL_MS);
    expect(verify).toHaveBeenCalledTimes(3);
    expect(run).toHaveBeenCalledTimes(1);

    // Nothing more is asked once the step has been retried.
    await advance(FOLLOW_UP_VERIFY_POLL_MS * 5);
    expect(verify).toHaveBeenCalledTimes(3);
    expect(run).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/has not confirmed the new login/) === null).toBe(true);
  });

  test("gives up after the deadline, and a new sign-in promises the retry again", async () => {
    const verify = mock(async () => false);
    const run = mock(() => undefined);
    const view = renderInAppCommandScope(card({ run, verify }));
    await screen.findByRole("button", { name: "Sign in to Codex" });
    jest.useFakeTimers();
    await signIn();
    for (let waited = 0; waited <= FOLLOW_UP_VERIFY_TIMEOUT_MS; waited += FOLLOW_UP_VERIFY_POLL_MS)
      await advance(FOLLOW_UP_VERIFY_POLL_MS);
    expect(run).not.toHaveBeenCalled();
    expect(screen.getByText(/The container has not confirmed the new login/)).toBeTruthy();
    const asked = verify.mock.calls.length;
    await advance(FOLLOW_UP_VERIFY_POLL_MS * 3);
    expect(verify.mock.calls.length).toBe(asked);

    // A later refusal shows the card again; its sign-in is a new operation.
    login = { state: "idle" };
    view.rerender(card({ run, verify, failureAt: new Date(Date.now() + 1_000).toISOString() }));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Sign in to Codex" }));
    await settle();
    expect(screen.queryByText(/has not confirmed the new login/) === null).toBe(true);
    expect(screen.getByText(/This step retries once the container confirms sign-in/)).toBeTruthy();
  });

  test("a manual retry replaces the automatic one, and re-renders do not restart the check", async () => {
    let confirm!: (ready: boolean) => void;
    const verify = mock(
      () =>
        new Promise<boolean>((resolve) => {
          confirm = resolve;
        }),
    );
    const run = mock(() => undefined);
    const view = renderInAppCommandScope(card({ run, verify }));
    await screen.findByRole("button", { name: "Sign in to Codex" });
    jest.useFakeTimers();
    await signIn();
    expect(verify).toHaveBeenCalledTimes(1);

    // The caller renders a new retry object, as a pipeline does on each render.
    view.rerender(card({ run, verify }));
    await settle();
    expect(verify).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Retry failed step" }));
    expect(run).toHaveBeenCalledTimes(1);
    await act(async () => {
      confirm(true);
    });
    await advance(FOLLOW_UP_VERIFY_POLL_MS * 3);
    expect(run).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  test("an unmounted card stops asking", async () => {
    const verify = mock(async () => false);
    const run = mock(() => undefined);
    const view = renderInAppCommandScope(card({ run, verify }));
    await screen.findByRole("button", { name: "Sign in to Codex" });
    jest.useFakeTimers();
    await signIn();
    expect(verify).toHaveBeenCalledTimes(1);
    view.unmount();
    await advance(FOLLOW_UP_VERIFY_POLL_MS * 3);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
  });
});
