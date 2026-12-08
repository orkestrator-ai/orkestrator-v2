import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { GitHubCliLoginProgress, GitHubCliStatus } from "@/lib/backend";

import { installFakeReadCoordinator } from "@/lib/testing/read-coordinator";
import { resetReadCoordinatorForTests } from "@/lib/read-coordinator";

const calls: string[] = [];
let status: GitHubCliStatus;
let login: GitHubCliLoginProgress;
let loginResult: GitHubCliLoginProgress;
/** Applied by the next sign-in poll: the backend finishing its work. */
let onNextPoll: (() => void) | undefined;
let statusError: Error | undefined;

mock.module("@/lib/native/backend", () => ({
  invoke: mock(async (command: string) => {
    calls.push(command);
    switch (command) {
      case "get_github_cli_status":
        if (statusError) return Promise.reject(statusError);
        return Promise.resolve(status);
      case "get_github_cli_login": {
        const finish = onNextPoll;
        onNextPoll = undefined;
        finish?.();
        return Promise.resolve(login);
      }
      case "start_github_cli_login":
        login = loginResult;
        return Promise.resolve(login);
      case "set_github_cli_reminder_dismissed":
        status = { ...status, reminderDismissed: false };
        return Promise.resolve({ global: {} });
      case "cancel_github_cli_login":
        login = { state: "idle" };
        return Promise.resolve(login);
      default:
        return Promise.resolve(undefined);
    }
  }),
}));

mock.module("@/lib/native/clipboard", () => ({ writeText: mock(async () => undefined) }));

afterAll(() => {
  mock.module("@/lib/native/backend", () => ({ invoke: mock(() => Promise.resolve()) }));
});

const { GitHubCliSetup } = await import("./GitHubCliSetup");

const SIGNED_OUT: GitHubCliStatus = {
  installed: true,
  authenticated: false,
  canSignIn: true,
  reminderDismissed: false,
};

function renderSetup(onStatusChange?: (status: GitHubCliStatus) => void) {
  return render(<GitHubCliSetup pollIntervalMs={5} onStatusChange={onStatusChange} />);
}

async function startSignIn() {
  const signIn = await screen.findByRole("button", { name: "Sign in to GitHub" });
  act(() => signIn.click());
  await screen.findByText("A1B2-C3D4");
}

describe("GitHubCliSetup", () => {
  beforeEach(() => {
    calls.length = 0;
    status = SIGNED_OUT;
    login = { state: "idle" };
    loginResult = {
      state: "pending",
      operationId: "login-1",
      url: "https://github.com/login/device",
      userCode: "A1B2-C3D4",
    };
    onNextPoll = undefined;
    statusError = undefined;
  });

  afterEach(() => {
    cleanup();
    resetReadCoordinatorForTests();
  });

  test("pauses sign-in reads while hidden, resumes on return, and stops after settlement", async () => {
    const { clock, document: visibility, coordinator } = installFakeReadCoordinator();
    renderSetup();
    await startSignIn();
    const count = () => calls.filter((command) => command === "get_github_cli_login").length;
    const initial = count();
    visibility.setVisibility("hidden");
    await act(async () => {
      await clock.advance(30_000);
    });
    expect(count()).toBe(initial);
    login = { state: "succeeded", operationId: "login-1" };
    status = { ...SIGNED_OUT, authenticated: true };
    visibility.setVisibility("visible");
    await act(async () => {
      await clock.advance(500);
    });
    expect(count()).toBeGreaterThan(initial);
    expect(screen.getByText("The GitHub CLI is installed and signed in.")).toBeTruthy();
    const settled = count();
    await act(async () => {
      await clock.advance(30_000);
    });
    expect(count()).toBe(settled);
    expect(coordinator.getDiagnostics().entries).toEqual([]);
  });

  test("recovers from an initial status failure with an explicit retry", async () => {
    statusError = new Error("Status unavailable");
    renderSetup();
    expect((await screen.findByRole("alert")).textContent).toContain("Status unavailable");
    expect(screen.queryByText("Checking the GitHub CLI…") === null).toBe(true);

    statusError = undefined;
    act(() => screen.getByRole("button", { name: "Check again" }).click());
    expect(await screen.findByRole("button", { name: "Sign in to GitHub" })).toBeTruthy();
    expect(screen.queryByRole("alert") === null).toBe(true);
  });

  test("continues polling after a transient rejection without remounting", async () => {
    const { clock, coordinator } = installFakeReadCoordinator();
    const polls = () => calls.filter((command) => command === "get_github_cli_login").length;
    // The poll subscribes in an effect that can run after the code shows.
    const polling = () =>
      waitFor(() => expect(coordinator.getDiagnostics().entries[0]?.timerDueAt).toBeNumber());
    renderSetup();
    await startSignIn();
    await polling();
    onNextPoll = () => {
      throw new Error("Poll unavailable");
    };
    await act(async () => {
      await clock.advance(5);
    });
    expect((await screen.findByRole("alert")).textContent).toContain("Poll unavailable");

    onNextPoll = () => {
      login = { state: "succeeded", operationId: "login-1" };
      status = { ...SIGNED_OUT, authenticated: true };
    };
    // The read that reports the sign-in settled, then many more intervals
    // before React re-renders (act holds the render until its scope ends):
    // the read alone must stop the polling, not the effect cleanup that
    // follows the render.
    let settled = 0;
    await polling();
    await act(async () => {
      await clock.advance(5);
      settled = polls();
      await clock.advance(30_000);
      expect(polls()).toBe(settled);
    });

    expect(await screen.findByText("The GitHub CLI is installed and signed in.")).toBeTruthy();
    expect(screen.queryByRole("alert") === null).toBe(true);
    await act(async () => {
      await clock.advance(30_000);
    });
    expect(polls()).toBe(settled);
    expect(coordinator.getDiagnostics().entries).toEqual([]);
  });

  test("stops polling on unmount and resumes backend progress on reopening", async () => {
    const view = renderSetup();
    await startSignIn();
    view.unmount();
    const pollCount = calls.filter((command) => command === "get_github_cli_login").length;
    await act(async () => {
      await Bun.sleep(30);
    });
    expect(calls.filter((command) => command === "get_github_cli_login")).toHaveLength(pollCount);

    renderSetup();
    expect(await screen.findByText("A1B2-C3D4")).toBeTruthy();
    expect(calls.filter((command) => command === "start_github_cli_login")).toHaveLength(1);
    onNextPoll = () => {
      login = { state: "succeeded", operationId: "login-1" };
      status = { ...SIGNED_OUT, authenticated: true };
    };
    expect(await screen.findByText("The GitHub CLI is installed and signed in.")).toBeTruthy();
  });

  test("signs in with the device code and reports the signed-in state", async () => {
    const statuses: GitHubCliStatus[] = [];
    renderSetup((next) => statuses.push(next));

    await startSignIn();
    expect(screen.getByRole("button", { name: "Open sign-in page" })).toBeTruthy();
    expect(screen.getByText("Waiting for you to approve the sign-in…")).toBeTruthy();

    onNextPoll = () => {
      login = { state: "succeeded", operationId: "login-1" };
      status = { installed: true, authenticated: true, canSignIn: true, reminderDismissed: false };
    };
    expect(await screen.findByText("The GitHub CLI is installed and signed in.")).toBeTruthy();
    expect(statuses.at(-1)).toEqual(status);
  });

  test("cancels a pending sign-in", async () => {
    renderSetup();

    await startSignIn();
    act(() => screen.getByRole("button", { name: "Cancel sign-in" }).click());

    expect(await screen.findByRole("button", { name: "Sign in to GitHub" })).toBeTruthy();
    expect(calls).toContain("cancel_github_cli_login");
  });

  test("reports a failed sign-in and offers it again", async () => {
    renderSetup();

    await startSignIn();
    onNextPoll = () => {
      login = {
        state: "failed",
        operationId: "login-1",
        error: "The sign-in did not complete (exit code 1)",
      };
    };

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("did not complete"),
    );
    expect(screen.getByRole("button", { name: "Sign in to GitHub" })).toBeTruthy();
  });

  test("resumes a sign-in that was already running", async () => {
    login = loginResult;
    renderSetup();

    expect(await screen.findByText("A1B2-C3D4")).toBeTruthy();
    expect(calls).not.toContain("start_github_cli_login");
  });

  test("shows install commands when no gh is available, then finds one", async () => {
    status = { installed: false, authenticated: false, canSignIn: false, reminderDismissed: false };
    renderSetup();

    expect(await screen.findByText("winget install GitHub.cli")).toBeTruthy();

    status = SIGNED_OUT;
    act(() => screen.getByRole("button", { name: "Check again" }).click());
    expect(await screen.findByRole("button", { name: "Sign in to GitHub" })).toBeTruthy();
  });

  test("turns a dismissed startup reminder back on", async () => {
    status = { ...SIGNED_OUT, reminderDismissed: true };
    renderSetup();

    const restore = await screen.findByRole("button", { name: "Remind me at startup" });
    act(() => restore.click());

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Remind me at startup" }) === null).toBe(true),
    );
    expect(calls).toContain("set_github_cli_reminder_dismissed");
  });

  test("does not offer sign-in where the backend refuses it", async () => {
    status = { installed: true, authenticated: false, canSignIn: false, reminderDismissed: false };
    renderSetup();

    expect(await screen.findByText(/this profile cannot sign it in/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign in to GitHub" }) === null).toBe(true);
  });
});
